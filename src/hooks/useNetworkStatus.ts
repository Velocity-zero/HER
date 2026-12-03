"use client";

import { useEffect, useState } from "react";

export interface NetworkStatus {
  isOnline: boolean;
  /** Briefly true right after reconnecting from an offline state */
  justReconnected: boolean;
}

/**
 * Tracks browser online/offline state for non-intrusive connectivity banners
 * inside the installed mobile PWA.
 */
export function useNetworkStatus(): NetworkStatus {
  const [isOnline, setIsOnline] = useState(true);
  const [justReconnected, setJustReconnected] = useState(false);

  useEffect(() => {
    if (typeof window === "undefined") return;

    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let initTimer: ReturnType<typeof setTimeout> | null = null;
    let wasOffline = navigator.onLine === false;

    if (wasOffline) {
      initTimer = setTimeout(() => setIsOnline(false), 0);
    }

    const handleOffline = () => {
      wasOffline = true;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      setJustReconnected(false);
      setIsOnline(false);
    };

    const handleOnline = () => {
      setIsOnline(true);
      if (wasOffline) {
        wasOffline = false;
        setJustReconnected(true);
        if (reconnectTimer) clearTimeout(reconnectTimer);
        reconnectTimer = setTimeout(() => {
          setJustReconnected(false);
          reconnectTimer = null;
        }, 2800);
      }
    };

    window.addEventListener("offline", handleOffline);
    window.addEventListener("online", handleOnline);

    return () => {
      if (initTimer) clearTimeout(initTimer);
      if (reconnectTimer) clearTimeout(reconnectTimer);
      window.removeEventListener("offline", handleOffline);
      window.removeEventListener("online", handleOnline);
    };
  }, []);

  return { isOnline, justReconnected };
}
