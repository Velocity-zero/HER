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
    trace.stage("auth_ok", { userId: auth.userId === "guest" ? "guest" : "user" });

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

    // ── Step 18.2: Recursion audit on incoming context payloads ──
    // We scan whatever the client sent us BEFORE we feed it into the
    // prompt. Any hits mean a previous prompt assembly leaked into a
    // stored field — log loudly so we can find the source. We do not
    // strip; that's a Phase B decision once we know which surface leaks.
    const recursionFindings = auditContextPayloads({
      memoryContext: body.memoryContext,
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
      memoryContext: body.memoryContext,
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
      memoryContext: body.memoryContext,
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
        memoryContext: body.memoryContext,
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
      process.env.GROQ_API_KEY ||
      process.env.OPENCODE_ZEN_API_KEY ||
      process.env.OPENCODE_ZEN_KEY;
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

    // Keep voice call replies ultra-fast and crisp (prefer Groq low-TTFT + 220 token cap)
    const providerOptions = body.callMode
      ? { max_tokens: 220, preferFastProvider: true }
      : undefined;

    // ── Streaming path ──
    if (wantsStream) {
      trace.stage("llm_stream_start");
      // Pull the first chunk BEFORE returning HTTP 200 so upstream failures
      // (rate limit, auth, 5xx, timeout, empty stream) surface as proper HTTP
      // error responses instead of being persisted as normal HER replies.
      const streamIterator = generateStreamReply(finalPayload, providerOptions)[Symbol.asyncIterator]();
      const firstResult = await streamIterator.next();
      if (firstResult.done || !firstResult.value) {
        throw new Error("Stream completed with zero chunks");
      }
      const firstChunk = firstResult.value;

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

      return new Response(stream, {
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "no-cache",
          "Transfer-Encoding": "chunked",
        },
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
