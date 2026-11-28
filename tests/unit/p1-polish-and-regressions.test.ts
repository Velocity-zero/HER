import test from "node:test";
import assert from "node:assert/strict";
import { NextRequest } from "next/server";
import {
  COMPANION_FULL_NAME,
  COMPANION_SHORT_NAME,
  PERSONA,
  STYLE,
} from "../../src/lib/prompts/index";
import { NEW_GREETING_POOL } from "../../src/lib/surface-copy";
import {
  parseInlineMarkdown,
  parseMarkdownBlocks,
  isSafeHref,
  isKnownVoiceTag,
} from "../../src/lib/markdown";
import { groupMemoriesIntoStories, type MemoryEntry } from "../../src/lib/memory";
import { extractAttentionFromMemories } from "../../src/lib/internal-mind";
import { buildContext } from "../../src/lib/context";
import { POST as ttsPOST } from "../../src/app/api/tts/route";
import { POST as sttPOST } from "../../src/app/api/stt/route";

test("P1 — Companion identity is unified on Satyabhama / Satya with no Samantha references", () => {
  assert.equal(COMPANION_FULL_NAME, "Satyabhama");
  assert.equal(COMPANION_SHORT_NAME, "Satya");
  assert.ok(PERSONA.includes("Satyabhama"));
  assert.ok(PERSONA.includes("Satya"));
  assert.ok(!STYLE.includes("Samantha"));
  assert.ok(NEW_GREETING_POOL.some((g) => g.toLowerCase().includes("satya")));
  assert.ok(NEW_GREETING_POOL.some((g) => g.toLowerCase().includes("satyabhama")));
});

test("P1 — parseInlineMarkdown handles bold, italic without stray asterisks, code, safe links, and voice tags", () => {
  const tokens = parseInlineMarkdown(
    "Hey **Satya**, *really* check `npm test` and [docs](https://example.com) [TODO] [whispering]"
  );

  assert.ok(tokens.some((t) => t.type === "bold" && t.text === "Satya"));
  assert.ok(tokens.some((t) => t.type === "italic" && t.text === "really"));
  assert.ok(!tokens.some((t) => t.type === "italic" && t.text.includes("*")));
  assert.ok(tokens.some((t) => t.type === "code" && t.text === "npm test"));
  assert.ok(
    tokens.some((t) => t.type === "link" && t.label === "docs" && t.href === "https://example.com")
  );
  // [TODO] is NOT a known voice style tag, so it stays plain text
  assert.ok(tokens.some((t) => t.type === "text" && t.text.includes("[TODO]")));
  // [whispering] IS a known voice style tag
  assert.ok(tokens.some((t) => t.type === "voice-tag" && t.tag === "whispering"));
});

test("P1 — parseInlineMarkdown neutralizes unsafe javascript: links", () => {
  assert.equal(isSafeHref("https://example.com"), true);
  assert.equal(isSafeHref("mailto:satya@example.com"), true);
  assert.equal(isSafeHref("javascript:alert(1)"), false);
  assert.equal(isKnownVoiceTag("whispering"), true);
  assert.equal(isKnownVoiceTag("TODO"), false);

  const tokens = parseInlineMarkdown("click [here](javascript:alert(1))");
  assert.ok(!tokens.some((t) => t.type === "link"));
  assert.ok(tokens.some((t) => t.type === "text" && t.text === "here"));
});

test("P1 — parseMarkdownBlocks parses fenced code blocks, unordered lists, ordered lists, and paragraphs", () => {
  const md = [
    "Here is a quick plan:",
    "",
    "- breathe",
    "- drink water",
    "",
    "1. ship tests",
    "2. celebrate",
    "",
    "```ts",
    "const name = 'Satya';",
    "```",
  ].join("\n");

  const blocks = parseMarkdownBlocks(md);
  assert.equal(blocks.length, 4);
  assert.equal(blocks[0].type, "paragraph");
  assert.equal(blocks[1].type, "ul");
  if (blocks[1].type === "ul") assert.equal(blocks[1].items.length, 2);
  assert.equal(blocks[2].type, "ol");
  if (blocks[2].type === "ol") assert.equal(blocks[2].items.length, 2);
  assert.equal(blocks[3].type, "code-block");
  if (blocks[3].type === "code-block") {
    assert.equal(blocks[3].language, "ts");
    assert.equal(blocks[3].code, "const name = 'Satya';");
  }
});

test("P1 — Memory grouping & attention avoid 'her' substring false positives (there/mother/weather)", () => {
  const memories: MemoryEntry[] = [
    {
      id: "m1",
      user_id: "u1",
      fact: "visited her mother in rainy weather over there",
      category: "life",
      confidence: 0.9,
    },
    {
      id: "m2",
      user_id: "u1",
      fact: "met another traveler at the airport",
      category: "life",
      confidence: 0.9,
    },
    {
      id: "m3",
      user_id: "u1",
      fact: "building a new typescript web app project",
      category: "life",
      confidence: 0.9,
    },
  ];

  const stories = groupMemoriesIntoStories(memories);
  const projectStory = stories.find((s) => s.storyName === "Projects & Building");
  const familyStory = stories.find((s) => s.storyName === "Relationships & Family");

  assert.equal(projectStory?.memories.length, 1);
  assert.equal(projectStory?.memories[0].id, "m3");
  assert.equal(familyStory?.memories[0].id, "m1");

  const attention = extractAttentionFromMemories([{ fact: "visited her mother in bad weather" }]);
  assert.ok(!attention.some((a) => a.topic === "Projects & Building"));
  assert.ok(attention.some((a) => a.topic === "Relationships & Family"));
});

test("P1 — buildContext passes live recentMessages to internal mind and adds callMode overlay when active", () => {
  const msgs = [
    { id: "1", role: "user" as const, content: "i am so excited and happy about today!", timestamp: 1 },
  ];

  const normalPayload = buildContext(msgs, { callMode: false });
  assert.ok(normalPayload[0].content.includes("CURRENT CONVERSATIONAL ENERGY: Excited"));
  assert.ok(!normalPayload[0].content.includes("LIVE PHONE CALL MODE"));

  const callPayload = buildContext(msgs, { callMode: true });
  assert.ok(callPayload[0].content.includes("LIVE PHONE CALL MODE"));
  assert.ok(callPayload[0].content.includes("CURRENT CONVERSATIONAL ENERGY: Excited"));
});

test("P1 — /api/tts and /api/stt enforce request size limits and input validation", async () => {
  const bigTtsReq = new NextRequest("http://localhost:3000/api/tts", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "content-length": String(20 * 1024 * 1024),
    },
    body: JSON.stringify({ text: "hello" }),
  });
  const bigTtsRes = await ttsPOST(bigTtsReq);
  assert.equal(bigTtsRes.status, 413);

  const emptyTtsReq = new NextRequest("http://localhost:3000/api/tts", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text: "   " }),
  });
  const emptyTtsRes = await ttsPOST(emptyTtsReq);
  assert.equal(emptyTtsRes.status, 400);

  const bigSttReq = new NextRequest("http://localhost:3000/api/stt", {
    method: "POST",
    headers: {
      "Content-Type": "audio/wav",
      "content-length": String(20 * 1024 * 1024),
    },
    body: new Uint8Array(16),
  });
  const bigSttRes = await sttPOST(bigSttReq);
  assert.equal(bigSttRes.status, 413);
});
