"use client";

import { useEffect, useRef, useState, useCallback } from "react";
import { VoicePlayer, type AudioFrequencyBands } from "./voice-player";
import { SentenceChunker } from "./sentence-chunker";
import { recordCallFirstSentenceChunk } from "./call-latency-profiler";

export interface UseVoicePlayerOptions {
  onSentenceStart?: (sentence: string) => void;
  onPlaybackEnd?: () => void;
}

const ZERO_BANDS: AudioFrequencyBands = { low: 0, mid: 0, high: 0, overall: 0 };

export function useVoicePlayer(options: UseVoicePlayerOptions = {}) {
  const [isPlaying, setIsPlaying] = useState(false);
  const [isSynthesizing, setIsSynthesizing] = useState(false);
  const [currentSentence, setCurrentSentence] = useState("");
  const [voiceError, setVoiceError] = useState<string | null>(null);

  const playerRef = useRef<VoicePlayer | null>(null);
  const chunkerRef = useRef<SentenceChunker | null>(null);
  const onSentenceStartRef = useRef(options.onSentenceStart);
  const onPlaybackEndRef = useRef(options.onPlaybackEnd);
  useEffect(() => {
    onSentenceStartRef.current = options.onSentenceStart;
    onPlaybackEndRef.current = options.onPlaybackEnd;
  }, [options.onSentenceStart, options.onPlaybackEnd]);

  useEffect(() => {
    const player = new VoicePlayer({
      onSentenceStart: (sentence) => {
        setIsPlaying(true);
        setIsSynthesizing(true);
        setVoiceError(null);
        setCurrentSentence(sentence);
        onSentenceStartRef.current?.(sentence);
      },
      onPlaybackEnd: () => {
        setIsPlaying(false);
        setIsSynthesizing(false);
        setCurrentSentence("");
        onPlaybackEndRef.current?.();
      },
      onBusyStateChange: (busy) => {
        setIsSynthesizing(busy);
      },
      onError: (msg) => {
        setVoiceError(msg);
      },
    });

    const chunker = new SentenceChunker((sentence) => {
      recordCallFirstSentenceChunk();
      player.enqueue(sentence);
    });

    playerRef.current = player;
    chunkerRef.current = chunker;

    return () => {
      player.dispose();
      playerRef.current = null;
      chunkerRef.current = null;
    };
  }, []);

  const feedChunk = useCallback((token: string) => {
    setIsSynthesizing(true);
    chunkerRef.current?.push(token);
  }, []);

  const finishFeeding = useCallback(() => {
    chunkerRef.current?.flush();
  }, []);

  const stopSpeaking = useCallback(() => {
    chunkerRef.current?.reset();
    playerRef.current?.stop();
    setIsPlaying(false);
    setIsSynthesizing(false);
    setCurrentSentence("");
  }, []);

  const speakText = useCallback(
    (text: string) => {
      stopSpeaking();
      const trimmed = text.trim();
      if (!trimmed) return;

      playerRef.current?.unlockAudio().catch(() => {});
      setIsSynthesizing(true);
      setVoiceError(null);

      if (trimmed.length <= 220) {
        playerRef.current?.enqueue(trimmed);
        return;
      }

      const chunker = new SentenceChunker((sentence) => {
        playerRef.current?.enqueue(sentence);
      });
      chunker.push(trimmed);
      chunker.flush();
    },
    [stopSpeaking]
  );

  const getVolume = useCallback((): number => {
    return playerRef.current?.getVolume() || 0;
  }, []);

  const getFrequencyBands = useCallback((): AudioFrequencyBands => {
    return playerRef.current?.getFrequencyBands() || ZERO_BANDS;
  }, []);

  const unlockAudio = useCallback(() => {
    playerRef.current?.unlockAudio();
  }, []);

  const warmup = useCallback(() => {
    playerRef.current?.warmup();
  }, []);

  const resumeIfNeeded = useCallback(() => {
    playerRef.current?.resumeIfNeeded();
  }, []);

  const clearVoiceError = useCallback(() => {
    setVoiceError(null);
  }, []);

  return {
    isPlaying,
    isSynthesizing,
    currentSentence,
    voiceError,
    clearVoiceError,
    feedChunk,
    finishFeeding,
    speakText,
    stopSpeaking,
    unlockAudio,
    warmup,
    resumeIfNeeded,
    getVolume,
    getFrequencyBands,
  };
}
