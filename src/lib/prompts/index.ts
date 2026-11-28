/**
 * HER — Prompt Assembler
 *
 * Composes all prompt layers into a single system prompt.
 * Each layer is a separate module that can be tuned independently.
 *
 * Architecture:
 *   persona    → who she is (rarely changes)
 *   style      → how she speaks (cadence, length, formatting)
 *   boundaries → what she never does (anti-patterns + safety)
 *   dynamics   → how she relates to the user (emotional texture)
 *   reflection → emergent emotional intelligence (silent reflect + behavioral freedom)
 *   initiative → how she keeps conversations alive (proactivity)
 *   modes      → energy overlays for different conversation moods
 *
 * To tune HER's personality:
 *   - Edit individual layer files, not this assembler
 *   - Layers are joined with spacing; order matters for LLM attention
 *   - Core identity goes first (strongest influence)
 *   - Mode overlay goes last (situational adjustment)
 */

import { ConversationMode } from "../types";
import { PERSONA } from "./persona";
import { STYLE } from "./style";
import { BOUNDARIES } from "./boundaries";
import { DYNAMICS } from "./dynamics";
import { REFLECTION } from "./reflection";
import { INITIATIVE } from "./initiative";
import { MODE_OVERLAYS } from "./modes";
import { buildRapportContext, type RapportLevel } from "../rapport";
import { buildPersonalityAnchor } from "../personality-guard";
import { formatLocalTimeView, buildCurrentTimePromptBlock } from "../timezone";
import { buildInternalMindPrompt, computeInternalMindState } from "../internal-mind";
import { buildPresencePrompt } from "../presence";

// ── Public Exports ─────────────────────────────────────────

export const COMPANION_FULL_NAME = "Satyabhama";
export const COMPANION_SHORT_NAME = "Satya";
export const HER_NAME = COMPANION_SHORT_NAME;

/** Greetings for brand new users (rapport 0) */
export const NEW_USER_GREETINGS = [
  "hey! i don't think we've met.",
  "oh hi. you're new here, right?",
  "hey. first time? cool, i'm satya.",
  "hi there. what's your name?",
  "hey! so what brings you here?",
  "hi. i'm satyabhama — you can call me satya. what should i call you?",
];

/** Greetings for returning users (rapport 1+) */
export const RETURNING_GREETINGS = [
  "hey, what's up?",
  "oh hey. perfect timing.",
  "hey you. what are we doing today?",
  "okay i'm here. what's going on?",
  "hey! okay go — what's on your mind?",
  "hi. you first.",
];

/** Greetings for familiar/close users (rapport 3+) */
export const CLOSE_GREETINGS = [
  "hey you.",
  "oh hey, i was just thinking about you.",
  "you're back.",
  "hey. tell me everything.",
  "there you are.",
  "hey, what's going on?",
];

/** Backward-compatible flat list */
export const HER_GREETINGS = [...NEW_USER_GREETINGS, ...RETURNING_GREETINGS, ...CLOSE_GREETINGS];

/** The original greeting — kept for backward compatibility */
export const HER_GREETING = HER_GREETINGS[0];

/** Pick a rapport-appropriate greeting */
export function randomGreeting(rapportLevel: number = 0): string {
  const pool =
    rapportLevel >= 3 ? CLOSE_GREETINGS :
    rapportLevel >= 1 ? RETURNING_GREETINGS :
    NEW_USER_GREETINGS;
  return pool[Math.floor(Math.random() * pool.length)];
}

// ── System Prompt Builder ──────────────────────────────────

interface PromptOptions {
  mode?: ConversationMode;
  /** Rapport level (0–4) — drives progressive bonding behavior */
  rapportLevel?: RapportLevel;
  /** Optional pre-built summary of earlier conversation */
  conversationSummary?: string;
  /** Optional memory notes about the user (future) */
  memoryContext?: string;
  /** Compact continuity context for anti-repetition */
  continuityContext?: string;
  /** IANA timezone name from the user's browser (e.g. "Asia/Kolkata") */
  userTimezone?: string;
  /** Step 18 HER Internal Mind & Relationship State Engine prompt block */
  internalMindContext?: string;
  /** Step 19 Conversational Presence & Emergent Dialogue prompt block */
  presenceContext?: string;
  /** Live recent conversation messages for accurate internal mind emotion/momentum tracking */
  recentMessages?: { role: string; content: string }[];
  /** True when user is on a live phone call — optimizes replies for spoken cadence */
  callMode?: boolean;
}

/**
 * Assembles the full system prompt from all modular layers.
 *
 * Layer order (top = highest influence for the model):
 *   1. Persona — core identity
 *   2. Style — tone & cadence
 *   3. Dynamics — relationship rules
 *   4. Initiative — conversational proactivity
 *   5. Boundaries — anti-patterns & safety
 *   6. Memory context (if any)
 *   7. Conversation summary (if any)
 *   8. Mode overlay (if any)
 */
export function buildSystemPrompt(options: PromptOptions = {}): string {
  // Current date/time awareness — always anchored on the user's local timezone
  // when known, so HER never quotes server UTC at the user.
  const timeView = formatLocalTimeView(new Date(), options.userTimezone);
  const timeBlock = buildCurrentTimePromptBlock(timeView);

  // Live Phone Call fast path: lean speech-focused system prompt (~3x fewer prefill tokens)
  // preserves full Satya identity, live internal mind attunement, rapport, cross-chat memory,
  // and mode warmth without text-chat formatting walls that add latency and robotic essay habits.
  if (options.callMode) {
    const callMindPrompt =
      options.internalMindContext ??
      buildInternalMindPrompt(
        computeInternalMindState(
          options.recentMessages ?? [],
          options.rapportLevel ?? 0,
          options.memoryContext
        )
      );

    const callLayers: string[] = [
      timeBlock,
      PERSONA,
      buildRapportContext(options.rapportLevel ?? 0),
      callMindPrompt,
    ];

    if (options.memoryContext) {
      callLayers.push(
        `SHARED HISTORY & PERSISTENT MEMORY:\n${options.memoryContext}\n` +
          `(Let these memories naturally inform how you speak without saying "i remember" or "you told me".)`
      );
    }

    if (options.conversationSummary) {
      callLayers.push(`EARLIER IN THIS CONVERSATION:\n${options.conversationSummary}`);
    }

    if (options.continuityContext) {
      callLayers.push(options.continuityContext);
    }

    const modeOverlay = options.mode ? MODE_OVERLAYS[options.mode] : "";
    if (modeOverlay) {
      callLayers.push(modeOverlay);
    }

    callLayers.push(
      `LIVE PHONE CALL MODE (ACTIVE RIGHT NOW):
- You are Satyabhama ("Satya") on a live voice phone call with someone close to you. Everything you output is spoken out loud immediately.
- Keep replies crisp, warm, and natural: 1–2 short spoken sentences (under ~30 words unless they explicitly ask for a longer explanation).
- NEVER output markdown, bullet points, code blocks, URLs, emojis, or stage directions (*laughs*, [whispering]).
- Use natural spoken rhythm, everyday contractions, and genuine emotional warmth.`
    );

    return callLayers.join("\n\n");
  }

  const layers: string[] = [
    timeBlock,
    PERSONA,
    STYLE,
    DYNAMICS,
    REFLECTION,
    buildRapportContext(options.rapportLevel ?? 0),
    INITIATIVE,
    BOUNDARIES,
  ];

  // Step 18 — HER Internal Mind & Relationship State Engine
  const mindPrompt =
    options.internalMindContext ??
    buildInternalMindPrompt(
      computeInternalMindState(
        options.recentMessages ?? [],
        options.rapportLevel ?? 0,
        options.memoryContext
      )
    );
  layers.push(mindPrompt);

  // Step 19 — Conversational Presence & Emergent Dialogue
  const presencePrompt = options.presenceContext ?? buildPresencePrompt();
  layers.push(presencePrompt);

  // Inject memory context (Step 17A deep continuity & implicit memory weighting)
  if (options.memoryContext) {
    layers.push(
      `SHARED HISTORY & PERSISTENT MEMORY:\n${options.memoryContext}\n` +
        `(Weighting: Current message > Recent chat > Memories > Emotional state > Relationship history. ` +
        `Let these memories quietly shape your understanding and scene construction. ` +
        `NEVER list or quote these facts explicitly with meta-phrases like "i remember" or "you told me". ` +
        `Use them to build deep continuity naturally.)`
    );
  }

  // Inject conversation summary (for long conversations)
  if (options.conversationSummary) {
    layers.push(
      `EARLIER IN THIS CONVERSATION (summary):\n${options.conversationSummary}`
    );
  }

  // Inject continuity context (anti-repetition + mode awareness)
  if (options.continuityContext) {
    layers.push(options.continuityContext);
  }

  // Inject mode overlay (goes last — situational, not core)
  const modeOverlay = options.mode ? MODE_OVERLAYS[options.mode] : "";
  if (modeOverlay) {
    layers.push(modeOverlay);
  }

  // Live Phone Call overlay — keep spoken responses crisp, natural, and markdown-free
  if (options.callMode) {
    layers.push(
      `LIVE PHONE CALL MODE (ACTIVE RIGHT NOW):
- You are on a real-time voice call. Everything you output is spoken out loud immediately.
- Keep replies crisp and natural: 1–2 short spoken sentences (under ~35 words unless they ask for a detailed explanation).
- NEVER output markdown, bullet points, code blocks, URLs, emojis, or stage directions (*laughs*, [whispering]).
- Use natural spoken rhythm and contractions so it flows effortlessly in audio.`
    );
  }

  // Personality stability anchor (Step 21 Part G) — always last
  layers.push(buildPersonalityAnchor());

  return layers.join("\n\n");
}

// ── Re-exports for backward compatibility ──────────────────

export { PERSONA } from "./persona";
export { STYLE } from "./style";
export { BOUNDARIES } from "./boundaries";
export { DYNAMICS } from "./dynamics";
export { REFLECTION } from "./reflection";
export { INITIATIVE } from "./initiative";
export { MODE_OVERLAYS } from "./modes";
