/**
 * Groq Orpheus v1 English TTS client (`canopylabs/orpheus-v1-english`).
 *
 * Uses Satya's single warm, natural female voice (`autumn`) on Groq LPU
 * hardware (~300-550ms latency) with automatic <= 200-char sentence chunking,
 * parallel synthesis, canonical RIFF/WAVE PCM concatenation, and a short
 * circuit-breaker when terms are pending or rate-limited.
 */

export const GROQ_ORPHEUS_URL = "https://api.groq.com/openai/v1/audio/speech";
export const GROQ_ORPHEUS_MODEL = "canopylabs/orpheus-v1-english";
export const SATYA_ORPHEUS_VOICE = "autumn";

/** Groq Orpheus recommends <= 200 chars per request; leave room for vocal tag. */
const ORPHEUS_MAX_INPUT_CHARS = 198;
const ORPHEUS_CHUNK_TARGET_CHARS = 178;
const ORPHEUS_MAX_CHUNKS = 6;

let orpheusCooldownUntil = 0;

/** Reset circuit breaker (useful in tests). */
export function resetOrpheusCooldown(): void {
  orpheusCooldownUntil = 0;
}

export function isOrpheusInCooldown(): boolean {
  return Date.now() < orpheusCooldownUntil;
}

/**
 * Maps inferred conversational emotion to subtle Orpheus bracketed directions.
 * Keeps neutral/warm/curious/reflective tag-free so `autumn` stays natural.
 */
export function getOrpheusDirectionTag(emotion?: string): string {
  switch (emotion) {
    case "excited":
    case "playful":
    case "happy":
    case "laughing":
      return "[cheerful]";
    case "comfort":
    case "sympathetic":
    case "reassuring":
    case "sad":
      return "[softly]";
    case "whispering":
    case "quiet":
      return "[whisper]";
    default:
      return "";
  }
}

/**
 * Splits clean speech text into natural chunks <= maxChars (sentence -> clause -> word)
 * so every Groq Orpheus request stays safely under the 200-character limit.
 */
export function splitForOrpheus(text: string, maxChars = ORPHEUS_CHUNK_TARGET_CHARS): string[] {
  const trimmed = text.replace(/\s+/g, " ").trim();
  if (!trimmed) return [];
  if (trimmed.length <= maxChars) return [trimmed];

  // 1. Split into sentences first
  const rawSentences = trimmed
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const pieces: string[] = [];
  for (const sentence of rawSentences) {
    if (sentence.length <= maxChars) {
      pieces.push(sentence);
      continue;
    }
    // 2. Split long sentence at clause boundaries (, ; — :)
    const clauses = sentence
      .split(/(?<=[,;:\u2014])\s+/)
      .map((c) => c.trim())
      .filter(Boolean);

    for (const clause of clauses) {
      if (clause.length <= maxChars) {
        pieces.push(clause);
        continue;
      }
      // 3. Hard word-wrap fallback for very long uninterrupted clauses
      const words = clause.split(/\s+/);
      let cur = "";
      for (const word of words) {
        const candidate = cur ? `${cur} ${word}` : word;
        if (candidate.length <= maxChars) {
          cur = candidate;
        } else {
          if (cur) pieces.push(cur);
          cur = word.length > maxChars ? word.slice(0, maxChars) : word;
        }
      }
      if (cur) pieces.push(cur);
    }
  }

  // Merge adjacent short pieces up to maxChars to minimize parallel calls
  const merged: string[] = [];
  for (const piece of pieces) {
    const prev = merged[merged.length - 1];
    if (prev && prev.length + 1 + piece.length <= maxChars) {
      merged[merged.length - 1] = `${prev} ${piece}`;
    } else {
      merged.push(piece);
    }
  }

  return merged.slice(0, ORPHEUS_MAX_CHUNKS);
}

/**
 * Formats a single chunk with an optional Orpheus vocal direction tag,
 * strictly enforcing the <= 198-character cap.
 */
export function formatOrpheusInput(chunk: string, emotion?: string, includeTag = true): string {
  const clean = chunk.trim();
  if (!includeTag) return clean.slice(0, ORPHEUS_MAX_INPUT_CHARS);
  const tag = getOrpheusDirectionTag(emotion);
  if (!tag) return clean.slice(0, ORPHEUS_MAX_INPUT_CHARS);
  const combined = `${tag} ${clean}`;
  if (combined.length <= ORPHEUS_MAX_INPUT_CHARS) return combined;
  return clean.slice(0, ORPHEUS_MAX_INPUT_CHARS);
}

interface ParsedWav {
  audioFormat: number;
  numChannels: number;
  sampleRate: number;
  bitsPerSample: number;
  pcmData: Uint8Array;
}

/**
 * Parses any valid RIFF/WAVE buffer (regardless of header size / LIST / fact chunks)
 * and extracts its PCM audio format + raw `data` payload.
 */
function parseWavBuffer(buf: Uint8Array): ParsedWav | null {
  if (buf.byteLength < 44) return null;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const riff = String.fromCharCode(buf[0], buf[1], buf[2], buf[3]);
  const wave = String.fromCharCode(buf[8], buf[9], buf[10], buf[11]);
  if (riff !== "RIFF" || wave !== "WAVE") return null;

  let audioFormat = 1;
  let numChannels = 1;
  let sampleRate = 24000;
  let bitsPerSample = 16;
  let pcmData: Uint8Array | null = null;

  let offset = 12;
  while (offset + 8 <= buf.byteLength) {
    const id = String.fromCharCode(buf[offset], buf[offset + 1], buf[offset + 2], buf[offset + 3]);
    const size = view.getUint32(offset + 4, true);
    const chunkStart = offset + 8;
    const chunkEnd = Math.min(buf.byteLength, chunkStart + size);

    if (id === "fmt " && chunkEnd - chunkStart >= 16) {
      audioFormat = view.getUint16(chunkStart, true);
      numChannels = view.getUint16(chunkStart + 2, true);
      sampleRate = view.getUint32(chunkStart + 4, true);
      bitsPerSample = view.getUint16(chunkStart + 14, true);
    } else if (id === "data") {
      pcmData = buf.subarray(chunkStart, chunkEnd);
      break;
    }

    // Chunks are word-aligned (padded to even byte boundary)
    offset = chunkStart + size + (size % 2);
  }

  if (!pcmData) return null;
  return { audioFormat, numChannels, sampleRate, bitsPerSample, pcmData };
}

/**
 * Seamlessly stitches one or more PCM WAV buffers into a single canonical WAV file.
 */
export function concatWavBuffers(buffers: Uint8Array[]): Uint8Array | null {
  if (buffers.length === 0) return null;
  if (buffers.length === 1) return buffers[0];

  const parsed: ParsedWav[] = [];
  for (const b of buffers) {
    const p = parseWavBuffer(b);
    if (p && p.pcmData.byteLength > 0) parsed.push(p);
  }
  if (parsed.length === 0) return buffers[0];
  if (parsed.length === 1) return buffers[0];

  const { audioFormat, numChannels, sampleRate, bitsPerSample } = parsed[0];
  const totalPcmBytes = parsed.reduce((acc, p) => acc + p.pcmData.byteLength, 0);
  const blockAlign = (numChannels * bitsPerSample) / 8;
  const byteRate = sampleRate * blockAlign;

  const out = new Uint8Array(44 + totalPcmBytes);
  const view = new DataView(out.buffer);
  const writeStr = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) out[off + i] = s.charCodeAt(i);
  };

  writeStr(0, "RIFF");
  view.setUint32(4, 36 + totalPcmBytes, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, audioFormat, true);
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);
  writeStr(36, "data");
  view.setUint32(40, totalPcmBytes, true);

  let writeOffset = 44;
  for (const p of parsed) {
    out.set(p.pcmData, writeOffset);
    writeOffset += p.pcmData.byteLength;
  }

  return out;
}

function recordOrpheusFailure(status: number | null, errText: string): void {
  if (errText.includes("model_terms_required")) {
    // Org-level terms gate rarely flips mid-call; back off 15 minutes to avoid wasting
    // 100–300ms per minute probing a blocked endpoint.
    orpheusCooldownUntil = Date.now() + 15 * 60_000;
    console.warn(
      "[TTS Groq Orpheus] Model terms not yet accepted (accept at console.groq.com/playground?model=canopylabs%2Forpheus-v1-english) — backing off 15m, using Edge Neural v2"
    );
  } else if (status === 429) {
    orpheusCooldownUntil = Date.now() + 30_000;
    console.warn("[TTS Groq Orpheus] Rate limited (429) — backing off 30s, falling back to Edge Neural v2");
  } else if (status === 401 || status === 403 || status === 404) {
    orpheusCooldownUntil = Date.now() + 5 * 60_000;
    console.warn(`[TTS Groq Orpheus] HTTP ${status} — backing off 5m:`, errText.slice(0, 180));
  } else {
    // Timeout / 5xx / transient error -> back off 45s so subsequent sentences in the same
    // call don't each burn the full timeout before falling back to Edge TTS.
    orpheusCooldownUntil = Date.now() + 45_000;
    console.warn(
      `[TTS Groq Orpheus] ${status ? `HTTP ${status}` : "Upstream timeout/error"} — backing off 45s:`,
      errText.slice(0, 180)
    );
  }
}

function isOrpheusDisabledByEnv(): boolean {
  return process.env.GROQ_TTS_ENABLED?.trim().toLowerCase() === "false";
}

/**
 * Streams a single <= 178-char Groq Orpheus WAV response directly without buffering the whole
 * body on the server first. Returns null for multi-chunk text, cooldown, or upstream errors.
 */
export async function streamGroqOrpheusSingleChunk(
  cleanText: string,
  emotion?: string,
  timeoutMs = 1800
): Promise<Response | null> {
  if (isOrpheusDisabledByEnv()) return null;
  const apiKey = process.env.GROQ_API_KEY?.trim();
  if (!apiKey || apiKey.startsWith("your_")) return null;
  if (isOrpheusInCooldown()) return null;

  const chunks = splitForOrpheus(cleanText);
  if (chunks.length !== 1) return null;

  const model = process.env.GROQ_TTS_MODEL || GROQ_ORPHEUS_MODEL;
  const voice = process.env.GROQ_TTS_VOICE || SATYA_ORPHEUS_VOICE;
  const input = formatOrpheusInput(chunks[0], emotion, true);

  try {
    const res = await fetch(GROQ_ORPHEUS_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model,
        voice,
        input,
        response_format: "wav",
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!res.ok || !res.body) {
      const errText = await res.text().catch(() => "");
      recordOrpheusFailure(res.status, errText);
      return null;
    }

    return res;
  } catch (err) {
    recordOrpheusFailure(null, err instanceof Error ? err.message : String(err));
    return null;
  }
}

/**
 * Synthesizes speech via Groq Orpheus v1 English (`autumn`).
 * Returns null cleanly (and sets a circuit-breaker cooldown) if GROQ_API_KEY
 * is absent, terms are not yet accepted, or Groq is temporarily unavailable.
 */
export async function synthesizeGroqOrpheusTTS(
  cleanText: string,
  emotion?: string,
  timeoutMs = 2200
): Promise<Uint8Array | null> {
  if (isOrpheusDisabledByEnv()) return null;
  const apiKey = process.env.GROQ_API_KEY?.trim();
  if (!apiKey || apiKey.startsWith("your_")) return null;
  if (isOrpheusInCooldown()) return null;

  const chunks = splitForOrpheus(cleanText);
  if (chunks.length === 0) return null;

  const model = process.env.GROQ_TTS_MODEL || GROQ_ORPHEUS_MODEL;
  const voice = process.env.GROQ_TTS_VOICE || SATYA_ORPHEUS_VOICE;

  const synthesizeChunk = async (chunk: string, idx: number): Promise<Uint8Array | null> => {
    const input = formatOrpheusInput(chunk, emotion, idx === 0);
    const res = await fetch(GROQ_ORPHEUS_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model,
        voice,
        input,
        response_format: "wav",
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      recordOrpheusFailure(res.status, errText);
      return null;
    }

    const ab = await res.arrayBuffer();
    return ab.byteLength > 44 ? new Uint8Array(ab) : null;
  };

  try {
    // Run first chunk immediately; if multi-chunk, run all chunks concurrently for ~500ms total
    const results = await Promise.all(chunks.map((c, idx) => synthesizeChunk(c, idx)));
    if (results.some((r) => !r)) return null;
    return concatWavBuffers(results as Uint8Array[]);
  } catch (err) {
    recordOrpheusFailure(null, err instanceof Error ? err.message : String(err));
    return null;
  }
}
