import { NextRequest, NextResponse } from "next/server";
import { spawn } from "node:child_process";
import {
  SATYA_VOICE,
  processSpeechText,
  inferConversationalProsody,
} from "@/lib/voice-styles";
import { synthesizeEdgeTTSDirect } from "@/lib/edge-tts-direct";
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
 * Primary fast engine: Direct Node.js Microsoft Edge Neural HD v2 (Ava Multilingual Neural).
 * Consistent single female voice, ~250–750ms synthesis, unlimited free usage (no daily cap),
 * and fully Vercel serverless compatible.
 */
async function runDirectEdgeTTS(
  text: string,
  voice: string,
  rate: string,
  pitch: string,
  volume: string
): Promise<Uint8Array | null> {
  await acquireTTSSlot();
  try {
    return await synthesizeEdgeTTSDirect(text, voice, rate, pitch, volume, 8000);
  } catch (err) {
    console.warn("[TTS EdgeDirect] Synthesis error:", err);
    return null;
  } finally {
    releaseTTSSlot();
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

/**
 * POST /api/tts
 * Body: { text: string, voice?: string, rate?: string, pitch?: string, mode?: string }
 * Returns audio/mpeg binary stream using Satya's single consistent warm female voice.
 */
export async function POST(req: NextRequest) {
  try {
    const auth = await validateApiRequest(req);
    if (auth.error) return auth.error;

    const sizeError = checkBodySize(req);
    if (sizeError) return sizeError;

    const body = await req.json().catch(() => ({}));
    const rawText = body.text;
    const mode = typeof body.mode === "string" ? body.mode : "";
    const baseRate = body.rate || "+0%";
    const basePitch = body.pitch || "+0Hz";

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

    // Limit chunk length to prevent abuse
    const textToSynthesize = clean.slice(0, 1200);
    // Always enforce Satya's single consistent warm female voice
    const voice = DEFAULT_VOICE;
    const cacheKey = getCacheKey(voice, mode || "default", rate, pitch, volume, textToSynthesize);

    // 3. Check memory cache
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
          "X-TTS-Voice": voice,
          "X-TTS-Emotion": cached.emotion,
        },
      });
    }

    // 4. Direct Edge Neural HD v2 (zero daily cap, single voice, fast fresh WS)
    let audioBuffer = await runDirectEdgeTTS(textToSynthesize, voice, rate, pitch, volume);
    let engineUsed = "edge-neural-v2";

    // Retry once immediately on transient network glitch with same voice
    if (!audioBuffer) {
      audioBuffer = await runDirectEdgeTTS(textToSynthesize, voice, rate, pitch, volume);
    }

    // Local dev fallback only
    if (!audioBuffer) {
      audioBuffer = await runPythonEdgeTTS(textToSynthesize, voice, rate, pitch, volume);
      if (audioBuffer) engineUsed = "edge-python";
    }

    if (!audioBuffer || audioBuffer.byteLength === 0) {
      return NextResponse.json(
        { error: "Failed to synthesize speech" },
        { status: 502 }
      );
    }

    addToCache(cacheKey, {
      buffer: audioBuffer,
      contentType: "audio/mpeg",
      engine: engineUsed,
      emotion,
    });

    return new Response(audioBuffer as unknown as BodyInit, {
      status: 200,
      headers: {
        "Content-Type": "audio/mpeg",
        "Content-Length": String(audioBuffer.byteLength),
        "Cache-Control": "public, max-age=86400, stale-while-revalidate=604800",
        "X-Audio-Cache": "MISS",
        "X-TTS-Engine": engineUsed,
        "X-TTS-Voice": voice,
        "X-TTS-Emotion": emotion,
      },
    });
  } catch (err) {
    console.error("[TTS Route Error]:", err);
    return NextResponse.json(
      { error: "Internal error in speech synthesis" },
      { status: 500 }
    );
  }
}
