"use client";

import { useState, useEffect, useCallback } from "react";
import { authFetch } from "@/lib/utils";
import { detectUserTimezone, urlBase64ToUint8Array } from "@/lib/notification-settings";

/**
 * NotificationSettings — Minimal settings panel for HER's notification system.
 * Slides in as a small popover. Keeps the aesthetic minimal and warm.
 */

interface NotificationSettingsProps {
  open: boolean;
  onClose: () => void;
  accessToken: string | null;
}

interface Settings {
  notifications_enabled: boolean;
  quiet_hours_start: string;
  quiet_hours_end: string;
  timezone: string;
}

export default function NotificationSettings({
  open,
  onClose,
  accessToken,
}: NotificationSettingsProps) {
  const [settings, setSettings] = useState<Settings>({
    notifications_enabled: true,
    quiet_hours_start: "01:00",
    quiet_hours_end: "05:00",
    timezone: "UTC",
  });
  const [pushEnabled, setPushEnabled] = useState(false);
  const [permissionState, setPermissionState] = useState<NotificationPermission | "unsupported">("default");
  const [saving, setSaving] = useState(false);
  const [pushError, setPushError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [iosNeedsInstall, setIosNeedsInstall] = useState(false);

  // Close on Escape key
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  // Load settings + auto-sync browser timezone if server is still UTC
  useEffect(() => {
    if (!open) return;
    setPushError(null);
    setSaveError(null);

    authFetch("/api/notifications/settings", {}, accessToken)
      .then((res) => res.json())
      .then((data) => {
        if (data.notifications_enabled !== undefined) {
          const browserTz = detectUserTimezone();
          const needsTzSync = (!data.timezone || data.timezone === "UTC") && browserTz !== "UTC";
          setSettings(needsTzSync ? { ...data, timezone: browserTz } : data);
          if (needsTzSync) {
            authFetch(
              "/api/notifications/settings",
              {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ timezone: browserTz }),
              },
              accessToken
            ).catch(() => {});
          }
        }
      })
      .catch(() => {});

    // Reflect real subscription state, not just OS permission.
    const ua = navigator.userAgent || "";
    const isIos =
      /iPad|iPhone|iPod/.test(ua) ||
      (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
    const isStandalone =
      window.matchMedia?.("(display-mode: standalone)").matches ||
      Boolean((navigator as unknown as { standalone?: boolean }).standalone);
    setIosNeedsInstall(isIos && !isStandalone);

    if ("Notification" in window && "serviceWorker" in navigator) {
      setPermissionState(Notification.permission);
      if (Notification.permission !== "granted") {
        setPushEnabled(false);
      } else {
        navigator.serviceWorker.ready
          .then((reg) => reg.pushManager.getSubscription())
          .then((sub) => setPushEnabled(!!sub?.endpoint))
          .catch(() => setPushEnabled(false));
      }
    } else {
      setPermissionState("unsupported");
      setPushEnabled(false);
    }
  }, [open, accessToken]);

  const save = useCallback(
    async (updates: Partial<Settings>) => {
      const previous = settings;
      const newSettings = { ...settings, ...updates };
      setSettings(newSettings);
      setSaveError(null);
      setSaving(true);
      try {
        const res = await authFetch(
          "/api/notifications/settings",
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(updates),
          },
          accessToken
        );
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
      } catch {
        setSettings(previous);
        setSaveError("couldn't save settings — try again");
      } finally {
        setSaving(false);
      }
    },
    [settings, accessToken]
  );

  const enablePush = useCallback(async () => {
    setPushError(null);

    if (!("Notification" in window) || !("serviceWorker" in navigator)) {
      setPushError("this browser doesn't support push");
      return;
    }

    const permission = await Notification.requestPermission();
    setPermissionState(permission);
    if (permission !== "granted") {
      setPushError("notifications are blocked in your browser settings");
      return;
    }

    const vapidKey = process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY;
    if (!vapidKey) {
      setPushError("server misconfigured: VAPID key missing");
      console.error("[HER] NEXT_PUBLIC_VAPID_PUBLIC_KEY missing at build time");
      return;
    }

    try {
      const registration = await navigator.serviceWorker.ready;
      const applicationServerKey = urlBase64ToUint8Array(vapidKey);
      const subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey,
      });

      const res = await authFetch(
        "/api/notifications/subscribe",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(subscription.toJSON()),
        },
        accessToken
      );

      if (!res.ok) {
        const detail = await res.text().catch(() => "");
        throw new Error(`subscribe API ${res.status}: ${detail.slice(0, 120)}`);
      }

      // Only flip the toggle after the subscription is actually saved server-side.
      setPushEnabled(true);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error("[HER] Push subscription failed:", err);
      setPushError(msg);
      return;
    }

    // Also save timezone while we're at it
    const tz = detectUserTimezone();
    if (tz !== settings.timezone) {
      save({ timezone: tz });
    }
  }, [accessToken, settings.timezone, save]);

  const disablePush = useCallback(async () => {
    setPushError(null);
    try {
      if ("serviceWorker" in navigator) {
        const registration = await navigator.serviceWorker.ready;
        const sub = await registration.pushManager.getSubscription();
        if (sub) {
          await sub.unsubscribe().catch(() => {});
        }
      }
      await authFetch(
        "/api/notifications/settings",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ push_subscription: null }),
        },
        accessToken
      );
      setPushEnabled(false);
    } catch {
      setPushError("couldn't disable push — try again");
    }
  }, [accessToken]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/20 backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Notification settings"
        className="mx-4 w-full max-w-sm rounded-2xl bg-her-bg/95 p-6 shadow-xl backdrop-blur-lg border border-her-text-muted/10"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="mb-5 flex items-center justify-between">
          <h2 className="text-[13px] font-light tracking-[0.15em] text-her-text-muted/70">
            notifications
          </h2>
          <button
            onClick={onClose}
            className="min-h-[44px] min-w-[44px] flex items-center justify-center text-her-text-muted/40 hover:text-her-text-muted/70 transition-colors"
            aria-label="Close"
          >
            ✕
          </button>
        </div>

        {/* Main toggle */}
        <div className="mb-5 flex items-center justify-between gap-4">
          <span className="text-[12px] text-her-text-muted/60">
            enable notifications
          </span>
          <button
            onClick={() => save({ notifications_enabled: !settings.notifications_enabled })}
            role="switch"
            aria-checked={settings.notifications_enabled}
            aria-label="Toggle notifications"
            className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors duration-300 ${settings.notifications_enabled ? "bg-her-accent/60" : "bg-her-text-muted/20"}`}
          >
            <span
              className={`pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow-sm transition-transform duration-300 ease-out ${settings.notifications_enabled ? "translate-x-[1.375rem]" : "translate-x-0.5"}`}
            />
          </button>
        </div>

        {settings.notifications_enabled && (
          <>
            {/* iOS Safari non-standalone guidance (iOS 16.4+ requires Add to Home Screen for Web Push) */}
            {!pushEnabled && permissionState === "unsupported" && iosNeedsInstall && (
              <div className="mb-4 rounded-xl border border-her-border/25 bg-her-surface/40 px-3.5 py-3 text-[11px] leading-relaxed text-her-text-muted/70">
                on iPhone &amp; iPad, tap <strong className="font-medium text-her-text/80">Share → Add to Home Screen</strong>, then open Satya from your home screen to enable push notifications.
              </div>
            )}

            {/* Push notifications */}
            {!pushEnabled && permissionState === "denied" && (
              <div className="mb-4 rounded-xl border border-her-border/25 bg-her-surface/40 px-3 py-2.5 text-[11px] leading-relaxed text-her-text-muted/65">
                push notifications are blocked in your browser settings. allow notifications for this site to turn them on.
              </div>
            )}

            {!pushEnabled && permissionState !== "denied" && permissionState !== "unsupported" && (
              <button
                onClick={enablePush}
                className="mb-4 min-h-[44px] w-full rounded-xl bg-her-accent/10 py-2.5 text-[11px] tracking-[0.08em] text-her-accent/85 hover:bg-her-accent/15 active:scale-[0.98] transition-all"
              >
                enable push notifications
              </button>
            )}

            {pushEnabled && (
              <div className="mb-4 flex items-center justify-between">
                <span className="text-[11px] text-her-accent/60 tracking-[0.05em]">
                  ✓ push notifications active
                </span>
                <button
                  onClick={disablePush}
                  className="min-h-[44px] px-2 text-[10.5px] tracking-[0.06em] text-her-text-muted/50 hover:text-her-accent/75 transition-colors"
                >
                  disable
                </button>
              </div>
            )}

            {pushError && (
              <div role="alert" className="mb-4 text-[11px] text-her-accent/80 tracking-[0.05em] break-words">
                push failed: {pushError}
              </div>
            )}

            {saveError && (
              <div role="alert" className="mb-3 text-[11px] text-her-accent/80 tracking-[0.05em]">
                {saveError}
              </div>
            )}

            {/* Quiet hours */}
            <div className="mb-3">
              <span className="text-[11px] text-her-text-muted/50 tracking-[0.05em]">
                quiet hours
              </span>
              <div className="mt-2 flex items-center gap-2">
                <input
                  type="time"
                  value={settings.quiet_hours_start}
                  onChange={(e) => save({ quiet_hours_start: e.target.value })}
                  className="min-h-[44px] rounded-lg bg-her-text-muted/5 px-2.5 py-1.5 text-[16px] text-her-text-muted/75 border border-her-text-muted/10 outline-none focus:border-her-accent/30 sm:min-h-0 sm:text-[12px]"
                />
                <span className="text-[11px] text-her-text-muted/30">to</span>
                <input
                  type="time"
                  value={settings.quiet_hours_end}
                  onChange={(e) => save({ quiet_hours_end: e.target.value })}
                  className="min-h-[44px] rounded-lg bg-her-text-muted/5 px-2.5 py-1.5 text-[16px] text-her-text-muted/75 border border-her-text-muted/10 outline-none focus:border-her-accent/30 sm:min-h-0 sm:text-[12px]"
                />
              </div>
            </div>

            {/* Timezone */}
            <div className="text-[10px] text-her-text-muted/30 tracking-[0.05em]">
              timezone: {settings.timezone}
            </div>
          </>
        )}

        {/* Saving indicator */}
        {saving && (
          <div className="mt-3 text-[10px] text-her-accent/40 animate-pulse">
            saving...
          </div>
        )}
      </div>
    </div>
  );
}
