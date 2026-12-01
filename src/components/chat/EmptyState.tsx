"use client";

import { useState, useEffect } from "react";

/**
 * EmptyState — Quiet, cinematic presence when the conversation is fresh.
 * Just the breathing terracotta dot and Satya's single opening line.
 */

const FALLBACK_OPENING_LINE = "hey.";

interface EmptyStateProps {
  /** Dynamic opening line from surface copy bundle */
  openingLine?: string;
}

export default function EmptyState({ openingLine }: EmptyStateProps) {
  const [visible, setVisible] = useState(false);
  const headline = openingLine || FALLBACK_OPENING_LINE;

  useEffect(() => {
    const timer = setTimeout(() => setVisible(true), 80);
    return () => clearTimeout(timer);
  }, []);

  return (
    <div
      className={`flex flex-col items-center justify-center py-20 transition-opacity duration-700 ease-out sm:py-28 ${
        visible ? "opacity-100" : "opacity-0"
      }`}
    >
      {/* Breathing presence orb */}
      <div className="animate-breathe mb-7 h-[9px] w-[9px] rounded-full bg-her-accent/50 shadow-[0_0_20px_4px_rgba(201,110,90,0.1)] sm:mb-9" />

      {/* Opening line */}
      <p
        className="max-w-sm px-6 text-center font-serif font-light tracking-[0.03em] text-her-text/78 text-[18px] sm:text-[20px]"
        suppressHydrationWarning
      >
        {headline}
      </p>
    </div>
  );
}
