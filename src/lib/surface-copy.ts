/**
 * HER — Dynamic Surface Copy System
 *
 * Provides session-stable UI copy that feels fresh across chats.
 * A SurfaceCopyBundle is generated once per chat/session and stays
 * stable for that session's lifetime — no re-render reshuffling.
 *
 * Regenerates on:
 *   - Initial app load
 *   - New Chat creation
 *
 * Does NOT regenerate on:
 *   - Normal React re-renders
 *   - Scroll, typing, streaming, or any mid-chat interaction
 */

// ── Types ──────────────────────────────────────────────────

export type SurfaceCopyBundle = {
  greeting: string;
  starterPrompts: string[];
  thinkingLabel: string;
  replyingLabel: string;
  imageGeneratingLabel: string;
  imageEditingLabel: string;
  studioPlaceholder: string;
  openingLine: string;
  openingSubtext: string;
};

// ── Helpers ─────────────────────────────────────────────────

/** Pick one random item from an array. */
export function pickOne<T>(items: readonly T[]): T {
  return items[Math.floor(Math.random() * items.length)];
}

/** Pick `count` unique random items from an array (no duplicates). */
export function pickUnique<T>(items: readonly T[], count: number): T[] {
  const pool = [...items]; // clone to avoid mutation
  const result: T[] = [];
  const n = Math.min(count, pool.length);
  for (let i = 0; i < n; i++) {
    const idx = Math.floor(Math.random() * pool.length);
    result.push(pool[idx]);
    pool.splice(idx, 1);
  }
  return result;
}

// ── Curated Copy Pools ──────────────────────────────────────

export const NEW_GREETING_POOL = [
  "hey! i don't think we've met.",
  "oh hi. you're new here, right?",
  "hey. first time? cool, i'm satya.",
  "hi there. what's your name?",
  "hey! so what brings you here?",
  "hi. i'm satyabhama — call me satya. what should i call you?",
] as const;

export const RETURNING_GREETING_POOL = [
  "hey, what's up?",
  "okay i'm here. what's going on?",
  "oh hey — perfect timing actually.",
  "hi. you go first.",
  "what are we doing today?",
  "alright. what's new?",
  "yo. what's happening?",
] as const;

export const CLOSE_GREETING_POOL = [
  "heyyy. spill.",
  "hiii. okay go.",
  "hey you. missed me? obviously.",
  "hey. i've been bored — entertain me.",
  "finally. okay what's new?",
] as const;

/** Flat pool for backward compat */
export const GREETING_POOL = [
  ...NEW_GREETING_POOL,
  ...RETURNING_GREETING_POOL,
  ...CLOSE_GREETING_POOL,
] as unknown as readonly string[];

export const STARTER_PROMPT_POOL = [
  "i need to get something off my chest",
  "make me laugh",
  "i have an idea — help me shape it",
  "help me get through my to-do list",
  "ask me a question i wouldn't expect",
  "surprise me with something i don't know",
  "i'm stuck on a problem",
  "my brain won't turn off",
  "let's make something strange",
  "change my mind about something",
  "recommend something worth my time",
  "i need to think out loud for a minute",
  "roast my terrible idea gently",
  "give me a writing prompt",
  "i have a decision and i keep going in circles",
  "entertain me — i'm bored",
  "what would you do if you were me?",
  "teach me something in under a minute",
  "help me draft a message",
  "i just want to talk",
] as const;

const THINKING_LABEL_POOL = [
  "thinking…",
  "one sec…",
  "hold on…",
  "hmm…",
  "okay wait…",
  "working on it…",
  "gimme a sec…",
  "okay hang on…",
] as const;

const REPLYING_LABEL_POOL = [
  "typing…",
  "almost…",
  "writing…",
  "one sec…",
  "hang on…",
  "right there…",
  "nearly…",
  "almost done…",
] as const;

const IMAGE_GENERATING_LABEL_POOL = [
  "building the scene…",
  "shaping the image…",
  "pulling it together…",
  "drafting something…",
  "working on the visuals…",
  "constructing the frame…",
  "laying it out…",
  "getting the composition right…",
] as const;

const IMAGE_EDITING_LABEL_POOL = [
  "making adjustments…",
  "reworking it…",
  "applying the edit…",
  "tuning the details…",
  "updating the image…",
  "working the changes in…",
  "revising…",
  "fine-tuning…",
] as const;

const STUDIO_PLACEHOLDER_POOL = [
  "what are you picturing?",
  "describe a scene, a mood, or a detail…",
  "what should this look like?",
  "start with the thing you see most clearly…",
  "a vibe, a subject, a setting — anything works…",
  "what's the image in your head?",
  "give me something to work with…",
  "rough idea is fine — go…",
] as const;

const OPENING_LINE_POOL = [
  "hey.",
  "okay — go.",
  "finally.",
  "you've got my attention.",
  "what's good?",
  "all yours.",
  "talk to me.",
  "here we go.",
] as const;

const OPENING_SUBTEXT_POOL = [
  "say whatever",
  "start wherever",
  "no wrong answers",
  "talk, vent, or just hang",
  "we'll figure it out",
  "whatever's on your mind",
] as const;

// ── Bundle Generator ────────────────────────────────────────

/**
 * Creates a deterministic baseline bundle for SSR and initial client hydration.
 * Ensures server HTML and client initial render match 100% with zero hydration mismatches.
 */
export function getBaselineSurfaceCopyBundle(): SurfaceCopyBundle {
  return {
    greeting: NEW_GREETING_POOL[0],
    starterPrompts: [
      STARTER_PROMPT_POOL[0],
      STARTER_PROMPT_POOL[1],
      STARTER_PROMPT_POOL[2],
      STARTER_PROMPT_POOL[3],
    ],
    thinkingLabel: THINKING_LABEL_POOL[0],
    replyingLabel: REPLYING_LABEL_POOL[0],
    imageGeneratingLabel: IMAGE_GENERATING_LABEL_POOL[0],
    imageEditingLabel: IMAGE_EDITING_LABEL_POOL[0],
    studioPlaceholder: STUDIO_PLACEHOLDER_POOL[0],
    openingLine: OPENING_LINE_POOL[0],
    openingSubtext: OPENING_SUBTEXT_POOL[0],
  };
}

/**
 * Creates a fresh SurfaceCopyBundle with random selections.
 * Call this once on app load and once per New Chat — store the result.
 * Pass rapportLevel to pick rapport-appropriate greetings.
 */
export function createSurfaceCopyBundle(rapportLevel: number = 0): SurfaceCopyBundle {
  const greetingPool =
    rapportLevel >= 3 ? CLOSE_GREETING_POOL :
    rapportLevel >= 1 ? RETURNING_GREETING_POOL :
    NEW_GREETING_POOL;

  return {
    greeting: pickOne(greetingPool as unknown as readonly string[]),
    starterPrompts: pickUnique(STARTER_PROMPT_POOL, 4),
    thinkingLabel: pickOne(THINKING_LABEL_POOL),
    replyingLabel: pickOne(REPLYING_LABEL_POOL),
    imageGeneratingLabel: pickOne(IMAGE_GENERATING_LABEL_POOL),
    imageEditingLabel: pickOne(IMAGE_EDITING_LABEL_POOL),
    studioPlaceholder: pickOne(STUDIO_PLACEHOLDER_POOL),
    openingLine: pickOne(OPENING_LINE_POOL),
    openingSubtext: pickOne(OPENING_SUBTEXT_POOL),
  };
}
