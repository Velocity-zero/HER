"use client";

import { useEffect, useRef } from "react";
import type { AudioFrequencyBands } from "@/lib/voice-player";

export type AuraState =
  | "connecting"
  | "listening"
  | "user-speaking"
  | "thinking"
  | "speaking"
  | "muted";

interface AudioAuraProps {
  state: AuraState;
  getAudioBands?: () => AudioFrequencyBands;
  getMicBands?: () => AudioFrequencyBands;
  className?: string;
  size?: number;
  /** Pauses canvas RAF rendering when hidden behind OLED ear-shield blackout */
  paused?: boolean;
}

interface RGB {
  r: number;
  g: number;
  b: number;
}

interface StatePalette {
  outer: RGB;
  mid: RGB;
  core: RGB;
  speed: number;
  wobble: number;
  opacity: number;
}

// Harmonized HER nocturnal palette anchored in #C96E5A terracotta, #F7F2EA parchment, and #B6A69B taupe
const PALETTES: Record<AuraState, StatePalette> = {
  connecting: {
    outer: { r: 201, g: 110, b: 90 },
    mid: { r: 226, g: 139, b: 117 },
    core: { r: 247, g: 242, b: 234 },
    speed: 0.018,
    wobble: 0.55,
    opacity: 0.78,
  },
  listening: {
    outer: { r: 201, g: 110, b: 90 },
    mid: { r: 224, g: 146, b: 124 },
    core: { r: 247, g: 242, b: 234 },
    speed: 0.014,
    wobble: 0.42,
    opacity: 0.82,
  },
  "user-speaking": {
    outer: { r: 214, g: 120, b: 98 },
    mid: { r: 237, g: 168, b: 144 },
    core: { r: 252, g: 246, b: 238 },
    speed: 0.024,
    wobble: 0.95,
    opacity: 0.95,
  },
  thinking: {
    outer: { r: 212, g: 134, b: 84 },
    mid: { r: 239, g: 178, b: 126 },
    core: { r: 252, g: 247, b: 236 },
    speed: 0.026,
    wobble: 0.72,
    opacity: 0.9,
  },
  speaking: {
    outer: { r: 209, g: 100, b: 80 },
    mid: { r: 238, g: 150, b: 118 },
    core: { r: 255, g: 249, b: 242 },
    speed: 0.028,
    wobble: 1.0,
    opacity: 1.0,
  },
  muted: {
    outer: { r: 122, g: 108, b: 99 },
    mid: { r: 152, g: 137, b: 127 },
    core: { r: 214, g: 203, b: 194 },
    speed: 0.007,
    wobble: 0.16,
    opacity: 0.46,
  },
};

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function lerpRgb(cur: RGB, target: RGB, t: number): RGB {
  return {
    r: lerp(cur.r, target.r, t),
    g: lerp(cur.g, target.g, t),
    b: lerp(cur.b, target.b, t),
  };
}

function rgba(c: RGB, alpha: number): string {
  return `rgba(${Math.round(c.r)}, ${Math.round(c.g)}, ${Math.round(c.b)}, ${Math.max(0, Math.min(1, alpha)).toFixed(3)})`;
}

/**
 * Draws a closed C1-smooth quadratic midpoint spline through polar points
 * so the aura contour never exhibits polygonal faceting at any amplitude.
 */
function traceSmoothClosedSpline(
  ctx: CanvasRenderingContext2D,
  points: Array<{ x: number; y: number }>
): void {
  const n = points.length;
  if (n < 3) return;

  const firstMidX = (points[n - 1].x + points[0].x) * 0.5;
  const firstMidY = (points[n - 1].y + points[0].y) * 0.5;
  ctx.beginPath();
  ctx.moveTo(firstMidX, firstMidY);

  for (let i = 0; i < n; i++) {
    const cur = points[i];
    const next = points[(i + 1) % n];
    const midX = (cur.x + next.x) * 0.5;
    const midY = (cur.y + next.y) * 0.5;
    ctx.quadraticCurveTo(cur.x, cur.y, midX, midY);
  }
  ctx.closePath();
}

export default function AudioAura({
  state,
  getAudioBands,
  getMicBands,
  className = "",
  size = 300,
  paused = false,
}: AudioAuraProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const animFrameRef = useRef<number | null>(null);

  const stateRef = useRef<AuraState>(state);
  const getAudioBandsRef = useRef(getAudioBands);
  const getMicBandsRef = useRef(getMicBands);

  useEffect(() => {
    stateRef.current = state;
    getAudioBandsRef.current = getAudioBands;
    getMicBandsRef.current = getMicBands;
  }, [state, getAudioBands, getMicBands]);

  useEffect(() => {
    if (paused) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const dpr = typeof window !== "undefined" ? Math.min(window.devicePixelRatio || 1, 2) : 1;
    canvas.width = Math.round(size * dpr);
    canvas.height = Math.round(size * dpr);

    const reducedMotionQuery =
      typeof window !== "undefined" && window.matchMedia
        ? window.matchMedia("(prefers-reduced-motion: reduce)")
        : null;
    let prefersReducedMotion = reducedMotionQuery?.matches ?? false;
    const onMotionChange = (e: MediaQueryListEvent) => {
      prefersReducedMotion = e.matches;
    };
    reducedMotionQuery?.addEventListener?.("change", onMotionChange);

    let time = 0;
    let smoothLow = 0;
    let smoothMid = 0;
    let smoothHigh = 0;
    let smoothOverall = 0;

    const initPal = PALETTES[stateRef.current];
    let curOuter: RGB = { ...initPal.outer };
    let curMid: RGB = { ...initPal.mid };
    let curCore: RGB = { ...initPal.core };
    let curWobble = initPal.wobble;
    let curOpacity = initPal.opacity;

    const NUM_POINTS = 64;

    const render = () => {
      const currentState = stateRef.current;
      const targetPal = PALETTES[currentState];

      // Smooth crossfade between state palettes & dynamics (never snaps abruptly)
      curOuter = lerpRgb(curOuter, targetPal.outer, 0.08);
      curMid = lerpRgb(curMid, targetPal.mid, 0.08);
      curCore = lerpRgb(curCore, targetPal.core, 0.08);
      curWobble = lerp(curWobble, targetPal.wobble, 0.08);
      curOpacity = lerp(curOpacity, targetPal.opacity, 0.08);

      const step = prefersReducedMotion ? targetPal.speed * 0.25 : targetPal.speed;
      time += step;

      // Sample real spectral bands depending on active state
      let targetLow = 0;
      let targetMid = 0;
      let targetHigh = 0;
      let targetOverall = 0;

      if (currentState === "speaking" && getAudioBandsRef.current) {
        const b = getAudioBandsRef.current();
        targetLow = b.low;
        targetMid = b.mid;
        targetHigh = b.high;
        targetOverall = Math.max(b.overall, 0.14);
      } else if (
        (currentState === "user-speaking" || currentState === "listening") &&
        getMicBandsRef.current
      ) {
        const b = getMicBandsRef.current();
        targetLow = b.low;
        targetMid = b.mid;
        targetHigh = b.high;
        targetOverall = currentState === "user-speaking" ? Math.max(b.overall, 0.18) : b.overall * 0.55;
      } else if (currentState === "thinking") {
        targetLow = 0.24 + Math.sin(time * 2.4) * 0.1;
        targetMid = 0.22 + Math.cos(time * 3.1) * 0.1;
        targetHigh = 0.16 + Math.sin(time * 4.2 + 1) * 0.08;
        targetOverall = 0.25 + Math.sin(time * 2.6) * 0.09;
      } else if (currentState === "connecting") {
        targetOverall = 0.12 + Math.sin(time * 2.0) * 0.08;
        targetMid = targetOverall;
      }

      const smoothing = currentState === "speaking" || currentState === "user-speaking" ? 0.2 : 0.12;
      smoothLow = lerp(smoothLow, targetLow, smoothing);
      smoothMid = lerp(smoothMid, targetMid, smoothing);
      smoothHigh = lerp(smoothHigh, targetHigh, smoothing);
      smoothOverall = lerp(smoothOverall, targetOverall, smoothing);

      const width = canvas.width;
      const height = canvas.height;
      const cx = width * 0.5;
      const cy = height * 0.5;
      const half = Math.min(width, height) * 0.5;

      // Strict radius budget guarantees the outermost halo decays to 0 alpha BEFORE half-canvas edge (zero rectangular clipping)
      const baseRadius = half * 0.42;
      const maxOuterRadius = half * 0.95;

      ctx.clearRect(0, 0, width, height);

      // ── 1. Soft Ambient Halo (smooth multi-stop decay to transparent before canvas border) ──
      const breath = Math.sin(time * 1.15) * 0.04;
      const outerRadius = Math.min(
        maxOuterRadius,
        baseRadius * (1.58 + smoothOverall * 0.48 + breath)
      );
      const haloGrad = ctx.createRadialGradient(cx, cy, baseRadius * 0.18, cx, cy, outerRadius);
      haloGrad.addColorStop(0, rgba(curOuter, (0.34 + smoothLow * 0.22) * curOpacity));
      haloGrad.addColorStop(0.45, rgba(curMid, (0.16 + smoothMid * 0.14) * curOpacity));
      haloGrad.addColorStop(0.78, rgba(curOuter, 0.04 * curOpacity));
      haloGrad.addColorStop(1, rgba(curOuter, 0));

      ctx.fillStyle = haloGrad;
      ctx.beginPath();
      ctx.arc(cx, cy, outerRadius, 0, Math.PI * 2);
      ctx.fill();

      // ── 2. Connecting / Thinking Subtle Orbital Ring ──
      if (!prefersReducedMotion && (currentState === "thinking" || currentState === "connecting")) {
        const ringRadius = baseRadius * (1.28 + Math.sin(time * 1.9) * 0.08);
        ctx.save();
        ctx.strokeStyle = rgba(curMid, (currentState === "thinking" ? 0.24 : 0.18) * curOpacity);
        ctx.lineWidth = 1.25 * dpr;
        ctx.beginPath();
        const arcStart = time * 1.35;
        const arcSpan = currentState === "thinking" ? Math.PI * 1.15 : Math.PI * 2;
        ctx.arc(cx, cy, ringRadius, arcStart, arcStart + arcSpan);
        ctx.stroke();
        ctx.restore();
      }

      // ── 3. Secondary Outer Silk Veil (smooth spline, low/mid harmonic offset) ──
      const motionScale = prefersReducedMotion ? 0.12 : curWobble;
      const veilRadius = Math.min(
        half * 0.72,
        baseRadius * (1.14 + smoothLow * 0.24 + smoothOverall * 0.16)
      );
      const veilPoints: Array<{ x: number; y: number }> = [];
      for (let i = 0; i < NUM_POINTS; i++) {
        const a = (i / NUM_POINTS) * Math.PI * 2;
        const ripple =
          Math.sin(a * 3 - time * 1.35) * (4.5 + smoothLow * 14) * dpr * motionScale +
          Math.cos(a * 4 + time * 1.85) * (3.0 + smoothMid * 10) * dpr * motionScale;
        const r = Math.min(half * 0.78, veilRadius + ripple);
        veilPoints.push({ x: cx + Math.cos(a) * r, y: cy + Math.sin(a) * r });
      }
      traceSmoothClosedSpline(ctx, veilPoints);
      const veilGrad = ctx.createRadialGradient(cx, cy, baseRadius * 0.1, cx, cy, veilRadius * 1.18);
      veilGrad.addColorStop(0, rgba(curMid, (0.38 + smoothMid * 0.22) * curOpacity));
      veilGrad.addColorStop(0.68, rgba(curOuter, (0.24 + smoothLow * 0.16) * curOpacity));
      veilGrad.addColorStop(1, rgba(curOuter, 0));
      ctx.fillStyle = veilGrad;
      ctx.fill();

      // ── 4. Primary Luminous Organic Body (smooth spline, mid/high harmonic modulation) ──
      const bodyRadius = Math.min(
        half * 0.62,
        baseRadius * (0.92 + smoothOverall * 0.26 + breath * 0.5)
      );
      const bodyPoints: Array<{ x: number; y: number }> = [];
      for (let i = 0; i < NUM_POINTS; i++) {
        const a = (i / NUM_POINTS) * Math.PI * 2;
        const w1 = Math.sin(a * 3 + time * 1.9) * (3.6 + smoothMid * 13) * dpr * motionScale;
        const w2 = Math.cos(a * 5 - time * 2.3) * (2.2 + smoothHigh * 9.5) * dpr * motionScale;
        const w3 = Math.sin(a * 2 + time * 1.1) * (2.5 + smoothLow * 7) * dpr * motionScale;
        const r = Math.min(half * 0.68, bodyRadius + w1 + w2 + w3);
        bodyPoints.push({ x: cx + Math.cos(a) * r, y: cy + Math.sin(a) * r });
      }
      traceSmoothClosedSpline(ctx, bodyPoints);

      // Gentle warm offset light source for tactile depth
      const lightX = cx - bodyRadius * 0.14;
      const lightY = cy - bodyRadius * 0.14;
      const bodyGrad = ctx.createRadialGradient(lightX, lightY, 0, cx, cy, bodyRadius * 1.15);
      bodyGrad.addColorStop(0, rgba(curCore, (0.86 + smoothHigh * 0.12) * curOpacity));
      bodyGrad.addColorStop(0.36, rgba(curMid, (0.72 + smoothMid * 0.2) * curOpacity));
      bodyGrad.addColorStop(0.78, rgba(curOuter, (0.48 + smoothLow * 0.18) * curOpacity));
      bodyGrad.addColorStop(1, rgba(curOuter, 0.05 * curOpacity));
      ctx.fillStyle = bodyGrad;
      ctx.fill();

      // ── 5. Inner Warm Heartbeat Core ──
      const corePulse = prefersReducedMotion ? 0 : Math.sin(time * 2.0) * 0.035;
      const coreRadius = baseRadius * (0.44 + smoothOverall * 0.18 + corePulse);
      const coreGrad = ctx.createRadialGradient(cx, cy, 0, cx, cy, coreRadius);
      coreGrad.addColorStop(0, rgba(curCore, (0.94 + smoothHigh * 0.06) * curOpacity));
      coreGrad.addColorStop(0.5, rgba(curMid, (0.55 + smoothMid * 0.2) * curOpacity));
      coreGrad.addColorStop(1, rgba(curOuter, 0));

      ctx.fillStyle = coreGrad;
      ctx.beginPath();
      ctx.arc(cx, cy, coreRadius, 0, Math.PI * 2);
      ctx.fill();

      animFrameRef.current = requestAnimationFrame(render);
    };

    render();

    return () => {
      reducedMotionQuery?.removeEventListener?.("change", onMotionChange);
      if (animFrameRef.current) {
        cancelAnimationFrame(animFrameRef.current);
      }
    };
  }, [size, paused]);

  return (
    <div
      className={`relative flex items-center justify-center ${className}`}
      style={{ width: size, height: size }}
    >
      <canvas
        ref={canvasRef}
        style={{ width: size, height: size }}
        className="pointer-events-none"
      />
    </div>
  );
}
