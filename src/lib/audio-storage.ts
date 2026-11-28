/**
 * Satya (HER) — Voice Note Audio Storage Helper
 *
 * Uploads base64 / data-URL audio blobs to Supabase Storage ("chat-audio" bucket)
 * and returns a short public HTTPS URL so the `messages.audio_url` column never
 * bloats Postgres rows or localStorage.
 *
 * Gracefully falls back to the original data URL if Supabase isn't configured
 * or upload fails, so voice notes still work offline / in dev.
 */

import { getSupabaseClient } from "./supabase-client";
import { isDataUrl } from "./image-storage";

export const AUDIO_BUCKET = "chat-audio";

const MIME_TO_EXT: Record<string, string> = {
  "audio/webm": "webm",
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/ogg": "ogg",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/mp4": "m4a",
};

/**
 * Decode a `data:audio/...;base64,...` string (including optional `;codecs=...`)
 * into raw bytes, normalized MIME type, and file extension.
 */
export function parseAudioDataUrl(
  dataUrl: string
): { bytes: Uint8Array; mime: string; ext: string } | null {
  const match = dataUrl.match(/^data:(audio\/[a-z0-9.+-]+)(?:;[^;,]+)*;base64,(.+)$/i);
  if (!match) return null;

  const mime = match[1].toLowerCase();
  const ext = MIME_TO_EXT[mime];
  if (!ext) return null;

  const b64 = match[2];
  if (!b64) return null;

  try {
    if (typeof atob === "function") {
      const binary = atob(b64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      return { bytes, mime, ext };
    }
    const buf = Buffer.from(b64, "base64");
    return { bytes: new Uint8Array(buf), mime, ext };
  } catch {
    return null;
  }
}

/**
 * Upload an audio data URL to Supabase Storage and return its public HTTPS URL.
 * Falls back to the original data URL on any failure.
 */
export async function uploadAudioDataUrlToStorage(
  userId: string,
  dataUrl: string
): Promise<string> {
  if (!isDataUrl(dataUrl)) return dataUrl;

  const client = getSupabaseClient();
  if (!client) return dataUrl;

  const decoded = parseAudioDataUrl(dataUrl);
  if (!decoded) return dataUrl;

  const { bytes, mime, ext } = decoded;
  const filename = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}.${ext}`;
  const storagePath = `${userId}/${filename}`;

  try {
    const { error: uploadError } = await client.storage
      .from(AUDIO_BUCKET)
      .upload(storagePath, bytes, {
        contentType: mime,
        upsert: false,
        cacheControl: "31536000",
      });

    if (uploadError) {
      console.warn("[Satya Audio Storage] Upload failed:", uploadError.message);
      return dataUrl;
    }

    const { data } = client.storage.from(AUDIO_BUCKET).getPublicUrl(storagePath);
    return data?.publicUrl || dataUrl;
  } catch (err) {
    console.warn("[Satya Audio Storage] Upload exception:", err);
    return dataUrl;
  }
}
