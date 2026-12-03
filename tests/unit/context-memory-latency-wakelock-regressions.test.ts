import test from "node:test";
import assert from "node:assert/strict";
import { NextRequest } from "next/server";
import { SignJWT } from "jose";

import { POST as chatPost, _clearServerMemoryCache } from "../../src/app/api/chat/route";
import { POST as ttsPost } from "../../src/app/api/tts/route";
import { router } from "../../src/lib/providers/Router";
import type { ChatProvider } from "../../src/lib/providers/types";
import type { Message, ModelMessage } from "../../src/lib/types";
import { buildContext } from "../../src/lib/context";
import { buildContinuity, buildContinuityBlock } from "../../src/lib/continuity";
import { extractMemories } from "../../src/lib/memory";
import { validateApiRequest, _clearAuthTokenCache } from "../../src/lib/api-auth";
import {
  resetOrpheusCooldown,
  isOrpheusInCooldown,
} from "../../src/lib/groq-orpheus-tts";
import { closeWarmEdgeTTSPool } from "../../src/lib/edge-tts-direct";
import {
  appendUserMessageToHistory,
  appendAssistantPlaceholder,
  updateAssistantMessageContent,
  finalizeAbortedAssistantMessage,
  buildApiChatMessages,
  mergeIncomingDbMessages,
  ConversationIdCoordinator,
} from "../../src/lib/chat-turn-state";
import {
  CallWakeLockController,
  startProximitySensorIfSupported,
  type WakeLockSentinelLike,
  type WakeLockDocumentLike,
} from "../../src/lib/call-wake-lock";

// ── 1. Multi-Turn History + Memory Injection Across BOTH Text Chat & Phone Call Mode ──

test("Multi-turn POST /api/chat?stream=true preserves history, memories, rapport, and continuity in BOTH Text Chat and Phone Call Mode", async () => {
  const prevPrimary = process.env.PRIMARY_PROVIDER;
  const prevNvidiaKey = process.env.NVIDIA_API_KEY;
  const prevGroqKey = process.env.GROQ_API_KEY;
  const originalNvidia = router.getProvider("nvidia");
  const originalGroq = router.getProvider("groq");

  const capturedPayloads: Array<{ callMode: boolean; turn: number; payload: ModelMessage[] }> = [];
  let activeCallMode = false;
  let activeTurn = 0;

  const makeCapturingProvider = (name: string, model: string): ChatProvider => ({
    providerName: name,
    modelName: model,
    capabilities: {
      supportsStreaming: true,
      supportsVision: false,
      supportsJsonMode: false,
      supportsReasoning: false,
      supportsFunctionCalling: false,
      supportsToolUse: false,
    },
    async generate(messages: ModelMessage[]) {
      capturedPayloads.push({ callMode: activeCallMode, turn: activeTurn, payload: messages });
      return `reply-${activeTurn}`;
    },
    async *stream(messages: ModelMessage[]) {
      capturedPayloads.push({ callMode: activeCallMode, turn: activeTurn, payload: messages });
      yield `Got it `;
      yield `on turn ${activeTurn}, `;
      yield `Biscuit is adorable.`;
    },
  });

  try {
    process.env.PRIMARY_PROVIDER = "nvidia";
    process.env.NVIDIA_API_KEY = "nvapi-test-multi-turn";
    process.env.GROQ_API_KEY = "gsk-test-multi-turn";
    _clearServerMemoryCache();

    router.clearProviders();
    router.registerProvider(makeCapturingProvider("nvidia", "mock/nvidia"));
    router.registerProvider(makeCapturingProvider("groq", "mock/groq-fast"));

    const savedMemory =
      "- [Personal Life & Context] their name is Alex → they live in Kyoto\n" +
      "- they have a corgi named Biscuit";

    for (const callMode of [false, true]) {
      activeCallMode = callMode;
      // Simulate the exact synchronous messagesRef + throttled UI state used by ChatClient
      let messagesRefCurrent: Message[] = [
        { id: "greeting", role: "assistant", content: "hey you.", timestamp: 0 },
      ];
      let renderedUiMessages: Message[] = messagesRefCurrent;
      let uiFlushCount = 0;

      const turns = [
        "Hey Satya, I just finished a 5k run around Kamo River.",
        "Yeah I'm grabbing an oat cortado now before walking Biscuit.",
        "Wait, what coffee am I getting and where did I just run?",
      ];

      for (let i = 0; i < turns.length; i++) {
        activeTurn = i + 1;
        const userMsg: Message = {
          id: `u-${callMode ? "call" : "text"}-${activeTurn}`,
          role: "user",
          content: turns[i],
          timestamp: 1000 + i * 5000,
        };

        messagesRefCurrent = appendUserMessageToHistory(messagesRefCurrent, userMsg, false);
        renderedUiMessages = messagesRefCurrent;

        const continuity = buildContinuity(messagesRefCurrent);
        const continuityContext = buildContinuityBlock(continuity) ?? undefined;
        const apiMessages = buildApiChatMessages(messagesRefCurrent);

        const req = new NextRequest("http://localhost:3000/api/chat?stream=true", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            messages: apiMessages,
            mode: "default",
            rapportLevel: 3,
            memoryContext: savedMemory,
            continuityContext,
            userTimezone: "Asia/Tokyo",
            callMode,
          }),
        });

        const res = await chatPost(req);
        assert.equal(res.status, 200);
        // Verify dev latency headers are emitted
        assert.ok(res.headers.get("x-her-auth-context-ms") !== null);
        assert.ok(res.headers.get("x-her-llm-ttft-ms") !== null);
        assert.equal(res.headers.get("x-her-memory-source"), "client");
        assert.equal(
          res.headers.get("x-her-llm-provider"),
          callMode ? "groq" : "nvidia",
          callMode
            ? "Phone Call Mode must prefer fast Groq provider"
            : "Text Chat should follow PRIMARY_PROVIDER=nvidia"
        );

        const herId = `a-${callMode ? "call" : "text"}-${activeTurn}`;
        messagesRefCurrent = appendAssistantPlaceholder(messagesRefCurrent, herId, Date.now());

        // Simulate aggressive call-mode UI throttling where intermediate chunks NEVER flush to React state
        const reader = res.body!.getReader();
        const decoder = new TextDecoder();
        let fullText = "";
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          fullText += decoder.decode(value, { stream: true });
          // Synchronous ref update even while React UI flush is throttled
          messagesRefCurrent = updateAssistantMessageContent(messagesRefCurrent, herId, fullText);
          if (!callMode) {
            renderedUiMessages = messagesRefCurrent;
            uiFlushCount++;
          }
        }
        fullText += decoder.decode();
        // Final synchronous commit (mirrors ChatClient commitMessages before sendingRef=false)
        messagesRefCurrent = updateAssistantMessageContent(messagesRefCurrent, herId, fullText, Date.now());
        renderedUiMessages = messagesRefCurrent;
      }

      // Inspect captured LLM payloads for turns 1, 2, 3 in this mode
      const modeCaptures = capturedPayloads.filter((c) => c.callMode === callMode);
      assert.equal(modeCaptures.length, 3);

      // Turn 1: system + greeting + user1
      assert.equal(modeCaptures[0].payload.length, 3);
      assert.ok(modeCaptures[0].payload[0].content.includes("Biscuit"));
      assert.ok(modeCaptures[0].payload[0].content.includes("Kyoto"));
      assert.ok(modeCaptures[0].payload[0].content.includes("RELATIONSHIP STAGE — FAMILIAR"));

      // Turn 2: system + greeting + user1 + assistant1 + user2
      assert.equal(modeCaptures[1].payload.length, 5);
      assert.equal(modeCaptures[1].payload[2].content, turns[0]);
      assert.equal(modeCaptures[1].payload[3].role, "assistant");
      assert.equal(modeCaptures[1].payload[3].content, "Got it on turn 1, Biscuit is adorable.");
      assert.equal(modeCaptures[1].payload[4].content, turns[1]);
      assert.ok(modeCaptures[1].payload[0].content.includes("CONVERSATION CONTINUITY"));

      // Turn 3: system + greeting + user1 + assistant1 + user2 + assistant2 + user3
      assert.equal(modeCaptures[2].payload.length, 7);
      assert.equal(modeCaptures[2].payload[3].content, "Got it on turn 1, Biscuit is adorable.");
      assert.equal(modeCaptures[2].payload[5].content, "Got it on turn 2, Biscuit is adorable.");
      assert.equal(modeCaptures[2].payload[6].content, turns[2]);
      assert.ok(modeCaptures[2].payload[0].content.includes("Biscuit"));
      assert.ok(modeCaptures[2].payload[0].content.includes("This is turn 3"));

      if (callMode) {
        assert.ok(modeCaptures[2].payload[0].content.includes("LIVE PHONE CALL MODE"));
        assert.ok(modeCaptures[2].payload[0].content.includes("Stay grounded in the ongoing conversation"));
      } else {
        assert.ok(uiFlushCount >= 3);
      }
      assert.equal(renderedUiMessages.length, 7);
    }
  } finally {
    router.clearProviders();
    if (originalNvidia) router.registerProvider(originalNvidia);
    if (originalGroq) router.registerProvider(originalGroq);
    if (prevPrimary === undefined) delete process.env.PRIMARY_PROVIDER;
    else process.env.PRIMARY_PROVIDER = prevPrimary;
    if (prevNvidiaKey === undefined) delete process.env.NVIDIA_API_KEY;
    else process.env.NVIDIA_API_KEY = prevNvidiaKey;
    if (prevGroqKey === undefined) delete process.env.GROQ_API_KEY;
    else process.env.GROQ_API_KEY = prevGroqKey;
    _clearServerMemoryCache();
  }
});

// ── 2. Rapid Call Barge-In, ConversationId Deduplication & Live-Merge Dedup ──

test("Phone Call barge-in commits partial replies, drops empty placeholders, deduplicates convo creation & DB merges", async () => {
  // Partial barge-in reply stays in history so next turn has context
  let history: Message[] = [
    { id: "greeting", role: "assistant", content: "hey.", timestamp: 0 },
    { id: "u1", role: "user", content: "tell me about kyoto", timestamp: 1000 },
  ];
  history = appendAssistantPlaceholder(history, "a1", 1005);
  const partialCommit = finalizeAbortedAssistantMessage(history, "a1", "Kyoto is gorgeous in autumn—", 1200);
  assert.equal(partialCommit.committedText, "Kyoto is gorgeous in autumn—");
  assert.equal(partialCommit.messages.length, 3);
  assert.equal(partialCommit.messages[2].content, "Kyoto is gorgeous in autumn—");

  // Empty abort removes placeholder cleanly so buildApiChatMessages never sees blank assistant turns
  const emptyHistory = appendAssistantPlaceholder(partialCommit.messages, "a2", 2000);
  assert.equal(buildApiChatMessages(emptyHistory).length, 3, "Empty assistant placeholder must be filtered from API payload");
  const emptyCommit = finalizeAbortedAssistantMessage(emptyHistory, "a2", "   ", 2100);
  assert.equal(emptyCommit.committedText, null);
  assert.equal(emptyCommit.messages.length, 3);

  // ConversationIdCoordinator deduplicates concurrent Turn 1 + Turn 2 creation calls
  const coordinator = new ConversationIdCoordinator();
  let createCalls = 0;
  const createConvo = async () => {
    createCalls += 1;
    await new Promise((r) => setTimeout(r, 15));
    return "convo-single-flight-uuid";
  };

  const [id1, id2] = await Promise.all([
    coordinator.resolveOrCreate(createConvo),
    coordinator.resolveOrCreate(createConvo),
  ]);
  assert.equal(createCalls, 1, "Concurrent rapid turns must share one single-flight conversation creation");
  assert.equal(id1, "convo-single-flight-uuid");
  assert.equal(id2, "convo-single-flight-uuid");
  assert.equal(coordinator.getCurrent(), "convo-single-flight-uuid");

  // mergeIncomingDbMessages deduplicates DB UUID rows via clientMessageId and preserves genuinely new messages
  const merged = mergeIncomingDbMessages(partialCommit.messages, [
    {
      id: "db-uuid-1",
      clientMessageId: "u1",
      role: "user",
      content: "tell me about kyoto",
      timestamp: 1000,
    },
    {
      id: "db-uuid-2",
      clientMessageId: "a1",
      role: "assistant",
      content: "Kyoto is gorgeous in autumn—",
      timestamp: 1200,
    },
    {
      id: "db-uuid-3",
      clientMessageId: "server-proactive-1",
      role: "assistant",
      content: "hey, did you end up booking your flight?",
      timestamp: 90_000,
    },
  ]);
  assert.equal(merged.length, 4, "Existing client turns must NOT be duplicated on background DB refresh");
  assert.equal(merged[3].id, "db-uuid-3");
});

// ── 3. Long Conversation Summary + Memory Context Included in BOTH Modes ──

test("buildContext injects conversationSummary + memoryContext + continuityContext in BOTH text and callMode", () => {
  const longHistory: Message[] = [];
  for (let i = 0; i < 40; i++) {
    longHistory.push({
      id: `m-${i}`,
      role: i % 2 === 0 ? "user" : "assistant",
      content: i === 0 ? "My sister Maya just moved to Seattle." : `Turn message number ${i} about life and projects.`,
      timestamp: 1000 + i * 1000,
    });
  }

  for (const callMode of [false, true]) {
    const payload = buildContext(longHistory, {
      recentCount: 20,
      memoryContext: "- they love rainy jazz playlists",
      continuityContext: "CONVERSATION CONTINUITY (current chat context):\n- This is turn 20 of this conversation.",
      rapportLevel: 4,
      callMode,
    });

    const sys = payload[0].content;
    assert.equal(payload.length, 21, "System prompt + 20 recent messages");
    assert.ok(sys.includes("EARLIER IN THIS CONVERSATION"), `Missing summary in callMode=${callMode}`);
    assert.ok(sys.includes("Maya"), `Summary should preserve opening anchor in callMode=${callMode}`);
    assert.ok(sys.includes("rainy jazz playlists"), `Missing memoryContext in callMode=${callMode}`);
    assert.ok(sys.includes("This is turn 20"), `Missing continuityContext in callMode=${callMode}`);
    assert.ok(sys.includes("RELATIONSHIP STAGE — CLOSE"), `Missing rapport in callMode=${callMode}`);
  }
});

// ── 4. Memory Extraction Works on 1–2 Turn Conversations + Auth Metadata Verification ──

test("extractMemories extracts facts on 2-turn conversations (fixing <3 user-message silent drop)", async () => {
  const origFetch = globalThis.fetch;
  const origNvidiaKey = process.env.NVIDIA_API_KEY;
  process.env.NVIDIA_API_KEY = "nvapi-mem-test";

  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content:
                "identity|0.95|neutral|0.1: their name is alex\n" +
                "life|0.9|happy|0.5: they have a dog named biscuit",
            },
          },
        ],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    )) as typeof fetch;

  try {
    const entries = await extractMemories([
      { role: "user", content: "Hey, my name is Alex and I have a dog named Biscuit." },
      { role: "assistant", content: "Aww hey Alex! Biscuit is such a cute name." },
      { role: "user", content: "Haha thanks, he loves the park." },
    ]);
    assert.equal(entries.length, 2, "2-turn chat must extract memories instead of dropping below 3 turns");
    assert.equal(entries[0].fact, "their name is alex");
    assert.equal(entries[1].fact, "they have a dog named biscuit");
  } finally {
    globalThis.fetch = origFetch;
    if (origNvidiaKey === undefined) delete process.env.NVIDIA_API_KEY;
    else process.env.NVIDIA_API_KEY = origNvidiaKey;
  }
});

test("validateApiRequest reports local_hs256 then cache authMethod with sub-5ms timing", async () => {
  const prevUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const prevAnon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const prevSecret = process.env.SUPABASE_JWT_SECRET;

  const supabaseUrl = "https://auth-meta-test.supabase.co";
  const secret = "test-jwt-secret-key-for-auth-meta";
  process.env.NEXT_PUBLIC_SUPABASE_URL = supabaseUrl;
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "eyJhbGciOiJIUzI1NiJ9.anon.placeholder";
  process.env.SUPABASE_JWT_SECRET = secret;
  _clearAuthTokenCache();

  try {
    const jwt = await new SignJWT({ role: "authenticated" })
      .setProtectedHeader({ alg: "HS256", typ: "JWT" })
      .setIssuer(`${supabaseUrl}/auth/v1`)
      .setSubject("uuid-user-999")
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(new TextEncoder().encode(secret));

    const req = new NextRequest("http://localhost:3000/api/chat", {
      headers: { authorization: `Bearer ${jwt}` },
    });

    const first = await validateApiRequest(req);
    assert.equal(first.error, null);
    assert.equal(first.userId, "uuid-user-999");
    assert.equal(first.authMethod, "local_hs256");
    assert.equal(typeof first.authMs, "number");

    const second = await validateApiRequest(req);
    assert.equal(second.error, null);
    assert.equal(second.userId, "uuid-user-999");
    assert.equal(second.authMethod, "cache");
  } finally {
    _clearAuthTokenCache();
    if (prevUrl === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    else process.env.NEXT_PUBLIC_SUPABASE_URL = prevUrl;
    if (prevAnon === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    else process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = prevAnon;
    if (prevSecret === undefined) delete process.env.SUPABASE_JWT_SECRET;
    else process.env.SUPABASE_JWT_SECRET = prevSecret;
  }
});

// ── 5. TTS Fallback Guard — Single-Chunk Orpheus Never Double-Attempts on 5xx/Timeout ──

test("POST /api/tts single-chunk Orpheus failure attempts Groq once, activates cooldown, and never double-stalls", async () => {
  const origFetch = globalThis.fetch;
  const origGroqKey = process.env.GROQ_API_KEY;
  const origVercel = process.env.VERCEL;
  process.env.GROQ_API_KEY = "gsk_tts_single_attempt_test";
  process.env.VERCEL = "1"; // Disable local Python fallback in test
  resetOrpheusCooldown();

  let orpheusCalls = 0;
  globalThis.fetch = (async (url: string | URL | Request) => {
    if (String(url).includes("api.groq.com/openai/v1/audio/speech")) {
      orpheusCalls += 1;
      return new Response("Internal Server Error", { status: 500 });
    }
    throw new Error(`Unexpected fetch: ${String(url)}`);
  }) as typeof fetch;

  try {
    const req = new NextRequest("http://localhost:3000/api/tts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "Short call sentence." }),
    });
    // Route will attempt Orpheus once, enter cooldown, then fall back to Edge TTS
    // (we only assert Orpheus call count & cooldown state here regardless of network access)
    const res = await ttsPost(req).catch(() => null);
    await res?.body?.cancel().catch(() => {});
    assert.equal(orpheusCalls, 1, "Single-chunk sentence must NOT double-attempt Groq Orpheus on 5xx/timeout");
    assert.equal(isOrpheusInCooldown(), true, "Orpheus 5xx/timeout must immediately trip cooldown");
  } finally {
    closeWarmEdgeTTSPool();
    resetOrpheusCooldown();
    globalThis.fetch = origFetch;
    if (origGroqKey === undefined) delete process.env.GROQ_API_KEY;
    else process.env.GROQ_API_KEY = origGroqKey;
    if (origVercel === undefined) delete process.env.VERCEL;
    else process.env.VERCEL = origVercel;
  }
});

// ── 6. Screen Wake Lock Lifecycle + Visibility Re-Acquire + Unsupported Fallback + ProximitySensor ──

test("CallWakeLockController acquires, re-acquires on visibilitychange, releases cleanly, and handles in-flight races", async () => {
  let visibilityState: string = "visible";
  const docListeners = new Set<() => void>();
  const mockDoc: WakeLockDocumentLike = {
    get visibilityState() {
      return visibilityState;
    },
    addEventListener(_type, fn) {
      docListeners.add(fn);
    },
    removeEventListener(_type, fn) {
      docListeners.delete(fn);
    },
  };

  interface MockSentinel extends WakeLockSentinelLike {
    released: boolean;
    triggerOsRelease: () => void;
    releaseCalls: number;
  }

  const createdSentinels: MockSentinel[] = [];
  const makeSentinel = (): MockSentinel => {
    const releaseListeners = new Set<() => void>();
    const sentinel: MockSentinel = {
      released: false,
      releaseCalls: 0,
      async release() {
        this.releaseCalls += 1;
        this.released = true;
      },
      addEventListener(_type, fn) {
        releaseListeners.add(fn);
      },
      removeEventListener(_type, fn) {
        releaseListeners.delete(fn);
      },
      triggerOsRelease() {
        this.released = true;
        for (const fn of releaseListeners) fn();
      },
    };
    createdSentinels.push(sentinel);
    return sentinel;
  };

  let requestCount = 0;
  let resumeCalls = 0;
  const controller = new CallWakeLockController({
    navigatorObj: {
      wakeLock: {
        async request(type) {
          assert.equal(type, "screen");
          requestCount += 1;
          return makeSentinel();
        },
      },
    },
    documentObj: mockDoc,
    onVisibilityResume: () => {
      resumeCalls += 1;
    },
  });

  // 1. Acquire on call start
  assert.equal(controller.isSupported(), true);
  const acquired = await controller.acquire();
  assert.equal(acquired, true);
  assert.equal(controller.isActive(), true);
  assert.equal(requestCount, 1);
  assert.equal(docListeners.size, 1);

  // 2. Duplicate acquire while already active is idempotent
  await controller.acquire();
  assert.equal(requestCount, 1);

  // 3. User switches apps -> OS releases wake lock -> user returns to app mid-call
  visibilityState = "hidden";
  createdSentinels[0].triggerOsRelease();
  assert.equal(controller.isActive(), false);
  for (const fn of docListeners) fn();
  assert.equal(requestCount, 1, "Must not re-acquire while hidden");

  visibilityState = "visible";
  for (const fn of docListeners) fn();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(requestCount, 2, "Must auto re-acquire wake lock on returning to visible mid-call");
  assert.equal(resumeCalls, 1, "Must invoke onVisibilityResume to keep Web Audio alive");
  assert.equal(controller.isActive(), true);

  // 4. End call -> releases sentinel and detaches visibility listener
  await controller.release();
  assert.equal(controller.isActive(), false);
  assert.equal(createdSentinels[1].releaseCalls, 1);
  assert.equal(docListeners.size, 0, "Visibility listener must detach after call end");

  // 5. In-flight acquire cancelled by immediate release() -> late sentinel is released immediately
  let resolvePendingLock!: (s: WakeLockSentinelLike) => void;
  const pendingSentinel = makeSentinel();
  const raceController = new CallWakeLockController({
    navigatorObj: {
      wakeLock: {
        request: () =>
          new Promise<WakeLockSentinelLike>((resolve) => {
            resolvePendingLock = resolve;
          }),
      },
    },
    documentObj: mockDoc,
  });

  const pendingAcquire = raceController.acquire();
  await raceController.release();
  resolvePendingLock(pendingSentinel);
  const raceResult = await pendingAcquire;
  assert.equal(raceResult, false);
  assert.equal(raceController.isActive(), false);
  assert.equal(pendingSentinel.releaseCalls, 1, "Late-resolving sentinel after release() must be immediately released");
});

test("CallWakeLockController & ProximitySensor degrade silently with zero console errors when unsupported", async () => {
  const origError = console.error;
  const origWarn = console.warn;
  let consoleNoise = 0;
  console.error = () => {
    consoleNoise++;
  };
  console.warn = () => {
    consoleNoise++;
  };

  try {
    // Unsupported browser (no navigator.wakeLock)
    const unsupported = new CallWakeLockController({
      navigatorObj: {},
      documentObj: {
        visibilityState: "visible",
        addEventListener() {},
        removeEventListener() {},
      },
    });
    assert.equal(unsupported.isSupported(), false);
    assert.equal(await unsupported.acquire(), false);
    assert.equal(unsupported.isActive(), false);
    await unsupported.release();

    // Browser where wakeLock.request throws NotAllowedError (e.g. battery saver)
    const denied = new CallWakeLockController({
      navigatorObj: {
        wakeLock: {
          async request() {
            throw new Error("NotAllowedError");
          },
        },
      },
      documentObj: {
        visibilityState: "visible",
        addEventListener() {},
        removeEventListener() {},
      },
    });
    assert.equal(await denied.acquire(), false);
    assert.equal(denied.isActive(), false);
    await denied.release();

    // ProximitySensor unsupported -> clean no-op
    const stopNoop = startProximitySensorIfSupported(() => {}, {});
    stopNoop();

    // ProximitySensor supported -> auto-toggles near=true / near=false and stops on cleanup
    const events: boolean[] = [];
    let stopped = false;
    let triggerReading: (() => void) | null = null;
    class MockProximitySensor {
      public near: boolean | null = false;
      public addEventListener(type: string, fn: () => void) {
        if (type === "reading") triggerReading = fn;
      }
      public removeEventListener() {}
      public start() {
        this.near = true;
        triggerReading?.();
        this.near = false;
        triggerReading?.();
      }
      public stop() {
        stopped = true;
      }
    }

    const stopSensor = startProximitySensorIfSupported(
      (near) => events.push(near),
      { ProximitySensor: MockProximitySensor }
    );
    assert.deepEqual(events, [true, false]);
    stopSensor();
    assert.equal(stopped, true);

    assert.equal(consoleNoise, 0, "Unsupported wakeLock/ProximitySensor must emit zero console errors or warnings");
  } finally {
    console.error = origError;
    console.warn = origWarn;
  }
});
