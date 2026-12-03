import { NextRequest, NextResponse } from "next/server";
import { spawn } from "node:child_process";
import path from "node:path";
import fs from "node:fs/promises";
import os from "node:os";
import { validateApiRequest, checkBodySize } from "@/lib/api-auth";
import { logServerCallLatency } from "@/lib/call-latency-profiler";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Detects audio MIME type & file extension from header + magic bytes so
 * Android (webm/ogg), Desktop (wav/webm), and iOS Safari (mp4/m4a/aac)
 * all transcribe accurately via Groq Whisper.
 */
function detectAudioFormat(
  audioBuffer: Buffer,
  rawContentType: string
): { mimeType: string; fileName: string; ext: string } {
  const ct = rawContentType.toLowerCase();

  // Magic-byte checks first (most reliable)
  if (audioBuffer.length >= 4 && audioBuffer.subarray(0, 4).toString("ascii") === "RIFF") {
    return { mimeType: "audio/wav", fileName: "audio.wav", ext: "wav" };
  }
  if (audioBuffer.length >= 8 && audioBuffer.subarray(4, 8).toString("ascii") === "ftyp") {
    return { mimeType: "audio/mp4", fileName: "audio.m4a", ext: "m4a" };
  }
  if (audioBuffer.length >= 4 && audioBuffer.subarray(0, 4).toString("ascii") === "OggS") {
    return { mimeType: "audio/ogg", fileName: "audio.ogg", ext: "ogg" };
  }

  // Fallback to Content-Type header
  if (ct.includes("wav")) return { mimeType: "audio/wav", fileName: "audio.wav", ext: "wav" };
  if (ct.includes("mp4") || ct.includes("m4a") || ct.includes("aac")) {
    return { mimeType: "audio/mp4", fileName: "audio.m4a", ext: "m4a" };
  }
  if (ct.includes("ogg")) return { mimeType: "audio/ogg", fileName: "audio.ogg", ext: "ogg" };
  if (ct.includes("mpeg") || ct.includes("mp3")) {
    return { mimeType: "audio/mpeg", fileName: "audio.mp3", ext: "mp3" };
  }
  return { mimeType: "audio/webm", fileName: "audio.webm", ext: "webm" };
}

/**
 * POST /api/stt
 * Accepts WAV / WebM / MP4 (iOS) / OGG audio buffer and returns transcribed text.
 * 
 * 1. Primary engine: Groq Whisper API (whisper-large-v3-turbo)
 *    - ~100-200ms latency, zero browser chimes, highly accurate conversational transcription
 * 2. Fallback engine: File-backed speech_recognition
 *    - File-isolated, zero anonymous pipe deadlocks, hard 5s timeout
 */
export async function POST(req: NextRequest) {
  const reqStart = performance.now();
  try {
    const auth = await validateApiRequest(req);
    if (auth.error) return auth.error;

    const sizeError = checkBodySize(req);
    if (sizeError) return sizeError;

    let audioBuffer: Buffer;
    const contentType = req.headers.get("content-type") || "";

    if (contentType.includes("multipart/form-data")) {
      const formData = await req.formData();
      const file = formData.get("audio") as Blob | null;
      if (!file) {
        return NextResponse.json({ error: "No audio file provided" }, { status: 400 });
      }
      const arrayBuffer = await file.arrayBuffer();
      audioBuffer = Buffer.from(arrayBuffer);
    } else {
      const arrayBuffer = await req.arrayBuffer();
      audioBuffer = Buffer.from(arrayBuffer);
    }

    if (!audioBuffer || audioBuffer.length === 0) {
      return NextResponse.json({ transcript: "" });
    }

    // Minimum size for valid audio header/payload
    if (audioBuffer.length < 44) {
      return NextResponse.json({ transcript: "" });
    }

    // 0ms PCM silence short-circuit for 16-bit WAV buffers: prevents Whisper from
    // hallucinating "Thank you." or foreign subtitles on dead-silent mic buffers.
    const isWavHeader = audioBuffer.subarray(0, 4).toString("ascii") === "RIFF";
    if (isWavHeader && audioBuffer.length > 44) {
      let maxAbs = 0;
      const pcmStart = 44;
      for (let i = pcmStart; i + 1 < audioBuffer.length; i += 2) {
        const sample = Math.abs(audioBuffer.readInt16LE(i));
        if (sample > maxAbs) {
          maxAbs = sample;
          if (maxAbs >= 80) break; // Non-silent speech present (~0.0024 amplitude)
        }
      }
      if (maxAbs < 80) {
        return NextResponse.json({ transcript: "", provider: "silence-filter" });
      }
    }

    const groqApiKey = process.env.GROQ_API_KEY?.trim();

    const audioFormat = detectAudioFormat(audioBuffer, contentType);

    // ── Engine 1: Groq Whisper Cloud Engine (Ultra-fast, ~150ms) ──
    if (groqApiKey) {
      try {
        const { mimeType, fileName } = audioFormat;

        const groqFormData = new FormData();
        const audioBlob = new Blob([new Uint8Array(audioBuffer)], { type: mimeType });
        groqFormData.append("file", audioBlob, fileName);
        groqFormData.append("model", "whisper-large-v3-turbo");
        groqFormData.append("response_format", "verbose_json");
        groqFormData.append("temperature", "0.0");

        // Optional ISO-639-1 language hint skips Whisper language-ID pass on short voice turns
        const langHint = (
          req.headers.get("x-stt-language") ||
          req.nextUrl.searchParams.get("lang") ||
          ""
        ).trim().toLowerCase();
        if (/^[a-z]{2}$/.test(langHint)) {
          groqFormData.append("language", langHint);
        }

        const groqRes = await fetch("https://api.groq.com/openai/v1/audio/transcriptions", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${groqApiKey}`,
          },
          body: groqFormData,
        });

        if (groqRes.ok) {
          const data = (await groqRes.json()) as {
            text?: string;
            segments?: Array<{ text?: string; no_speech_prob?: number; avg_logprob?: number }>;
          };

          // Filter out Whisper silence/noise hallucinations (high no_speech_prob or very low logprob)
          let text = "";
          if (Array.isArray(data.segments) && data.segments.length > 0) {
            const validSegments = data.segments.filter(
              (seg) =>
                (typeof seg.no_speech_prob !== "number" || seg.no_speech_prob < 0.6) &&
                (typeof seg.avg_logprob !== "number" || seg.avg_logprob > -1.1)
            );
            text = validSegments.map((s) => (s.text || "").trim()).filter(Boolean).join(" ").trim();
          } else {
            text = (data.text || "").trim();
          }

          logServerCallLatency("STT", {
            provider: "groq",
            stt_ms: Math.round(performance.now() - reqStart),
            authMethod: auth.authMethod ?? "guest",
            audioBytes: audioBuffer.length,
            chars: text.length,
          });
          return NextResponse.json({ transcript: text, provider: "groq" });
        } else {
          const errText = await groqRes.text().catch(() => "");
          console.warn("[STT Route] Groq transcription error:", groqRes.status, errText);
        }
      } catch (groqErr) {
        console.warn("[STT Route] Groq fetch exception, falling back:", groqErr);
      }
    }

    // ── Engine 2: Local File-Backed Fallback Engine (dev/self-hosted only — Python not available on Vercel) ──
    if (process.env.VERCEL === "1") {
      return NextResponse.json({
        transcript: "",
        provider: "unavailable",
        needsGroqKey: !groqApiKey,
      });
    }

    const ext = audioFormat.ext;
    const tempDir = os.tmpdir();
    const tempFile = path.join(tempDir, `stt_${Date.now()}_${Math.random().toString(36).substring(2, 8)}.${ext}`);

    try {
      await fs.writeFile(tempFile, audioBuffer);
    } catch (writeErr) {
      console.warn("[STT Route] Failed to write temp audio file:", writeErr);
      return NextResponse.json({ transcript: "" });
    }

    const scriptPath = path.join(process.cwd(), "scripts", "transcribe.py");

    const transcript = await new Promise<string>((resolve) => {
      const proc = spawn("python", [scriptPath, tempFile], {
        stdio: ["ignore", "pipe", "pipe"],
      });

      let stdout = "";
      let stderr = "";

      proc.stdout?.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
      });

      proc.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });

      proc.on("error", (err) => {
        console.warn("[STT Route] Python spawn error:", err);
        resolve("");
      });

      // Strict 5.5s timeout to prevent any hanging in phone call
      const timeout = setTimeout(() => {
        try {
          proc.kill("SIGKILL");
        } catch {}
        resolve(stdout.trim());
      }, 5500);

      proc.on("close", (code) => {
        clearTimeout(timeout);
        if (code !== 0 && stderr) {
          console.warn("[STT Route] Transcribe script notice:", stderr);
        }
        resolve(stdout.trim());
      });
    });

    // Cleanup temp file
    try {
      await fs.unlink(tempFile);
    } catch {}

    return NextResponse.json({
      transcript,
      provider: "local",
      needsGroqKey: !groqApiKey,
    });
  } catch (err) {
    console.error("[STT Route Error]:", err);
    return NextResponse.json({ transcript: "", error: "Failed to transcribe audio" }, { status: 500 });
  }
}
