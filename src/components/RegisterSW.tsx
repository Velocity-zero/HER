"use client";

import { useEffect } from "react";
import { runWhenIdleForReload } from "@/lib/sw-reload-guard";

/**
 * RegisterSW — Registers the service worker for PWA installability.
 *
 * Also actively checks for updates on mount and reloads once when a fresh
 * SW takes control — deferring the reload if the user is currently on a
 * live call, recording a voice note, or mid-stream.
 */
export default function RegisterSW() {
  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;

    // Never register the SW in development — Next/turbopack HMR + a SW
    // intercepting chunks causes blank pages and reload loops. The SW
    // exists only for production PWA installability.
    if (process.env.NODE_ENV !== "production") {
      // Best-effort: unregister any leftover SW from a previous prod visit
      // so the dev session isn't poisoned by stale cached assets.
      navigator.serviceWorker.getRegistrations().then((regs) => {
        regs.forEach((r) => r.unregister().catch(() => {}));
      }).catch(() => {});
      return;
    }

    navigator.serviceWorker
      .register("/sw.js")
      .then((reg) => {
        // Poll for an updated SW on every mount
        reg.update().catch(() => {});
      })
      .catch(() => {
        // Registration failed — non-critical, ignore silently
      });

    // When a new SW takes control, reload once — waiting until any active
    // call, voice recording, or reply stream completes so nothing is cut off.
    let reloaded = false;
    let cancelDeferred: (() => void) | null = null;
    const onControllerChange = () => {
      if (reloaded) return;
      reloaded = true;
      cancelDeferred = runWhenIdleForReload(() => {
        window.location.reload();
      });
    };
    navigator.serviceWorker.addEventListener("controllerchange", onControllerChange);

    return () => {
      cancelDeferred?.();
      navigator.serviceWorker.removeEventListener("controllerchange", onControllerChange);
    };
  }, []);

  return null;
}
