/**
 * VoicePlayer — Gapless Web Audio API streaming voice synthesizer & player.
 *
 * - Talks directly to /api/tts (no provider indirection overhead)
 * - Streams first live audio/mpeg sentence progressively on chunk 1 via MediaSource
 * - Eagerly prefetches & decodes queued sentences (N+1, N+2...) in parallel while N plays
 * - Schedules consecutive decoded AudioBuffers sample-accurately (0ms inter-sentence gap)
 * - Exposes multi-band frequency energy (low/mid/high/overall) for AudioAura
 * - Instantaneous barge-in cancellation via monotonic sessionId + AbortController
 */

import { SATYA_VOICE, cleanTextForSpeech } from "./voice-styles";
import {
  recordCallTtsRequestStart,
  recordCallTtsFirstByte,
  recordCallAudioPlayStart,
} from "./call-latency-profiler";

export interface AudioFrequencyBands {
  low: number;
  mid: number;
  high: number;
  overall: number;
}

export interface VoicePlayerOptions {
  rate?: string;
  pitch?: string;
  onSentenceStart?: (sentence: string) => void;
  onSentenceEnd?: (sentence: string) => void;
  onPlaybackEnd?: () => void;
  onBusyStateChange?: (isBusy: boolean) => void;
  onError?: (message: string) => void;
}

interface QueuedItem {
  id: string;
  /** Clean text for live captions and fallback */
  text: string;
  /** Raw text with any prosody cues preserved for /api/tts */
  ttsText: string;
  /** Progressive HTTP Response promise (used for sentence #1 live MSE streaming) */
  streamResponsePromise?: Promise<Response | null>;
  /** Parallel background fetch+decode promise (eliminates inter-sentence decode gaps) */
  decodedBufferPromise?: Promise<AudioBuffer | null>;
  /** True when sentence should prefer progressive chunk-1 MSE streaming */
  preferProgressiveStream: boolean;
}

export class VoicePlayer {
  private audioCtx: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private activeSources: Set<AudioBufferSourceNode> = new Set();
  private activeAudioEl: HTMLAudioElement | null = null;
  private activeObjectUrl: string | null = null;
  private queue: QueuedItem[] = [];
  private isPlaying = false;
  private abortController: AbortController | null = null;
  private options: VoicePlayerOptions;
  private frequencyDataArray: Uint8Array<ArrayBuffer> | null = null;
  /** Monotonic playback session token — invalidates stale async callbacks immediately on stop() */
  private sessionId = 0;
  /** Sample-accurate AudioContext clock cursor for 0ms gapless buffer transitions */
  private scheduledEndTime = 0;

  constructor(options: VoicePlayerOptions = {}) {
    this.options = options;
  }

  public updateOptions(options: Partial<VoicePlayerOptions>): void {
    this.options = { ...this.options, ...options };
  }

  public initAudioContext(): AudioContext | null {
    if (typeof window === "undefined") return null;
    if (!this.audioCtx || this.audioCtx.state === "closed") {
      const AudioCtxClass =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (typeof AudioCtxClass !== "function") return null;
      this.audioCtx = new AudioCtxClass();
      this.analyser = this.audioCtx.createAnalyser();
      this.analyser.fftSize = 128;
      this.analyser.smoothingTimeConstant = 0.78;
      this.analyser.connect(this.audioCtx.destination);
      this.frequencyDataArray = new Uint8Array(this.analyser.frequencyBinCount);
      this.audioCtx.addEventListener?.("statechange", () => {
        const state = this.audioCtx?.state as string | undefined;
        if (this.isPlaying && (state === "suspended" || state === "interrupted")) {
          this.audioCtx?.resume().catch(() => {});
        }
      });
    }
    const state = this.audioCtx.state as string;
    if (state === "suspended" || state === "interrupted") {
      this.audioCtx.resume().catch(() => {});
    }
    return this.audioCtx;
  }

  /**
   * Ensures Web Audio stays awake across mobile screen-dim / visibility transitions
   * without creating unnecessary audio graphs when idle.
   */
  public resumeIfNeeded(): void {
    if (!this.audioCtx || this.audioCtx.state === "closed") return;
    const state = this.audioCtx.state as string;
    if (state === "suspended" || state === "interrupted") {
      this.audioCtx.resume().catch(() => {});
    }
  }

  /**
   * Explicitly unlock/resume AudioContext on a user gesture.
   * Plays a 1-sample silent buffer to keep mobile browser audio unlocked.
   */
  public async unlockAudio(): Promise<void> {
    const ctx = this.initAudioContext();
    if (!ctx) return;
    if (ctx.state === "suspended") {
      await ctx.resume().catch(() => {});
    }
    try {
      const silentBuffer = ctx.createBuffer(1, 1, 22050);
      const source = ctx.createBufferSource();
      source.buffer = silentBuffer;
      source.connect(ctx.destination);
      source.start(0);
    } catch {}
  }

  /**
   * Pre-warms server-side Edge Neural TTS WebSocket pool on call start (fire-and-forget).
   */
  public warmup(): void {
    if (typeof window === "undefined") return;
    fetch("/api/tts?warmup=1", { method: "GET", cache: "no-store" }).catch(() => {});
  }

  /**
   * Queue a sentence for playback.
   * - If nothing is playing yet (first sentence of a turn), fire streaming fetch for instant chunk-1 MSE.
   * - If audio is already playing/queued (sentences #2+), eagerly fetch AND decode into an AudioBuffer
   *   in parallel in the background so playback transitions with 0ms gap.
   */
  public enqueue(sentence: string): void {
    const displayText = cleanTextForSpeech(sentence);
    if (!displayText) return;
    const ttsText = sentence.trim();

    if (!this.abortController) {
      this.abortController = new AbortController();
    }

    this.options.onBusyStateChange?.(true);

    const mySession = this.sessionId;
    const isFirstInBurst = !this.isPlaying && this.queue.length === 0;
    const signal = this.abortController.signal;

    const item: QueuedItem = {
      id: Math.random().toString(36).substring(2, 9),
      text: displayText,
      ttsText,
      preferProgressiveStream: isFirstInBurst,
    };

    if (isFirstInBurst) {
      recordCallTtsRequestStart();
      item.streamResponsePromise = this.fetchTTSStream(ttsText, signal, mySession);
    } else {
      item.decodedBufferPromise = this.fetchAndDecodeAudio(ttsText, signal, mySession);
    }

    this.queue.push(item);

    if (!this.isPlaying) {
      this.processQueue(mySession);
    }
  }

  private async fetchTTSStream(
    text: string,
    signal: AbortSignal,
    mySession: number
  ): Promise<Response | null> {
    try {
      if (signal.aborted || mySession !== this.sessionId) return null;
      const res = await fetch("/api/tts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          text,
          voice: SATYA_VOICE,
          rate: this.options.rate || "+0%",
          pitch: this.options.pitch || "+0Hz",
        }),
        signal,
      });
      if (!res.ok || signal.aborted || mySession !== this.sessionId) {
        if (!signal.aborted && mySession === this.sessionId && !res.ok) {
          this.options.onError?.("Voice synthesis hiccuped — using fallback.");
        }
        return null;
      }
      return res;
    } catch (err: unknown) {
      if ((err as Error)?.name === "AbortError" || signal.aborted || mySession !== this.sessionId) {
        return null;
      }
      console.warn("[VoicePlayer] Stream fetch error:", err);
      this.options.onError?.("Voice connection hiccuped — using fallback.");
      return null;
    }
  }

  private async fetchAndDecodeAudio(
    text: string,
    signal: AbortSignal,
    mySession: number,
    retryCount = 0
  ): Promise<AudioBuffer | null> {
    try {
      const res = await this.fetchTTSStream(text, signal, mySession);
      if (!res || signal.aborted || mySession !== this.sessionId) return null;

      const arrayBuffer = await res.arrayBuffer();
      if (signal.aborted || mySession !== this.sessionId) return null;
      if (!arrayBuffer || arrayBuffer.byteLength === 0) return null;

      const ctx = this.initAudioContext();
      if (!ctx) return null;
      if (ctx.state === "suspended") {
        await ctx.resume().catch(() => {});
      }
      if (signal.aborted || mySession !== this.sessionId) return null;

      const audioBuffer = await ctx.decodeAudioData(arrayBuffer.slice(0));
      return mySession === this.sessionId ? audioBuffer : null;
    } catch (err: unknown) {
      if ((err as Error)?.name === "AbortError" || signal.aborted || mySession !== this.sessionId) {
        return null;
      }
      if (retryCount < 1 && !signal.aborted && mySession === this.sessionId) {
        await new Promise((r) => setTimeout(r, 150));
        return this.fetchAndDecodeAudio(text, signal, mySession, retryCount + 1);
      }
      console.warn("[VoicePlayer] Background decode error:", err);
      return null;
    }
  }

  /**
   * Plays a progressive audio/mpeg ReadableStream via MediaSource (Chrome/Edge/Android)
   * so chunk 1 starts playing immediately while remaining chunks arrive.
   */
  private async playProgressiveMediaSource(
    firstChunk: Uint8Array,
    reader: ReadableStreamDefaultReader<Uint8Array>,
    displayText: string,
    mySession: number,
    signal?: AbortSignal
  ): Promise<boolean> {
    if (
      typeof MediaSource === "undefined" ||
      typeof MediaSource.isTypeSupported !== "function" ||
      !MediaSource.isTypeSupported("audio/mpeg")
    ) {
      return false;
    }

    const ctx = this.initAudioContext();
    if (ctx && ctx.state === "suspended") {
      await ctx.resume().catch(() => {});
    }
    if (mySession !== this.sessionId || signal?.aborted) return true;

    const mediaSource = new MediaSource();
    const objectUrl = URL.createObjectURL(mediaSource);
    const audio = new Audio();
    audio.src = objectUrl;
    audio.preload = "auto";
    audio.setAttribute("playsinline", "true");
    (audio as HTMLAudioElement & { playsInline?: boolean }).playsInline = true;
    this.activeAudioEl = audio;
    this.activeObjectUrl = objectUrl;

    try {
      if (ctx && this.analyser) {
        const mediaSrcNode = ctx.createMediaElementSource(audio);
        mediaSrcNode.connect(this.analyser);
      }
    } catch {
      // Fallback: plays directly to speakers
    }

    let startedCaption = false;
    const markStarted = () => {
      if (!startedCaption && mySession === this.sessionId) {
        startedCaption = true;
        this.options.onSentenceStart?.(displayText);
      }
    };

    const cleanupAudio = () => {
      try {
        audio.pause();
        audio.removeAttribute("src");
        audio.load();
      } catch {}
      if (this.activeAudioEl === audio) this.activeAudioEl = null;
      if (this.activeObjectUrl === objectUrl) {
        URL.revokeObjectURL(objectUrl);
        this.activeObjectUrl = null;
      }
    };

    return await new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        cleanupAudio();
        resolve(ok);
      };

      const onAbort = () => {
        reader.cancel().catch(() => {});
        finish(true);
      };
      signal?.addEventListener("abort", onAbort, { once: true });

      audio.onplaying = () => {
        markStarted();
        recordCallAudioPlayStart();
      };
      audio.onended = () => finish(true);
      audio.onerror = () => finish(startedCaption);

      mediaSource.addEventListener(
        "sourceopen",
        async () => {
          if (mySession !== this.sessionId || signal?.aborted) {
            finish(true);
            return;
          }

          let sourceBuffer: SourceBuffer;
          try {
            sourceBuffer = mediaSource.addSourceBuffer("audio/mpeg");
          } catch {
            finish(false);
            return;
          }

          const appendChunk = (chunk: Uint8Array): Promise<void> =>
            new Promise((resAppend, rejAppend) => {
              if (mySession !== this.sessionId || signal?.aborted || mediaSource.readyState !== "open") {
                resAppend();
                return;
              }
              const onEnd = () => {
                sourceBuffer.removeEventListener("updateend", onEnd);
                sourceBuffer.removeEventListener("error", onErr);
                resAppend();
              };
              const onErr = (e: Event) => {
                sourceBuffer.removeEventListener("updateend", onEnd);
                sourceBuffer.removeEventListener("error", onErr);
                rejAppend(e);
              };
              sourceBuffer.addEventListener("updateend", onEnd);
              sourceBuffer.addEventListener("error", onErr);
              try {
                const copy = new Uint8Array(chunk.byteLength);
                copy.set(chunk);
                sourceBuffer.appendBuffer(copy);
              } catch (e) {
                sourceBuffer.removeEventListener("updateend", onEnd);
                sourceBuffer.removeEventListener("error", onErr);
                rejAppend(e);
              }
            });

          try {
            await appendChunk(firstChunk);
            if (mySession !== this.sessionId || signal?.aborted) {
              finish(true);
              return;
            }
            markStarted();
            const playPromise = audio.play();
            if (playPromise) {
              playPromise.catch(() => {
                if (mySession !== this.sessionId) finish(true);
              });
            }

            while (mySession === this.sessionId && !signal?.aborted) {
              const { done, value } = await reader.read();
              if (done) break;
              if (value && value.byteLength > 0) {
                await appendChunk(value);
              }
            }

            if (mediaSource.readyState === "open" && !sourceBuffer.updating) {
              try {
                mediaSource.endOfStream();
              } catch {}
            }
          } catch {
            finish(startedCaption);
          }
        },
        { once: true }
      );
    });
  }

  /**
   * Main queue runner.
   * For consecutive decoded AudioBuffers, schedules the next buffer sample-accurately
   * at `scheduledEndTime` so there is zero silent gap between sentences.
   */
  private async processQueue(mySession: number): Promise<void> {
    if (this.isPlaying || this.queue.length === 0 || mySession !== this.sessionId) return;
    this.isPlaying = true;
    this.scheduledEndTime = 0;

    while (this.queue.length > 0 && mySession === this.sessionId) {
      const current = this.queue[0];
      if (!current) break;

      try {
        if (current.preferProgressiveStream && current.streamResponsePromise) {
          const res = await current.streamResponsePromise;
          if (mySession !== this.sessionId || this.abortController?.signal.aborted) break;

          if (res && res.body) {
            const isCacheHit = res.headers.get("x-audio-cache") === "HIT";
            const reader = res.body.getReader();
            const firstRead = await reader.read();

            if (mySession !== this.sessionId || this.abortController?.signal.aborted) {
              reader.cancel().catch(() => {});
              break;
            }

            if (!firstRead.done && firstRead.value && firstRead.value.byteLength > 0) {
              recordCallTtsFirstByte({
                provider: res.headers.get("x-tts-engine"),
                cache: res.headers.get("x-audio-cache"),
                edgeWarm: res.headers.get("x-tts-edge-warm"),
              });
              const contentType = (res.headers.get("content-type") || "").toLowerCase();
              const isMpegStream = contentType.includes("audio/mpeg") || contentType.includes("audio/mp3");
              const canStreamMSE =
                isMpegStream &&
                !isCacheHit &&
                typeof MediaSource !== "undefined" &&
                typeof MediaSource.isTypeSupported === "function" &&
                MediaSource.isTypeSupported("audio/mpeg");

              let playedProgressively = false;
              if (canStreamMSE) {
                playedProgressively = await this.playProgressiveMediaSource(
                  firstRead.value,
                  reader,
                  current.text,
                  mySession,
                  this.abortController?.signal
                );
              }

              if (playedProgressively) {
                if (mySession !== this.sessionId) break;
                this.scheduledEndTime = 0;
                this.options.onSentenceEnd?.(current.text);
              } else {
                const chunks: Uint8Array[] = [firstRead.value];
                while (mySession === this.sessionId && !this.abortController?.signal.aborted) {
                  const next = await reader.read();
                  if (next.done) break;
                  if (next.value && next.value.byteLength > 0) chunks.push(next.value);
                }
                if (mySession !== this.sessionId || this.abortController?.signal.aborted) break;
                const totalLen = chunks.reduce((a, c) => a + c.byteLength, 0);
                const merged = new Uint8Array(totalLen);
                let off = 0;
                for (const c of chunks) {
                  merged.set(c, off);
                  off += c.byteLength;
                }
                const ctx = this.initAudioContext();
                if (!ctx) {
                  this.options.onSentenceStart?.(current.text);
                  await this.speakWithBrowserFallback(current.text, this.abortController?.signal);
                  if (mySession !== this.sessionId) break;
                  this.options.onSentenceEnd?.(current.text);
                } else {
                  if (ctx.state === "suspended") await ctx.resume().catch(() => {});
                  const audioBuffer = await ctx.decodeAudioData(merged.buffer.slice(0));
                  if (mySession !== this.sessionId) break;
                  await this.playBufferGapless(audioBuffer, current.text, mySession);
                  if (mySession !== this.sessionId) break;
                  this.options.onSentenceEnd?.(current.text);
                }
              }
            } else if (mySession === this.sessionId && !this.abortController?.signal.aborted) {
              this.options.onSentenceStart?.(current.text);
              await this.speakWithBrowserFallback(current.text, this.abortController?.signal);
              if (mySession !== this.sessionId) break;
              this.options.onSentenceEnd?.(current.text);
            }
          } else if (mySession === this.sessionId && !this.abortController?.signal.aborted) {
            this.options.onSentenceStart?.(current.text);
            await this.speakWithBrowserFallback(current.text, this.abortController?.signal);
            if (mySession !== this.sessionId) break;
            this.options.onSentenceEnd?.(current.text);
          }
        } else {
          // Sentence #2+: already fetched & decoded in background while previous sentence played
          const buffer = current.decodedBufferPromise ? await current.decodedBufferPromise : null;
          if (mySession !== this.sessionId || this.abortController?.signal.aborted) break;

          if (buffer) {
            await this.playBufferGapless(buffer, current.text, mySession);
            if (mySession !== this.sessionId) break;
            this.options.onSentenceEnd?.(current.text);
          } else if (mySession === this.sessionId && !this.abortController?.signal.aborted) {
            this.scheduledEndTime = 0;
            this.options.onSentenceStart?.(current.text);
            await this.speakWithBrowserFallback(current.text, this.abortController?.signal);
            if (mySession !== this.sessionId) break;
            this.options.onSentenceEnd?.(current.text);
          }
        }
      } catch (playErr) {
        console.error("[VoicePlayer] Playback error:", playErr);
      }

      if (mySession !== this.sessionId) break;
      this.queue.shift();
    }

    if (mySession !== this.sessionId) return;

    this.isPlaying = false;
    this.scheduledEndTime = 0;

    if (this.queue.length === 0) {
      this.options.onBusyStateChange?.(false);
      this.options.onPlaybackEnd?.();
    }
  }

  /**
   * Sample-accurate gapless Web Audio playback with watchdog protection.
   * Schedules at `Math.max(ctx.currentTime + 0.005, scheduledEndTime)` so consecutive
   * decoded buffers chain seamlessly with 0ms silence gap.
   */
  private async playBufferGapless(
    buffer: AudioBuffer,
    displayText: string,
    mySession: number
  ): Promise<void> {
    if (mySession !== this.sessionId) return;
    const ctx = this.initAudioContext();
    if (!ctx) return;
    if (ctx.state === "suspended") {
      await ctx.resume().catch(() => {});
    }
    if (mySession !== this.sessionId) return;

    return new Promise((resolve) => {
      if (!this.analyser) {
        resolve();
        return;
      }

      const now = ctx.currentTime;
      const startAt = Math.max(now + 0.005, this.scheduledEndTime);
      const endAt = startAt + buffer.duration;
      this.scheduledEndTime = endAt;

      const delayUntilStartMs = Math.max(0, Math.round((startAt - now) * 1000));
      let captionTimer: ReturnType<typeof setTimeout> | null = null;
      if (delayUntilStartMs <= 12) {
        this.options.onSentenceStart?.(displayText);
      } else {
        captionTimer = setTimeout(() => {
          if (mySession === this.sessionId) {
            this.options.onSentenceStart?.(displayText);
          }
        }, delayUntilStartMs);
      }

      let isFinished = false;
      const finish = () => {
        if (isFinished) return;
        isFinished = true;
        if (captionTimer) clearTimeout(captionTimer);
        this.activeSources.delete(source);
        resolve();
      };

      const expectedDurationMs = Math.max(1000, Math.ceil((endAt - now) * 1000) + 600);
      const watchdog = setTimeout(finish, expectedDurationMs);

      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(this.analyser);
      this.activeSources.add(source);

      source.onended = () => {
        clearTimeout(watchdog);
        finish();
      };

      try {
        source.start(startAt);
        recordCallAudioPlayStart(delayUntilStartMs);
      } catch (err) {
        clearTimeout(watchdog);
        console.warn("[VoicePlayer] Source start failed:", err);
        finish();
      }
    });
  }

  private speakWithBrowserFallback(text: string, signal?: AbortSignal): Promise<void> {
    if (
      typeof window === "undefined" ||
      !("speechSynthesis" in window) ||
      typeof SpeechSynthesisUtterance === "undefined" ||
      signal?.aborted
    ) {
      return Promise.resolve();
    }

    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(watchdog);
        signal?.removeEventListener("abort", onAbort);
        resolve();
      };

      const onAbort = () => {
        try {
          window.speechSynthesis.cancel();
        } catch {}
        done();
      };

      signal?.addEventListener("abort", onAbort, { once: true });

      const estimatedMs = Math.max(2500, text.split(/\s+/).length * 450 + 1500);
      const watchdog = setTimeout(done, estimatedMs);

      try {
        const utterance = new SpeechSynthesisUtterance(text);
        utterance.lang = "en-US";
        utterance.rate = 1.0;
        utterance.onend = done;
        utterance.onerror = done;
        window.speechSynthesis.speak(utterance);
      } catch {
        done();
      }
    });
  }

  public getFrequencyData(): Uint8Array | null {
    if (!this.analyser || !this.frequencyDataArray) return null;
    this.analyser.getByteFrequencyData(this.frequencyDataArray);
    return this.frequencyDataArray;
  }

  public getFrequencyBands(): AudioFrequencyBands {
    const data = this.getFrequencyData();
    if (!data || data.length === 0) {
      return { low: 0, mid: 0, high: 0, overall: 0 };
    }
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
    const low = Math.min(1, lowSum / (lowEnd * 140));
    const mid = Math.min(1, midSum / ((midEnd - lowEnd) * 130));
    const high = Math.min(1, highSum / (Math.max(1, n - midEnd) * 110));
    const overall = Math.min(1, low * 0.4 + mid * 0.45 + high * 0.15);
    return { low, mid, high, overall };
  }

  public getVolume(): number {
    return this.getFrequencyBands().overall;
  }

  public stop(): void {
    this.sessionId += 1;
    this.scheduledEndTime = 0;

    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }

    if (this.activeAudioEl) {
      try {
        this.activeAudioEl.onended = null;
        this.activeAudioEl.onerror = null;
        this.activeAudioEl.onplaying = null;
        this.activeAudioEl.pause();
        this.activeAudioEl.removeAttribute("src");
        this.activeAudioEl.load();
      } catch {}
      this.activeAudioEl = null;
    }

    if (this.activeObjectUrl) {
      try {
        URL.revokeObjectURL(this.activeObjectUrl);
      } catch {}
      this.activeObjectUrl = null;
    }

    for (const src of this.activeSources) {
      try {
        src.onended = null;
        src.stop();
        src.disconnect();
      } catch {}
    }
    this.activeSources.clear();

    if (typeof window !== "undefined" && "speechSynthesis" in window) {
      window.speechSynthesis.cancel();
    }

    this.queue = [];
    this.isPlaying = false;
    this.options.onBusyStateChange?.(false);
  }

  public getIsPlaying(): boolean {
    return this.isPlaying;
  }

  public isBusy(): boolean {
    return this.isPlaying || this.queue.length > 0;
  }

  /**
   * Stops playback and closes the owned AudioContext cleanly on unmount
   * so mobile browsers never hit hardware AudioContext limits.
   */
  public dispose(): void {
    this.stop();
    if (this.analyser) {
      try {
        this.analyser.disconnect();
      } catch {}
      this.analyser = null;
      this.frequencyDataArray = null;
    }
    if (this.audioCtx) {
      try {
        this.audioCtx.close().catch(() => {});
      } catch {}
      this.audioCtx = null;
    }
  }
}
