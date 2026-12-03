"use client";

import { useEffect } from "react";

/**
 * Keeps `--app-height` synchronized with `window.visualViewport.height` on
 * mobile browsers (especially iOS Safari / standalone PWAs where
 * `interactive-widget=resizes-content` is not yet supported by WebKit).
 *
 * When the iOS virtual keyboard opens, the app container smoothly fits the
 * visible area above the keyboard and prevents WebKit from scrolling the
 * header off-screen.
 */
export function useVisualViewport(): void {
  useEffect(() => {
    if (typeof window === "undefined") return;
    const vv = window.visualViewport;
    if (!vv) return;

    const root = document.documentElement;
    let rafId = 0;

    const sync = () => {
      rafId = 0;
      const height = Math.round(vv.height);
      if (height > 0) {
        root.style.setProperty("--app-height", `${height}px`);
      }
      // On iOS Safari, opening the keyboard can scroll the visual viewport down;
      // snap layout scroll back to 0 so the fixed header remains visible.
      if (vv.offsetTop > 0 && window.scrollY > 0) {
        window.scrollTo(0, 0);
      }
    };

    const scheduleSync = () => {
      if (rafId) return;
      rafId = window.requestAnimationFrame(sync);
    };

    sync();
    vv.addEventListener("resize", scheduleSync);
    vv.addEventListener("scroll", scheduleSync);
    window.addEventListener("orientationchange", scheduleSync);

    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      vv.removeEventListener("resize", scheduleSync);
      vv.removeEventListener("scroll", scheduleSync);
      window.removeEventListener("orientationchange", scheduleSync);
      root.style.removeProperty("--app-height");
    };
  }, []);
}
