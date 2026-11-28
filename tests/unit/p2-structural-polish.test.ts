import test from "node:test";
import assert from "node:assert/strict";
import {
  setAppBusyForReload,
  isAppBusyForReload,
  runWhenIdleForReload,
  _resetReloadGuardForTest,
} from "../../src/lib/sw-reload-guard";
import {
  parseAudioDataUrl,
  uploadAudioDataUrlToStorage,
} from "../../src/lib/audio-storage";
import { stripBase64Media } from "../../src/lib/chat-store";
import { NOTIFICATION_SYSTEM_PROMPT } from "../../src/lib/notification-messages";
import type { Message } from "../../src/lib/types";

test("P2 — sw-reload-guard defers SW reloads while calls/recording/streaming are active", () => {
  _resetReloadGuardForTest();

  // Idle -> runs immediately
  let ranImmediate = 0;
  runWhenIdleForReload(() => { ranImmediate++; });
  assert.equal(ranImmediate, 1);
  assert.equal(isAppBusyForReload(), false);

  // Busy -> defers until ALL busy keys clear
  setAppBusyForReload("chat-activity", true);
  setAppBusyForReload("voice-recording", true);
  assert.equal(isAppBusyForReload(), true);

  let deferredRuns = 0;
  runWhenIdleForReload(() => { deferredRuns++; });
  assert.equal(deferredRuns, 0);

  setAppBusyForReload("chat-activity", false);
  assert.equal(isAppBusyForReload(), true);
  assert.equal(deferredRuns, 0);

  setAppBusyForReload("voice-recording", false);
  assert.equal(isAppBusyForReload(), false);
  assert.equal(deferredRuns, 1);

  // Cancel unsubscribes deferred reload cleanly
  setAppBusyForReload("chat-activity", true);
  let cancelledRuns = 0;
  const cancel = runWhenIdleForReload(() => { cancelledRuns++; });
  cancel();
  setAppBusyForReload("chat-activity", false);
  assert.equal(cancelledRuns, 0);

  _resetReloadGuardForTest();
});

test("P2 — parseAudioDataUrl decodes supported audio data URLs (with codecs) and rejects invalid MIME types", () => {
  const sampleB64 = Buffer.from("RIFFtest").toString("base64");

  const opus = parseAudioDataUrl(`data:audio/webm;codecs=opus;base64,${sampleB64}`);
  assert.ok(opus);
  assert.equal(opus.mime, "audio/webm");
  assert.equal(opus.ext, "webm");
  assert.equal(Buffer.from(opus.bytes).toString("utf8"), "RIFFtest");

  const mp3 = parseAudioDataUrl(`data:audio/mpeg;base64,${sampleB64}`);
  assert.ok(mp3);
  assert.equal(mp3.mime, "audio/mpeg");
  assert.equal(mp3.ext, "mp3");

  assert.equal(parseAudioDataUrl(`data:image/png;base64,${sampleB64}`), null);
  assert.equal(parseAudioDataUrl("https://cdn.example.com/clip.mp3"), null);
});

test("P2 — uploadAudioDataUrlToStorage passes through HTTPS URLs and falls back safely when Supabase is unconfigured", async () => {
  const httpsUrl = "https://example.supabase.co/storage/v1/object/public/chat-audio/u1/clip.webm";
  assert.equal(await uploadAudioDataUrlToStorage("u1", httpsUrl), httpsUrl);

  const dataUrl = `data:audio/webm;base64,${Buffer.from("abc").toString("base64")}`;
  // In unit test env without Supabase credentials, safely returns original dataUrl
  const result = await uploadAudioDataUrlToStorage("u1", dataUrl);
  assert.equal(result, dataUrl);
});

test("P2 — stripBase64Media removes base64 images & audio while preserving HTTPS storage URLs", () => {
  const messages: Message[] = [
    {
      id: "1",
      role: "user",
      content: "voice note",
      timestamp: 1,
      isVoiceNote: true,
      audioUrl: "data:audio/webm;base64,AAAA",
      image: "data:image/png;base64,BBBB",
    },
    {
      id: "2",
      role: "assistant",
      content: "stored media",
      timestamp: 2,
      isVoiceNote: true,
      audioUrl: "https://example.supabase.co/storage/v1/object/public/chat-audio/u1/reply.mp3",
      image: "https://example.supabase.co/storage/v1/object/public/chat-images/u1/pic.png",
    },
  ];

  const cleaned = stripBase64Media(messages);
  assert.equal(cleaned[0].audioUrl, undefined);
  assert.equal(cleaned[0].image, undefined);
  assert.equal(cleaned[1].audioUrl, messages[1].audioUrl);
  assert.equal(cleaned[1].image, messages[1].image);
});

test("P2 — NOTIFICATION_SYSTEM_PROMPT uses Satyabhama/Satya and forbids stage directions consistently with style.ts", () => {
  assert.ok(NOTIFICATION_SYSTEM_PROMPT.includes("Satyabhama"));
  assert.ok(NOTIFICATION_SYSTEM_PROMPT.includes("Satya"));
  assert.ok(!NOTIFICATION_SYSTEM_PROMPT.includes("Samantha"));
  assert.ok(NOTIFICATION_SYSTEM_PROMPT.includes("NEVER use script/stage directions"));
});
