// HER — Production Mobile PWA Service Worker (Android & iOS)
//
// Zero-Reinstall Auto-Update Architecture:
// - NEVER caches HTML pages, Next.js build chunks, or live API/voice streams.
// - Always fetches fresh HTML on navigation so every CI/CD deploy activates
//   automatically on installed Android & iOS PWAs without reinstalling.
// - Precaches a warm offline fallback page (/offline.html) for cold offline launches.
// - Preserves Web Push notifications & conversation deep-linking (/?c=<id>).

const CACHE_VERSION = "20261203-23";
const CACHE_NAME = `her-static-${CACHE_VERSION}`;
const OFFLINE_URL = "/offline.html";

const PRECACHE_ASSETS = [
  OFFLINE_URL,
  "/icons/icon-192x192.png",
  "/icons/icon-512x512.png",
  "/icons/apple-touch-icon.png",
];

// Install: precache lightweight offline shell assets and activate immediately.
self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(PRECACHE_ASSETS))
      .catch(() => {})
      .then(() => self.skipWaiting())
  );
});

// Allow client (RegisterSW) to force-activate a waiting worker immediately.
self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "SKIP_WAITING") {
    self.skipWaiting();
  }
});

// Activate: purge ALL old caches, enable Navigation Preload when available,
// and claim open clients so updates take effect without manual cache clearing.
self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))
      );
      if ("navigationPreload" in self.registration) {
        await self.registration.navigationPreload.enable().catch(() => {});
      }
      await self.clients.claim();
    })()
  );
});

// Push notifications: display notification when received from server
// Compatible with Android Chrome/Edge and iOS 16.4+ Home Screen Web Push.
self.addEventListener("push", (event) => {
  if (!event.data) return;

  try {
    let payload;
    try {
      payload = event.data.json();
    } catch {
      payload = { title: "Satya", body: event.data.text(), data: {} };
    }
    const title = payload.title || "Satya";
    const data = payload.data || {};
    const tag = data.conversationId ? `her-${data.conversationId}` : "her-notification";
    const options = {
      body: payload.body || "",
      icon: "/icons/icon-192x192.png",
      badge: "/icons/icon-192x192.png",
      tag,
      renotify: true,
      data,
    };

    event.waitUntil(self.registration.showNotification(title, options));
  } catch (err) {
    console.warn("[HER SW] Push parse error:", err);
  }
});

// Notification click: open or focus the correct conversation.
// If the notification carries a conversationId, the URL becomes /?c=<id>
// so the chat page can switch to that conversation on load. If the app is
// already open, we postMessage the id so the page can switch in-place
// without a navigation.
self.addEventListener("notificationclick", (event) => {
  event.notification.close();

  const data = event.notification.data || {};
  const convoId = data.conversationId || null;
  const fallbackUrl = data.url === "/chat" ? "/" : (data.url || "/");
  const targetUrl = convoId ? `/?c=${encodeURIComponent(convoId)}` : fallbackUrl;

  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clientList) => {
      for (const client of clientList) {
        try {
          const clientUrl = new URL(client.url);
          if (clientUrl.origin === self.location.origin && "focus" in client) {
            if (convoId) {
              client.postMessage({ type: "her:open-conversation", conversationId: convoId });
            }
            return client.focus();
          }
        } catch {}
      }
      return self.clients.openWindow(targetUrl);
    })
  );
});

/**
 * Returns true if the URL carries Supabase / OAuth callback tokens.
 * Those navigations are never intercepted so redirect flows stay pristine.
 */
function isAuthCallbackUrl(url) {
  return (
    url.searchParams.has("code") ||
    url.searchParams.has("token_hash") ||
    url.searchParams.has("access_token") ||
    url.searchParams.has("error_description")
  );
}

// Fetch strategy:
// - Non-GET, cross-origin, API, _next chunks, SSE streams → NetworkOnly (do not intercept)
// - Auth callback navigations                             → NetworkOnly (do not intercept)
// - Normal HTML navigations                               → NetworkOnly with /offline.html fallback on failure
// - /manifest.json                                        → Network-first (instant PWA metadata updates)
// - Static icons/images/offline/VAD                       → Stale-while-revalidate (fast + auto-refreshes)
self.addEventListener("fetch", (event) => {
  const { request } = event;

  if (request.method !== "GET") return;

  const url = new URL(request.url);

  // Same-origin only — never intercept Supabase, NVIDIA, Groq, or external traffic.
  if (url.origin !== self.location.origin) return;

  // Never intercept API routes, Next.js versioned build chunks, or EventStreams.
  const accept = request.headers.get("accept") || "";
  if (
    url.pathname.startsWith("/api/") ||
    url.pathname.startsWith("/_next/") ||
    accept.includes("text/event-stream")
  ) {
    return;
  }

  // HTML navigations: never cache HTML; only serve /offline.html if completely offline.
  if (request.mode === "navigate") {
    if (isAuthCallbackUrl(url)) return;
    event.respondWith(
      (async () => {
        try {
          const preload = await event.preloadResponse;
          if (preload) return preload;
          return await fetch(request);
        } catch {
          const cachedOffline = await caches.match(OFFLINE_URL);
          if (cachedOffline) return cachedOffline;
          return new Response(
            "<!doctype html><meta charset=utf-8><title>Satya — Offline</title><body style='background:#F7F2EA;color:#2E2723;font-family:sans-serif;display:grid;place-items:center;height:100vh;margin:0'><p>You are offline. Reconnect and reload.</p></body>",
            { status: 503, headers: { "Content-Type": "text/html; charset=utf-8" } }
          );
        }
      })()
    );
    return;
  }

  // Manifest: network-first so updated icons, theme colors, and shortcuts arrive immediately.
  if (url.pathname === "/manifest.json") {
    event.respondWith(
      (async () => {
        try {
          const fresh = await fetch(request, { cache: "no-cache" });
          if (fresh.ok) {
            const cache = await caches.open(CACHE_NAME);
            cache.put(request, fresh.clone()).catch(() => {});
          }
          return fresh;
        } catch {
          const cached = await caches.match(request);
          return cached || Response.error();
        }
      })()
    );
    return;
  }

  // Static assets (icons, favicons, reference images, VAD binaries) → stale-while-revalidate.
  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      const cached = await cache.match(request);

      const networkPromise = fetch(request)
        .then((response) => {
          if (response && response.ok && response.type === "basic") {
            cache.put(request, response.clone()).catch(() => {});
          }
          return response;
        })
        .catch(() => null);

      if (cached) {
        event.waitUntil(networkPromise);
        return cached;
      }

      const fresh = await networkPromise;
      return fresh || Response.error();
    })()
  );
});
