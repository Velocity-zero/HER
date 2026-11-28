"use client";

import { useEffect, useState, useCallback, useRef } from "react";
import AudioAura, { AuraState } from "./AudioAura";
import type { Message } from "@/lib/types";
import type { MicPermissionState } from "@/lib/use-speech-recognition";

export interface CallVoice {
  id: string;
  name: string;
  label: string;
  description: string;
  previewText: string;
}

export const CALL_VOICES: CallVoice[] = [
  {
    id: "en-US-AvaMultilingualNeural",
    name: "Ava",
    label: "Ava (Neural)",
    description: "Warm, intimate, breathy & emotionally expressive (Satya)",
    previewText: "Hey, I was just thinking about you.",
  },
  {
    id: "en-US-EmmaMultilingualNeural",
    name: "Emma",
    label: "Emma (Neural)",
    description: "Bright, cheerful, natural & upbeat conversational",
    previewText: "Hi! It's so lovely talking with you today.",
  },
  {
    id: "en-US-JennyNeural",
    name: "Jenny",
    label: "Jenny (Neural)",
    description: "Gentle, calm, soothing & clear companion",
    previewText: "I'm right here with you. Take your time.",
  },
  {
    id: "en-US-AriaNeural",
    name: "Aria",
    label: "Aria (Neural)",
    description: "Expressive, confident, lively & engaging",
    previewText: "That's fascinating! Tell me more about that.",
  },
  {
    id: "en-GB-SoniaNeural",
    name: "Sonia",
    label: "Sonia (Neural)",
    description: "Warm British accent, elegant & thoughtful",
    previewText: "Hello there. Wonderful to hear your voice.",
  },
  {
    id: "en-US-BrianMultilingualNeural",
    name: "Brian",
    label: "Brian (Neural)",
    description: "Deep, relaxed, warm & sincere (Male Companion)",
    previewText: "Hey, I'm glad you called. How are you doing today?",
  },
];

interface PhoneCallModalProps {
  isOpen: boolean;
  onClose: () => void;
  messages: Message[];
  isStreaming: boolean;
  isTyping: boolean;
  onSendMessage?: (text: string) => void;
  isPlayingVoice: boolean;
  isSynthesizingVoice?: boolean;
  currentVoiceSentence: string;
  selectedVoice: string;
  onChangeVoice: (voice: string) => void;
  stopVoice: () => void;
  onInterrupt?: () => void;
  onSpeakText?: (text: string) => void;
  getVoiceVolume: () => number;
  isListening?: boolean;
  isUserSpeaking?: boolean;
  isTranscribing?: boolean;
  isMuted?: boolean;
  onToggleMute?: () => void;
  userTranscript?: string;
  micPermission?: MicPermissionState;
  errorMessage?: string | null;
  onRequestMicPermission?: () => Promise<boolean>;
  startListening?: () => void;
  stopListening?: () => void;
  submitTranscript?: () => void;
  unlockAudio?: () => void;
  getMicVolume?: () => number;
}

export default function PhoneCallModal({
  isOpen,
  onClose,
  isStreaming,
  isTyping,
  isPlayingVoice,
  isSynthesizingVoice = false,
  currentVoiceSentence,
  selectedVoice,
  onChangeVoice,
  stopVoice,
  onInterrupt,
  getVoiceVolume,
  unlockAudio,
  isListening = false,
  isUserSpeaking = false,
  isTranscribing = false,
  isMuted: controlledMuted,
  onToggleMute,
  userTranscript = "",
  micPermission = "prompt",
  errorMessage = null,
  onRequestMicPermission,
  startListening,
  stopListening,
  submitTranscript,
  getMicVolume,
}: PhoneCallModalProps) {
  const [internalMuted, setInternalMuted] = useState(false);
  const isMuted = controlledMuted ?? internalMuted;
  const [showVoiceSelect, setShowVoiceSelect] = useState(false);
  const [showCaptions, setShowCaptions] = useState(true);
  const [callDuration, setCallDuration] = useState(0);
  const [callStatus, setCallStatus] = useState<"connecting" | "connected">("connecting");
  const [previewingVoice, setPreviewingVoice] = useState<string | null>(null);

  const durationTimerRef = useRef<NodeJS.Timeout | null>(null);
  const previewAudioRef = useRef<HTMLAudioElement | null>(null);
  const previewObjectUrlRef = useRef<string | null>(null);

  const stopPreviewAudio = useCallback(() => {
    if (previewAudioRef.current) {
      previewAudioRef.current.pause();
      previewAudioRef.current.currentTime = 0;
      previewAudioRef.current = null;
    }
    if (previewObjectUrlRef.current) {
      URL.revokeObjectURL(previewObjectUrlRef.current);
      previewObjectUrlRef.current = null;
    }
    setPreviewingVoice(null);
  }, []);

  // Manage call connection & timer lifecycle (mic start is owned by caller on user gesture)
  useEffect(() => {
    if (isOpen) {
      unlockAudio?.();
      setInternalMuted(false);
      setCallDuration(0);
      setCallStatus("connecting");

      // Short connection ramp (400ms) to feel like a real phone call connecting
      const connTimer = setTimeout(() => {
        setCallStatus("connected");
      }, 400);

      // Start duration counter
      durationTimerRef.current = setInterval(() => {
        setCallDuration((prev) => prev + 1);
      }, 1000);

      return () => {
        clearTimeout(connTimer);
        if (durationTimerRef.current) clearInterval(durationTimerRef.current);
      };
    } else {
      setCallDuration(0);
      setCallStatus("connecting");
      if (durationTimerRef.current) {
        clearInterval(durationTimerRef.current);
        durationTimerRef.current = null;
      }
      stopListening?.();
      stopVoice();
      stopPreviewAudio();
      setShowVoiceSelect(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen]);

  // Format call duration MM:SS
  const formatDuration = (totalSeconds: number): string => {
    const mins = Math.floor(totalSeconds / 60);
    const secs = totalSeconds % 60;
    return `${mins.toString().padStart(2, "0")}:${secs.toString().padStart(2, "0")}`;
  };

  const isBusyResponding = isTyping || isStreaming || isSynthesizingVoice;

  // Determine active aura visual state
  let auraState: AuraState = "idle";
  if (isPlayingVoice) {
    auraState = "speaking";
  } else if (isBusyResponding || isTranscribing) {
    auraState = "thinking";
  } else if (isUserSpeaking || isListening) {
    auraState = "listening";
  }

  // Handle tap anywhere on background/aura to interrupt or wake mic
  const handleTapToInterrupt = useCallback(() => {
    unlockAudio?.();
    if (isPlayingVoice || isBusyResponding) {
      if (onInterrupt) {
        onInterrupt();
      } else {
        stopVoice();
      }
    } else if (!isListening && !isMuted) {
      startListening?.();
    }
  }, [unlockAudio, isPlayingVoice, isBusyResponding, onInterrupt, stopVoice, isListening, isMuted, startListening]);

  const toggleMute = useCallback(() => {
    if (onToggleMute) {
      onToggleMute();
      return;
    }
    setInternalMuted((prev) => {
      const next = !prev;
      if (next) {
        stopListening?.();
      } else {
        startListening?.();
      }
      return next;
    });
  }, [onToggleMute, startListening, stopListening]);

  // Keyboard shortcuts: Escape to end call, Space to mute/unmute or interrupt
  useEffect(() => {
    if (!isOpen) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      } else if (e.key === " " && document.activeElement?.tagName !== "INPUT") {
        e.preventDefault();
        if (isPlayingVoice || isBusyResponding) {
          handleTapToInterrupt();
        } else {
          toggleMute();
        }
      } else if (e.key === "Enter" && isUserSpeaking && document.activeElement?.tagName !== "INPUT") {
        e.preventDefault();
        submitTranscript?.();
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isOpen, onClose, isPlayingVoice, isBusyResponding, handleTapToInterrupt, toggleMute, isUserSpeaking, submitTranscript]);


  const handleSelectVoice = useCallback(
    (voiceId: string) => {
      unlockAudio?.();
      onChangeVoice(voiceId);
      setShowVoiceSelect(false);
      stopPreviewAudio();
    },
    [onChangeVoice, unlockAudio, stopPreviewAudio]
  );

  const handlePreviewVoice = useCallback(
    async (e: React.MouseEvent, voice: CallVoice) => {
      e.stopPropagation();
      e.preventDefault();
      unlockAudio?.();

      // If already playing this voice, stop it
      if (previewingVoice === voice.id) {
        stopPreviewAudio();
        return;
      }

      stopPreviewAudio();
      setPreviewingVoice(voice.id);

      const playAudioUrl = (url: string, isObjectUrl: boolean) => {
        const audio = new Audio(url);
        previewAudioRef.current = audio;
        if (isObjectUrl) previewObjectUrlRef.current = url;

        const finish = () => {
          setPreviewingVoice((curr) => (curr === voice.id ? null : curr));
          if (previewAudioRef.current === audio) previewAudioRef.current = null;
          if (isObjectUrl && previewObjectUrlRef.current === url) {
            URL.revokeObjectURL(url);
            previewObjectUrlRef.current = null;
          }
        };

        audio.onended = finish;
        audio.onerror = finish;
        const playPromise = audio.play();
        if (playPromise !== undefined) {
          playPromise.catch(finish);
        }
      };

      // Synthesize live preview via /api/tts so preview text matches current persona (cached server-side)
      try {
        const res = await fetch("/api/tts", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text: voice.previewText, voice: voice.id }),
        });
        if (res.ok) {
          const blob = await res.blob();
          if (blob.size > 0) {
            const objUrl = URL.createObjectURL(blob);
            playAudioUrl(objUrl, true);
            return;
          }
        }
      } catch {
        // Fall back to static preview asset (non-Ava) or SpeechSynthesis
      }

      const voiceKey = voice.name.toLowerCase();
      if (voiceKey !== "ava") {
        playAudioUrl(`/audio/previews/${voiceKey}.mp3`, false);
        return;
      }

      // Final fallback: browser SpeechSynthesis
      if (typeof window !== "undefined" && "speechSynthesis" in window) {
        const utter = new SpeechSynthesisUtterance(voice.previewText);
        utter.onend = () => setPreviewingVoice((curr) => (curr === voice.id ? null : curr));
        utter.onerror = () => setPreviewingVoice((curr) => (curr === voice.id ? null : curr));
        window.speechSynthesis.cancel();
        window.speechSynthesis.speak(utter);
      } else {
        setPreviewingVoice(null);
      }
    },
    [previewingVoice, unlockAudio, stopPreviewAudio]
  );

  // Active voice display name
  const currentVoiceObj = CALL_VOICES.find((v) => v.id === selectedVoice || selectedVoice.includes(v.name)) || CALL_VOICES[0];

  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex flex-col justify-between bg-[#140F0D] text-[#F5EDE6] transition-opacity duration-300 overflow-hidden"
      onClick={handleTapToInterrupt}
    >
      {/* ── Ambient Warm Lighting Glow (inspired by Spike Jonze's HER) ── */}
      <div className="pointer-events-none absolute inset-0 overflow-hidden">
        <div className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-[550px] h-[550px] rounded-full bg-gradient-to-tr from-[#C95D4A]/15 via-[#E68A6E]/10 to-transparent blur-[120px]" />
        <div className="absolute top-10 left-1/2 -translate-x-1/2 w-[350px] h-[200px] rounded-full bg-[#B34332]/10 blur-[90px]" />
      </div>

      {/* ── Top Call Header ── */}
      <header
        className="relative z-10 flex items-center justify-between px-5 pt-6 pb-2 sm:px-10 sm:pt-8"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Left: End call & return to chat */}
        <button
          type="button"
          onClick={onClose}
          className="flex h-10 w-10 items-center justify-center rounded-full bg-white/5 border border-white/10 text-white/70 hover:bg-white/10 hover:text-white transition-all active:scale-95"
          title="End call & return to chat (Esc)"
          aria-label="End call and return to chat"
        >
          <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="currentColor" className="h-5 w-5">
            <path fillRule="evenodd" d="M12.79 5.23a.75.75 0 01-.02 1.06L8.832 10l3.938 3.71a.75.75 0 11-1.04 1.08l-4.5-4.25a.75.75 0 010-1.08l4.5-4.25a.75.75 0 011.06.02z" clipRule="evenodd" />
          </svg>
        </button>

        {/* Center: Contact Info & Call Status */}
        <div className="flex flex-col items-center text-center">
          <div className="flex items-center gap-2">
            <h1 className="text-xl sm:text-2xl font-light tracking-[0.12em] text-white/95 font-serif">
              Satyabhama
            </h1>
            <span className="flex h-2 w-2 rounded-full bg-[#E06D53] animate-pulse" />
          </div>

          <div className="mt-1 flex items-center gap-2 text-xs font-light tracking-wider text-white/50">
            {callStatus === "connecting" ? (
              <span className="text-[#E0856E] animate-pulse">calling…</span>
            ) : (
              <>
                <span className="font-mono text-white/80">{formatDuration(callDuration)}</span>
                <span>·</span>
                <span className="text-[#E06D53]/90 font-medium">
                  {isPlayingVoice
                    ? "speaking"
                    : isTranscribing
                    ? "hearing you…"
                    : isBusyResponding
                    ? "thinking"
                    : isMuted
                    ? "muted"
                    : isUserSpeaking
                    ? "listening"
                    : isListening
                    ? "connected"
                    : "tap to talk"}
                </span>
              </>
            )}
          </div>
        </div>

        {/* Right: Voice Settings Button (Mobile & Desktop Accessible) */}
        <div>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              unlockAudio?.();
              setShowVoiceSelect(true);
            }}
            className="flex items-center gap-1.5 rounded-full bg-white/10 border border-white/20 px-3 py-1.5 text-xs text-white hover:bg-white/15 active:scale-95 transition-all shadow-sm"
            title="Switch Satya's voice"
          >
            <span className="text-[11px] font-medium tracking-wide">
              {currentVoiceObj.name}
            </span>
            <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="currentColor" className="h-3 w-3 opacity-70">
              <path fillRule="evenodd" d="M5.23 7.21a.75.75 0 011.06.02L10 11.168l3.71-3.938a.75.75 0 111.08 1.04l-4.25 4.5a.75.75 0 01-1.08 0l-4.25-4.5a.75.75 0 01.02-1.06z" clipRule="evenodd" />
            </svg>
          </button>
        </div>
      </header>

      {/* ── Main Call Center: Luminous Breathing Audio Aura & Live Subtitles ── */}
      <main className="relative z-10 flex flex-1 flex-col items-center justify-center px-6 py-2 overflow-y-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden max-w-xl mx-auto w-full">
        {/* Permission Request Needed Notice */}
        {micPermission === "prompt" && (
          <div
            className="mb-4 max-w-sm rounded-2xl bg-white/10 border border-white/15 p-4 text-center backdrop-blur-md animate-fade-in"
            onClick={(e) => e.stopPropagation()}
          >
            <p className="font-medium text-sm text-[#F0947D]">Microphone Access Needed</p>
            <p className="text-xs text-white/70 mt-1">
              Tap below so Satya can hear your voice on the call.
            </p>
            <button
              type="button"
              onClick={async (e) => {
                e.stopPropagation();
                const ok = await onRequestMicPermission?.();
                if (ok) startListening?.();
              }}
              className="mt-3 inline-flex items-center gap-2 rounded-full bg-[#C95D4A] px-5 py-2 text-xs font-medium text-white shadow-lg hover:bg-[#B34332] active:scale-95 transition-all"
            >
              🎙️ Allow Microphone
            </button>
          </div>
        )}

        {/* Permission Blocked Notice */}
        {micPermission === "denied" && (
          <div
            className="mb-4 max-w-sm rounded-2xl bg-rose-950/40 border border-rose-500/30 p-4 text-center text-xs text-rose-200 backdrop-blur-md animate-fade-in"
            onClick={(e) => e.stopPropagation()}
          >
            <p className="font-semibold text-rose-200">Microphone Blocked</p>
            <p className="text-[11px] text-rose-300/80 mt-1">
              Please allow microphone access in your browser address bar to speak on the call.
            </p>
            {onRequestMicPermission && (
              <button
                type="button"
                onClick={() => onRequestMicPermission()}
                className="mt-2.5 inline-flex items-center gap-1.5 rounded-full bg-white/10 px-3.5 py-1.5 text-xs text-white hover:bg-white/20 transition-all"
              >
                🎙️ Request Access Again
              </button>
            )}
          </div>
        )}

        {/* Error notice (mic unsupported / STT failure) */}
        {errorMessage && micPermission !== "denied" && (
          <div
            role="alert"
            className="mb-4 max-w-sm rounded-2xl bg-rose-950/40 border border-rose-500/30 px-4 py-3 text-center text-xs text-rose-200 backdrop-blur-md"
            onClick={(e) => e.stopPropagation()}
          >
            <p className="text-[11px] text-rose-200/90">{errorMessage}</p>
          </div>
        )}

        {/* The Iconic Breathing Audio Aura */}
        <div
          className="relative my-2 sm:my-4 cursor-pointer active:scale-95 transition-transform duration-300"
          onClick={handleTapToInterrupt}
          title="Tap to speak or interrupt"
        >
          <AudioAura
            state={auraState}
            getAudioVolume={getVoiceVolume}
            getMicVolume={getMicVolume || (() => 0.15)}
            size={280}
          />
        </div>

        {/* Live Subtitles / Spoken Captions */}
        {showCaptions && (
          <div className="mt-3 min-h-[90px] max-w-md w-full text-center flex flex-col items-center justify-center px-4">
            {isPlayingVoice ? (
              <p className="text-base sm:text-lg font-light text-white/95 leading-relaxed italic font-serif">
                “{currentVoiceSentence}”
              </p>
            ) : isTranscribing ? (
              <p className="text-sm sm:text-base font-light text-[#F2B5A5]/80 leading-relaxed animate-pulse">
                transcribing what you said…
              </p>
            ) : isBusyResponding ? (
              <div className="flex flex-col items-center gap-1.5">
                {userTranscript && (
                  <p className="text-xs sm:text-sm font-light text-white/45 leading-relaxed">
                    “{userTranscript}”
                  </p>
                )}
                <p className="text-xs sm:text-sm font-light text-[#E0856E]/80 tracking-wide animate-pulse">
                  thinking…
                </p>
              </div>
            ) : isUserSpeaking ? (
              <div className="flex flex-col items-center gap-2">
                <p className="text-base sm:text-lg font-normal text-[#F2B5A5] leading-relaxed animate-pulse">
                  listening to you…
                </p>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    submitTranscript?.();
                  }}
                  className="rounded-full bg-[#C95D4A]/80 hover:bg-[#C95D4A] px-3.5 py-1 text-[11px] text-white/90 shadow transition-all active:scale-95"
                >
                  Send ↵
                </button>
              </div>
            ) : isListening && !isMuted ? (
              <p className="text-xs sm:text-sm font-light text-white/40 tracking-wide">
                speak freely · listening
              </p>
            ) : isMuted ? (
              <p className="text-xs sm:text-sm font-light text-rose-300/60 tracking-wide">
                microphone muted · tap unmute below
              </p>
            ) : (
              <div
                onClick={(e) => {
                  e.stopPropagation();
                  startListening?.();
                }}
                className="cursor-pointer group flex flex-col items-center gap-1"
              >
                <p className="text-xs sm:text-sm font-light text-white/50 tracking-wide group-hover:text-white/80 transition-colors">
                  listening paused · tap to speak
                </p>
              </div>
            )}
          </div>
        )}
      </main>

      {/* ── Call Controls Bar (Phone Call Keypad Grid) ── */}
      <footer
        className="relative z-10 flex flex-col items-center px-6 pb-8 pt-3 max-w-md mx-auto w-full"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Circular Action Buttons */}
        <div className="flex items-center justify-center gap-7 sm:gap-9 mb-4">
          {/* 1. Mute Button */}
          <button
            type="button"
            onClick={toggleMute}
            className={`flex flex-col items-center gap-1.5 transition-all active:scale-90 ${
              isMuted ? "text-rose-400" : "text-white/75 hover:text-white"
            }`}
            title={isMuted ? "Unmute microphone (Space)" : "Mute microphone (Space)"}
          >
            <div
              className={`flex h-13 w-13 items-center justify-center rounded-full border transition-all ${
                isMuted
                  ? "bg-rose-500/20 border-rose-500/40 text-rose-400 ring-4 ring-rose-500/10"
                  : "bg-white/10 border-white/15 hover:bg-white/15"
              }`}
            >
              {isMuted ? (
                <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="currentColor" className="h-5 w-5">
                  <path d="M10 2a3 3 0 00-3 3v4.293l4.854 4.853A3 3 0 0013 9.293V5a3 3 0 00-3-3zM4.22 3.22a.75.75 0 00-1.06 1.06l13.5 13.5a.75.75 0 101.06-1.06L4.22 3.22zM8.5 13.793l1.5 1.5V17h-2a.75.75 0 000 1.5h4a.75.75 0 000-1.5h-2v-1.707l.793-.793A4.5 4.5 0 015.5 10a.75.75 0 00-1.5 0 6 6 0 005.25 5.95v-2.157z" />
                </svg>
              ) : (
                <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="currentColor" className="h-5 w-5">
                  <path d="M10 2a3 3 0 00-3 3v5a3 3 0 006 0V5a3 3 0 00-3-3z" />
                  <path d="M5.5 9.5a.75.75 0 00-1.5 0 6 6 0 005.25 5.95V17h-2a.75.75 0 000 1.5h5.5a.75.75 0 000-1.5h-2v-1.55A6 6 0 0016 9.5a.75.75 0 00-1.5 0 4.5 4.5 0 01-9 0z" />
                </svg>
              )}
            </div>
            <span className="text-[11px] font-light tracking-wider opacity-75">
              {isMuted ? "unmute" : "mute"}
            </span>
          </button>

          {/* 2. Voice Drawer Toggle */}
          <button
            type="button"
            onClick={() => setShowVoiceSelect(true)}
            className="flex flex-col items-center gap-1.5 transition-all active:scale-90 text-white/75 hover:text-white"
            title="Change voice"
          >
            <div className="flex h-13 w-13 items-center justify-center rounded-full border border-white/15 bg-white/10 hover:bg-white/15 transition-all">
              <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="currentColor" className="h-5 w-5">
                <path d="M7 4a3 3 0 016 0v6a3 3 0 11-6 0V4z" />
                <path d="M5.5 9.643a.75.75 0 00-1.5 0V10c0 3.06 2.29 5.585 5.25 5.954V17.5h-1.5a.75.75 0 000 1.5h4.5a.75.75 0 000-1.5h-1.5v-1.546A6.001 6.001 0 0016 10v-.357a.75.75 0 00-1.5 0V10a4.5 4.5 0 01-9 0v-.357z" />
              </svg>
            </div>
            <span className="text-[11px] font-light tracking-wider opacity-75">
              voice
            </span>
          </button>

          {/* 3. Live Captions (CC) toggle */}
          <button
            type="button"
            onClick={() => setShowCaptions((prev) => !prev)}
            className={`flex flex-col items-center gap-1.5 transition-all active:scale-90 ${
              showCaptions ? "text-white/90" : "text-white/40 hover:text-white/70"
            }`}
            title="Toggle live captions"
          >
            <div
              className={`flex h-13 w-13 items-center justify-center rounded-full border transition-all ${
                showCaptions
                  ? "bg-white/20 border-white/30 text-white"
                  : "bg-white/5 border-white/10 text-white/40 hover:bg-white/10"
              }`}
            >
              <span className="text-xs font-bold tracking-tight">CC</span>
            </div>
            <span className="text-[11px] font-light tracking-wider opacity-75">
              captions
            </span>
          </button>
        </div>

        {/* ── Prominent Circular Red End Call Button ── */}
        <div className="mt-2 flex flex-col items-center">
          <button
            type="button"
            onClick={onClose}
            className="group flex h-16 w-16 items-center justify-center rounded-full bg-[#D1392B] hover:bg-[#BA2F22] text-white shadow-2xl shadow-[#D1392B]/40 ring-4 ring-[#D1392B]/20 active:scale-95 transition-all duration-200"
            title="End phone call (Esc)"
            aria-label="End call"
          >
            {/* Phone receiver handset facing downwards (hangup) */}
            <svg
              xmlns="http://www.w3.org/2000/svg"
              viewBox="0 0 24 24"
              fill="currentColor"
              className="h-7 w-7 transition-transform group-hover:scale-105"
            >
              <path d="M4.5 4.5a3 3 0 00-3 3v1a16.5 16.5 0 0016.5 16.5h1a3 3 0 003-3v-3.5a1.5 1.5 0 00-1.12-1.455l-4.5-1.125a1.5 1.5 0 00-1.59.575l-1.42 1.893a12.036 12.036 0 01-5.773-5.773l1.893-1.42a1.5 1.5 0 00.575-1.59l-1.125-4.5A1.5 1.5 0 007.5 4.5H4.5z" />
            </svg>
          </button>
          <span className="mt-2 text-[11px] font-light tracking-widest uppercase text-white/40">
            End Call
          </span>
        </div>
      </footer>

      {/* ── Responsive Mobile Voice Selector Drawer / Modal ── */}
      {showVoiceSelect && (
        <div
          className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/75 backdrop-blur-md animate-fade-in"
          onClick={() => setShowVoiceSelect(false)}
        >
          <div
            className="w-full sm:max-w-md max-h-[85vh] sm:max-h-[80vh] flex flex-col rounded-t-3xl sm:rounded-3xl bg-[#1C1411] border border-white/15 p-5 shadow-2xl animate-slide-up"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Drawer Header */}
            <div className="flex items-center justify-between pb-3 border-b border-white/10">
              <div>
                <h2 className="text-base font-semibold text-white tracking-wide">
                  Satya&apos;s Voice
                </h2>
                <p className="text-xs text-white/50 mt-0.5">
                  Tap any voice to select for the call
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowVoiceSelect(false)}
                className="flex h-8 w-8 items-center justify-center rounded-full bg-white/10 text-white/70 hover:bg-white/20 active:scale-95"
              >
                ✕
              </button>
            </div>

            {/* Voice List */}
            <div className="overflow-y-auto py-3 space-y-2 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
              {CALL_VOICES.map((voice) => {
                const isSelected = selectedVoice === voice.id || selectedVoice.includes(voice.name);
                const isPreviewing = previewingVoice === voice.id;

                return (
                  <div
                    key={voice.id}
                    onClick={() => handleSelectVoice(voice.id)}
                    role="button"
                    tabIndex={0}
                    className={`flex items-center justify-between rounded-2xl p-3.5 transition-all cursor-pointer active:scale-[0.98] ${
                      isSelected
                        ? "bg-[#C95D4A] text-white shadow-lg shadow-[#C95D4A]/25 ring-2 ring-white/30"
                        : "bg-white/5 text-white/90 hover:bg-white/10 border border-white/5"
                    }`}
                  >
                    <div className="flex-1 pr-3">
                      <div className="flex items-center gap-2">
                        <span className="font-semibold text-sm">{voice.label}</span>
                        {isSelected && (
                          <span className="rounded-full bg-white/25 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider text-white">
                            Selected
                          </span>
                        )}
                      </div>
                      <div className={`text-xs mt-1 ${isSelected ? "text-white/90" : "text-white/60"}`}>
                        {voice.description}
                      </div>
                    </div>

                    {/* Preview Play Button */}
                    <button
                      type="button"
                      onClick={(e) => handlePreviewVoice(e, voice)}
                      title={isPreviewing ? "Stop audio preview" : "Listen to sample"}
                      className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-full transition-all active:scale-90 ${
                        isSelected
                          ? "bg-white/25 text-white hover:bg-white/35"
                          : "bg-white/10 text-white/80 hover:bg-white/20 hover:text-white"
                      }`}
                    >
                      {isPreviewing ? (
                        <span className="flex h-3 w-3 rounded-sm bg-white animate-pulse" />
                      ) : (
                        <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="currentColor" className="h-4 w-4 ml-0.5">
                          <path d="M6.3 2.841A1.5 1.5 0 004 4.11V15.89a1.5 1.5 0 002.3 1.269l9.344-5.89a1.5 1.5 0 000-2.538L6.3 2.84z" />
                        </svg>
                      )}
                    </button>
                  </div>
                );
              })}
            </div>

            {/* Done button */}
            <div className="pt-2">
              <button
                type="button"
                onClick={() => setShowVoiceSelect(false)}
                className="w-full rounded-2xl bg-white/10 py-3 text-xs font-medium text-white hover:bg-white/15 active:scale-98 transition-all"
              >
                Done
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
