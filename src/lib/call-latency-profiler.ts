/**
 * HER — Lightweight Dev-Only Phone Call Latency Profiler
 *
 * Instruments the 7 critical stages of a live voice turn without adding any
 * production noise or overhead:
 *   1. vad_endpoint_ms           — speech stop -> /api/stt upload start
 *   2. stt_ms                    — POST /api/stt round-trip
 *   3. chat_auth_and_context_ms  — server auth + memory/context assembly before LLM
 *   4. llm_ttft_ms               — LLM request -> first token
 *   5. first_chunk_ms            — first token -> SentenceChunker first emit
 *   6. tts_ttfb_ms               — POST /api/tts -> first audio byte (+ provider)
 *   7. audio_play_ms             — first audio byte -> audible Web Audio start
 *
 * Gated strictly behind `NODE_ENV !== "production"` or an explicit debug flag
 * (`HER_CALL_LATENCY_DEBUG=true` on server, `localStorage.her_debug_latency="1"` on client).
 */

export function isCallLatencyDebugEnabled(): boolean {
  if (process.env.NODE_ENV !== "production") return true;
  if (typeof window === "undefined") {
    return process.env.HER_CALL_LATENCY_DEBUG === "true";
  }
  try {
    return window.localStorage?.getItem("her_debug_latency") === "1";
  } catch {
    return false;
  }
}

export interface CallTurnTimings {
  turnId: number;
  vadEngine?: "silero-v5" | "audio-worklet" | "unknown";
  vad_endpoint_ms?: number;
  stt_ms?: number;
  sttProvider?: string;
  chat_auth_and_context_ms?: number;
  authMethod?: string;
  memorySource?: string;
  llm_ttft_ms?: number;
  llm_client_ttft_ms?: number;
  llmProvider?: string;
  llmModel?: string;
  llmFallbackUsed?: boolean;
  first_chunk_ms?: number;
  tts_ttfb_ms?: number;
  ttsProvider?: string;
  ttsCache?: string;
  ttsEdgeWarm?: string;
  audio_play_ms?: number;
  total_end_to_audio_ms?: number;
}

interface ActiveTurnState {
  turnId: number;
  speechStoppedPerfMs?: number;
  firstTokenPerfMs?: number;
  firstChunkEmitted: boolean;
  ttsRequestStartPerfMs?: number;
  firstAudioBytePerfMs?: number;
  ttsRecorded: boolean;
  audioPlayRecorded: boolean;
  timings: CallTurnTimings;
}

let turnCounter = 0;
let activeTurn: ActiveTurnState | null = null;

function nowMs(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

export function startCallLatencyTurn(opts?: {
  vadEngine?: "silero-v5" | "audio-worklet" | "unknown";
  vadEndpointMs?: number;
  speechStoppedPerfMs?: number;
}): number {
  if (!isCallLatencyDebugEnabled()) return 0;
  turnCounter += 1;
  activeTurn = {
    turnId: turnCounter,
    speechStoppedPerfMs: opts?.speechStoppedPerfMs ?? nowMs(),
    firstChunkEmitted: false,
    ttsRecorded: false,
    audioPlayRecorded: false,
    timings: {
      turnId: turnCounter,
      vadEngine: opts?.vadEngine,
      vad_endpoint_ms:
        typeof opts?.vadEndpointMs === "number" ? Math.max(0, Math.round(opts.vadEndpointMs)) : undefined,
    },
  };
  return turnCounter;
}

export function recordCallStt(sttMs: number, provider?: string): void {
  if (!activeTurn || !isCallLatencyDebugEnabled()) return;
  activeTurn.timings.stt_ms = Math.max(0, Math.round(sttMs));
  if (provider) activeTurn.timings.sttProvider = provider;
}

export function recordCallChatServerHeaders(
  headers: Headers,
  clientTtftMs?: number
): void {
  if (!activeTurn || !isCallLatencyDebugEnabled()) return;
  const parseNum = (name: string): number | undefined => {
    const raw = headers.get(name);
    if (!raw) return undefined;
    const n = Number(raw);
    return Number.isFinite(n) ? Math.round(n) : undefined;
  };

  activeTurn.timings.chat_auth_and_context_ms = parseNum("x-her-auth-context-ms");
  activeTurn.timings.llm_ttft_ms = parseNum("x-her-llm-ttft-ms");
  if (typeof clientTtftMs === "number") {
    activeTurn.timings.llm_client_ttft_ms = Math.max(0, Math.round(clientTtftMs));
  }
  const authMethod = headers.get("x-her-auth-method");
  if (authMethod) activeTurn.timings.authMethod = authMethod;
  const memSrc = headers.get("x-her-memory-source");
  if (memSrc) activeTurn.timings.memorySource = memSrc;
  const provider = headers.get("x-her-llm-provider");
  if (provider) activeTurn.timings.llmProvider = provider;
  const model = headers.get("x-her-llm-model");
  if (model) activeTurn.timings.llmModel = model;
  const fb = headers.get("x-her-llm-fallback");
  if (fb !== null) activeTurn.timings.llmFallbackUsed = fb === "1" || fb === "true";
}

export function recordCallFirstToken(): void {
  if (!activeTurn || !isCallLatencyDebugEnabled()) return;
  if (activeTurn.firstTokenPerfMs === undefined) {
    activeTurn.firstTokenPerfMs = nowMs();
  }
}

export function recordCallFirstSentenceChunk(): void {
  if (!activeTurn || !isCallLatencyDebugEnabled() || activeTurn.firstChunkEmitted) return;
  activeTurn.firstChunkEmitted = true;
  if (activeTurn.firstTokenPerfMs !== undefined) {
    activeTurn.timings.first_chunk_ms = Math.max(
      0,
      Math.round(nowMs() - activeTurn.firstTokenPerfMs)
    );
  } else {
    activeTurn.timings.first_chunk_ms = 0;
  }
}

export function recordCallTtsRequestStart(): void {
  if (!activeTurn || !isCallLatencyDebugEnabled() || activeTurn.ttsRecorded) return;
  if (activeTurn.ttsRequestStartPerfMs === undefined) {
    activeTurn.ttsRequestStartPerfMs = nowMs();
  }
}

export function recordCallTtsFirstByte(info: {
  provider?: string | null;
  cache?: string | null;
  edgeWarm?: string | null;
  explicitTtfbMs?: number;
}): void {
  if (!activeTurn || !isCallLatencyDebugEnabled() || activeTurn.ttsRecorded) return;
  activeTurn.ttsRecorded = true;
  const now = nowMs();
  activeTurn.firstAudioBytePerfMs = now;
  const ttfb =
    typeof info.explicitTtfbMs === "number"
      ? info.explicitTtfbMs
      : activeTurn.ttsRequestStartPerfMs !== undefined
      ? now - activeTurn.ttsRequestStartPerfMs
      : 0;
  activeTurn.timings.tts_ttfb_ms = Math.max(0, Math.round(ttfb));
  if (info.provider) activeTurn.timings.ttsProvider = info.provider;
  if (info.cache) activeTurn.timings.ttsCache = info.cache;
  if (info.edgeWarm) activeTurn.timings.ttsEdgeWarm = info.edgeWarm;
}

export function recordCallAudioPlayStart(extraOffsetMs = 0): CallTurnTimings | null {
  if (!activeTurn || !isCallLatencyDebugEnabled() || activeTurn.audioPlayRecorded) return null;
  activeTurn.audioPlayRecorded = true;
  const now = nowMs();
  if (activeTurn.firstAudioBytePerfMs !== undefined) {
    activeTurn.timings.audio_play_ms = Math.max(
      0,
      Math.round(now - activeTurn.firstAudioBytePerfMs + extraOffsetMs)
    );
  }
  if (activeTurn.speechStoppedPerfMs !== undefined) {
    activeTurn.timings.total_end_to_audio_ms = Math.max(
      0,
      Math.round(now - activeTurn.speechStoppedPerfMs + extraOffsetMs)
    );
  }

  const snapshot: CallTurnTimings = { ...activeTurn.timings };
  console.log(
    `[HER CallLatency] Turn #${snapshot.turnId} | ` +
      `vad_endpoint_ms=${snapshot.vad_endpoint_ms ?? "n/a"} (${snapshot.vadEngine ?? "?"}) | ` +
      `stt_ms=${snapshot.stt_ms ?? "n/a"} (${snapshot.sttProvider ?? "?"}) | ` +
      `chat_auth_and_context_ms=${snapshot.chat_auth_and_context_ms ?? "n/a"} (auth=${snapshot.authMethod ?? "?"}, mem=${snapshot.memorySource ?? "?"}) | ` +
      `llm_ttft_ms=${snapshot.llm_ttft_ms ?? snapshot.llm_client_ttft_ms ?? "n/a"} (${snapshot.llmProvider ?? "?"}/${snapshot.llmModel ?? "?"}, fb=${snapshot.llmFallbackUsed ?? false}) | ` +
      `first_chunk_ms=${snapshot.first_chunk_ms ?? "n/a"} | ` +
      `tts_ttfb_ms=${snapshot.tts_ttfb_ms ?? "n/a"} (${snapshot.ttsProvider ?? "?"}, cache=${snapshot.ttsCache ?? "?"}, warm=${snapshot.ttsEdgeWarm ?? "?"}) | ` +
      `audio_play_ms=${snapshot.audio_play_ms ?? "n/a"} | ` +
      `total_ms=${snapshot.total_end_to_audio_ms ?? "n/a"}`
  );
  return snapshot;
}

export function resetCallLatencyTurn(): void {
  activeTurn = null;
}

export function logServerCallLatency(
  stage: "STT" | "Chat" | "TTS",
  metrics: Record<string, unknown>
): void {
  if (!isCallLatencyDebugEnabled()) return;
  console.log(`[HER CallLatency][${stage}]`, metrics);
}
