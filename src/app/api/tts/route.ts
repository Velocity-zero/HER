import { NextRequest, NextResponse } from "next/server";
import { spawn } from "node:child_process";
import {
  processSpeechText,
  inferConversationalProsody,
  formatForExpressiveTTS,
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
 * Cache for synthesized audio buffers to avoid duplicate requests for identical sentences.
 */
const audioCache = new Map<string, CachedAudio>();
const MAX_CACHE_ENTRIES = 200;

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

/** Supported Edge Neural voices */
export const ALLOWED_VOICES: Record<string, string> = {
  ava: "en-US-AvaMultilingualNeural",
  jenny: "en-US-JennyNeural",
  emma: "en-US-EmmaMultilingualNeural",
  aria: "en-US-AriaNeural",
  sonia: "en-GB-SoniaNeural",
  brian: "en-US-BrianMultilingualNeural",
  andrew: "en-US-AndrewMultilingualNeural",
  "en-US-AvaMultilingualNeural": "en-US-AvaMultilingualNeural",
  "en-US-JennyNeural": "en-US-JennyNeural",
  "en-US-EmmaMultilingualNeural": "en-US-EmmaMultilingualNeural",
  "en-US-EmmaNeural": "en-US-EmmaMultilingualNeural",
  "en-US-AriaNeural": "en-US-AriaNeural",
  "en-GB-SoniaNeural": "en-GB-SoniaNeural",
  "en-US-BrianMultilingualNeural": "en-US-BrianMultilingualNeural",
  "en-US-AndrewMultilingualNeural": "en-US-AndrewMultilingualNeural",
};

/** Maps Edge Neural voice IDs to expressive Gemini 3.8 TTS voices */
const GEMINI_VOICE_MAP: Record<string, string> = {
  "en-US-AvaMultilingualNeural": "Aoede",
  "en-US-JennyNeural": "Zephyr",
  "en-US-EmmaMultilingualNeural": "Leda",
  "en-US-AriaNeural": "Kore",
  "en-GB-SoniaNeural": "Vindemiatrix",
  "en-US-BrianMultilingualNeural": "Puck",
  "en-US-AndrewMultilingualNeural": "Orus",
};

export const DEFAULT_VOICE = "en-US-AvaMultilingualNeural";
export const FALLBACK_VOICE = "en-US-JennyNeural";

// Concurrency queue to prevent saturating upstream TTS sockets
let activeTTSProcesses = 0;
const MAX_CONCURRENT_TTS = 3;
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
 * Tier 1: Gemini 3.8 Flash-Lite TTS via Interactions API (`v1beta`).
 * Uses structured `speech_metadata` acting directions + natural vocal cues
 * (`<laugh>`, `<sigh>`, `<short pause>`) for human-like emotional warmth.
 */
async function synthesizeGeminiTTS(
  cleanText: string,
  edgeVoice: string,
  actingStyle: string
): Promise<{ buffer: Uint8Array; contentType: string } | null> {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey.startsWith("your_")) return null;

  const model = process.env.GEMINI_TTS_MODEL || "gemini-3.8-flash-lite-tts";
  const geminiVoice = GEMINI_VOICE_MAP[edgeVoice] || "Aoede";
  const expressiveText = formatForExpressiveTTS(cleanText);

  try {
    const res = await fetch("https://generativelanguage.googleapis.com/v1beta/interactions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey,
        "Api-Revision": "2026-05-20",
      },
      body: JSON.stringify({
        model,
        store: false,
        input: [
          {
            type: "user_input",
            content: [
              {
                type: "text",
                text: expressiveText,
                annotations: [
                  {
                    type: "speech_metadata",
                    style: actingStyle,
                  },
                ],
              },
            ],
          },
        ],
        response_format: { type: "audio" },
        generation_config: {
          speech_config: [{ voice: geminiVoice }],
        },
      }),
      signal: AbortSignal.timeout(8500),
    });

    if (!res.ok) {
      const errSnippet = await res.text().catch(() => "");
      console.warn(`[TTS Gemini] HTTP ${res.status}:`, errSnippet.slice(0, 200));
      return null;
    }

    const data = (await res.json()) as {
      steps?: Array<{
        type?: string;
        content?: Array<{ type?: string; data?: string; mime_type?: string }>;
      }>;
    };

    const audioBlocks: Array<{ data: string; mime_type?: string }> = [];
    for (const step of data.steps ?? []) {
      if (step.type !== "model_output") continue;
      for (const part of step.content ?? []) {
        if (part.type === "audio" && typeof part.data === "string" && part.data.length > 0) {
          audioBlocks.push({ data: part.data, mime_type: part.mime_type });
        }
      }
    }

    const lastAudio = audioBlocks[audioBlocks.length - 1];
    if (!lastAudio) return null;

    const raw = Buffer.from(lastAudio.data, "base64");
    if (raw.byteLength === 0) return null;

    const mime = (lastAudio.mime_type || "audio/wav").split(";")[0].trim() || "audio/wav";
    return { buffer: new Uint8Array(raw), contentType: mime };
  } catch (err) {
    console.warn("[TTS Gemini] Falling back to Edge Neural v2:", err instanceof Error ? err.message : err);
    return null;
  }
}

/**
 * Tier 2: Direct Node.js Microsoft Edge Neural TTS v2 (works reliably on Vercel serverless).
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
    return await synthesizeEdgeTTSDirect(text, voice, rate, pitch, volume, 10000);
  } catch (err) {
    console.warn("[TTS EdgeDirect] Synthesis error:", err);
    return null;
  } finally {
    releaseTTSSlot();
  }
}

/**
 * Tier 3 (local dev only): Python edge_tts fallback.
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
      let errOutput = "";

      const timer = setTimeout(() => {
        try {
          proc.kill();
        } catch {}
        resolve(null);
      }, 15000);

      proc.stdout.on("data", (chunk: Buffer) => {
        chunks.push(chunk);
      });

      proc.stderr.on("data", (chunk: Buffer) => {
        errOutput += chunk.toString();
      });

      proc.on("error", () => {
        clearTimeout(timer);
        resolve(null);
      });

      proc.on("close", (code) => {
        clearTimeout(timer);
        if (code !== 0) {
          if (errOutput) console.warn("[TTS Python] Exited with code", code, errOutput.slice(0, 160));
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
 * Returns expressive audio/wav (Gemini 3.8 TTS) or audio/mpeg (Edge Neural v2) binary stream.
 */
export async function POST(req: NextRequest) {
  try {
    const auth = await validateApiRequest(req);
    if (auth.error) return auth.error;

    const sizeError = checkBodySize(req);
    if (sizeError) return sizeError;

    const body = await req.json().catch(() => ({}));
    const rawText = body.text;
    const requestedVoice = body.voice || DEFAULT_VOICE;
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

    // 2. Infer conversational emotion & natural prosody so clean prose is never monotone
    const inferred = inferConversationalProsody(clean, mode || undefined);
    const hasExplicitCallerProsody = baseRate !== "+0%" || basePitch !== "+0Hz";
    const useInferred = !processed.detectedStyle && !hasExplicitCallerProsody;

    const rate = useInferred ? inferred.rate : processed.rate;
    const pitch = useInferred ? inferred.pitch : processed.pitch;
    const volume = useInferred ? inferred.volume : processed.volume;
    const emotion = processed.detectedStyle || inferred.emotion;
    const actingStyle = processed.detectedStyle
      ? `Speak in a natural, human ${processed.detectedStyle} tone with genuine conversational warmth.`
      : inferred.actingStyle;

    // Limit chunk length to prevent abuse (sentences shouldn't exceed 1200 chars)
    const textToSynthesize = clean.slice(0, 1200);
    const voice = ALLOWED_VOICES[requestedVoice] || DEFAULT_VOICE;
    const cacheKey = getCacheKey(voice, mode || "default", rate, pitch, volume, textToSynthesize);

    // 3. Check memory cache
    const cached = getFromCache(cacheKey);
    if (cached) {
      return new Response(cached.buffer as unknown as BodyInit, {
        status: 200,
        headers: {
          "Content-Type": cached.contentType,
          "Cache-Control": "public, max-age=86400, stale-while-revalidate=604800",
          "X-Audio-Cache": "HIT",
          "X-TTS-Engine": cached.engine,
          "X-TTS-Emotion": cached.emotion,
        },
      });
    }

    // 4. Tier 1: Gemini 3.8 Flash-Lite Expressive TTS (when GEMINI_API_KEY is configured)
    const geminiAudio = await synthesizeGeminiTTS(textToSynthesize, voice, actingStyle);
    if (geminiAudio && geminiAudio.buffer.byteLength > 0) {
      addToCache(cacheKey, {
        buffer: geminiAudio.buffer,
        contentType: geminiAudio.contentType,
        engine: "gemini-3.8-tts",
        emotion,
      });
      return new Response(geminiAudio.buffer as unknown as BodyInit, {
        status: 200,
        headers: {
          "Content-Type": geminiAudio.contentType,
          "Cache-Control": "public, max-age=86400, stale-while-revalidate=604800",
          "X-Audio-Cache": "MISS",
          "X-TTS-Engine": "gemini-3.8-tts",
          "X-TTS-Emotion": emotion,
        },
      });
    }

    // 5. Tier 2: Direct Node.js Microsoft Edge Neural TTS v2 (with prosody + fallback voice)
    let edgeBuffer = await runDirectEdgeTTS(textToSynthesize, voice, rate, pitch, volume);
    let engineUsed = "edge-neural-v2";

    if (!edgeBuffer && voice !== FALLBACK_VOICE) {
      console.warn(`[TTS] Primary voice (${voice}) failed, trying fallback (${FALLBACK_VOICE})`);
      edgeBuffer = await runDirectEdgeTTS(textToSynthesize, FALLBACK_VOICE, rate, pitch, volume);
    }

    // 6. Tier 3: Local Python edge_tts fallback (dev only)
    if (!edgeBuffer) {
      edgeBuffer = await runPythonEdgeTTS(textToSynthesize, voice, rate, pitch, volume);
      if (edgeBuffer) engineUsed = "edge-python";
    }

    if (!edgeBuffer || edgeBuffer.byteLength === 0) {
      return NextResponse.json(
        { error: "Failed to synthesize speech" },
        { status: 502 }
      );
    }

    addToCache(cacheKey, {
      buffer: edgeBuffer,
      contentType: "audio/mpeg",
      engine: engineUsed,
      emotion,
    });

    return new Response(edgeBuffer as unknown as BodyInit, {
      status: 200,
      headers: {
        "Content-Type": "audio/mpeg",
        "Cache-Control": "public, max-age=86400, stale-while-revalidate=604800",
        "X-Audio-Cache": "MISS",
        "X-TTS-Engine": engineUsed,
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
