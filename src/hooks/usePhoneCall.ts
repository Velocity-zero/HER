"use client";

import { useState, useRef, useEffect, useCallback, type MutableRefObject } from "react";
import type { Message } from "@/lib/types";
import { useVoicePlayer } from "@/lib/use-voice-player";
import { useSpeechRecognition, type VoiceEmotion } from "@/lib/use-speech-recognition";

interface UsePhoneCallOptions {
  messagesRef: MutableRefObject<Message[]>;
  abortRef: MutableRefObject<AbortController | null>;
  onVoiceTranscript: (text: string, emotion?: VoiceEmotion) => void;
}

/**
 * usePhoneCall — Encapsulates Phone Call Mode lifecycle, minimize-to-pill state,
 * call duration timer, gapless VoicePlayer, lazy Silero VAD speech capture,
 * TTS connection warmup, and lossless acoustic barge-in.
 */
export function usePhoneCall({
  messagesRef,
  abortRef,
  onVoiceTranscript,
}: UsePhoneCallOptions) {
  const [isCallOpen, setIsCallOpen] = useState(false);
  const [isCallMinimized, setIsCallMinimized] = useState(false);
  const [isCallMuted, setIsCallMuted] = useState(false);
  const [callDuration, setCallDuration] = useState(0);
  const [callStatus, setCallStatus] = useState<"connecting" | "connected">("connecting");
  const [speakingMessageId, setSpeakingMessageId] = useState<string | null>(null);

  const isCallOpenRef = useRef(false);
  const isCallMinimizedRef = useRef(false);
  const isCallMutedRef = useRef(false);
  const callGreetingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastDetectedVoiceEmotionRef = useRef<VoiceEmotion | undefined>(undefined);

  const onVoiceTranscriptRef = useRef(onVoiceTranscript);
  useEffect(() => {
    onVoiceTranscriptRef.current = onVoiceTranscript;
  }, [onVoiceTranscript]);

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
    setCallDuration(0);
    setCallStatus("connecting");
    abortRef.current?.abort();
    abortRef.current = null;
    speechRecRef.current.stopListening();
    speechRecRef.current.clearTranscript();
    voicePlayerRef.current.stopSpeaking();
    voicePlayerRef.current.clearVoiceError();
    setSpeakingMessageId(null);
  }, [abortRef]);

  const minimizeCall = useCallback(() => {
    isCallMinimizedRef.current = true;
    setIsCallMinimized(true);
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

  // Cleanup greeting timer on unmount
  useEffect(() => {
    return () => {
      if (callGreetingTimerRef.current) {
        clearTimeout(callGreetingTimerRef.current);
        callGreetingTimerRef.current = null;
      }
    };
  }, []);

  return {
    isCallOpen,
    isCallMinimized,
    isCallMuted,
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
    interruptHerInCall,
    handleSpeakMessage,
    handleStopSpeak,
  };
}
