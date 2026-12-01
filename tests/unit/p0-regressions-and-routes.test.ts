import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";

import {
  resolveNvidiaChatApiKey,
  verifyCronAuth,
  validateApiRequest,
  _clearAuthTokenCache,
} from "../../src/lib/api-auth";
import { SignJWT } from "jose";
import {
  urlBase64ToUint8Array,
  isQuietHours,
  isHighPriorityEvent,
} from "../../src/lib/notification-settings";
import { shouldSkipNudgeForRecentActivity } from "../../src/lib/nudge-logic";
import { router } from "../../src/lib/providers/Router";
import type { ChatProvider } from "../../src/lib/providers/types";
import { POST as chatPost } from "../../src/app/api/chat/route";
import { POST as reactPost } from "../../src/app/api/chat/react/route";
import { POST as sttPost } from "../../src/app/api/stt/route";
import { POST as ttsPost } from "../../src/app/api/tts/route";
import { POST as visionPost } from "../../src/app/api/vision/route";
import { POST as subscribePost } from "../../src/app/api/notifications/subscribe/route";
import { GET as cronNotifyGet } from "../../src/app/api/cron/notify/route";
import { GET as cronNudgeGet } from "../../src/app/api/cron/nudge/route";
import { GET as cronIntegrityGet } from "../../src/app/api/cron/integrity/route";

// ── 1. API Key Resolution & Fail-Closed Cron Auth ─────────

test("resolveNvidiaChatApiKey supports NVIDIA_CHAT_API_KEY and NVIDIA_API_KEY fallback", () => {
  assert.equal(resolveNvidiaChatApiKey({ NVIDIA_CHAT_API_KEY: "nvapi-chat" }), "nvapi-chat");
  assert.equal(resolveNvidiaChatApiKey({ NVIDIA_API_KEY: "nvapi-master" }), "nvapi-master");
  assert.equal(
    resolveNvidiaChatApiKey({
      NVIDIA_CHAT_API_KEY: "your_chat_key_here",
      NVIDIA_API_KEY: "nvapi-master",
    }),
    "nvapi-master"
  );
  assert.equal(
    resolveNvidiaChatApiKey({
      NVIDIA_CHAT_API_KEY: "your_chat_key_here",
      NVIDIA_API_KEY: "your_master_key",
    }),
    null
  );
  assert.equal(resolveNvidiaChatApiKey({}), null);
});

test("verifyCronAuth validates Bearer, header, query secret, and fails closed in production", () => {
  const mkReq = (url: string, headers: Record<string, string> = {}) =>
    new NextRequest(url, { headers });

  // Production without CRON_SECRET MUST fail closed (401)
  const prodNoSecret = verifyCronAuth(mkReq("http://localhost:3000/api/cron/notify"), {
    NODE_ENV: "production",
  });
  assert.equal(prodNoSecret.ok, false);
  if (!prodNoSecret.ok) assert.equal(prodNoSecret.response.status, 401);

  // Dev without CRON_SECRET allows
  const devNoSecret = verifyCronAuth(mkReq("http://localhost:3000/api/cron/notify"), {
    NODE_ENV: "development",
  });
  assert.equal(devNoSecret.ok, true);

  // With CRON_SECRET set: wrong secret fails
  const wrongSecret = verifyCronAuth(
    mkReq("http://localhost:3000/api/cron/notify", { authorization: "Bearer wrong" }),
    { NODE_ENV: "production", CRON_SECRET: "top-secret" }
  );
  assert.equal(wrongSecret.ok, false);

  // Bearer token succeeds
  const bearerOk = verifyCronAuth(
    mkReq("http://localhost:3000/api/cron/notify", { authorization: "Bearer top-secret" }),
    { NODE_ENV: "production", CRON_SECRET: "top-secret" }
  );
  assert.equal(bearerOk.ok, true);

  // x-cron-secret header succeeds
  const headerOk = verifyCronAuth(
    mkReq("http://localhost:3000/api/cron/notify", { "x-cron-secret": "top-secret" }),
    { NODE_ENV: "production", CRON_SECRET: "top-secret" }
  );
  assert.equal(headerOk.ok, true);

  // ?secret= query param succeeds
  const queryOk = verifyCronAuth(
    mkReq("http://localhost:3000/api/cron/notify?secret=top-secret"),
    { NODE_ENV: "production", CRON_SECRET: "top-secret" }
  );
  assert.equal(queryOk.ok, true);
});

// ── 2. Cron Route Auth Integration ────────────────────────

test("All cron routes reject unauthorized requests with 401", async () => {
  const prevSecret = process.env.CRON_SECRET;
  process.env.CRON_SECRET = "expected-cron-secret";
  try {
    const reqNotify = new NextRequest("http://localhost:3000/api/cron/notify");
    const reqNudge = new NextRequest("http://localhost:3000/api/cron/nudge");
    const reqIntegrity = new NextRequest("http://localhost:3000/api/cron/integrity");

    assert.equal((await cronNotifyGet(reqNotify)).status, 401);
    assert.equal((await cronNudgeGet(reqNudge)).status, 401);
    assert.equal((await cronIntegrityGet(reqIntegrity)).status, 401);
  } finally {
    if (prevSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = prevSecret;
  }
});

// ── 3. Chat Streaming Error & Success Contract (P0 Fix) ───

test("POST /api/chat?stream=true returns non-200 HTTP error on pre-chunk provider failure", async () => {
  const prevPrimary = process.env.PRIMARY_PROVIDER;
  const prevNvidiaKey = process.env.NVIDIA_API_KEY;
  const originalNvidia = router.getProvider("nvidia");
  const originalGroq = router.getProvider("groq");

  const failingProvider: ChatProvider = {
    providerName: "nvidia",
    modelName: "mock-fail",
    capabilities: {
      supportsStreaming: true,
      supportsVision: false,
      supportsJsonMode: false,
      supportsReasoning: false,
      supportsFunctionCalling: false,
      supportsToolUse: false,
    },
    async generate() {
      throw new Error("429 Too Many Requests");
    },
    async *stream() {
      throw new Error("429 Too Many Requests");
    },
  };

  try {
    process.env.PRIMARY_PROVIDER = "nvidia";
    process.env.NVIDIA_API_KEY = "nvapi-test-key";
    router.clearProviders();
    router.registerProvider(failingProvider);

    const req = new NextRequest("http://localhost:3000/api/chat?stream=true", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        messages: [{ id: "1", role: "user", content: "hey", timestamp: Date.now() }],
      }),
    });

    const res = await chatPost(req);
    assert.notEqual(res.status, 200, "Pre-chunk stream failure must NOT return HTTP 200");
    assert.equal(res.status, 429);
  } finally {
    router.clearProviders();
    if (originalGroq) router.registerProvider(originalGroq);
    if (originalNvidia) router.registerProvider(originalNvidia);
    if (prevPrimary === undefined) delete process.env.PRIMARY_PROVIDER;
    else process.env.PRIMARY_PROVIDER = prevPrimary;
    if (prevNvidiaKey === undefined) delete process.env.NVIDIA_API_KEY;
    else process.env.NVIDIA_API_KEY = prevNvidiaKey;
  }
});

test("POST /api/chat?stream=true returns non-200 on empty (zero-chunk) stream and 200 on valid chunks", async () => {
  const prevPrimary = process.env.PRIMARY_PROVIDER;
  const prevNvidiaKey = process.env.NVIDIA_API_KEY;
  const originalNvidia = router.getProvider("nvidia");
  const originalGroq = router.getProvider("groq");

  const emptyProvider: ChatProvider = {
    providerName: "nvidia",
    modelName: "mock-empty",
    capabilities: {
      supportsStreaming: true,
      supportsVision: false,
      supportsJsonMode: false,
      supportsReasoning: false,
      supportsFunctionCalling: false,
      supportsToolUse: false,
    },
    async generate() {
      return "";
    },
    async *stream() {
      // yields nothing
    },
  };

  const goodProvider: ChatProvider = {
    providerName: "nvidia",
    modelName: "mock-good",
    capabilities: emptyProvider.capabilities,
    async generate() {
      return "hey, i'm here 😊";
    },
    async *stream() {
      yield "hey, ";
      yield "i'm here 😊";
    },
  };

  try {
    process.env.PRIMARY_PROVIDER = "nvidia";
    process.env.NVIDIA_API_KEY = "nvapi-test-key";

    // Empty stream -> non-200
    router.clearProviders();
    router.registerProvider(emptyProvider);
    const emptyReq = new NextRequest("http://localhost:3000/api/chat?stream=true", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        messages: [{ id: "1", role: "user", content: "hi", timestamp: Date.now() }],
      }),
    });
    const emptyRes = await chatPost(emptyReq);
    assert.notEqual(emptyRes.status, 200);

    // Valid stream -> 200 with full assembled text
    router.clearProviders();
    router.registerProvider(goodProvider);
    const goodReq = new NextRequest("http://localhost:3000/api/chat?stream=true", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        messages: [{ id: "1", role: "user", content: "hi", timestamp: Date.now() }],
      }),
    });
    const goodRes = await chatPost(goodReq);
    assert.equal(goodRes.status, 200);
    const bodyText = await goodRes.text();
    assert.equal(bodyText, "hey, i'm here 😊");
  } finally {
    router.clearProviders();
    if (originalGroq) router.registerProvider(originalGroq);
    if (originalNvidia) router.registerProvider(originalNvidia);
    if (prevPrimary === undefined) delete process.env.PRIMARY_PROVIDER;
    else process.env.PRIMARY_PROVIDER = prevPrimary;
    if (prevNvidiaKey === undefined) delete process.env.NVIDIA_API_KEY;
    else process.env.NVIDIA_API_KEY = prevNvidiaKey;
  }
});

// ── 4. Nudge Recent Activity Guard (P0 Fix) ───────────────

test("shouldSkipNudgeForRecentActivity prevents nudging active users with an older chat", () => {
  const now = new Date("2026-11-28T12:00:00Z");

  // Active in the last 2 minutes -> always skip (even dropoff)
  assert.equal(
    shouldSkipNudgeForRecentActivity({
      mostRecentConversationAt: "2026-11-28T11:59:00Z",
      isDropoff: true,
      isActiveInLastMinutes: true,
      now,
    }),
    true
  );

  // User chatted 2 hours ago in a newer convo (not a dropoff) -> skip inactivity nudge
  assert.equal(
    shouldSkipNudgeForRecentActivity({
      mostRecentConversationAt: "2026-11-28T10:00:00Z",
      isDropoff: false,
      isActiveInLastMinutes: false,
      now,
    }),
    true
  );

  // Genuine mid-conversation dropoff (30 min ago, not active in last 2 min) -> allowed
  assert.equal(
    shouldSkipNudgeForRecentActivity({
      mostRecentConversationAt: "2026-11-28T11:30:00Z",
      isDropoff: true,
      isActiveInLastMinutes: false,
      now,
    }),
    false
  );

  // Inactive for 30 hours -> allowed
  assert.equal(
    shouldSkipNudgeForRecentActivity({
      mostRecentConversationAt: "2026-11-27T06:00:00Z",
      isDropoff: false,
      isActiveInLastMinutes: false,
      now,
    }),
    false
  );
});

// ── 5. Push VAPID Base64URL Decoder & Notification Settings ─

test("urlBase64ToUint8Array decodes base64url VAPID keys accurately", () => {
  // "Hello" in base64url is "SGVsbG8" (no padding)
  const decoded = urlBase64ToUint8Array("SGVsbG8");
  assert.ok(decoded instanceof Uint8Array);
  assert.equal(Buffer.from(decoded).toString("utf8"), "Hello");

  // URL-safe characters (- and _) decode properly
  const rawBytes = new Uint8Array([251, 255, 254, 1, 2, 3]);
  const b64url = Buffer.from(rawBytes)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  assert.deepEqual(Array.from(urlBase64ToUint8Array(b64url)), Array.from(rawBytes));
});

test("Notification priority & quiet hours UTC guard", () => {
  assert.equal(isHighPriorityEvent("reminder"), true);
  assert.equal(isHighPriorityEvent("promise"), true);
  assert.equal(isHighPriorityEvent("followup"), false);
  assert.equal(isHighPriorityEvent("nudge"), false);

  assert.equal(
    isQuietHours({
      notifications_enabled: true,
      quiet_hours_start: "00:00",
      quiet_hours_end: "23:59",
      timezone: "UTC",
      push_subscription: null,
    }),
    false
  );
});

// ── 6. PWA & Service Worker Asset Integrity ───────────────

test("public/sw.js badge/icon assets exist on disk and uses per-conversation tag", () => {
  const swPath = path.join(process.cwd(), "public", "sw.js");
  const swContent = fs.readFileSync(swPath, "utf8");

  assert.ok(
    !swContent.includes("icon-72x72.png"),
    "sw.js must not reference missing icon-72x72.png"
  );
  assert.ok(
    swContent.includes("her-${data.conversationId}"),
    "sw.js should tag notifications per conversationId"
  );

  // Verify every icon referenced in manifest.json exists in public/
  const manifestPath = path.join(process.cwd(), "public", "manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
    icons: { src: string }[];
  };
  for (const icon of manifest.icons) {
    const cleanRel = icon.src.split("?")[0].replace(/^\//, "");
    const abs = path.join(process.cwd(), "public", cleanRel);
    assert.ok(fs.existsSync(abs), `Missing manifest icon: ${cleanRel}`);
  }
});

// ── 7. API Route Input Validation Contracts ───────────────

test("API routes reject invalid payloads cleanly with 4xx status codes", async () => {
  // /api/chat missing messages
  const chatRes = await chatPost(
    new NextRequest("http://localhost:3000/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ messages: [] }),
    })
  );
  assert.equal(chatRes.status, 400);

  // /api/chat/react missing fields
  const reactRes = await reactPost(
    new NextRequest("http://localhost:3000/api/chat/react", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    })
  );
  assert.equal(reactRes.status, 400);

  // /api/tts empty text
  const ttsRes = await ttsPost(
    new NextRequest("http://localhost:3000/api/tts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "   " }),
    })
  );
  assert.equal(ttsRes.status, 400);

  // /api/stt empty audio buffer returns empty transcript gracefully
  const sttRes = await sttPost(
    new NextRequest("http://localhost:3000/api/stt", {
      method: "POST",
      headers: { "Content-Type": "audio/wav" },
      body: new Uint8Array(10),
    })
  );
  assert.equal(sttRes.status, 200);
  assert.deepEqual(await sttRes.json(), { transcript: "" });

  // /api/vision invalid image
  const visionRes = await visionPost(
    new NextRequest("http://localhost:3000/api/vision", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ image: "https://not-a-data-url.example/pic.png" }),
    })
  );
  assert.equal(visionRes.status, 400);

  // /api/notifications/subscribe missing endpoint
  const subRes = await subscribePost(
    new NextRequest("http://localhost:3000/api/notifications/subscribe", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    })
  );
  assert.equal(subRes.status, 400);
});

// ── 8. Local Cryptographic JWT Auth Verification (P0 Voice Latency Fix) ──

test("validateApiRequest verifies Supabase HS256 JWTs locally via jose with zero remote RTT", async () => {
  const prevUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const prevAnon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const prevSecret = process.env.SUPABASE_JWT_SECRET;
  const origFetch = globalThis.fetch;

  const supabaseUrl = "https://local-jwt-test.supabase.co";
  const secret = "super-secret-supabase-jwt-signing-key-2026";
  process.env.NEXT_PUBLIC_SUPABASE_URL = supabaseUrl;
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "eyJhbGciOiJIUzI1NiJ9.anon.placeholder";
  process.env.SUPABASE_JWT_SECRET = secret;
  _clearAuthTokenCache();

  let remoteFetchCalled = false;
  globalThis.fetch = (async () => {
    remoteFetchCalled = true;
    throw new Error("Local JWT verification must not hit remote Supabase auth endpoint");
  }) as typeof fetch;

  try {
    const key = new TextEncoder().encode(secret);
    const validJwt = await new SignJWT({ role: "authenticated" })
      .setProtectedHeader({ alg: "HS256", typ: "JWT" })
      .setIssuer(`${supabaseUrl}/auth/v1`)
      .setSubject("user-satya-42")
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(key);

    const validReq = new NextRequest("http://localhost:3000/api/chat", {
      headers: { authorization: `Bearer ${validJwt}` },
    });
    const okRes = await validateApiRequest(validReq);
    assert.equal(okRes.error, null);
    assert.equal(okRes.userId, "user-satya-42");
    assert.equal(remoteFetchCalled, false, "First valid token verification must stay local");

    // Second call hits the verified-token cache cleanly
    const cachedRes = await validateApiRequest(validReq);
    assert.equal(cachedRes.error, null);
    assert.equal(cachedRes.userId, "user-satya-42");

    // Tampered signature must be rejected locally with 401
    const badKey = new TextEncoder().encode("wrong-secret-key-for-signature-test");
    const forgedJwt = await new SignJWT({ role: "authenticated" })
      .setProtectedHeader({ alg: "HS256", typ: "JWT" })
      .setIssuer(`${supabaseUrl}/auth/v1`)
      .setSubject("attacker-99")
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(badKey);
    const forgedRes = await validateApiRequest(
      new NextRequest("http://localhost:3000/api/chat", {
        headers: { authorization: `Bearer ${forgedJwt}` },
      })
    );
    assert.equal(forgedRes.userId, null);
    assert.equal(forgedRes.error?.status, 401);
    assert.equal(remoteFetchCalled, false);

    // Expired JWT must be rejected locally with 401
    const expiredJwt = await new SignJWT({ role: "authenticated" })
      .setProtectedHeader({ alg: "HS256", typ: "JWT" })
      .setIssuer(`${supabaseUrl}/auth/v1`)
      .setSubject("user-expired")
      .setIssuedAt(Math.floor(Date.now() / 1000) - 600)
      .setExpirationTime(Math.floor(Date.now() / 1000) - 60)
      .sign(key);
    const expiredRes = await validateApiRequest(
      new NextRequest("http://localhost:3000/api/chat", {
        headers: { authorization: `Bearer ${expiredJwt}` },
      })
    );
    assert.equal(expiredRes.userId, null);
    assert.equal(expiredRes.error?.status, 401);
    assert.equal(remoteFetchCalled, false);
  } finally {
    _clearAuthTokenCache();
    globalThis.fetch = origFetch;
    if (prevUrl === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    else process.env.NEXT_PUBLIC_SUPABASE_URL = prevUrl;
    if (prevAnon === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    else process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = prevAnon;
    if (prevSecret === undefined) delete process.env.SUPABASE_JWT_SECRET;
    else process.env.SUPABASE_JWT_SECRET = prevSecret;
  }
});
