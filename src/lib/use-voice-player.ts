"use client";

import { useEffect, useRef, useState, useCallback } from "react";
import { VoicePlayer } from "./voice-player";
import { SentenceChunker } from "./sentence-chunker";
import { SATYA_VOICE } from "./voice-styles";

export interface UseVoicePlayerOptions {
  voice?: string;
  mode?: string;
  onSentenceStart?: (sentence: string) => void;
  onPlaybackEnd?: () => void;
}

export function useVoicePlayer(options: UseVoicePlayerOptions = {}) {
  const [isPlaying, setIsPlaying] = useState(false);
  const [isSynthesizing, setIsSynthesizing] = useState(false);
  const [currentSentence, setCurrentSentence] = useState("");
  // Lock Satya to one single consistent warm female voice across all sessions
  const [selectedVoice, setSelectedVoiceState] = useState(SATYA_VOICE);

  const playerRef = useRef<VoicePlayer | null>(null);
  const chunkerRef = useRef<SentenceChunker | null>(null);

  const setSelectedVoice = useCallback((voice: string) => {
    void voice;
    setSelectedVoiceState(SATYA_VOICE);
    playerRef.current?.updateOptions({ voice: SATYA_VOICE });
  }, []);

  // Initialize player and chunker once
  useEffect(() => {
    const player = new VoicePlayer({
      voice: selectedVoice,
      mode: options.mode,
      onSentenceStart: (sentence) => {
        setIsPlaying(true);
        setIsSynthesizing(true);
        setCurrentSentence(sentence);
        options.onSentenceStart?.(sentence);
      },
      onSentenceEnd: () => {
        // Keeps current sentence visible until next one starts or ends
      },
      onPlaybackEnd: () => {
        setIsPlaying(false);
        setIsSynthesizing(false);
        setCurrentSentence("");
        options.onPlaybackEnd?.();
      },
      onBusyStateChange: (busy) => {
        setIsSynthesizing(busy);
      },
    });

    const chunker = new SentenceChunker((sentence) => {
      player.enqueue(sentence);
    });

    playerRef.current = player;
    chunkerRef.current = chunker;

    return () => {
      player.stop();
      playerRef.current = null;
      chunkerRef.current = null;
    };
  }, []);

  // Update voice and conversation mode options when changed
  useEffect(() => {
    playerRef.current?.updateOptions({ voice: selectedVoice, mode: options.mode });
  }, [selectedVoice, options.mode]);

  /**
   * Feed a chunk of streamed text from LLM response.
   */
  const feedChunk = useCallback((token: string) => {
    setIsSynthesizing(true);
    chunkerRef.current?.push(token);
  }, []);

  /**
   * Flush any buffered text when the LLM stream is finished.
   */
  const finishFeeding = useCallback(() => {
    chunkerRef.current?.flush();
  }, []);

  /**
   * Stop speaking and clear the queue immediately.
   */
  const stopSpeaking = useCallback(() => {
    chunkerRef.current?.reset();
    playerRef.current?.stop();
    setIsPlaying(false);
    setIsSynthesizing(false);
    setCurrentSentence("");
  }, []);

  /**
   * Speak a complete message or text string directly.
   * Sends normal chat bubbles (<= 450 chars) as ONE single /api/tts request
   * for seamless natural prosody and minimum latency.
   */
  const speakText = useCallback((text: string) => {
    stopSpeaking();
    const trimmed = text.trim();
    if (!trimmed) return;

    playerRef.current?.unlockAudio().catch(() => {});
    setIsSynthesizing(true);

    if (trimmed.length <= 450) {
      playerRef.current?.enqueue(trimmed);
      return;
    }

    // Long messages: split into sentence chunks so playback begins quickly
    const chunker = new SentenceChunker((sentence) => {
      playerRef.current?.enqueue(sentence);
    });
    chunker.push(trimmed);
    chunker.flush();
  }, [stopSpeaking]);

  /**
   * Get real-time audio volume (0.0 to 1.0).
   */
  const getVolume = useCallback((): number => {
    return playerRef.current?.getVolume() || 0;
  }, []);

  /**
   * Get real-time frequency data bins.
   */
  const getFrequencyData = useCallback((): Uint8Array | null => {
    return playerRef.current?.getFrequencyData() || null;
  }, []);

  /**
   * Unlock AudioContext on user gesture.
   */
  const unlockAudio = useCallback(() => {
    playerRef.current?.unlockAudio();
  }, []);

  return {
    isPlaying,
    isSynthesizing,
    currentSentence,
    selectedVoice,
    setSelectedVoice,
    feedChunk,
    finishFeeding,
    speakText,
    stopSpeaking,
    unlockAudio,
    getVolume,
    getFrequencyData,
  };
}
