import { test } from "node:test";
import assert from "node:assert";
import { SentenceChunker } from "@/lib/sentence-chunker";
import { cleanTextForSpeech } from "@/app/api/tts/route";

test("SentenceChunker — splits streaming tokens across sentence boundaries", () => {
  const sentences: string[] = [];
  const chunker = new SentenceChunker((s) => sentences.push(s));

  // Feed stream in fragments
  chunker.push("Hello there. ");
  assert.deepStrictEqual(sentences, ["Hello there."]);

  chunker.push("How are ");
  chunker.push("you doing today? ");
  assert.deepStrictEqual(sentences, ["Hello there.", "How are you doing today?"]);

  chunker.push("I have been thinking about what you said earlier.");
  // Notice no trailing space yet, so still buffered or emitted
  chunker.flush();
  assert.deepStrictEqual(sentences, [
    "Hello there.",
    "How are you doing today?",
    "I have been thinking about what you said earlier.",
  ]);
});

test("SentenceChunker — does not break on abbreviations like Dr. or e.g.", () => {
  const sentences: string[] = [];
  const chunker = new SentenceChunker((s) => sentences.push(s));

  chunker.push("Dr. Smith said that e.g. exercise is very good for your mind. ");
  chunker.flush();

  assert.strictEqual(sentences.length, 1);
  assert.strictEqual(sentences[0], "Dr. Smith said that e.g. exercise is very good for your mind.");
});

test("SentenceChunker — does not break on decimals like 3.14", () => {
  const sentences: string[] = [];
  const chunker = new SentenceChunker((s) => sentences.push(s));

  chunker.push("The version is 3.14 and it works wonderfully. ");
  chunker.flush();

  assert.strictEqual(sentences.length, 1);
  assert.strictEqual(sentences[0], "The version is 3.14 and it works wonderfully.");
});

test("cleanTextForSpeech — cleans markdown, bold, emojis, URLs", () => {
  const input = "Hey **Samantha**! Look at [this page](https://her.ai) `code_sample` 😀... that is great!";
  const cleaned = cleanTextForSpeech(input);
  assert.strictEqual(cleaned, "Hey Samantha! Look at this page code_sample ... that is great!");
});

test("SentenceChunker — adaptive chunk-0 emits short opening reactions (>=4 chars) and early clauses (>=24 chars) fast", () => {
  // 1. Short natural opening reaction ("Oh!", "Yeah.") fires immediately on chunk 0
  const reactionChunks: string[] = [];
  const reactionChunker = new SentenceChunker((s) => reactionChunks.push(s));
  reactionChunker.push("Yeah. ");
  assert.deepStrictEqual(reactionChunks, ["Yeah."]);

  // Subsequent chunks still require minSentenceLength (12) when remaining text is short (<20 chars)
  reactionChunker.push("Oh. ");
  assert.deepStrictEqual(reactionChunks, ["Yeah."]);
  reactionChunker.push("I get it. ");
  assert.deepStrictEqual(reactionChunks, ["Yeah.", "Oh. I get it."]);

  // 2. Early clause split on chunk 0 when >= 24 chars buffered and clause prefix >= 14 chars
  const clauseChunks: string[] = [];
  const clauseChunker = new SentenceChunker((s) => clauseChunks.push(s));
  clauseChunker.push("Honestly I hear you, and ");
  assert.deepStrictEqual(clauseChunks, ["Honestly I hear you,"]);
  clauseChunker.push("we can take it slow.");
  clauseChunker.flush();
  assert.deepStrictEqual(clauseChunks, ["Honestly I hear you,", "and we can take it slow."]);
});

test("cleanTextForSpeech — shared helper matches between voice-styles and /api/tts", async () => {
  const { cleanTextForSpeech: sharedCleaner } = await import("@/lib/voice-styles");
  assert.strictEqual(cleanTextForSpeech, sharedCleaner);
});

