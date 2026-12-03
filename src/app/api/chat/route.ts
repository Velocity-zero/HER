import { NextRequest, NextResponse } from "next/server";
import { ChatRequest, ChatResponse, ModelMessage } from "@/lib/types";
import { buildPayload } from "@/lib/conversation";
import { generateReply, generateStreamReply } from "@/lib/provider";
import { validateApiRequest, checkBodySize, MAX_MESSAGES_COUNT, MAX_MESSAGE_LENGTH } from "@/lib/api-auth";
import { debug } from "@/lib/debug";
import { createTrace } from "@/lib/trace";
import { auditContext, reportToLog } from "@/lib/context-budget";
import { auditContextPayloads } from "@/lib/recursive-context-detector";
import { classifyFailure } from "@/lib/failure-classify";
import { applyLoadShedding } from "@/lib/load-shedding";
import { getUserMemories, formatMemoryForPrompt } from "@/lib/memory";
import { withTimeout } from "@/lib/with-timeout";
import { isCallLatencyDebugEnabled, logServerCallLatency } from "@/lib/call-latency-profiler";
import type { RouteExecutionMeta } from "@/lib/providers/types";

// Bounded in-memory per-user memory fallback cache (60s TTL, LRU max 200)
// Guarantees authenticated requests never hit the LLM without cross-chat memories
// even if the client's initial /api/memory fetch hasn't settled yet.
interface ServerMemoryCacheEntry {
  memoryContext: string | null;
  expiresAtMs: number;
}
const SERVER_MEMORY_CACHE_TTL_MS = 60_000;
const SERVER_MEMORY_CACHE_MAX = 200;
const serverMemoryCache = new Map<string, ServerMemoryCacheEntry>();

function getCachedServerMemory(userId: string): { hit: boolean; value: string | null } {
  const entry = serverMemoryCache.get(userId);
  if (!entry) return { hit: false, value: null };
  if (Date.now() >= entry.expiresAtMs) {
    serverMemoryCache.delete(userId);
    return { hit: false, value: null };
  }
  return { hit: true, value: entry.memoryContext };
}

function setCachedServerMemory(userId: string, memoryContext: string | null): void {
  if (serverMemoryCache.size >= SERVER_MEMORY_CACHE_MAX) {
    const oldest = serverMemoryCache.keys().next().value;
    if (oldest) serverMemoryCache.delete(oldest);
  }
  serverMemoryCache.set(userId, {
    memoryContext,
    expiresAtMs: Date.now() + SERVER_MEMORY_CACHE_TTL_MS,
  });
}

/** Test-only helper to clear the server-side memory fallback cache. */
export function _clearServerMemoryCache(): void {
  serverMemoryCache.clear();
}

/**
 * POST /api/chat
 *
 * Receives conversation messages from the client,
 * builds the full model payload (system prompt + history),
 * calls the configured AI provider, and returns HER's reply.
 *
 * Supports two modes:
 *   - Default: returns { message: string } JSON
 *   - Streaming (?stream=true): returns a text/plain ReadableStream
 *
 * Provider logic is fully isolated in lib/provider.ts.
 */

// ── Error classification helper ──
//
// Step 18.2: Classification logic now lives in `lib/failure-classify.ts` so
// every entry point (chat, cron, signals, image) can attribute failures with
// the same `HER_*` codes. This wrapper preserves the historical
// `{ userError, status }` shape used throughout this file.

function classifyError(errorMessage: string): { userError: string; status: number; code: string } {
  // Preserve the legacy "config error returns its own message" behavior so
  // missing-API-key warnings still surface verbatim during local setup.
  if (errorMessage.includes("not configured") || errorMessage.includes("Unknown provider")) {
    return { userError: errorMessage, status: 500, code: "HER_PROVIDER_ERROR" };
  }
  const c = classifyFailure(new Error(errorMessage));
  return { userError: c.userMessage, status: c.status, code: c.code };
}

export async function POST(req: NextRequest) {
  // Step 18.2: every request gets a short trace id and stage timeline so
  // we can attribute slow / failing requests to a specific subsystem.
  const requestStartPerf = performance.now();
  const trace = createTrace();
  const wantsStream = req.nextUrl.searchParams.get("stream") === "true";

  try {
    trace.stage("request_start", { stream: wantsStream });

    // ── Auth check ──
    const auth = await validateApiRequest(req);
    if (auth.error) {
      trace.stage("auth_blocked");
      return auth.error;
    }
    trace.stage("auth_ok", {
      userId: auth.userId === "guest" ? "guest" : "user",
      method: auth.authMethod,
      authMs: auth.authMs,
    });

    // ── Body size check ──
    const sizeError = checkBodySize(req);
    if (sizeError) {
      trace.stage("body_size_blocked");
      return sizeError;
    }

    const body: ChatRequest = await req.json();
    trace.stage("body_parsed", { msgCount: body.messages?.length ?? 0 });

    // Validate request
    if (!body.messages || !Array.isArray(body.messages)) {
      if (wantsStream) {
        return new Response("Invalid request: messages array required", { status: 400 });
      }
      return NextResponse.json(
        { message: "", error: "Invalid request: messages array required" } as ChatResponse,
        { status: 400 }
      );
    }

    if (body.messages.length === 0) {
      if (wantsStream) {
        return new Response("No messages provided", { status: 400 });
      }
      return NextResponse.json(
        { message: "", error: "No messages provided" } as ChatResponse,
        { status: 400 }
      );
    }

    // Enforce limits: max message count + truncate long content
    if (body.messages.length > MAX_MESSAGES_COUNT) {
      body.messages = body.messages.slice(-MAX_MESSAGES_COUNT);
    }
    for (const msg of body.messages) {
      if (msg.content && msg.content.length > MAX_MESSAGE_LENGTH) {
        msg.content = msg.content.slice(0, MAX_MESSAGE_LENGTH);
      }
    }

    // ── Server-side memory safety net ──
    // When the client sends memoryContext, warm our 60s cache (0ms overhead).
    // When an authenticated client hasn't finished hydrating memoryContext yet,
    // fetch from cache or Supabase with a tight 300ms ceiling so Turn 1 never
    // goes out memory-blind.
    let resolvedMemoryContext = body.memoryContext?.trim() ? body.memoryContext : undefined;
    let memorySource: "client" | "server_cache" | "server_db" | "none" = resolvedMemoryContext
      ? "client"
      : "none";

    if (auth.userId !== "guest") {
      if (resolvedMemoryContext) {
        setCachedServerMemory(auth.userId, resolvedMemoryContext);
      } else {
        const cachedMem = getCachedServerMemory(auth.userId);
        if (cachedMem.hit) {
          resolvedMemoryContext = cachedMem.value ?? undefined;
          memorySource = resolvedMemoryContext ? "server_cache" : "none";
        } else {
          const lastUserText =
            [...body.messages].reverse().find((m) => m.role === "user")?.content ?? "";
          const dbMemories = await withTimeout(getUserMemories(auth.userId), {
            label: "chat.server-memory-fallback",
            ms: 300,
            fallback: [],
          });
          const formatted =
            dbMemories.length > 0
              ? formatMemoryForPrompt(dbMemories, lastUserText ? { topic: lastUserText.slice(0, 200) } : undefined)
              : null;
          setCachedServerMemory(auth.userId, formatted);
          if (formatted) {
            resolvedMemoryContext = formatted;
            memorySource = "server_db";
          }
        }
      }
    }

    // ── Step 18.2: Recursion audit on incoming context payloads ──
    // We scan whatever the client sent us BEFORE we feed it into the
    // prompt. Any hits mean a previous prompt assembly leaked into a
    // stored field — log loudly so we can find the source. We do not
    // strip; that's a Phase B decision once we know which surface leaks.
    const recursionFindings = auditContextPayloads({
      memoryContext: resolvedMemoryContext,
      continuityContext: body.continuityContext,
      responseModeInstruction: body.responseModeInstruction,
      antiRepetitionInstruction: body.antiRepetitionInstruction,
    });
    if (recursionFindings.length > 0) {
      console.warn("[HER Recursion] possible recursive context detected", {
        traceId: trace.traceId,
        findings: recursionFindings,
      });
    }

    // Build the full model payload
    trace.stage("prompt_assembly_start");
    const payload = buildPayload(body.messages, {
      mode: body.mode || "default",
      continuityContext: body.continuityContext,
      rapportLevel: body.rapportLevel,
      memoryContext: resolvedMemoryContext,
      responseModeInstruction: body.responseModeInstruction,
      antiRepetitionInstruction: body.antiRepetitionInstruction,
      userTimezone: body.userTimezone,
      callMode: body.callMode,
    });
    trace.stage("prompt_assembly_end", { payloadMessages: payload.length });

    // ── Step 18.2: Prompt size + token audit ──
    // payload[0] is always the assembled system prompt (see context.ts);
    // the rest is the message window. We measure both separately so the
    // log line shows where bloat is actually coming from.
    const systemPromptText = payload[0]?.content ?? "";
    const historyText = payload.slice(1).map((m) => m.content).join("\n");
    const audit = auditContext({
      systemPrompt: systemPromptText,
      historyText,
      memoryContext: resolvedMemoryContext,
      continuityContext: body.continuityContext,
      // Interaction signals + self-state brief are already embedded inside
      // continuityContext on the way in — we don't double-count.
    });
    console.log("[HER Context]", {
      traceId: trace.traceId,
      ...reportToLog(audit),
    });

    // ── Step 18.3 (Phase C): Cognitive Load Shedding ──
    // When the assembled prompt exceeds the total token ceiling, trim
    // optional layers (signals → self → emotion → memory → continuity)
    // and rebuild the payload before calling the LLM. We rebuild instead
    // of editing in place so the system prompt stays internally consistent.
    let finalPayload: ModelMessage[] = payload;
    if (audit.overTotalBudget) {
      const shed = applyLoadShedding({
        systemPrompt: systemPromptText,
        historyText,
        memoryContext: resolvedMemoryContext,
        continuityContext: body.continuityContext,
      });
      console.warn("[HER LoadShedding]", {
        traceId: trace.traceId,
        actions: shed.report.actionsApplied,
        before: shed.report.beforeTokens,
        after: shed.report.afterTokens,
        stillOver: shed.report.stillOverBudget,
      });
      // Rebuild payload with the trimmed context blocks.
      finalPayload = buildPayload(body.messages, {
        mode: body.mode || "default",
        continuityContext: shed.continuityContext ?? undefined,
        rapportLevel: body.rapportLevel,
        memoryContext: shed.memoryContext ?? undefined,
        // Don't re-inject the response/anti-rep instructions when we're
        // already over budget — they're carried inside continuityContext.
        responseModeInstruction: undefined,
        antiRepetitionInstruction: undefined,
        userTimezone: body.userTimezone,
        callMode: body.callMode,
      });
    }

    if (process.env.HER_DEBUG_PROMPTS === "true" && process.env.NODE_ENV === "development") {
      console.log("=================================");
      console.log("[HER DEBUG PROMPTS] Assembled System Prompt:\n", finalPayload[0]?.content);
      console.log("=================================");
    }

    debug(
      `[HER API] ${body.messages.length} msgs → ${finalPayload.length} payload (stream: ${wantsStream})`
    );

    // ── Pre-check provider API key before stream/request execution ──
    const chatApiKey =
      process.env.NVIDIA_API_KEY ||
      process.env.NVIDIA_CHAT_API_KEY ||
      process.env.GROQ_API_KEY;
    if (!chatApiKey || chatApiKey.startsWith("your_")) {
      const missingKeyMsg = "Missing API key. Set NVIDIA_API_KEY or GROQ_API_KEY in your environment.";
      console.error("[HER API] Key error:", missingKeyMsg);
      if (wantsStream) {
        return new Response(missingKeyMsg, { status: 500 });
      }
      return NextResponse.json(
        { message: "", error: missingKeyMsg } as ChatResponse,
        { status: 500 }
      );
    }

    let routeMeta: RouteExecutionMeta | undefined;
    // Keep voice call replies ultra-fast and crisp (prefer Groq low-TTFT + 220 token cap)
    const providerOptions = {
      ...(body.callMode ? { max_tokens: 220, preferFastProvider: true } : {}),
      onRouteMeta: (meta: RouteExecutionMeta) => {
        routeMeta = meta;
      },
    };

    const chatAuthAndContextMs = Math.max(0, Math.round(performance.now() - requestStartPerf));

    // ── Streaming path ──
    if (wantsStream) {
      trace.stage("llm_stream_start");
      const llmStartPerf = performance.now();
      // Pull the first chunk BEFORE returning HTTP 200 so upstream failures
      // (rate limit, auth, 5xx, timeout, empty stream) surface as proper HTTP
      // error responses instead of being persisted as normal HER replies.
      const streamIterator = generateStreamReply(finalPayload, providerOptions)[Symbol.asyncIterator]();
      const firstResult = await streamIterator.next();
      if (firstResult.done || !firstResult.value) {
        throw new Error("Stream completed with zero chunks");
      }
      const llmTtftMs = Math.max(0, Math.round(performance.now() - llmStartPerf));
      const firstChunk = firstResult.value;

      logServerCallLatency("Chat", {
        callMode: Boolean(body.callMode),
        chat_auth_and_context_ms: chatAuthAndContextMs,
        authMethod: auth.authMethod ?? "guest",
        authMs: auth.authMs ?? 0,
        memorySource,
        historyMsgs: body.messages.length,
        llm_ttft_ms: llmTtftMs,
        provider: routeMeta?.provider ?? "unknown",
        model: routeMeta?.model ?? "unknown",
        fallbackUsed: routeMeta?.fallbackUsed ?? false,
      });

      const stream = new ReadableStream({
        async start(controller) {
          const encoder = new TextEncoder();
          let chunksEmitted = 1;
          let accumulatedText = firstChunk;
          try {
            controller.enqueue(encoder.encode(firstChunk));
            while (true) {
              const { done, value } = await streamIterator.next();
              if (done) break;
              if (value) {
                accumulatedText += value;
                controller.enqueue(encoder.encode(value));
                chunksEmitted++;
              }
            }
            const { logPipelineStage } = await import("../../../lib/pipeline-logger");
            logPipelineStage("API Response (Stream Controller Ready)", accumulatedText);
            controller.close();
            trace.stage("llm_stream_end", { chunks: chunksEmitted });
            trace.end({ outcome: "stream_ok", chunks: chunksEmitted });
          } catch (err) {
            const cls = classifyFailure(err);
            console.error("[HER API] Stream error:", {
              traceId: trace.traceId,
              code: cls.code,
              reason: cls.internalReason,
            });
            trace.stage("llm_stream_error", { code: cls.code, chunksBeforeError: chunksEmitted });
            trace.end({ outcome: "stream_error", code: cls.code });
            controller.error(err);
          }
        },
        async cancel() {
          await streamIterator.return?.(undefined).catch(() => {});
        },
      });

      const responseHeaders: Record<string, string> = {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-cache",
        "Transfer-Encoding": "chunked",
      };
      if (isCallLatencyDebugEnabled()) {
        responseHeaders["X-HER-Auth-Context-Ms"] = String(chatAuthAndContextMs);
        responseHeaders["X-HER-Auth-Method"] = auth.authMethod ?? "guest";
        responseHeaders["X-HER-Memory-Source"] = memorySource;
        responseHeaders["X-HER-LLM-TTFT-Ms"] = String(llmTtftMs);
        if (routeMeta?.provider) responseHeaders["X-HER-LLM-Provider"] = routeMeta.provider;
        if (routeMeta?.model) responseHeaders["X-HER-LLM-Model"] = routeMeta.model;
        responseHeaders["X-HER-LLM-Fallback"] = routeMeta?.fallbackUsed ? "1" : "0";
      }

      return new Response(stream, {
        headers: responseHeaders,
      });
    }

    // ── Non-streaming path (backward compatible) ──
    // Step 18.3: provider failsafe — on a *retryable* failure (timeout,
    // generic provider 5xx) we retry ONCE with a lightweight payload
    // (system prompt + recent messages only — no enriched context). This
    // covers the intermittent "oops something broke" on old accounts.
    trace.stage("llm_request_start");
    let reply: string;
    try {
      reply = await generateReply(finalPayload, providerOptions);
    } catch (err) {
      const cls = classifyFailure(err);
      const retryable = cls.code === "HER_TIMEOUT" || cls.code === "HER_PROVIDER_ERROR";
      if (!retryable) {
        throw err;
      }
      console.warn("[HER Fallback] primary failed — retrying lightweight", {
        traceId: trace.traceId,
        code: cls.code,
      });
      trace.stage("llm_retry_lightweight", { code: cls.code });
      // Lightweight payload: rebuild WITHOUT any optional context blocks.
      const lightweight = buildPayload(body.messages, {
        mode: body.mode || "default",
        rapportLevel: body.rapportLevel,
        userTimezone: body.userTimezone,
        callMode: body.callMode,
      });
      reply = await generateReply(lightweight, providerOptions);
    }
    trace.stage("llm_request_end", { replyChars: reply.length });
    trace.end({ outcome: "ok", replyChars: reply.length });

    const { logPipelineStage } = await import("../../../lib/pipeline-logger");
    logPipelineStage("API Response (JSON Ready)", reply);

    return NextResponse.json({
      message: reply,
    } as ChatResponse);
  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : "Something went wrong";

    const { userError, status, code } = classifyError(errorMessage);

    console.error("[HER API] Error:", {
      traceId: trace.traceId,
      code,
      reason: errorMessage,
    });
    trace.end({ outcome: "error", code });

    // For stream requests, return plain text error
    if (wantsStream) {
      return new Response(userError, { status });
    }

    return NextResponse.json(
      { message: "", error: userError } as ChatResponse,
      { status }
    );
  }
}
