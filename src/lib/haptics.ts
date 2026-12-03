/**
 * Lightweight, progressive-enhancement haptic feedback for mobile touch devices.
 * Uses the standard Vibration API on supported Android/Chromium devices and
 * degrades silently with zero errors on iOS Safari / desktop browsers.
 */
import { isTouchDevice } from "./utils";

const HAPTIC_PATTERNS: Record<"light" | "medium" | "success", VibratePattern> = {
  light: 8,
  medium: 14,
  success: [10, 40, 10],
};

export type HapticStyle = keyof typeof HAPTIC_PATTERNS;

export function triggerHaptic(style: HapticStyle = "light"): void {
  if (typeof navigator === "undefined" || typeof navigator.vibrate !== "function") return;
  if (!isTouchDevice()) return;
  try {
    navigator.vibrate(HAPTIC_PATTERNS[style]);
  } catch {
    // Gracefully ignore blocked/unsupported vibration calls
  }
}
