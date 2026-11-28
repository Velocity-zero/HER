"use client";

import { useRef, useEffect } from "react";
import type { ConversationMode } from "@/lib/types";

/**
 * ModeSelector — Subtle, swipeable pill bar for switching conversation vibes.
 * Lives below the header. Always gently reachable on desktop and touch devices.
 */

interface ModeSelectorProps {
  mode: ConversationMode;
  onChange: (mode: ConversationMode) => void;
  disabled?: boolean;
}

const MODES: { value: ConversationMode; label: string }[] = [
  { value: "default", label: "chill" },
  { value: "comfort", label: "comfort" },
  { value: "playful", label: "playful" },
  { value: "deep", label: "deep" },
  { value: "curious", label: "explore" },
];

export default function ModeSelector({ mode, onChange, disabled }: ModeSelectorProps) {
  const scrollRef = useRef<HTMLDivElement>(null);

  // Scroll active mode into view
  useEffect(() => {
    if (!scrollRef.current) return;
    const active = scrollRef.current.querySelector("[data-active='true']") as HTMLElement | null;
    if (active) {
      active.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "center" });
    }
  }, [mode]);

  return (
    <nav aria-label="Conversation mode" className="shrink-0">
      <div
        ref={scrollRef}
        className="flex items-center justify-center gap-1 px-3 pb-2 pt-0.5 sm:gap-1.5 sm:px-5 overflow-x-auto"
        style={{ scrollbarWidth: "none", msOverflowStyle: "none", WebkitOverflowScrolling: "touch" }}
      >
        {MODES.map((m) => {
          const isActive = mode === m.value;
          return (
            <button
              key={m.value}
              type="button"
              data-active={isActive}
              aria-pressed={isActive}
              onClick={() => onChange(m.value)}
              disabled={disabled}
              className={`
                relative whitespace-nowrap rounded-full px-3 py-1.5 text-[10.5px] tracking-[0.08em]
                transition-all duration-300 ease-out
                disabled:opacity-35 disabled:cursor-not-allowed
                sm:px-3.5 sm:py-1.5 sm:text-[11px]
                ${isActive
                  ? "bg-her-accent/[0.11] text-her-accent shadow-[0_0_0_0.5px_rgba(201,110,90,0.16)]"
                  : "text-her-text-muted/55 hover:text-her-text-muted/85 hover:bg-her-surface/50"
                }
              `}
            >
              {m.label}
              {isActive && (
                <span className="absolute -bottom-0.5 left-1/2 -translate-x-1/2 h-[3px] w-[3px] rounded-full bg-her-accent/70" />
              )}
            </button>
          );
        })}
      </div>
    </nav>
  );
}
