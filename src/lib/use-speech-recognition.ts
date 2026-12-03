"use client";

import { useEffect, useRef, useState, useCallback } from "react";
import type { MicVAD } from "@ricky0123/vad-web";
import type { AudioFrequencyBands } from "./voice-player";
import {
  isCallLatencyDebugEnabled,
  startCallLatencyTurn,
  recordCallStt,
} from "./call-latency-profiler";

export type MicPermissionState = "prompt" | "granted" | "denied" | "unsupported";
export type ActiveVadEngine = "silero-v5" | "audio-worklet" | "unknown";

export interface VoiceEmotion {
  tone: "hesitant" | "excited" | "quiet" | "stressed" | "sad" | "warm" | "casual";
  pace: "slow" | "fast" | "moderate";
  energy: "soft" | "intense" | "balanced";
  durationMs: number;
  pauseCount: number;
  wpm: number;
  summary: string;
}

export interface UseSpeechRecognitionOptions {
  onFinalTranscript?: (text: string, emotion?: VoiceEmotion) => void;
  onSpeechStart?: () => void;
  /** Trailing silence threshold for AudioWorklet fallback mode (default: 340ms) */
  silenceTimeoutMs?: number;
  /** True ONLY while Satya's audio is actively playing out of speakers (for echo-safe barge-in) */
  isPlaybackActive?: boolean;
}

const ZERO_BANDS: AudioFrequencyBands = { low: 0, mid: 0, high: 0, overall: 0 };

/**
 * Encodes Float32Array PCM samples into standard 16-bit Mono WAV Blob.
 */
function encodeWAV(samples: Float32Array, sampleRate: number): Blob {
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);

  const writeString = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeString(0, "RIFF");
  view.setUint32(4, 36 + samples.length * 2, true);
  writeString(8, "WAVE");
  writeString(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeString(36, "data");
  view.setUint32(40, samples.length * 2, true);

  let offset = 44;
  for (let i = 0; i < samples.length; i++, offset += 2) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }

  return new Blob([buffer], { type: "audio/wav" });
}

function downsampleTo16k(samples: Float32Array, inputSampleRate: number): Float32Array {
  if (inputSampleRate === 16000) return samples;
  const ratio = inputSampleRate / 16000;
  const newLength = Math.round(samples.length / ratio);
  const result = new Float32Array(newLength);
  let offsetResult = 0;
  let offsetBuffer = 0;
  while (offsetResult < result.length) {
    const nextOffsetBuffer = Math.round((offsetResult + 1) * ratio);
    let accum = 0;
    let count = 0;
    for (let i = offsetBuffer; i < nextOffsetBuffer && i < samples.length; i++) {
      accum += samples[i];
      count++;
    }
    result[offsetResult] = count > 0 ? accum / count : samples[offsetBuffer];
    offsetResult++;
    offsetBuffer = nextOffsetBuffer;
  }
  return result;
}

function getSttLanguageHint(): string | null {
  if (typeof navigator === "undefined" || !navigator.language) return null;
  const primary = navigator.language.split("-")[0]?.toLowerCase();
  return primary && /^[a-z]{2}$/.test(primary) ? primary : null;
}

/**
 * useSpeechRecognition — Low-latency, off-main-thread voice capture engine for Phone Call Mode.
 *
 * Primary path (strictly lazy-loaded on call start):
 *   - Silero VAD v5 (`@ricky0123/vad-web` + `onnxruntime-web`) running inside an AudioWorklet
 *   - ~30ms frame evaluation, 320ms endpointing, noise-immune speech probability
 *   - True lossless barge-in: preserves user's opening syllables when interrupting Satya
 *
 * Automatic fallback path:
 *   - Custom 20ms `AudioWorkletNode` (`/vad/mic-worklet.js`, zero deprecated ScriptProcessorNode)
 *   - Adaptive noise-floor + speech-band RMS hysteresis & rolling pre-roll buffer
 */
export function useSpeechRecognition({
  onFinalTranscript,
  onSpeechStart,
  silenceTimeoutMs = 340,
  isPlaybackActive = false,
}: UseSpeechRecognitionOptions = {}) {
  const [isListening, setIsListening] = useState(false);
  const [isUserSpeaking, setIsUserSpeaking] = useState(false);
  const [isTranscribing, setIsTranscribing] = useState(false);
  const [transcript, setTranscript] = useState("");
  const [micPermission, setMicPermission] = useState<MicPermissionState>("prompt");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const streamRef = useRef<MediaStream | null>(null);
  const sessionGenRef = useRef(0);
  const startingGenRef = useRef<number | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const freqDataRef = useRef<Uint8Array<ArrayBuffer> | null>(null);
  const workletNodeRef = useRef<AudioWorkletNode | null>(null);
  const sileroVadRef = useRef<MicVAD | null>(null);

  const onFinalTranscriptRef = useRef(onFinalTranscript);
  const onSpeechStartRef = useRef(onSpeechStart);
  const silenceTimeoutMsRef = useRef(silenceTimeoutMs);
  useEffect(() => {
    onFinalTranscriptRef.current = onFinalTranscript;
    onSpeechStartRef.current = onSpeechStart;
    silenceTimeoutMsRef.current = silenceTimeoutMs;
  }, [onFinalTranscript, onSpeechStart, silenceTimeoutMs]);

  const isPlaybackActiveRef = useRef(isPlaybackActive);
  const playbackStartTimeRef = useRef<number>(0);
  const bargeInStreakRef = useRef<number>(0);
  const bargeInTriggeredRef = useRef<boolean>(false);

  // Rolling pre-roll & utterance state (shared across Silero live-submit & AudioWorklet fallback)
  const preRollSlicesRef = useRef<Float32Array[]>([]);
  const utteranceSlicesRef = useRef<Float32Array[]>([]);
  const isSpeakingRef = useRef(false);
  const silenceStartRef = useRef<number | null>(null);
  const speechStartTimestampRef = useRef<number | null>(null);
  const currentVolumeRef = useRef(0);
  const isTranscribingRef = useRef(false);
  const noiseFloorRef = useRef(0.008);
  const sttAbortRef = useRef<AbortController | null>(null);
  const vadEngineRef = useRef<ActiveVadEngine>("unknown");
  const lastSpeechActivityPerfRef = useRef<number | null>(null);

  useEffect(() => {
    isPlaybackActiveRef.current = isPlaybackActive;
    if (isPlaybackActive) {
      playbackStartTimeRef.current = Date.now();
      bargeInStreakRef.current = 0;
      bargeInTriggeredRef.current = false;
      silenceStartRef.current = null;
      if (!isSpeakingRef.current) {
        utteranceSlicesRef.current = [];
      }
    }
  }, [isPlaybackActive]);

  // Check initial microphone permissions
  useEffect(() => {
    if (typeof window !== "undefined" && navigator.permissions?.query) {
      navigator.permissions
        .query({ name: "microphone" as PermissionName })
        .then((perm) => {
          if (perm.state === "granted") setMicPermission("granted");
          else if (perm.state === "denied") setMicPermission("denied");
          else setMicPermission("prompt");

          perm.onchange = () => {
            if (perm.state === "granted") setMicPermission("granted");
            else if (perm.state === "denied") setMicPermission("denied");
            else setMicPermission("prompt");
          };
        })
        .catch(() => {});
    }
  }, []);

  /**
   * Sends 16kHz Float32 PCM directly to /api/stt with optional language hint.
   */
  const transcribe16kAudio = useCallback(async (samples16k: Float32Array) => {
    if (samples16k.length < 16000 * 0.22 || isTranscribingRef.current) return;

    const uploadStartPerf = performance.now();
    const vadEndpointMs =
      lastSpeechActivityPerfRef.current !== null
        ? Math.max(0, Math.round(uploadStartPerf - lastSpeechActivityPerfRef.current))
        : undefined;
    startCallLatencyTurn({
      vadEngine: vadEngineRef.current,
      vadEndpointMs,
      speechStoppedPerfMs: lastSpeechActivityPerfRef.current ?? uploadStartPerf,
    });
    lastSpeechActivityPerfRef.current = null;

    const wavBlob = encodeWAV(samples16k, 16000);
    isTranscribingRef.current = true;
    setIsTranscribing(true);

    sttAbortRef.current?.abort();
    const controller = new AbortController();
    sttAbortRef.current = controller;

    try {
      const headers: Record<string, string> = { "Content-Type": "audio/wav" };
      const langHint = getSttLanguageHint();
      if (langHint) headers["x-stt-language"] = langHint;

      const sttFetchStart = performance.now();
      const res = await fetch("/api/stt", {
        method: "POST",
        headers,
        body: wavBlob,
        signal: controller.signal,
      });

      if (res.ok) {
        if (!streamRef.current) return;
        const data = await res.json();
        recordCallStt(performance.now() - sttFetchStart, data.provider);
        const text = (data.transcript || "").trim();
        if (text) {
          setErrorMessage(null);
          setTranscript(text);
          const durationMs = Math.max(
            400,
            Date.now() - (speechStartTimestampRef.current || Date.now())
          );
          const words = text.split(/\s+/).filter(Boolean);
          const wpm = Math.round(words.length / (durationMs / 60000) || 120);
          const pace: "slow" | "fast" | "moderate" =
            wpm > 175 ? "fast" : wpm < 90 ? "slow" : "moderate";

          const emotion: VoiceEmotion = {
            tone: pace === "slow" ? "hesitant" : pace === "fast" ? "excited" : "warm",
            pace,
            energy: "balanced",
            durationMs,
            pauseCount: 0,
            wpm,
            summary: `${pace} pace, balanced energy`,
          };

          onFinalTranscriptRef.current?.(text, emotion);
        }
      } else {
        setErrorMessage("Couldn't hear that clearly — try speaking again.");
      }
    } catch (err: unknown) {
      if ((err as Error)?.name === "AbortError") return;
      console.warn("[SpeechRecognition] Transcription request error:", err);
      setErrorMessage("Voice connection hiccuped — try speaking again.");
    } finally {
      if (sttAbortRef.current === controller) sttAbortRef.current = null;
      isTranscribingRef.current = false;
      setIsTranscribing(false);
      speechStartTimestampRef.current = null;
    }
  }, []);

  /**
   * Flushes accumulated worklet PCM slices (at native sampleRate or 16kHz) to STT.
   */
  const submitWorkletAudio = useCallback(
    async (sampleRateOverride?: number) => {
      const slices = utteranceSlicesRef.current;
      utteranceSlicesRef.current = [];
      isSpeakingRef.current = false;
      setIsUserSpeaking(false);
      silenceStartRef.current = null;

      if (!slices.length || isTranscribingRef.current) return;

      const totalSamples = slices.reduce((acc, s) => acc + s.length, 0);
      const rate = sampleRateOverride || audioCtxRef.current?.sampleRate || 48000;
      if (totalSamples < rate * 0.25) return;

      const flattened = new Float32Array(totalSamples);
      let offset = 0;
      for (const slice of slices) {
        flattened.set(slice, offset);
        offset += slice.length;
      }

      const samples16k = downsampleTo16k(flattened, rate);
      await transcribe16kAudio(samples16k);
    },
    [transcribe16kAudio]
  );

  /**
   * Starts off-main-thread microphone capture with lazy-loaded Silero VAD v5
   * (falling back seamlessly to our custom 20ms AudioWorkletProcessor if needed).
   */
  const startListening = useCallback(async () => {
    if (typeof window === "undefined" || !navigator.mediaDevices?.getUserMedia) {
      setMicPermission("unsupported");
      setErrorMessage("Microphone is not supported in this browser.");
      return;
    }

    if (streamRef.current) {
      setIsListening(true);
      if (audioCtxRef.current?.state === "suspended") {
        await audioCtxRef.current.resume().catch(() => {});
      }
      if (sileroVadRef.current && !sileroVadRef.current.listening) {
        sileroVadRef.current.start().catch(() => {});
      }
      return;
    }

    // Prevent duplicate concurrent starts for the same active generation,
    // while allowing an immediate fresh start after stopListening() bumped sessionGenRef.
    if (startingGenRef.current !== null && startingGenRef.current === sessionGenRef.current) {
      return;
    }
    const gen = ++sessionGenRef.current;
    startingGenRef.current = gen;

    let localStream: MediaStream | null = null;
    let localAudioCtx: AudioContext | null = null;

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
      localStream = stream;

      if (sessionGenRef.current !== gen) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }

      streamRef.current = stream;
      setMicPermission("granted");
      setErrorMessage(null);
      setIsListening(true);

      const AudioCtxClass =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (typeof AudioCtxClass !== "function") {
        // Web Audio unavailable (e.g. restricted WebView / Lockdown Mode) — keep mic stream granted cleanly without throwing
        return;
      }
      const audioCtx = new AudioCtxClass();
      localAudioCtx = audioCtx;
      audioCtxRef.current = audioCtx;

      // Auto-recover if iOS Safari interrupts/suspends the mic AudioContext mid-call
      audioCtx.addEventListener?.("statechange", () => {
        if (sessionGenRef.current !== gen || !streamRef.current) return;
        const st = audioCtx.state as string;
        if (st === "suspended" || st === "interrupted") {
          audioCtx.resume().catch(() => {});
        }
      });

      if (audioCtx.state === "suspended") {
        await audioCtx.resume().catch(() => {});
      }

      if (sessionGenRef.current !== gen) {
        audioCtx.close().catch(() => {});
        return;
      }

      // Live FFT AnalyserNode for spectral AudioAura mic bands
      const source = audioCtx.createMediaStreamSource(stream);
      const analyser = audioCtx.createAnalyser();
      analyser.fftSize = 128;
      analyser.smoothingTimeConstant = 0.45;
      source.connect(analyser);
      analyserRef.current = analyser;
      freqDataRef.current = new Uint8Array(analyser.frequencyBinCount);

      // ── Path A: Lazy-loaded Silero VAD v5 (on-device ONNX + AudioWorklet) ──
      let sileroReady = false;
      if (typeof WebAssembly !== "undefined" && "audioWorklet" in audioCtx) {
        try {
          const sileroInitStart = performance.now();
          const { MicVAD } = await import("@ricky0123/vad-web");
          if (sessionGenRef.current !== gen) {
            return;
          }

          let initTimedOut = false;
          const vadPromise = MicVAD.new({
            model: "v5",
            baseAssetPath: "/vad/",
            onnxWASMBasePath: "/vad/",
            audioContext: audioCtx,
            getStream: async () => stream,
            pauseStream: async () => {},
            resumeStream: async () => stream,
            processorType: "AudioWorklet",
            startOnLoad: false,
            positiveSpeechThreshold: 0.55,
            negativeSpeechThreshold: 0.35,
            redemptionMs: 320,
            preSpeechPadMs: 360,
            minSpeechMs: 180,
            submitUserSpeechOnPause: false,
            ortConfig: (ort) => {
              ort.env.logLevel = "error";
              if (ort.env.wasm) {
                ort.env.wasm.numThreads = 1;
              }
            },
            onFrameProcessed: (probs, frame) => {
              // Compute live volume for UI ring & aura fallback
              let sum = 0;
              for (let i = 0; i < frame.length; i++) sum += frame[i] * frame[i];
              const rms = Math.sqrt(sum / frame.length);
              currentVolumeRef.current = Math.min(1, rms * 14);

              if (probs.isSpeech >= 0.35 && (isSpeakingRef.current || !isPlaybackActiveRef.current)) {
                lastSpeechActivityPerfRef.current = performance.now();
              }

              // Maintain 16kHz rolling pre-roll (~12 frames * 32ms ≈ 384ms) for manual Send ↵ & barge-in
              const copy = new Float32Array(frame);
              preRollSlicesRef.current.push(copy);
              if (preRollSlicesRef.current.length > 12) {
                preRollSlicesRef.current.shift();
              }
              if (isSpeakingRef.current) {
                utteranceSlicesRef.current.push(copy);
              }

              // Lossless acoustic barge-in while Satya is actively speaking
              if (isPlaybackActiveRef.current) {
                const elapsed = Date.now() - playbackStartTimeRef.current;
                if (elapsed > 350 && probs.isSpeech >= 0.72 && rms > 0.035) {
                  bargeInStreakRef.current += 1;
                  if (bargeInStreakRef.current >= 2) {
                    bargeInStreakRef.current = 0;
                    bargeInTriggeredRef.current = true;
                    isSpeakingRef.current = true;
                    speechStartTimestampRef.current = Date.now();
                    lastSpeechActivityPerfRef.current = performance.now();
                    utteranceSlicesRef.current = [...preRollSlicesRef.current];
                    setIsUserSpeaking(true);
                    setTranscript("");
                    setErrorMessage(null);
                    onSpeechStartRef.current?.();
                  }
                } else {
                  bargeInStreakRef.current = 0;
                }
              }
            },
            onSpeechStart: () => {
              // Ignore faint speaker bleed during active playback unless barge-in already tripped
              if (isPlaybackActiveRef.current && !bargeInTriggeredRef.current) return;
              isSpeakingRef.current = true;
              speechStartTimestampRef.current = Date.now();
              lastSpeechActivityPerfRef.current = performance.now();
              utteranceSlicesRef.current = [...preRollSlicesRef.current];
              setIsUserSpeaking(true);
              setTranscript("");
              setErrorMessage(null);
            },
            onSpeechRealStart: () => {
              // Confirmed real speech (>= minSpeechMs=180ms): safe to interrupt any in-flight
              // LLM/TTS turn without single-frame clicks or coughs aborting Satya's reply.
              if (isPlaybackActiveRef.current && !bargeInTriggeredRef.current) return;
              onSpeechStartRef.current?.();
            },
            onVADMisfire: () => {
              isSpeakingRef.current = false;
              utteranceSlicesRef.current = [];
              lastSpeechActivityPerfRef.current = null;
              setIsUserSpeaking(false);
            },
            onSpeechEnd: (audio16k: Float32Array) => {
              if (isPlaybackActiveRef.current && !bargeInTriggeredRef.current) {
                isSpeakingRef.current = false;
                utteranceSlicesRef.current = [];
                lastSpeechActivityPerfRef.current = null;
                setIsUserSpeaking(false);
                return;
              }
              bargeInTriggeredRef.current = false;
              isSpeakingRef.current = false;
              utteranceSlicesRef.current = [];
              setIsUserSpeaking(false);
              transcribe16kAudio(audio16k);
            },
          });

          const vad = await Promise.race([
            vadPromise,
            new Promise<null>((resolve) =>
              setTimeout(() => {
                initTimedOut = true;
                resolve(null);
              }, 6000)
            ),
          ]);

          if (!vad || initTimedOut) {
            // If MicVAD eventually resolves after timeout, destroy it cleanly so it never leaks
            vadPromise.then((lateVad) => lateVad.destroy().catch(() => {})).catch(() => {});
            throw new Error("Silero VAD init timed out (>6s)");
          }

          if (sessionGenRef.current !== gen) {
            await vad.destroy().catch(() => {});
            return;
          }

          sileroVadRef.current = vad;
          await vad.start();
          if (sessionGenRef.current !== gen) {
            if (sileroVadRef.current === vad) sileroVadRef.current = null;
            await vad.destroy().catch(() => {});
            return;
          }
          vadEngineRef.current = "silero-v5";
          sileroReady = true;
          if (isCallLatencyDebugEnabled()) {
            console.log(
              `[HER CallLatency][VAD] Silero VAD v5 active (init=${Math.round(performance.now() - sileroInitStart)}ms)`
            );
          }
        } catch (vadErr) {
          console.warn("[SpeechRecognition] Silero VAD unavailable, using AudioWorklet fallback:", vadErr);
        }
      }

      // ── Path B: Custom 20ms AudioWorkletNode Fallback (zero ScriptProcessorNode) ──
      if (!sileroReady && sessionGenRef.current === gen && audioCtx.audioWorklet && typeof AudioWorkletNode !== "undefined") {
        try {
          await audioCtx.audioWorklet.addModule("/vad/mic-worklet.js");
          if (sessionGenRef.current !== gen) return;

          const worklet = new AudioWorkletNode(audioCtx, "her-mic-processor", {
            processorOptions: { frameMs: 20 },
          });
          workletNodeRef.current = worklet;
          vadEngineRef.current = "audio-worklet";
          if (isCallLatencyDebugEnabled()) {
            console.log("[HER CallLatency][VAD] AudioWorklet fallback active (/vad/mic-worklet.js)");
          }
          analyser.connect(worklet);

          // Silent sink keeps AudioWorklet active across Chrome/Safari without feedback
          const silentGain = audioCtx.createGain();
          silentGain.gain.value = 0;
          worklet.connect(silentGain);
          silentGain.connect(audioCtx.destination);

          worklet.port.onmessage = (event: MessageEvent<{ frame: Float32Array; rms: number }>) => {
            const { frame, rms } = event.data;
            currentVolumeRef.current = Math.min(1, rms * 14);

            // Keep 400ms pre-roll (20 frames * 20ms) rolling even during playback for lossless barge-in
            const preRoll = preRollSlicesRef.current;
            preRoll.push(frame);
            if (preRoll.length > 20) preRoll.shift();

            if (isPlaybackActiveRef.current) {
              const elapsed = Date.now() - playbackStartTimeRef.current;
              const bargeThreshold = Math.max(0.065, noiseFloorRef.current * 4.5);
              if (elapsed > 350 && rms > bargeThreshold) {
                bargeInStreakRef.current += 1;
                if (bargeInStreakRef.current >= 3) {
                  // ~60ms sustained user voice -> lossless barge-in preserving pre-roll!
                  bargeInStreakRef.current = 0;
                  isSpeakingRef.current = true;
                  speechStartTimestampRef.current = Date.now();
                  lastSpeechActivityPerfRef.current = performance.now();
                  utteranceSlicesRef.current = [...preRoll];
                  silenceStartRef.current = null;
                  setIsUserSpeaking(true);
                  setTranscript("");
                  setErrorMessage(null);
                  onSpeechStartRef.current?.();
                }
              } else {
                bargeInStreakRef.current = 0;
              }
              return;
            }

            if (rms < 0.02) {
              noiseFloorRef.current = noiseFloorRef.current * 0.96 + rms * 0.04;
            }

            const startThreshold = Math.max(0.018, noiseFloorRef.current * 2.9);
            const holdThreshold = Math.max(0.012, noiseFloorRef.current * 2.0);

            if ((!isSpeakingRef.current && rms >= startThreshold) || (isSpeakingRef.current && rms >= holdThreshold)) {
              silenceStartRef.current = null;
              lastSpeechActivityPerfRef.current = performance.now();
              if (!isSpeakingRef.current) {
                isSpeakingRef.current = true;
                speechStartTimestampRef.current = Date.now();
                setIsUserSpeaking(true);
                setTranscript("");
                setErrorMessage(null);
                onSpeechStartRef.current?.();
                utteranceSlicesRef.current = [...preRoll];
              } else {
                utteranceSlicesRef.current.push(frame);
              }
            } else if (isSpeakingRef.current) {
              utteranceSlicesRef.current.push(frame);
              const now = Date.now();
              if (silenceStartRef.current === null) {
                silenceStartRef.current = now;
              } else if (now - silenceStartRef.current >= silenceTimeoutMsRef.current) {
                submitWorkletAudio();
              }
            }
          };
        } catch (workletErr) {
          console.warn("[SpeechRecognition] AudioWorklet fallback unavailable:", workletErr);
        }
      }
    } catch (err: unknown) {
      if (sessionGenRef.current !== gen) {
        localStream?.getTracks().forEach((t) => t.stop());
        localAudioCtx?.close().catch(() => {});
        return;
      }
      const errorName = (err as { name?: string })?.name;
      if (errorName === "NotAllowedError" || errorName === "PermissionDeniedError") {
        setMicPermission("denied");
        setErrorMessage("Microphone permission was denied.");
      } else {
        setErrorMessage("Unable to access microphone.");
      }
      setIsListening(false);
    } finally {
      if (startingGenRef.current === gen) {
        startingGenRef.current = null;
      }
    }
  }, [transcribe16kAudio, submitWorkletAudio]);

  const stopListening = useCallback(() => {
    sessionGenRef.current += 1;
    startingGenRef.current = null;
    sttAbortRef.current?.abort();
    sttAbortRef.current = null;

    setIsListening(false);
    setIsUserSpeaking(false);
    setIsTranscribing(false);
    isTranscribingRef.current = false;
    isSpeakingRef.current = false;
    bargeInTriggeredRef.current = false;
    bargeInStreakRef.current = 0;
    currentVolumeRef.current = 0;
    silenceStartRef.current = null;
    speechStartTimestampRef.current = null;
    preRollSlicesRef.current = [];
    utteranceSlicesRef.current = [];

    if (sileroVadRef.current) {
      const vad = sileroVadRef.current;
      sileroVadRef.current = null;
      vad.destroy().catch(() => {});
    }

    if (workletNodeRef.current) {
      try {
        workletNodeRef.current.port.onmessage = null;
        workletNodeRef.current.disconnect();
      } catch {}
      workletNodeRef.current = null;
    }

    if (analyserRef.current) {
      try {
        analyserRef.current.disconnect();
      } catch {}
      analyserRef.current = null;
      freqDataRef.current = null;
    }

    if (audioCtxRef.current) {
      try {
        audioCtxRef.current.close().catch(() => {});
      } catch {}
      audioCtxRef.current = null;
    }

    if (streamRef.current) {
      streamRef.current.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
    }
  }, []);

  const getMicVolume = useCallback((): number => {
    return currentVolumeRef.current;
  }, []);

  const getMicFrequencyBands = useCallback((): AudioFrequencyBands => {
    const analyser = analyserRef.current;
    const data = freqDataRef.current;
    if (!analyser || !data || data.length === 0) {
      const vol = currentVolumeRef.current;
      return vol > 0 ? { low: vol, mid: vol * 0.85, high: vol * 0.5, overall: vol } : ZERO_BANDS;
    }
    analyser.getByteFrequencyData(data);
    const n = data.length;
    const lowEnd = Math.max(1, Math.floor(n * 0.22));
    const midEnd = Math.max(lowEnd + 1, Math.floor(n * 0.62));
    let lowSum = 0;
    let midSum = 0;
    let highSum = 0;
    for (let i = 0; i < n; i++) {
      if (i < lowEnd) lowSum += data[i];
      else if (i < midEnd) midSum += data[i];
      else highSum += data[i];
    }
    const low = Math.min(1, lowSum / (lowEnd * 130));
    const mid = Math.min(1, midSum / ((midEnd - lowEnd) * 120));
    const high = Math.min(1, highSum / (Math.max(1, n - midEnd) * 100));
    const overall = Math.max(currentVolumeRef.current, Math.min(1, low * 0.35 + mid * 0.5 + high * 0.15));
    return { low, mid, high, overall };
  }, []);

  const requestMicPermission = useCallback(async (): Promise<boolean> => {
    await startListening();
    return streamRef.current !== null;
  }, [startListening]);

  const submitTranscript = useCallback(() => {
    if (!isSpeakingRef.current) return;
    if (sileroVadRef.current) {
      // Captured frames in Silero mode are already 16kHz
      submitWorkletAudio(16000);
    } else {
      submitWorkletAudio();
    }
  }, [submitWorkletAudio]);

  const clearTranscript = useCallback(() => {
    setTranscript("");
    setErrorMessage(null);
  }, []);

  /**
   * Resumes the mic AudioContext if mobile OS/Safari suspended or interrupted it
   * (e.g. returning to the tab mid-call or recovering from a brief audio interruption),
   * and transparently recovers if iOS killed the underlying microphone track while backgrounded.
   */
  const resumeAudioContext = useCallback(() => {
    const stream = streamRef.current;
    if (stream) {
      const tracks = stream.getAudioTracks();
      if (tracks.length > 0 && tracks.every((t) => t.readyState === "ended")) {
        stopListening();
        void startListening();
        return;
      }
    }
    const ctx = audioCtxRef.current;
    if (!ctx || ctx.state === "closed") return;
    const state = ctx.state as string;
    if (state === "suspended" || state === "interrupted") {
      ctx.resume().catch(() => {});
    }
    if (sileroVadRef.current && !sileroVadRef.current.listening && streamRef.current) {
      sileroVadRef.current.start().catch(() => {});
    }
  }, [stopListening, startListening]);

  useEffect(() => {
    return () => {
      stopListening();
    };
  }, [stopListening]);

  return {
    isListening,
    isUserSpeaking,
    isTranscribing,
    transcript,
    micPermission,
    errorMessage,
    requestMicPermission,
    startListening,
    stopListening,
    submitTranscript,
    clearTranscript,
    resumeAudioContext,
    getMicVolume,
    getMicFrequencyBands,
  };
}
