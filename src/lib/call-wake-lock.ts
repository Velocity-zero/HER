/**
 * HER — Mobile Call Screen Wake Lock & Progressive Proximity Sensor Controllers
 *
 * - CallWakeLockController:
 *   Keeps the screen awake throughout an active phone call (full-screen AND minimized)
 *   via the standard Screen Wake Lock API (`navigator.wakeLock.request("screen")`).
 *   Automatically re-acquires on `document.visibilitychange` when returning to the app
 *   mid-call, releases cleanly on call end / unmount (even if a request was still in flight),
 *   and fails silently with zero console errors on unsupported browsers.
 *
 * - ProximityShieldController:
 *   Safely feature-detects the W3C `ProximitySensor` API as a progressive enhancement
 *   to auto-toggle the pure-black OLED ear-shield overlay when the phone is held to the ear.
 *   Deliberately avoids accelerometer/gyroscope hacks that trigger false blackouts.
 */

export interface WakeLockSentinelLike {
  released?: boolean;
  release: () => Promise<void>;
  addEventListener?: (type: "release", listener: () => void) => void;
  removeEventListener?: (type: "release", listener: () => void) => void;
}

export interface WakeLockNavigatorLike {
  wakeLock?: {
    request: (type: "screen") => Promise<WakeLockSentinelLike>;
  };
}

export interface WakeLockDocumentLike {
  visibilityState: DocumentVisibilityState | string;
  addEventListener: (type: "visibilitychange", listener: () => void) => void;
  removeEventListener: (type: "visibilitychange", listener: () => void) => void;
}

export interface CallWakeLockOptions {
  navigatorObj?: WakeLockNavigatorLike | null;
  documentObj?: WakeLockDocumentLike | null;
  /** Invoked whenever the tab returns to visible during an active call (e.g. resume Web Audio) */
  onVisibilityResume?: () => void;
  /** Optional listener for wake lock active-state transitions */
  onActiveChange?: (active: boolean) => void;
}

export class CallWakeLockController {
  private nav: WakeLockNavigatorLike | null;
  private doc: WakeLockDocumentLike | null;
  private onVisibilityResume?: () => void;
  private onActiveChange?: (active: boolean) => void;

  private sentinel: WakeLockSentinelLike | null = null;
  private wanted = false;
  private requestToken = 0;
  private listenerAttached = false;
  private active = false;

  constructor(options: CallWakeLockOptions = {}) {
    this.nav =
      options.navigatorObj !== undefined
        ? options.navigatorObj
        : typeof navigator !== "undefined"
        ? (navigator as unknown as WakeLockNavigatorLike)
        : null;
    this.doc =
      options.documentObj !== undefined
        ? options.documentObj
        : typeof document !== "undefined"
        ? document
        : null;
    this.onVisibilityResume = options.onVisibilityResume;
    this.onActiveChange = options.onActiveChange;
  }

  public isSupported(): boolean {
    return Boolean(this.nav?.wakeLock && typeof this.nav.wakeLock.request === "function");
  }

  public isActive(): boolean {
    return this.active;
  }

  public isWanted(): boolean {
    return this.wanted;
  }

  private setActive(next: boolean): void {
    if (this.active !== next) {
      this.active = next;
      this.onActiveChange?.(next);
    }
  }

  private readonly handleSentinelRelease = (): void => {
    this.sentinel = null;
    this.setActive(false);
  };

  private readonly handleVisibilityChange = (): void => {
    if (!this.wanted) return;
    if (this.doc?.visibilityState === "visible") {
      this.onVisibilityResume?.();
      void this.requestSentinel();
    }
  };

  private attachVisibilityListener(): void {
    if (this.listenerAttached || !this.doc) return;
    this.doc.addEventListener("visibilitychange", this.handleVisibilityChange);
    this.listenerAttached = true;
  }

  private detachVisibilityListener(): void {
    if (!this.listenerAttached || !this.doc) return;
    this.doc.removeEventListener("visibilitychange", this.handleVisibilityChange);
    this.listenerAttached = false;
  }

  private async requestSentinel(): Promise<boolean> {
    if (!this.wanted) return false;
    if (!this.isSupported()) return false;
    if (this.doc && this.doc.visibilityState === "hidden") return false;
    if (this.sentinel && !this.sentinel.released) {
      this.setActive(true);
      return true;
    }

    const token = ++this.requestToken;
    try {
      const lock = await this.nav!.wakeLock!.request("screen");
      // If release() was called or superseded while request() was pending, release immediately
      if (!this.wanted || token !== this.requestToken) {
        await lock.release().catch(() => {});
        return false;
      }
      this.sentinel = lock;
      lock.addEventListener?.("release", this.handleSentinelRelease);
      this.setActive(true);
      return true;
    } catch {
      // Graceful fallback: zero console errors on battery-saver, permission, or unsupported environments
      this.setActive(false);
      return false;
    }
  }

  /**
   * Acquires screen wake lock and subscribes to visibilitychange re-acquisition.
   */
  public async acquire(): Promise<boolean> {
    this.wanted = true;
    this.attachVisibilityListener();
    return this.requestSentinel();
  }

  /**
   * Releases any held (or pending) wake lock and unsubscribes from visibilitychange.
   */
  public async release(): Promise<void> {
    this.wanted = false;
    this.requestToken += 1;
    this.detachVisibilityListener();

    const current = this.sentinel;
    this.sentinel = null;
    this.setActive(false);

    if (current) {
      current.removeEventListener?.("release", this.handleSentinelRelease);
      if (!current.released) {
        await current.release().catch(() => {});
      }
    }
  }

  public dispose(): Promise<void> {
    return this.release();
  }
}

// ── Progressive ProximitySensor Enhancement ────────────────

interface ProximitySensorInstance {
  near: boolean | null;
  start: () => void;
  stop: () => void;
  addEventListener: (type: "reading" | "error", listener: () => void) => void;
  removeEventListener: (type: "reading" | "error", listener: () => void) => void;
}

type ProximitySensorCtor = new (options?: { frequency?: number }) => ProximitySensorInstance;

export function startProximitySensorIfSupported(
  onNearChange: (near: boolean) => void,
  globalObj: Record<string, unknown> | undefined = typeof window !== "undefined"
    ? (window as unknown as Record<string, unknown>)
    : undefined
): () => void {
  const Ctor = globalObj?.ProximitySensor as ProximitySensorCtor | undefined;
  if (typeof Ctor !== "function") {
    return () => {};
  }

  let sensor: ProximitySensorInstance | null = null;
  const onReading = () => {
    if (sensor && typeof sensor.near === "boolean") {
      onNearChange(sensor.near);
    }
  };
  const onError = () => {
    // Silent graceful degradation if sensor permission is denied or unavailable
    try {
      sensor?.stop();
    } catch {}
  };

  try {
    sensor = new Ctor({ frequency: 5 });
    sensor.addEventListener("reading", onReading);
    sensor.addEventListener("error", onError);
    sensor.start();
  } catch {
    sensor = null;
    return () => {};
  }

  return () => {
    if (!sensor) return;
    try {
      sensor.removeEventListener("reading", onReading);
      sensor.removeEventListener("error", onError);
      sensor.stop();
    } catch {}
    sensor = null;
  };
}
