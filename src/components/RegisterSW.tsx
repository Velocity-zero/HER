"use client";

import { useEffect } from "react";
import { runWhenIdleForReload } from "@/lib/sw-reload-guard";

const MIN_UPDATE_CHECK_INTERVAL_MS = 60_000;
const PERIODIC_UPDATE_INTERVAL_MS = 30 * 60_000;
const CLIENT_APP_VERSION = process.env.NEXT_PUBLIC_APP_VERSION || "";
const OTA_RELOAD_KEY = "her:ota-reloaded-version";

/**
 * RegisterSW — Registers the production Service Worker for Android & iOS PWA
 * installability and seamless zero-reinstall OTA updates.
 *
 * Update lifecycle:
 * - Registers `/sw.js` with `updateViaCache: "none"` so HTTP caches never hide new deploys.
 * - Polls both `registration.update()` AND `/api/version` (`cache: "no-store"`) on mount,
 *   foreground resume (`visibilitychange`), `online` reconnect, and periodically while visible.
 * - Detects new deploys even when `sw.js` itself did not change, reloading once cleanly when idle.
 * - Nudges any waiting worker with `SKIP_WAITING` and reloads on `controllerchange`
 *   (skipping first-ever install), deferring via `runWhenIdleForReload` during active calls,
 *   voice recordings, or streaming replies.
 */
export default function RegisterSW() {
  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;

    // Never register the SW in development — Next/Turbopack HMR + a SW
    // intercepting requests causes stale bundles and reload loops.
    if (process.env.NODE_ENV !== "production") {
      navigator.serviceWorker
        .getRegistrations()
        .then((regs) => {
          regs.forEach((r) => r.unregister().catch(() => {}));
        })
        .catch(() => {});
      return;
    }

    let registration: ServiceWorkerRegistration | null = null;
    let lastCheckAt = 0;
    let reloaded = false;
    let cancelDeferred: (() => void) | null = null;
    let unmounted = false;

    // Track whether a controller was already active before this session registered.
    // On first-ever install (`hadController === false`), claiming the client should
    // NOT trigger a disruptive reload; on subsequent deploys (`hadController === true`),
    // controllerchange means a new build just activated and we reload cleanly when idle.
    const hadController = Boolean(navigator.serviceWorker.controller);

    const scheduleIdleReload = () => {
      if (reloaded || unmounted) return;
      reloaded = true;
      cancelDeferred = runWhenIdleForReload(() => {
        if (!unmounted) window.location.reload();
      });
    };

    const activateWaiting = (reg: ServiceWorkerRegistration) => {
      if (reg.waiting) {
        try {
          reg.waiting.postMessage({ type: "SKIP_WAITING" });
        } catch {}
      }
    };

    const checkDeployVersion = () => {
      if (!CLIENT_APP_VERSION || reloaded || unmounted) return;
      if (typeof navigator !== "undefined" && navigator.onLine === false) return;

      fetch("/api/version", { cache: "no-store" })
        .then((res) => (res.ok ? res.json() : null))
        .then((data: { version?: string } | null) => {
          if (unmounted || reloaded) return;
          const serverVersion = typeof data?.version === "string" ? data.version : "";
          if (!serverVersion || serverVersion === "unknown" || serverVersion === CLIENT_APP_VERSION) {
            return;
          }
          // Guard against reload loops if a proxy temporarily returns a mismatched version
          try {
            if (sessionStorage.getItem(OTA_RELOAD_KEY) === serverVersion) return;
            sessionStorage.setItem(OTA_RELOAD_KEY, serverVersion);
          } catch {}

          registration?.update().catch(() => {});
          scheduleIdleReload();
        })
        .catch(() => {});
    };

    const checkForUpdate = (force = false) => {
      const now = Date.now();
      if (!force && now - lastCheckAt < MIN_UPDATE_CHECK_INTERVAL_MS) return;
      lastCheckAt = now;

      if (registration) {
        registration
          .update()
          .then(() => {
            if (registration) activateWaiting(registration);
          })
          .catch(() => {});
      }

      checkDeployVersion();
    };

    const onUpdateFound = () => {
      const installing = registration?.installing;
      if (!installing) return;
      installing.addEventListener("statechange", () => {
        if (installing.state === "installed" && navigator.serviceWorker.controller) {
          try {
            installing.postMessage({ type: "SKIP_WAITING" });
          } catch {}
        }
      });
    };

    navigator.serviceWorker
      .register("/sw.js", { scope: "/", updateViaCache: "none" })
      .then((reg) => {
        if (unmounted) return;
        registration = reg;
        reg.addEventListener("updatefound", onUpdateFound);
        activateWaiting(reg);
        checkForUpdate(true);
      })
      .catch(() => {
        // Registration failed — non-critical, degrade gracefully
      });

    const onControllerChange = () => {
      if (!hadController) return;
      scheduleIdleReload();
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        checkForUpdate(false);
      }
    };

    const onOnline = () => {
      checkForUpdate(true);
    };

    navigator.serviceWorker.addEventListener("controllerchange", onControllerChange);
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("online", onOnline);

    const periodicTimer = window.setInterval(() => {
      if (document.visibilityState === "visible") {
        checkForUpdate(false);
      }
    }, PERIODIC_UPDATE_INTERVAL_MS);

    return () => {
      unmounted = true;
      cancelDeferred?.();
      window.clearInterval(periodicTimer);
      registration?.removeEventListener("updatefound", onUpdateFound);
      navigator.serviceWorker.removeEventListener("controllerchange", onControllerChange);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("online", onOnline);
    };
  }, []);

  return null;
}
