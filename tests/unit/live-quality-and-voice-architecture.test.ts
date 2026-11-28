import test from "node:test";
import assert from "node:assert/strict";
import {
  inferConversationalProsody,
  formatForExpressiveTTS,
} from "../../src/lib/voice-styles";
import { generateSecMsGecV2 } from "../../src/lib/edge-tts-direct";
import { SentenceChunker } from "../../src/lib/sentence-chunker";
import { NvidiaProvider, DEFAULT_NVIDIA_CHAT_MODEL } from "../../src/lib/providers/NvidiaProvider";
import { GroqProvider, DEFAULT_GROQ_CHAT_MODEL } from "../../src/lib/providers/GroqProvider";
import { LLMRouter } from "../../src/lib/providers/Router";
import { buildContext } from "../../src/lib/context";
import { rankNarrativeMemories, formatMemoryForPrompt, type MemoryEntry } from "../../src/lib/memory";

test("Edge TTS v2 DRM — matches Microsoft Sec-MS-GEC v2 golden test vector", () => {
  const gec = generateSecMsGecV2(1795859000);
  assert.match(gec, /^[0-9A-F]{16}-[0-9A-F]{64}$/);
  assert.equal(
    gec,
    "601C649B795086CE-37D45943EFEA71B2A9CE0392AF0B55316423BE9730F88B8BD8FE882FE3F56A65"
  );
});

test("Expressive Voice Prosody — infers non-robotic emotion across modes & text", () => {
  const playful = inferConversationalProsody("haha no way that actually happened!");
  assert.equal(playful.emotion, "playful");
  assert.notEqual(playful.rate, "+0%");
  assert.ok(playful.actingStyle.length > 20);

  const excited = inferConversationalProsody("Wait omg that is so good, congrats!");
  assert.equal(excited.emotion, "excited");
  assert.equal(excited.rate, "+6%");

  const comfort = inferConversationalProsody("That sounds really exhausting, I'm right here.");
  assert.equal(comfort.emotion, "comfort");
  assert.ok(comfort.rate.startsWith("-"), "Comfort mode should slow cadence naturally");

  const comfortByMode = inferConversationalProsody("Tell me what happened.", "comfort");
  assert.equal(comfortByMode.emotion, "comfort");

  const reflective = inferConversationalProsody("Honestly, I wonder how that feels underneath.", "deep");
  assert.equal(reflective.emotion, "reflective");

  const curious = inferConversationalProsody("Wait what did they say next?");
  assert.equal(curious.emotion, "curious");

  const warmDefault = inferConversationalProsody("I just got back home.");
  assert.equal(warmDefault.emotion, "warm");
  assert.notEqual(
    `${warmDefault.rate}|${warmDefault.pitch}`,
    "+0%|+0Hz",
    "Default conversational baseline must never be flat robotic +0%/+0Hz"
  );
});

test("Expressive TTS Formatter — injects subtle Gemini vocal cues without mangling words", () => {
  const formatted = formatForExpressiveTTS("haha wait — ahh... I needed that.");
  assert.ok(formatted.includes("<laugh> haha"));
  assert.ok(formatted.includes("<short pause>"));
  assert.ok(formatted.includes("<sigh>"));
});

test("SentenceChunker — emits early first clause for low voice-call latency", () => {
  const chunks: string[] = [];
  const chunker = new SentenceChunker((s) => chunks.push(s));

  // Streaming tokens before hitting a period: first chunk splits early on comma once buffered >= 34 chars
  chunker.push("Hey I was just thinking about that, and ");
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0], "Hey I was just thinking about that,");

  chunker.push("I honestly think you handled it well. ");
  assert.equal(chunks.length, 2);
  assert.equal(chunks[1], "and I honestly think you handled it well.");

  // Subsequent chunks wait for full sentence boundary even with commas
  chunker.push("Even though it took a while, it ");
  assert.equal(chunks.length, 2);
  chunker.push("paid off. ");
  assert.equal(chunks.length, 3);
  assert.equal(chunks[2], "Even though it took a while, it paid off.");

  // Reset restores first-chunk fast split
  chunker.reset();
  chunks.length = 0;
  chunker.push("Wait hold on for a second — let me ");
  assert.equal(chunks[0], "Wait hold on for a second —");
});

test("NvidiaProvider — defaults to active non-EOL model and auto-fails over on HTTP 410", async () => {
  assert.equal(DEFAULT_NVIDIA_CHAT_MODEL, "nvidia/nemotron-3.5-lightning-30b-a3b");

  const origFetch = globalThis.fetch;
  const origKey = process.env.NVIDIA_API_KEY;
  const origModel = process.env.NVIDIA_CHAT_MODEL;
  process.env.NVIDIA_API_KEY = "nvapi-test-key";
  process.env.NVIDIA_CHAT_MODEL = "meta/llama-3.2-11b-vision-instruct";

  const requestedModels: string[] = [];
  const capturedBodies: Array<Record<string, unknown>> = [];

  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const parsed = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    requestedModels.push(String(parsed.model));
    capturedBodies.push(parsed);

    if (parsed.model === "meta/llama-3.2-11b-vision-instruct") {
      return new Response(JSON.stringify({ status: 410, detail: "Model reached EOL" }), {
        status: 410,
        headers: { "Content-Type": "application/json" },
      });
    }

    return new Response(
      JSON.stringify({
        choices: [{ message: { content: "Hey, I'm right here." } }],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  }) as typeof fetch;

  try {
    const provider = new NvidiaProvider();
    const reply = await provider.generate([{ role: "user", content: "hi" }], { max_tokens: 220 });
    assert.equal(reply, "Hey, I'm right here.");
    assert.equal(requestedModels[0], "meta/llama-3.2-11b-vision-instruct");
    assert.equal(requestedModels[1], "nvidia/nemotron-3.5-lightning-30b-a3b");
    assert.deepEqual(capturedBodies[1].chat_template_kwargs, { enable_thinking: false });
    assert.equal(capturedBodies[1].max_tokens, 220);
  } finally {
    globalThis.fetch = origFetch;
    if (origKey === undefined) delete process.env.NVIDIA_API_KEY;
    else process.env.NVIDIA_API_KEY = origKey;
    if (origModel === undefined) delete process.env.NVIDIA_CHAT_MODEL;
    else process.env.NVIDIA_CHAT_MODEL = origModel;
  }
});

test("GroqProvider — sends reasoning_effort=none and parses SSE stream cleanly", async () => {
  assert.equal(DEFAULT_GROQ_CHAT_MODEL, "qwen/qwen3.8-27b");

  const origFetch = globalThis.fetch;
  const origKey = process.env.GROQ_API_KEY;
  process.env.GROQ_API_KEY = "gsk_test_key";

  let sentBody: Record<string, unknown> = {};
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    sentBody = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    const sse =
      'data: {"choices":[{"delta":{"content":"Hey "}}]}\n\n' +
      'data: {"choices":[{"delta":{"content":"there!"}}]}\n\n' +
      "data: [DONE]\n\n";
    return new Response(sse, {
      status: 200,
      headers: { "Content-Type": "text/event-stream" },
    });
  }) as typeof fetch;

  try {
    const provider = new GroqProvider();
    const chunks: string[] = [];
    for await (const chunk of provider.stream([{ role: "user", content: "hey" }])) {
      chunks.push(chunk);
    }
    assert.equal(chunks.join(""), "Hey there!");
    assert.equal(sentBody.reasoning_effort, "none");
  } finally {
    globalThis.fetch = origFetch;
    if (origKey === undefined) delete process.env.GROQ_API_KEY;
    else process.env.GROQ_API_KEY = origKey;
  }
});

test("LLMRouter — uses Groq as NVIDIA fallback, and promotes Groq to primary on callMode fast path", () => {
  const origPrimary = process.env.PRIMARY_PROVIDER;
  const origGroq = process.env.GROQ_API_KEY;
  const origNvidia = process.env.NVIDIA_API_KEY;

  process.env.PRIMARY_PROVIDER = "nvidia";
  process.env.NVIDIA_API_KEY = "nvapi-live";
  process.env.GROQ_API_KEY = "gsk_live";

  try {
    const router = new LLMRouter();
    const normalChain = router.resolveProviderChain();
    assert.equal(normalChain.primary.providerName, "nvidia");
    assert.equal(normalChain.fallback.providerName, "groq");

    const fastCallChain = router.resolveProviderChain({ preferFastProvider: true });
    assert.equal(fastCallChain.primary.providerName, "groq");
    assert.equal(fastCallChain.fallback.providerName, "nvidia");
  } finally {
    if (origPrimary === undefined) delete process.env.PRIMARY_PROVIDER;
    else process.env.PRIMARY_PROVIDER = origPrimary;
    if (origGroq === undefined) delete process.env.GROQ_API_KEY;
    else process.env.GROQ_API_KEY = origGroq;
    if (origNvidia === undefined) delete process.env.NVIDIA_API_KEY;
    else process.env.NVIDIA_API_KEY = origNvidia;
  }
});

test("Cross-Chat Memory Architecture — ranks and injects cross-chat facts cleanly into prompt", () => {
  const memories: MemoryEntry[] = [
    {
      id: "m1",
      user_id: "u1",
      category: "life",
      fact: "they have a golden retriever named Mochi",
      confidence: 0.95,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    },
    {
      id: "m2",
      user_id: "u1",
      category: "preference",
      fact: "they love iced cardamom lattes while coding late at night",
      confidence: 0.9,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    },
  ];

  const ranked = rankNarrativeMemories(memories, { topic: "taking Mochi to the park" });
  assert.equal(ranked[0].id, "m1", "Contextually relevant memory should rank first");

  const memBlock = formatMemoryForPrompt(ranked, { topic: "taking Mochi to the park" });
  assert.ok(memBlock && memBlock.includes("Mochi"));

  const callCtx = buildContext(
    [{ id: "1", role: "user", content: "Guess who I'm walking right now?", timestamp: Date.now() }],
    { memoryContext: memBlock, callMode: true }
  );
  const textCtx = buildContext(
    [{ id: "1", role: "user", content: "Guess who I'm walking right now?", timestamp: Date.now() }],
    { memoryContext: memBlock, callMode: false }
  );

  const systemPrompt = callCtx[0].content;
  assert.ok(systemPrompt.includes("Mochi"), "System prompt must carry cross-chat memory");
  assert.ok(systemPrompt.includes("LIVE PHONE CALL MODE"), "Call mode overlay must activate");
  assert.ok(!systemPrompt.includes("Samantha"), "Companion name must never regress to Samantha");
  assert.ok(
    systemPrompt.length < textCtx[0].content.length * 0.5,
    "Call mode system prompt must be compact (<50% of text prompt) for low-latency prefill"
  );
});

test("/api/tts — enforces Satya's single consistent warm female voice (en-US-AvaMultilingualNeural)", async () => {
  const { DEFAULT_VOICE, FALLBACK_VOICE, ALLOWED_VOICES } = await import("../../src/app/api/tts/route");
  assert.equal(DEFAULT_VOICE, "en-US-AvaMultilingualNeural");
  assert.equal(FALLBACK_VOICE, "en-US-AvaMultilingualNeural");
  assert.equal(Object.values(ALLOWED_VOICES).every((v) => v === "en-US-AvaMultilingualNeural"), true);
});

test("/api/imagine — retries with original prompt when Flux returns CONTENT_FILTERED on enhanced prompt", async () => {
  const { generateImageCore } = await import("../../src/app/api/imagine/route");
  const origFetch = globalThis.fetch;
  const origKey = process.env.NVIDIA_API_KEY;
  process.env.NVIDIA_API_KEY = "nvapi-test-key";

  const fluxPrompts: string[] = [];
  const fakeJpegB64 = "/9j/" + "A".repeat(200);

  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const urlStr = String(url);
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;

    // Prompt enhancer call
    if (urlStr.includes("integrate.api.nvidia.com")) {
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: "A dramatic shot on 35mm film of a sunset over calm waves" } }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    // Flux image generation call
    fluxPrompts.push(String(body.prompt));
    if (fluxPrompts.length === 1) {
      return new Response(
        JSON.stringify({ artifacts: [{ base64: "", finishReason: "CONTENT_FILTERED" }] }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    return new Response(
      JSON.stringify({ artifacts: [{ base64: fakeJpegB64, finishReason: "SUCCESS" }] }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  }) as typeof fetch;

  try {
    const result = await generateImageCore({
      prompt: "warm sunset over ocean waves",
      mode: "create",
      aspect_ratio: "1:1",
    });

    assert.ok(result.image?.startsWith("data:image/jpeg;base64,"), "Should recover and return generated JPEG");
    assert.equal(fluxPrompts.length, 2, "Should retry once without prompt enhancement");
    assert.equal(fluxPrompts[1], "warm sunset over ocean waves");
  } finally {
    globalThis.fetch = origFetch;
    if (origKey === undefined) delete process.env.NVIDIA_API_KEY;
    else process.env.NVIDIA_API_KEY = origKey;
  }
});

test("/api/stt — filters out high no_speech_prob Whisper silence hallucinations", async () => {
  const { POST } = await import("../../src/app/api/stt/route");
  const { NextRequest } = await import("next/server");
  const origFetch = globalThis.fetch;
  const origKey = process.env.GROQ_API_KEY;
  process.env.GROQ_API_KEY = "gsk_test_stt";

  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        text: "Thank you.",
        segments: [
          { text: "Thank you.", no_speech_prob: 0.92, avg_logprob: -1.4 },
        ],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    )) as typeof fetch;

  try {
    const fakeWav = new Uint8Array(128);
    fakeWav.set([0x52, 0x49, 0x46, 0x46]); // RIFF
    const req = new NextRequest("http://localhost:3000/api/stt", {
      method: "POST",
      headers: { "Content-Type": "audio/wav" },
      body: fakeWav,
    });
    const res = await POST(req);
    assert.equal(res.status, 200);
    const json = (await res.json()) as { transcript: string };
    assert.equal(json.transcript, "", "Silent hallucination segment must be suppressed");
  } finally {
    globalThis.fetch = origFetch;
    if (origKey === undefined) delete process.env.GROQ_API_KEY;
    else process.env.GROQ_API_KEY = origKey;
  }
});
