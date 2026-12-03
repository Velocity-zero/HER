"use client";

import { useEffect, useState, useCallback, useRef } from "react";
import {
  ChevronDown,
  Ear,
  Mic,
  MicOff,
  PhoneOff,
  Captions,
  CaptionsOff,
  AlertCircle,
} from "lucide-react";
import AudioAura, { type AuraState } from "./AudioAura";
import type { MicPermissionState } from "@/lib/use-speech-recognition";
import type { AudioFrequencyBands } from "@/lib/voice-player";
import { triggerHaptic } from "@/lib/haptics";

const DEFAULT_THEME_COLOR = "#F7F2EA";
const CALL_THEME_COLOR = "#181311";
const EAR_SHIELD_THEME_COLOR = "#000000";

function computeResponsiveAuraSize(): number {
  if (typeof window === "undefined") return 296;
  const h = window.innerHeight;
  const w = window.innerWidth;
  const minDim = Math.min(w, h);
  if (h < 700 || minDim < 360) return 216;
  if (h < 780) return 252;
  return 296;
}

export interface PhoneCallModalProps {
  isOpen: boolean;
  isMinimized: boolean;
  callDuration: number;
  callStatus: "connecting" | "connected";
  onMinimize: () => void;
  onExpand: () => void;
  onEndCall: () => void;
  isStreaming: boolean;
  isTyping: boolean;
  isPlayingVoice: boolean;
  isSynthesizingVoice: boolean;
  currentVoiceSentence: string;
  onInterrupt: () => void;
  getVoiceBands: () => AudioFrequencyBands;
  getMicBands: () => AudioFrequencyBands;
  getMicVolume: () => number;
  isListening: boolean;
  isUserSpeaking: boolean;
  isTranscribing: boolean;
  isMuted: boolean;
  onToggleMute: () => void;
  isEarShieldActive: boolean;
  onToggleEarShield: () => void;
  onDisableEarShield: () => void;
  userTranscript: string;
  micPermission: MicPermissionState;
  errorMessage: string | null;
  onRequestMicPermission: () => Promise<boolean>;
  startListening: () => void;
  submitTranscript: () => void;
  unlockAudio: () => void;
}

function formatDuration(totalSeconds: number): string {
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  return `${mins.toString().padStart(2, "0")}:${secs.toString().padStart(2, "0")}`;
}

export default function PhoneCallModal({
  isOpen,
  isMinimized,
  callDuration,
  callStatus,
  onMinimize,
  onExpand,
  onEndCall,
  isStreaming,
  isTyping,
  isPlayingVoice,
  isSynthesizingVoice,
  currentVoiceSentence,
  onInterrupt,
  getVoiceBands,
  getMicBands,
  getMicVolume,
  isListening,
  isUserSpeaking,
  isTranscribing,
  isMuted,
  onToggleMute,
  isEarShieldActive,
  onToggleEarShield,
  onDisableEarShield,
  userTranscript,
  micPermission,
  errorMessage,
  onRequestMicPermission,
  startListening,
  submitTranscript,
  unlockAudio,
}: PhoneCallModalProps) {
  const [showCaptions, setShowCaptions] = useState(true);
  const [hasSeenInterruptHint, setHasSeenInterruptHint] = useState(false);
  const [earShieldHintVisible, setEarShieldHintVisible] = useState(false);
  const [auraSize, setAuraSize] = useState<number>(computeResponsiveAuraSize);

  // Adapt orb diameter smoothly on compact mobile viewports (e.g. iPhone SE 375×667)
  // so End Call always sits comfortably inside the viewport with zero clipping.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onResize = () => setAuraSize(computeResponsiveAuraSize());
    window.addEventListener("resize", onResize);
    window.addEventListener("orientationchange", onResize);
    return () => {
      window.removeEventListener("resize", onResize);
      window.removeEventListener("orientationchange", onResize);
    };
  }, []);

  // Dynamically match Android/iOS status bar theme-color to the nocturnal call canvas
  useEffect(() => {
    if (typeof document === "undefined") return;
    const targetColor =
      isOpen && !isMinimized
        ? isEarShieldActive
          ? EAR_SHIELD_THEME_COLOR
          : CALL_THEME_COLOR
        : DEFAULT_THEME_COLOR;

    const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    if (meta) {
      meta.content = targetColor;
    }
    return () => {
      const m = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
      if (m) m.content = DEFAULT_THEME_COLOR;
    };
  }, [isOpen, isMinimized, isEarShieldActive]);

  const dialogRef = useRef<HTMLDivElement>(null);
  const muteRingRef = useRef<HTMLSpanElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const earShieldHintTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastEarTapRef = useRef<{ time: number; x: number; y: number } | null>(null);

  const isBusyResponding = isTyping || isStreaming || isSynthesizingVoice;

  // Derive 6-state Aura visualizer mode
  let auraState: AuraState = "listening";
  if (callStatus === "connecting") {
    auraState = "connecting";
  } else if (isMuted) {
    auraState = "muted";
  } else if (isPlayingVoice) {
    auraState = "speaking";
  } else if (isBusyResponding || isTranscribing) {
    auraState = "thinking";
  } else if (isUserSpeaking) {
    auraState = "user-speaking";
  } else {
    auraState = "listening";
  }

  // Human-readable lowercase call state label
  const statusLabel =
    callStatus === "connecting"
      ? "calling…"
      : isMuted
      ? "muted"
      : isPlayingVoice
      ? "speaking"
      : isTranscribing
      ? "hearing you…"
      : isBusyResponding
      ? "thinking"
      : isUserSpeaking
      ? "listening"
      : isListening
      ? "listening"
      : "paused";

  // Reset interrupt hint cleanly when ending a call, and auto-dismiss after first speaking turn
  const handleEndCallClick = useCallback(() => {
    triggerHaptic("medium");
    setHasSeenInterruptHint(false);
    onEndCall();
  }, [onEndCall]);

  const handleMuteClick = useCallback(() => {
    triggerHaptic("light");
    onToggleMute();
  }, [onToggleMute]);

  const handleEarShieldClick = useCallback(() => {
    triggerHaptic("light");
    onToggleEarShield();
  }, [onToggleEarShield]);

  useEffect(() => {
    if (isOpen && isPlayingVoice && !hasSeenInterruptHint) {
      const t = setTimeout(() => setHasSeenInterruptHint(true), 4200);
      return () => clearTimeout(t);
    }
  }, [isOpen, isPlayingVoice, hasSeenInterruptHint]);

  // Show a faint low-brightness hint for 2 seconds when ear-shield activates, then fade to pure #000000 OLED black
  useEffect(() => {
    if (earShieldHintTimerRef.current) {
      clearTimeout(earShieldHintTimerRef.current);
      earShieldHintTimerRef.current = null;
    }
    if (!isEarShieldActive) {
      lastEarTapRef.current = null;
      return;
    }
    const showTimer = setTimeout(() => setEarShieldHintVisible(true), 0);
    earShieldHintTimerRef.current = setTimeout(() => {
      setEarShieldHintVisible(false);
      earShieldHintTimerRef.current = null;
    }, 2000);
    return () => {
      clearTimeout(showTimer);
      if (earShieldHintTimerRef.current) {
        clearTimeout(earShieldHintTimerRef.current);
        earShieldHintTimerRef.current = null;
      }
    };
  }, [isEarShieldActive]);

  // Deliberate double-tap handler on OLED blackout overlay (absorbs accidental single cheek touches)
  const handleEarShieldPointerUp = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      e.preventDefault();
      e.stopPropagation();

      // Ignore non-primary or multi-touch/palm contacts
      if (!e.isPrimary) return;

      const now = Date.now();
      const prev = lastEarTapRef.current;
      const x = e.clientX;
      const y = e.clientY;

      if (prev && now - prev.time <= 380 && Math.hypot(x - prev.x, y - prev.y) <= 80) {
        lastEarTapRef.current = null;
        if (earShieldHintTimerRef.current) {
          clearTimeout(earShieldHintTimerRef.current);
          earShieldHintTimerRef.current = null;
        }
        setEarShieldHintVisible(false);
        onDisableEarShield();
        return;
      }

      lastEarTapRef.current = { time: now, x, y };
      // Briefly show the faint hint again on a single tap so the user knows how to wake
      setEarShieldHintVisible(true);
      if (earShieldHintTimerRef.current) {
        clearTimeout(earShieldHintTimerRef.current);
      }
      earShieldHintTimerRef.current = setTimeout(() => {
        setEarShieldHintVisible(false);
        earShieldHintTimerRef.current = null;
      }, 2000);
    },
    [onDisableEarShield]
  );

  // Live hairline mic-level ring on Mute button (zero React re-renders; direct DOM transform)
  useEffect(() => {
    if (!isOpen || isMinimized || isMuted || isEarShieldActive) {
      if (muteRingRef.current) {
        muteRingRef.current.style.opacity = "0";
        muteRingRef.current.style.transform = "scale(1)";
      }
      return;
    }

    let rafId = 0;
    let smoothed = 0;
    const tick = () => {
      const target = getMicVolume();
      smoothed += (target - smoothed) * 0.25;
      if (muteRingRef.current) {
        const active = Math.max(0, Math.min(1, (smoothed - 0.04) * 1.4));
        muteRingRef.current.style.opacity = active > 0.02 ? (active * 0.65).toFixed(3) : "0";
        muteRingRef.current.style.transform = `scale(${(1 + active * 0.22).toFixed(3)})`;
      }
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [isOpen, isMinimized, isMuted, isEarShieldActive, getMicVolume]);

  // Focus management & Tab focus trap when full-screen dialog is active
  useEffect(() => {
    if (isOpen && !isMinimized) {
      previousFocusRef.current = document.activeElement as HTMLElement | null;
      const t = setTimeout(() => dialogRef.current?.focus(), 60);
      return () => clearTimeout(t);
    } else if (!isOpen && previousFocusRef.current) {
      previousFocusRef.current.focus?.();
      previousFocusRef.current = null;
    }
  }, [isOpen, isMinimized]);

  // Restore focus when modal unmounts cleanly (e.g. conditional unmount on hangup)
  useEffect(() => {
    return () => {
      previousFocusRef.current?.focus?.();
      previousFocusRef.current = null;
    };
  }, []);

  // Single-fire tap handler on the AudioAura button
  const handleOrbTap = useCallback(
    (e?: React.MouseEvent) => {
      e?.stopPropagation();
      unlockAudio();
      if (isPlayingVoice || isBusyResponding) {
        setHasSeenInterruptHint(true);
        onInterrupt();
      } else if (!isListening && !isMuted) {
        startListening();
      }
    },
    [unlockAudio, isPlayingVoice, isBusyResponding, onInterrupt, isListening, isMuted, startListening]
  );

  // Keyboard shortcuts & Tab focus trap (safe against focused controls)
  useEffect(() => {
    if (!isOpen || isMinimized) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        if (isEarShieldActive) {
          onDisableEarShield();
        } else {
          onMinimize();
        }
        return;
      }

      // While ear-shield is active, ignore other shortcuts so accidental presses can't trigger controls
      if (isEarShieldActive) return;

      // Focus trap inside modal dialog
      if (e.key === "Tab" && dialogRef.current) {
        const focusable = dialogRef.current.querySelectorAll<HTMLElement>(
          'button:not([disabled]), [href], input:not([disabled]), [tabindex]:not([tabindex="-1"])'
        );
        if (focusable.length > 0) {
          const first = focusable[0];
          const last = focusable[focusable.length - 1];
          if (e.shiftKey && document.activeElement === first) {
            e.preventDefault();
            last.focus();
          } else if (!e.shiftKey && document.activeElement === last) {
            e.preventDefault();
            first.focus();
          }
        }
        return;
      }

      const tag = document.activeElement?.tagName;
      const isInteractive = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || tag === "BUTTON";

      if (e.key === " " && !isInteractive) {
        e.preventDefault();
        if (isPlayingVoice || isBusyResponding) {
          onInterrupt();
        } else {
          onToggleMute();
        }
      } else if ((e.key === "m" || e.key === "M") && tag !== "INPUT" && tag !== "TEXTAREA") {
        e.preventDefault();
        onToggleMute();
      } else if ((e.key === "c" || e.key === "C") && tag !== "INPUT" && tag !== "TEXTAREA") {
        e.preventDefault();
        setShowCaptions((prev) => !prev);
      } else if ((e.key === "e" || e.key === "E") && tag !== "INPUT" && tag !== "TEXTAREA") {
        e.preventDefault();
        onToggleEarShield();
      } else if (e.key === "Enter" && isUserSpeaking && !isInteractive) {
        e.preventDefault();
        submitTranscript();
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [
    isOpen,
    isMinimized,
    isEarShieldActive,
    onDisableEarShield,
    onToggleEarShield,
    onMinimize,
    isPlayingVoice,
    isBusyResponding,
    onInterrupt,
    onToggleMute,
    isUserSpeaking,
    submitTranscript,
  ]);

  if (!isOpen) return null;

  // ── Minimized Active-Call Bar (sits cleanly over chat without dropping the call) ──
  if (isMinimized) {
    return (
      <div
        role="region"
        aria-label="Active call with Satya"
        className="animate-fade-in fixed left-1/2 top-[calc(env(safe-area-inset-top)+62px)] z-40 w-[calc(100%-24px)] max-w-[440px] -translate-x-1/2 sm:top-[calc(env(safe-area-inset-top)+68px)]"
      >
        <div className="flex items-center justify-between gap-2 rounded-full border border-her-call-border bg-her-call-bg/95 py-1.5 pl-4 pr-1.5 text-her-call-ink shadow-[0_12px_32px_rgba(24,19,17,0.34)] backdrop-blur-md">
          <button
            type="button"
            onClick={onExpand}
            className="flex min-h-[44px] min-w-0 flex-1 items-center gap-2.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-her-accent/50 rounded-full"
            aria-label="Return to phone call with Satya"
          >
            <span
              className={`h-2 w-2 shrink-0 rounded-full ${
                isMuted
                  ? "bg-her-call-muted/50"
                  : isPlayingVoice
                  ? "bg-her-call-accent-glow animate-pulse"
                  : "bg-her-accent animate-breathe"
              }`}
            />
            <span className="font-serif text-[14px] font-light tracking-[0.06em] text-her-call-ink">
              Satya
            </span>
            <span className="font-mono text-[11px] tabular-nums text-her-call-muted">
              {formatDuration(callDuration)}
            </span>
            <span className="truncate text-[11px] font-light text-her-call-accent-glow/90">
              · {statusLabel}
            </span>
          </button>

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={handleMuteClick}
              aria-pressed={isMuted}
              aria-label={isMuted ? "Unmute microphone" : "Mute microphone"}
              className={`flex h-11 w-11 items-center justify-center rounded-full border transition-all active:scale-95 ${
                isMuted
                  ? "border-her-call-danger/50 bg-her-call-danger/20 text-[#F29B91]"
                  : "border-her-call-border bg-her-call-surface text-her-call-ink/85 hover:bg-her-call-surface-hover"
              }`}
            >
              {isMuted ? <MicOff className="h-4 w-4" strokeWidth={1.75} /> : <Mic className="h-4 w-4" strokeWidth={1.75} />}
            </button>
            <button
              type="button"
              onClick={handleEndCallClick}
              aria-label="End call"
              className="flex h-11 w-11 items-center justify-center rounded-full bg-her-call-danger text-her-call-ink transition-all hover:bg-her-call-danger-hover active:scale-95"
            >
              <PhoneOff className="h-4 w-4" strokeWidth={1.75} />
            </button>
          </div>
        </div>
      </div>
    );
  }

  // ── Full-Screen Nocturnal HER Phone Call Mode ──
  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby="phone-call-title"
      tabIndex={-1}
      className="animate-call-overlay fixed inset-0 z-50 flex flex-col justify-between overflow-hidden bg-her-call-bg text-her-call-ink outline-none"
    >
      {/* Subtle Candlelit Ambient Backdrop (harmonized terracotta warmth, zero harsh glare) */}
      <div className="pointer-events-none absolute inset-0 overflow-hidden" aria-hidden="true">
        <div
          className={`absolute left-1/2 top-[46%] h-[520px] w-[520px] -translate-x-1/2 -translate-y-1/2 rounded-full blur-[130px] transition-opacity duration-700 ${
            isMuted
              ? "bg-her-call-muted/10 opacity-40"
              : isBusyResponding || isTranscribing
              ? "bg-[#D48654]/14 opacity-90"
              : "bg-her-accent/14 opacity-100"
          }`}
        />
        <div className="absolute inset-0 bg-[radial-gradient(circle_at_center,transparent_38%,rgba(12,9,8,0.52)_100%)]" />
      </div>

      {/* ── Top Call Header (constrained width so desktop controls stay cohesive) ── */}
      <header className="relative z-10 mx-auto flex w-full max-w-lg items-center justify-between px-5 pt-[max(1.5rem,env(safe-area-inset-top))] pb-2 sm:px-8 sm:pt-8">
        {/* Left: Minimize back to chat (keeps call active) */}
        <button
          type="button"
          onClick={onMinimize}
          className="flex h-11 w-11 items-center justify-center rounded-full border border-her-call-border bg-her-call-surface/75 text-her-call-ink/80 transition-all duration-200 hover:bg-her-call-surface-hover hover:text-her-call-ink active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-her-accent/50"
          title="Minimize call to chat (Esc)"
          aria-label="Minimize call to chat"
        >
          <ChevronDown className="h-5 w-5" strokeWidth={1.6} />
        </button>

        {/* Center: Contact Identity & Live Status */}
        <div className="flex flex-col items-center text-center">
          <div className="flex items-center gap-2">
            <span
              className={`h-[7px] w-[7px] rounded-full transition-colors duration-300 ${
                isMuted
                  ? "bg-her-call-muted/50"
                  : isPlayingVoice
                  ? "bg-her-call-accent-glow animate-pulse"
                  : "bg-her-accent animate-breathe"
              }`}
              aria-hidden="true"
            />
            <h1
              id="phone-call-title"
              className="font-serif text-[21px] font-light tracking-[0.12em] text-her-call-ink sm:text-[23px]"
            >
              Satya
            </h1>
          </div>

          <div
            className="mt-1 flex items-center gap-2 text-[12px] font-light tracking-[0.06em] text-her-call-muted"
            aria-live="polite"
          >
            {callStatus === "connecting" ? (
              <span className="text-her-call-accent-glow animate-soft-pulse">calling…</span>
            ) : (
              <>
                <span className="font-mono tabular-nums text-her-call-ink/85">
                  {formatDuration(callDuration)}
                </span>
                <span aria-hidden="true" className="opacity-45">
                  ·
                </span>
                <span
                  className={`font-normal transition-colors duration-300 ${
                    isMuted
                      ? "text-[#E69A90]"
                      : isPlayingVoice || isUserSpeaking
                      ? "text-her-call-accent-glow"
                      : "text-her-call-muted"
                  }`}
                >
                  {statusLabel}
                </span>
              </>
            )}
          </div>
        </div>

        {/* Right: Minimal Ear-Shield Blackout Toggle (OLED #000000 cheek guard, keeps dock clutter-free) */}
        <button
          type="button"
          onClick={handleEarShieldClick}
          aria-pressed={isEarShieldActive}
          title="Ear shield — dim screen for cheek guard (E)"
          aria-label="Enable ear shield blackout mode"
          className="flex h-11 w-11 items-center justify-center rounded-full border border-her-call-border bg-her-call-surface/75 text-her-call-ink/80 transition-all duration-200 hover:bg-her-call-surface-hover hover:text-her-call-ink active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-her-accent/50"
        >
          <Ear className="h-[18px] w-[18px]" strokeWidth={1.6} />
        </button>
      </header>

      {/* ── Main Center Stage: AudioAura & Live Subtitles ── */}
      <main className="relative z-10 mx-auto flex w-full max-w-lg flex-1 flex-col items-center justify-center px-6 py-2">
        {/* Mic Permission Prompt */}
        {micPermission === "prompt" && (
          <div className="animate-fade-in mb-4 max-w-sm rounded-2xl border border-her-call-border bg-her-call-surface/90 p-4 text-center backdrop-blur-md">
            <p className="text-[13px] font-medium text-her-call-ink">microphone access needed</p>
            <p className="mt-1 text-[12px] font-light text-her-call-muted">
              allow your mic so satya can hear you on the call.
            </p>
            <button
              type="button"
              onClick={async () => {
                const ok = await onRequestMicPermission();
                if (ok) startListening();
              }}
              className="mt-3 inline-flex min-h-[40px] items-center gap-2 rounded-full bg-her-accent px-5 py-2 text-[12px] font-normal tracking-[0.04em] text-her-call-ink transition-all hover:bg-her-accent-hover active:scale-95"
            >
              <Mic className="h-3.5 w-3.5" strokeWidth={1.75} />
              allow microphone
            </button>
          </div>
        )}

        {/* Mic Permission Denied */}
        {micPermission === "denied" && (
          <div className="animate-fade-in mb-4 max-w-sm rounded-2xl border border-her-call-danger/35 bg-[#2A1816]/90 p-4 text-center backdrop-blur-md">
            <p className="text-[13px] font-medium text-[#F5B7AE]">microphone blocked</p>
            <p className="mt-1 text-[12px] font-light text-[#E6C5BF]">
              allow microphone access in your browser bar to speak on the call.
            </p>
            <button
              type="button"
              onClick={() => onRequestMicPermission()}
              className="mt-3 inline-flex min-h-[44px] items-center gap-1.5 rounded-full border border-her-call-border bg-her-call-surface px-5 py-2 text-[12px] text-her-call-ink transition-all hover:bg-her-call-surface-hover"
            >
              <Mic className="h-3.5 w-3.5" strokeWidth={1.75} />
              try again
            </button>
          </div>
        )}

        {/* Transient Error Notice (STT / TTS recovery) */}
        {errorMessage && micPermission !== "denied" && (
          <div
            role="alert"
            className="animate-fade-in mb-3 flex max-w-sm items-center gap-2 rounded-full border border-her-call-danger/35 bg-[#2A1816]/85 px-4 py-2 text-[12px] font-light text-[#F2BEB6] backdrop-blur-md"
          >
            <AlertCircle className="h-3.5 w-3.5 shrink-0" strokeWidth={1.75} />
            <span>{errorMessage}</span>
          </div>
        )}

        {/* Accessible Interactive AudioAura Button (single-fire tap, zero bubble bug) */}
        <button
          type="button"
          onClick={handleOrbTap}
          aria-label={
            isPlayingVoice || isBusyResponding
              ? "Tap to interrupt Satya"
              : isMuted
              ? "Microphone is muted"
              : "Audio presence orb — tap to speak"
          }
          className="group relative my-1 flex items-center justify-center rounded-full transition-transform duration-300 active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-her-accent/45"
        >
          <AudioAura
            state={auraState}
            getAudioBands={getVoiceBands}
            getMicBands={getMicBands}
            size={auraSize}
            paused={isEarShieldActive}
          />
          {isPlayingVoice && !hasSeenInterruptHint && (
            <span className="animate-fade-in pointer-events-none absolute -bottom-1 rounded-full border border-her-call-border bg-her-call-surface/85 px-3 py-1 text-[11px] font-light tracking-[0.04em] text-her-call-muted backdrop-blur-sm">
              tap orb to interrupt
            </span>
          )}
        </button>

        {/* Live Captions / Quiet State Area */}
        <div
          aria-live="polite"
          className="mt-2 flex min-h-[76px] w-full max-w-md flex-col items-center justify-center px-4 text-center sm:mt-4 sm:min-h-[96px]"
        >
          {showCaptions ? (
            isPlayingVoice && currentVoiceSentence ? (
              <p
                key={currentVoiceSentence}
                className="animate-caption-in font-serif text-[18px] font-light italic leading-[1.6] text-her-call-ink/95 sm:text-[20px]"
              >
                “{currentVoiceSentence}”
              </p>
            ) : isTranscribing ? (
              <p
                key="transcribing"
                className="animate-caption-in text-[13px] font-light tracking-[0.04em] text-her-call-accent-glow/90 animate-soft-pulse"
              >
                hearing you…
              </p>
            ) : isBusyResponding ? (
              <div key="thinking" className="animate-caption-in flex flex-col items-center gap-2">
                {userTranscript && (
                  <p className="max-w-sm text-[13px] font-light leading-relaxed text-her-call-muted/80">
                    “{userTranscript}”
                  </p>
                )}
                <p className="text-[12.5px] font-light tracking-[0.06em] text-her-call-accent-glow/90 animate-soft-pulse">
                  thinking…
                </p>
              </div>
            ) : isUserSpeaking ? (
              <div key="user-speaking" className="animate-caption-in flex flex-col items-center gap-2.5">
                <p className="text-[15px] font-light tracking-[0.03em] text-her-call-ink/90">
                  listening to you…
                </p>
                <button
                  type="button"
                  onClick={submitTranscript}
                  className="min-h-[44px] rounded-full border border-her-accent/45 bg-her-accent/20 px-5 py-2 text-[12px] font-normal tracking-[0.05em] text-her-call-ink transition-all hover:bg-her-accent/35 active:scale-95"
                >
                  send now
                </button>
              </div>
            ) : isMuted ? (
              <p key="muted" className="animate-caption-in text-[13px] font-light tracking-[0.04em] text-[#E69A90]">
                microphone muted
              </p>
            ) : isListening ? (
              <p key="listening" className="animate-caption-in text-[13px] font-light tracking-[0.05em] text-her-call-muted">
                speak freely
              </p>
            ) : (
              <button
                type="button"
                onClick={startListening}
                className="text-[13px] font-light tracking-[0.04em] text-her-call-muted transition-colors hover:text-her-call-ink"
              >
                paused · tap to resume
              </button>
            )
          ) : (
            <p className="text-[12px] font-light tracking-[0.08em] text-her-call-muted/70">
              {isMuted ? "microphone muted" : isPlayingVoice ? "speaking" : statusLabel}
            </p>
          )}
        </div>
      </main>

      {/* ── Bottom Call Dock (clean utility pair + safely separated End Call) ── */}
      <footer className="relative z-10 mx-auto flex w-full max-w-md flex-col items-center px-6 pt-2 pb-[max(2rem,env(safe-area-inset-bottom))]">
        {/* Secondary Utility Controls */}
        <div className="flex items-center justify-center gap-10">
          {/* Mute / Unmute */}
          <button
            type="button"
            onClick={handleMuteClick}
            aria-pressed={isMuted}
            title={isMuted ? "Unmute microphone (M)" : "Mute microphone (M)"}
            className="group flex flex-col items-center gap-2 focus-visible:outline-none"
          >
            <div className="relative flex h-14 w-14 items-center justify-center">
              {/* Subtle reactive mic-level hairline ring while unmuted */}
              <span
                ref={muteRingRef}
                aria-hidden="true"
                className="pointer-events-none absolute inset-0 rounded-full border border-her-accent/70 opacity-0 transition-opacity duration-100"
              />
              <div
                className={`relative flex h-14 w-14 items-center justify-center rounded-full border transition-all duration-200 group-active:scale-92 group-focus-visible:ring-2 group-focus-visible:ring-her-accent/60 ${
                  isMuted
                    ? "border-her-call-danger/55 bg-her-call-danger/22 text-[#F5A89E] shadow-[0_0_0_4px_rgba(200,64,50,0.12)]"
                    : "border-her-call-border bg-her-call-surface/90 text-her-call-ink/90 group-hover:bg-her-call-surface-hover group-hover:text-her-call-ink"
                }`}
              >
                {isMuted ? (
                  <MicOff className="h-5 w-5" strokeWidth={1.75} />
                ) : (
                  <Mic className="h-5 w-5" strokeWidth={1.75} />
                )}
              </div>
            </div>
            <span
              className={`text-[11.5px] font-light tracking-[0.06em] transition-colors ${
                isMuted ? "text-[#F0A49A]" : "text-her-call-muted group-hover:text-her-call-ink"
              }`}
            >
              {isMuted ? "unmute" : "mute"}
            </span>
          </button>

          {/* Captions Toggle */}
          <button
            type="button"
            onClick={() => setShowCaptions((prev) => !prev)}
            aria-pressed={showCaptions}
            title={showCaptions ? "Hide live captions (C)" : "Show live captions (C)"}
            className="group flex flex-col items-center gap-2 focus-visible:outline-none"
          >
            <div
              className={`flex h-14 w-14 items-center justify-center rounded-full border transition-all duration-200 group-active:scale-92 group-focus-visible:ring-2 group-focus-visible:ring-her-accent/60 ${
                showCaptions
                  ? "border-her-accent/50 bg-her-accent/18 text-her-call-ink shadow-[0_0_0_3px_rgba(201,110,90,0.1)]"
                  : "border-her-call-border bg-her-call-surface/60 text-her-call-muted group-hover:bg-her-call-surface-hover group-hover:text-her-call-ink"
              }`}
            >
              {showCaptions ? (
                <Captions className="h-5 w-5" strokeWidth={1.75} />
              ) : (
                <CaptionsOff className="h-5 w-5" strokeWidth={1.75} />
              )}
            </div>
            <span
              className={`text-[11.5px] font-light tracking-[0.06em] transition-colors ${
                showCaptions ? "text-her-call-ink/90" : "text-her-call-muted group-hover:text-her-call-ink"
              }`}
            >
              captions
            </span>
          </button>
        </div>

        {/* Safely Separated Destructive End Call Action */}
        <div className="mt-5 flex flex-col items-center sm:mt-7">
          <button
            type="button"
            onClick={handleEndCallClick}
            aria-label="End call"
            title="End phone call"
            className="group flex h-16 w-16 items-center justify-center rounded-full bg-her-call-danger text-her-call-ink shadow-[0_10px_28px_rgba(200,64,50,0.34)] ring-4 ring-her-call-danger/18 transition-all duration-200 hover:bg-her-call-danger-hover active:scale-94 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-her-call-ink/70"
          >
            <PhoneOff
              className="h-6 w-6 transition-transform duration-200 group-hover:scale-105"
              strokeWidth={1.85}
            />
          </button>
          <span className="mt-2 text-[11px] font-light tracking-[0.08em] text-her-call-muted">
            end call
          </span>
        </div>
      </footer>

      {/* ── Pure-Black (#000000) OLED Ear-Shield / Cheek-Guard Overlay ── */}
      {isEarShieldActive && (
        <div
          role="button"
          tabIndex={0}
          aria-label="Ear shield active — screen blacked out to prevent cheek touches. Double-tap to wake screen."
          onPointerDown={(e) => {
            e.preventDefault();
            e.stopPropagation();
          }}
          onPointerUp={handleEarShieldPointerUp}
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
          }}
          onTouchStart={(e) => {
            e.stopPropagation();
          }}
          onContextMenu={(e) => {
            e.preventDefault();
            e.stopPropagation();
          }}
          className="fixed inset-0 z-[60] flex touch-none select-none flex-col items-center justify-center bg-[#000000] outline-none"
          style={{ backgroundColor: "#000000" }}
        >
          <div
            className={`pointer-events-none flex flex-col items-center gap-2 transition-opacity duration-700 ${
              earShieldHintVisible ? "opacity-35" : "opacity-0"
            }`}
          >
            <Ear className="h-5 w-5 text-white/70" strokeWidth={1.5} aria-hidden="true" />
            <p className="text-[12px] font-light tracking-[0.08em] text-white/80">
              double-tap to wake screen
            </p>
          </div>
        </div>
      )}
    </div>
  );
}
