/**
 * Coordinates Service Worker auto-reloads so an update never kills
 * an active phone call, voice-note recording, or in-flight stream.
 */

const activeBusyKeys = new Set<string>();
const idleListeners = new Set<() => void>();

export function setAppBusyForReload(key: string, busy: boolean): void {
  if (busy) {
    activeBusyKeys.add(key);
    return;
  }

  activeBusyKeys.delete(key);
  if (activeBusyKeys.size === 0 && idleListeners.size > 0) {
    const callbacks = Array.from(idleListeners);
    idleListeners.clear();
    for (const cb of callbacks) {
      try {
        cb();
      } catch {}
    }
  }
}

export function isAppBusyForReload(): boolean {
  return activeBusyKeys.size > 0;
}

/**
 * Run `callback` immediately if the app is idle, or once all active
 * busy scopes finish. Returns an unsubscribe function.
 */
export function runWhenIdleForReload(callback: () => void): () => void {
  if (activeBusyKeys.size === 0) {
    callback();
    return () => {};
  }
  idleListeners.add(callback);
  return () => {
    idleListeners.delete(callback);
  };
}

/** Test-only helper to clear guard state between unit tests. */
export function _resetReloadGuardForTest(): void {
  activeBusyKeys.clear();
  idleListeners.clear();
}
