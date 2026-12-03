"use client";

import { useState, useRef, useEffect, useCallback, type MutableRefObject } from "react";
import type { Message } from "@/lib/types";
import { useVoicePlayer } from "@/lib/use-voice-player";
import { useSpeechRecognition, type VoiceEmotion } from "@/lib/use-speech-recognition";
import {
  CallWakeLockController,
  startProximitySensorIfSupported,
} from "@/lib/call-wake-lock";
import { resetCallLatencyTurn } from "@/lib/call-latency-profiler";

interface UsePhoneCallOptions {
  messagesRef: MutableRefObject<Message[]>;
  abortRef: MutableRefObject<AbortController | null>;
  onVoiceTranscript: (text: string, emotion?: VoiceEmotion) => void;
  onCallEnd?: () => void;
}

/**
 * usePhoneCall — Encapsulates Phone Call Mode lifecycle, minimize-to-pill state,
 * Screen Wake Lock (full-screen + minimized), progressive ProximitySensor + manual
 * OLED ear-shield blackout, call duration timer, gapless VoicePlayer, lazy Silero VAD
 * speech capture, TTS connection warmup, and lossless acoustic barge-in.
 */
export function usePhoneCall({
  messagesRef,
  abortRef,
  onVoiceTranscript,
  onCallEnd,
}: UsePhoneCallOptions) {
  const [isCallOpen, setIsCallOpen] = useState(false);
  const [isCallMinimized, setIsCallMinimized] = useState(false);
  const [isCallMuted, setIsCallMuted] = useState(false);
  const [isEarShieldActive, setIsEarShieldActive] = useState(false);
  const [callDuration, setCallDuration] = useState(0);
  const [callStatus, setCallStatus] = useState<"connecting" | "connected">("connecting");
  const [speakingMessageId, setSpeakingMessageId] = useState<string | null>(null);

  const isCallOpenRef = useRef(false);
  const isCallMinimizedRef = useRef(false);
  const isCallMutedRef = useRef(false);
  const callGreetingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastDetectedVoiceEmotionRef = useRef<VoiceEmotion | undefined>(undefined);
  const wakeLockRef = useRef<CallWakeLockController | null>(null);

  const onVoiceTranscriptRef = useRef(onVoiceTranscript);
  const onCallEndRef = useRef(onCallEnd);
  useEffect(() => {
    onVoiceTranscriptRef.current = onVoiceTranscript;
    onCallEndRef.current = onCallEnd;
  }, [onVoiceTranscript, onCallEnd]);

  // Call duration & brief connection ramp (persists cleanly while minimized!)
  useEffect(() => {
    if (!isCallOpen) return;

    const connTimer = setTimeout(() => setCallStatus("connected"), 260);
    const tickTimer = setInterval(() => {
      setCallDuration((prev) => prev + 1);
    }, 1000);

    return () => {
      clearTimeout(connTimer);
      clearInterval(tickTimer);
    };
  }, [isCallOpen]);

  const voicePlayer = useVoicePlayer({
    onPlaybackEnd: () => {
      setSpeakingMessageId(null);
      if (isCallOpenRef.current && !isCallMutedRef.current) {
        speechRecRef.current.startListening();
      }
    },
  });
  const voicePlayerRef = useRef(voicePlayer);
  useEffect(() => {
    voicePlayerRef.current = voicePlayer;
  }, [voicePlayer]);

  // Strictly scope acoustic echo guard to active speaker playback (`voicePlayer.isPlaying`),
  // never locking out the mic while Satya is silent & thinking/streaming.
  const speechRec = useSpeechRecognition({
    isPlaybackActive: voicePlayer.isPlaying,
    onFinalTranscript: (text, emotion) => {
      if (emotion) {
        lastDetectedVoiceEmotionRef.current = emotion;
      }
      onVoiceTranscriptRef.current(text, emotion);
    },
    onSpeechStart: () => {
      // Lossless barge-in: cut off active TTS and abort any in-flight LLM stream immediately
      if (voicePlayerRef.current.isPlaying || voicePlayerRef.current.isSynthesizing || abortRef.current) {
        abortRef.current?.abort();
        abortRef.current = null;
        voicePlayerRef.current.stopSpeaking();
        setSpeakingMessageId(null);
      }
    },
  });
  const speechRecRef = useRef(speechRec);
  useEffect(() => {
    speechRecRef.current = speechRec;
  }, [speechRec]);

  // Screen Wake Lock across active phone call (BOTH full-screen and minimized),
  // auto re-acquiring on visibilitychange and keeping Web Audio alive mid-call.
  useEffect(() => {
    if (!isCallOpen) {
      void wakeLockRef.current?.release();
      return;
    }

    if (!wakeLockRef.current) {
      wakeLockRef.current = new CallWakeLockController({
        onVisibilityResume: () => {
          voicePlayerRef.current.resumeIfNeeded();
          speechRecRef.current.resumeAudioContext();
        },
      });
    }

    void wakeLockRef.current.acquire();

    return () => {
      void wakeLockRef.current?.release();
    };
  }, [isCallOpen]);

  // Safe progressive enhancement: W3C ProximitySensor API auto-toggles OLED ear-shield
  // when supported by the device/browser (zero fragile accelerometer/gyroscope hacks).
  useEffect(() => {
    if (!isCallOpen || isCallMinimized) return;
    return startProximitySensorIfSupported((near) => {
      setIsEarShieldActive(near);
    });
  }, [isCallOpen, isCallMinimized]);

  const enableEarShield = useCallback(() => {
    if (isCallOpenRef.current && !isCallMinimizedRef.current) {
      setIsEarShieldActive(true);
    }
  }, []);

  const disableEarShield = useCallback(() => {
    setIsEarShieldActive(false);
  }, []);

  const toggleEarShield = useCallback(() => {
    if (!isCallOpenRef.current || isCallMinimizedRef.current) return;
    setIsEarShieldActive((prev) => !prev);
  }, []);

  const endCall = useCallback(() => {
    if (callGreetingTimerRef.current) {
      clearTimeout(callGreetingTimerRef.current);
      callGreetingTimerRef.current = null;
    }
    isCallOpenRef.current = false;
    isCallMinimizedRef.current = false;
    isCallMutedRef.current = false;
    setIsCallOpen(false);
    setIsCallMinimized(false);
    setIsCallMuted(false);
    setIsEarShieldActive(false);
    setCallDuration(0);
    setCallStatus("connecting");
    abortRef.current?.abort();
    abortRef.current = null;
    speechRecRef.current.stopListening();
    speechRecRef.current.clearTranscript();
    voicePlayerRef.current.stopSpeaking();
    voicePlayerRef.current.clearVoiceError();
    setSpeakingMessageId(null);
    resetCallLatencyTurn();
    void wakeLockRef.current?.release();
    onCallEndRef.current?.();
  }, [abortRef]);

  const minimizeCall = useCallback(() => {
    isCallMinimizedRef.current = true;
    setIsCallMinimized(true);
    setIsEarShieldActive(false);
  }, []);

  const expandCall = useCallback(() => {
    isCallMinimizedRef.current = false;
    setIsCallMinimized(false);
  }, []);

  const toggleCallMute = useCallback(() => {
    setIsCallMuted((prev) => {
      const next = !prev;
      isCallMutedRef.current = next;
      if (next) {
        speechRecRef.current.stopListening();
      } else {
        speechRecRef.current.startListening();
      }
      return next;
    });
  }, []);

  const interruptHerInCall = useCallback(() => {
    if (callGreetingTimerRef.current) {
      clearTimeout(callGreetingTimerRef.current);
      callGreetingTimerRef.current = null;
    }
    abortRef.current?.abort();
    abortRef.current = null;
    voicePlayerRef.current.stopSpeaking();
    setSpeakingMessageId(null);
    if (isCallOpenRef.current && !isCallMutedRef.current) {
      speechRecRef.current.startListening();
    }
  }, [abortRef]);

  const toggleCall = useCallback(() => {
    voicePlayerRef.current.unlockAudio();
    if (isCallOpenRef.current) {
      // If minimized, tapping the header call icon expands back into the active call
      if (isCallMinimizedRef.current) {
        expandCall();
      } else {
        endCall();
      }
      return;
    }

    isCallOpenRef.current = true;
    isCallMinimizedRef.current = false;
    isCallMutedRef.current = false;
    setIsCallMuted(false);
    setIsCallMinimized(false);
    setIsEarShieldActive(false);
    setCallDuration(0);
    setCallStatus("connecting");
    setIsCallOpen(true);

    // Pre-warm Edge TTS WebSocket pool + start lazy Silero VAD capture in parallel
    voicePlayerRef.current.warmup();
    speechRecRef.current.startListening();

    if (messagesRef.current.length <= 1) {
      const greetingText = messagesRef.current[0]?.content || "Hey there. I'm right here.";
      callGreetingTimerRef.current = setTimeout(() => {
        callGreetingTimerRef.current = null;
        if (isCallOpenRef.current) {
          voicePlayerRef.current.speakText(greetingText);
        }
      }, 220);
    }
  }, [messagesRef, expandCall, endCall]);

  // Standalone message speaker handlers (for text bubbles)
  const handleSpeakMessage = useCallback((msgId: string, text: string) => {
    voicePlayerRef.current.unlockAudio();
    setSpeakingMessageId(msgId);
    voicePlayerRef.current.speakText(text);
  }, []);

  const handleStopSpeak = useCallback(() => {
    voicePlayerRef.current.stopSpeaking();
    setSpeakingMessageId(null);
  }, []);

  // Cleanup greeting timer & wake lock on unmount
  useEffect(() => {
    return () => {
      if (callGreetingTimerRef.current) {
        clearTimeout(callGreetingTimerRef.current);
        callGreetingTimerRef.current = null;
      }
      void wakeLockRef.current?.dispose();
    };
  }, []);

  return {
    isCallOpen,
    isCallMinimized,
    isCallMuted,
    isEarShieldActive,
    callDuration,
    callStatus,
    isCallOpenRef,
    isCallMinimizedRef,
    lastDetectedVoiceEmotionRef,
    speakingMessageId,
    setSpeakingMessageId,
    voicePlayer,
    voicePlayerRef,
    speechRec,
    speechRecRef,
    toggleCall,
    endCall,
    minimizeCall,
    expandCall,
    toggleCallMute,
    enableEarShield,
    disableEarShield,
    toggleEarShield,
    interruptHerInCall,
    handleSpeakMessage,
    handleStopSpeak,
  };
}
