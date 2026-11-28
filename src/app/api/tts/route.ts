import { NextRequest, NextResponse } from "next/server";
import { spawn } from "node:child_process";
import {
  SATYA_VOICE,
  processSpeechText,
  inferConversationalProsody,
} from "@/lib/voice-styles";
import { streamEdgeTTSDirect } from "@/lib/edge-tts-direct";
import {
  synthesizeGroqOrpheusTTS,
  SATYA_ORPHEUS_VOICE,
} from "@/lib/groq-orpheus-tts";
import { validateApiRequest, checkBodySize } from "@/lib/api-auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface CachedAudio {
  buffer: Uint8Array;
  contentType: string;
  engine: string;
  emotion: string;
  timestamp: number;
}

/**
 * In-memory LRU cache for synthesized audio buffers.
 */
const audioCache = new Map<string, CachedAudio>();
const MAX_CACHE_ENTRIES = 250;

function getCacheKey(
  voice: string,
  mode: string,
  rate: string,
  pitch: string,
  volume: string,
  text: string
): string {
  return `${voice}|${mode}|${rate}|${pitch}|${volume}|${text}`;
}

function getFromCache(key: string): CachedAudio | null {
  const entry = audioCache.get(key);
  if (!entry) return null;
  audioCache.delete(key);
  audioCache.set(key, entry);
  return entry;
}

function addToCache(key: string, entry: Omit<CachedAudio, "timestamp">): void {
  if (audioCache.size >= MAX_CACHE_ENTRIES) {
    const firstKey = audioCache.keys().next().value;
    if (firstKey) audioCache.delete(firstKey);
  }
  audioCache.set(key, { ...entry, timestamp: Date.now() });
}

/**
 * Strips markdown, URLs, code blocks, emojis, and roleplay action tags (*laughs*, [whispering])
 * so synthesized speech sounds completely natural without spelling out action directions.
 */
export function cleanTextForSpeech(input: string): string {
  if (!input) return "";

  return input
    // Remove code blocks
    .replace(/```[\s\S]*?```/g, " ")
    // Remove inline code
    .replace(/`([^`]+)`/g, "$1")
    // Remove markdown links [text](url) -> text
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    // Remove raw URLs
    .replace(/https?:\/\/\S+/g, "")
    // Convert bold to plain text first so bold names (**Satya**) are preserved
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    // Convert human laughter and sighing cues to natural conversational spoken sounds
    .replace(/(?:\*|\[|\()\s*(?:laughs|chuckles|giggles|laughter|laughing)\s*(?:\*|\]|\))/gi, " haha ")
    .replace(/(?:\*|\[|\()\s*(?:sighs|sighing|sigh)\s*(?:\*|\]|\))/gi, " ahh... ")
    .replace(/(?:\*|\[|\()\s*(?:clears throat|throat clearing)\s*(?:\*|\]|\))/gi, " ahem... ")
    .replace(/(?:\*|\[|\()\s*(?:yawns|yawning)\s*(?:\*|\]|\))/gi, " ")
    // Strip common roleplay action verbs in asterisks e.g. *smiles*, *pauses*, *looks away*, *softly giggles*
    .replace(/\*\s*(?:smiles?|grins?|pauses?|blushes?|looks?|leans?|winks?|chuckles?|gasps?|sighs?|whispers?|nods?|gently|softly)[^*]*\*/gi, " ")
    // Strip bracketed style tags ([whispering], [calm], [warmly])
    .replace(/\[[^\]]+\]/g, " ")
    // Strip parenthetical stage directions like (softly), (whispering), (gently)
    .replace(/\((?:whispering|softly|gently|warmly|smiling|pause|laughing|calm|quietly|excited)\)/gi, " ")
    // Convert remaining single asterisks (italics) to plain words
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/_([^_]+)_/g, "$1")
    // Remove markdown headers, list bullets, quotes at start of line
    .replace(/^[#>\s*-]+/gm, " ")
    // Remove emojis
    .replace(
      /[\u{1F600}-\u{1F64F}\u{1F300}-\u{1F5FF}\u{1F680}-\u{1F6FF}\u{1F1E0}-\u{1F1FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\u{1F900}-\u{1F9FF}\u{1FA70}-\u{1FAFF}]/gu,
      ""
    )
    // Normalize punctuation ellipsis
    .replace(/\.{3,}/g, "...")
    // Collapse excess whitespace
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Satya's single consistent signature female voice across every surface.
 * Legacy voice IDs map cleanly to SATYA_VOICE so Satya never changes voice mid-conversation.
 */
export const DEFAULT_VOICE = SATYA_VOICE;
export const FALLBACK_VOICE = SATYA_VOICE;
export const ALLOWED_VOICES: Record<string, string> = {
  satya: SATYA_VOICE,
  ava: SATYA_VOICE,
  [SATYA_VOICE]: SATYA_VOICE,
};

// High concurrency so parallel sentence prefetch during calls never queues
let activeTTSProcesses = 0;
const MAX_CONCURRENT_TTS = 6;
const ttsWaitQueue: (() => void)[] = [];

function acquireTTSSlot(): Promise<void> {
  if (activeTTSProcesses < MAX_CONCURRENT_TTS) {
    activeTTSProcesses++;
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    ttsWaitQueue.push(resolve);
  });
}

function releaseTTSSlot(): void {
  activeTTSProcesses--;
  const next = ttsWaitQueue.shift();
  if (next) {
    activeTTSProcesses++;
    next();
  }
}

/**
 * Local dev fallback only: Python edge_tts subprocess.
 */
async function runPythonEdgeTTS(
  text: string,
  voice: string,
  rate: string = "+0%",
  pitch: string = "+0Hz",
  volume: string = "+0%"
): Promise<Uint8Array | null> {
  if (process.env.VERCEL === "1") return null;
  await acquireTTSSlot();
  try {
    return await new Promise<Uint8Array | null>((resolve) => {
      const args = [
        "-m", "edge_tts",
        "-v", voice,
        "--rate", rate,
        "--pitch", pitch,
        "--volume", volume,
        "-t", text,
        "--no-progress",
      ];
      const proc = spawn("python", args, { stdio: ["ignore", "pipe", "pipe"] });
      const chunks: Buffer[] = [];

      const timer = setTimeout(() => {
        try {
          proc.kill();
        } catch {}
        resolve(null);
      }, 12000);

      proc.stdout.on("data", (chunk: Buffer) => {
        chunks.push(chunk);
      });

      proc.on("error", () => {
        clearTimeout(timer);
        resolve(null);
      });

      proc.on("close", (code) => {
        clearTimeout(timer);
        if (code !== 0) {
          resolve(null);
          return;
        }
        const total = Buffer.concat(chunks);
        resolve(total.length > 0 ? new Uint8Array(total) : null);
      });
    });
  } finally {
    releaseTTSSlot();
  }
}

interface TTSRequestParams {
  rawText: unknown;
  mode?: string;
  baseRate?: string;
  basePitch?: string;
}

/**
 * Shared progressive streaming TTS handler for both POST /api/tts and GET /api/tts.
 * Streams MP3 frames directly to the browser the instant Microsoft Edge sends them
 * (~500–800ms TTFB regardless of message length), then caches the full buffer for instant replays.
 */
async function handleTTSRequest(
  req: NextRequest,
  params: TTSRequestParams
): Promise<Response> {
  const auth = await validateApiRequest(req);
  if (auth.error) return auth.error;

  const { rawText, mode = "", baseRate = "+0%", basePitch = "+0Hz" } = params;

  if (!rawText || typeof rawText !== "string" || !rawText.trim()) {
    return NextResponse.json(
      { error: "Text is required for speech synthesis" },
      { status: 400 }
    );
  }

  // 1. Process any explicit style tags and paralinguistics
  const processed = processSpeechText(rawText, baseRate, basePitch);
  const clean = cleanTextForSpeech(processed.cleanText);
  if (!clean) {
    return NextResponse.json(
      { error: "Text contained only symbols/formatting" },
      { status: 400 }
    );
  }

  // 2. Infer conversational emotion & subtle human prosody
  const inferred = inferConversationalProsody(clean, mode || undefined);
  const hasExplicitCallerProsody = baseRate !== "+0%" || basePitch !== "+0Hz";
  const useInferred = !processed.detectedStyle && !hasExplicitCallerProsody;

  const rate = useInferred ? inferred.rate : processed.rate;
  const pitch = useInferred ? inferred.pitch : processed.pitch;
  const volume = useInferred ? inferred.volume : processed.volume;
  const emotion = processed.detectedStyle || inferred.emotion;

  const textToSynthesize = clean.slice(0, 1200);
  const voice = DEFAULT_VOICE;
  const cacheKey = getCacheKey(voice, mode || "default", rate, pitch, volume, textToSynthesize);

  // 3. Check memory cache (instant HIT)
  const cached = getFromCache(cacheKey);
  if (cached) {
    return new Response(cached.buffer as unknown as BodyInit, {
      status: 200,
      headers: {
        "Content-Type": cached.contentType,
        "Content-Length": String(cached.buffer.byteLength),
        "Cache-Control": "public, max-age=86400, stale-while-revalidate=604800",
        "X-Audio-Cache": "HIT",
        "X-TTS-Engine": cached.engine,
        "X-TTS-Voice": cached.engine === "groq-orpheus" ? SATYA_ORPHEUS_VOICE : voice,
        "X-TTS-Emotion": cached.emotion,
      },
    });
  }

  // 4. Primary ultra-fast engine: Groq Orpheus v1 English (`autumn`, ~350-550ms)
  // Automatically falls back cleanly (with 60s circuit-breaker) if terms are not yet accepted.
  const orpheusAudio = await synthesizeGroqOrpheusTTS(textToSynthesize, emotion);
  if (orpheusAudio && orpheusAudio.byteLength > 0) {
    addToCache(cacheKey, {
      buffer: orpheusAudio,
      contentType: "audio/wav",
      engine: "groq-orpheus",
      emotion,
    });
    return new Response(orpheusAudio as unknown as BodyInit, {
      status: 200,
      headers: {
        "Content-Type": "audio/wav",
        "Content-Length": String(orpheusAudio.byteLength),
        "Cache-Control": "public, max-age=86400, stale-while-revalidate=604800",
        "X-Audio-Cache": "MISS",
        "X-TTS-Engine": "groq-orpheus",
        "X-TTS-Voice": SATYA_ORPHEUS_VOICE,
        "X-TTS-Emotion": emotion,
      },
    });
  }

  // 5. Fallback progressive Edge Neural v2 stream & pull the FIRST chunk before returning HTTP 200
  await acquireTTSSlot();
  let slotReleased = false;
  const releaseOnce = () => {
    if (!slotReleased) {
      slotReleased = true;
      releaseTTSSlot();
    }
  };

  try {
    let iterator = streamEdgeTTSDirect(textToSynthesize, voice, rate, pitch, volume, 18000)[
      Symbol.asyncIterator
    ]();
    let first = await iterator.next();

    // Retry once immediately on transient handshake drop before first byte
    if (first.done || !first.value || first.value.byteLength === 0) {
      await iterator.return?.(undefined).catch(() => {});
      iterator = streamEdgeTTSDirect(textToSynthesize, voice, rate, pitch, volume, 18000)[
        Symbol.asyncIterator
      ]();
      first = await iterator.next();
    }

    if (!first.done && first.value && first.value.byteLength > 0) {
      const firstChunk = first.value;
      const collected: Uint8Array[] = [firstChunk];

      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          try {
            controller.enqueue(firstChunk);
            while (true) {
              const { done, value } = await iterator.next();
              if (done) break;
              if (value && value.byteLength > 0) {
                collected.push(value);
                controller.enqueue(value);
              }
            }
            // Populate cache with the complete MP3 once stream finishes cleanly
            const totalLen = collected.reduce((acc, c) => acc + c.byteLength, 0);
            if (totalLen > 0) {
              const merged = new Uint8Array(totalLen);
              let offset = 0;
              for (const c of collected) {
                merged.set(c, offset);
                offset += c.byteLength;
              }
              addToCache(cacheKey, {
                buffer: merged,
                contentType: "audio/mpeg",
                engine: "edge-neural-v2-stream",
                emotion,
              });
            }
            controller.close();
          } catch (streamErr) {
            console.warn("[TTS Stream] Upstream error:", streamErr);
            controller.close();
          } finally {
            releaseOnce();
          }
        },
        async cancel() {
          await iterator.return?.(undefined).catch(() => {});
          releaseOnce();
        },
      });

      return new Response(stream, {
        status: 200,
        headers: {
          "Content-Type": "audio/mpeg",
          "Cache-Control": "no-store",
          "X-Audio-Cache": "MISS",
          "X-TTS-Engine": "edge-neural-v2-stream",
          "X-TTS-Voice": voice,
          "X-TTS-Emotion": emotion,
        },
      });
    }
  } catch (err) {
    console.warn("[TTS EdgeDirect] Stream init error:", err);
  }
  releaseOnce();

  // 5. Local dev fallback only (Python edge_tts)
  const pyAudio = await runPythonEdgeTTS(textToSynthesize, voice, rate, pitch, volume);
  if (pyAudio && pyAudio.byteLength > 0) {
    addToCache(cacheKey, {
      buffer: pyAudio,
      contentType: "audio/mpeg",
      engine: "edge-python",
      emotion,
    });
    return new Response(pyAudio as unknown as BodyInit, {
      status: 200,
      headers: {
        "Content-Type": "audio/mpeg",
        "Content-Length": String(pyAudio.byteLength),
        "Cache-Control": "public, max-age=86400, stale-while-revalidate=604800",
        "X-Audio-Cache": "MISS",
        "X-TTS-Engine": "edge-python",
        "X-TTS-Voice": voice,
        "X-TTS-Emotion": emotion,
      },
    });
  }

  return NextResponse.json(
    { error: "Failed to synthesize speech" },
    { status: 502 }
  );
}

/**
 * POST /api/tts
 * Body: { text: string, voice?: string, rate?: string, pitch?: string, mode?: string }
 */
export async function POST(req: NextRequest) {
  try {
    const sizeError = checkBodySize(req);
    if (sizeError) return sizeError;

    const body = await req.json().catch(() => ({}));
    return await handleTTSRequest(req, {
      rawText: body.text,
      mode: typeof body.mode === "string" ? body.mode : "",
      baseRate: typeof body.rate === "string" ? body.rate : "+0%",
      basePitch: typeof body.pitch === "string" ? body.pitch : "+0Hz",
    });
  } catch (err) {
    console.error("[TTS Route Error]:", err);
    return NextResponse.json(
      { error: "Internal error in speech synthesis" },
      { status: 500 }
    );
  }
}

/**
 * GET /api/tts?text=...&mode=...
 * Enables native progressive HTMLAudioElement streaming on Safari/iOS.
 */
export async function GET(req: NextRequest) {
  try {
    const { searchParams } = req.nextUrl;
    return await handleTTSRequest(req, {
      rawText: searchParams.get("text") || "",
      mode: searchParams.get("mode") || "",
      baseRate: searchParams.get("rate") || "+0%",
      basePitch: searchParams.get("pitch") || "+0Hz",
    });
  } catch (err) {
    console.error("[TTS GET Route Error]:", err);
    return NextResponse.json(
      { error: "Internal error in speech synthesis" },
      { status: 500 }
    );
  }
}
