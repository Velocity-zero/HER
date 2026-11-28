// ── App Message (used in UI & localStorage) ───────────────

/** Lightweight reference to a quoted/replied-to message */
export interface ReplyRef {
  id: string;
  content: string;
  role: "user" | "assistant";
}

export interface Message {
  id: string;
  role: "user" | "assistant";
  content: string;
  timestamp: number;
  /** Base64 data URL — attached photo (user) or generated image (assistant) */
  image?: string;
  /** True while an image is being generated for this message */
  imageLoading?: boolean;
  /** True while this assistant bubble is an in-flight placeholder (e.g. vision analysis) */
  isPlaceholder?: boolean;
  /** If this message is a reply, a lightweight reference to the quoted message */
  replyTo?: ReplyRef;
  /** Emoji reactions — maps emoji to array of who reacted ("user" | "her") */
  reactions?: Record<string, string[]>;
  /** Audio URL or base64 data URL for voice notes / speech audio */
  audioUrl?: string;
  /** Duration in seconds of the voice note */
  audioDuration?: number;
  /** True if this message is a voice note (WhatsApp style player) */
  isVoiceNote?: boolean;
  /** Detected vocal emotion descriptor if sent via speech */
  voiceEmotion?: string;
  /** ISO timestamp — set when the user edits the message after sending */
  edited_at?: string;
  /** True if the message has been soft-deleted (shows tombstone, excluded from prompts) */
  is_deleted?: boolean;
}

// ── Model Message (sent to the LLM API) ────────────────────

export interface ModelMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

// ── Conversation Modes ─────────────────────────────────────

export type ConversationMode =
  | "default"     // Natural companion conversation
  | "comfort"     // Gentle, emotionally supportive
  | "playful"     // Light, teasing, fun energy
  | "deep"        // Philosophical, reflective, meaningful
  | "curious";    // Asking questions, exploring ideas

// ── Conversation Config ────────────────────────────────────

export interface ConversationConfig {
  mode: ConversationMode;
  /** Optional memory context to inject (future use) */
  memoryContext?: string;
  /** Max conversation messages to include in payload */
  maxMessages?: number;
  /** Compact continuity context for anti-repetition */
  continuityContext?: string;
  /** Rapport level (0–4) for progressive bonding */
  rapportLevel?: number;
  /** Adaptive response mode instruction (Step 21) */
  responseModeInstruction?: string;
  /** Anti-repetition variation instruction (Step 21) */
  antiRepetitionInstruction?: string;
  /** IANA timezone name from the user's browser (e.g. "Asia/Kolkata") */
  userTimezone?: string;
  /** True when the user is speaking in live voice/phone call mode */
  callMode?: boolean;
}

// ── Session ────────────────────────────────────────────────

export interface ChatSession {
  id: string;
  messages: Message[];
  createdAt: number;
  updatedAt: number;
}

// ── API Types ──────────────────────────────────────────────

export interface ChatRequest {
  messages: Message[];
  mode?: ConversationMode;
  /** Rapport level (0–4) for progressive bonding */
  rapportLevel?: number;
  /** Cross-conversation memory context (fetched client-side) */
  memoryContext?: string;
  /** Compact continuity context for anti-repetition (computed client-side) */
  continuityContext?: string;
  /** Adaptive response mode instruction (Step 21) */
  responseModeInstruction?: string;
  /** Anti-repetition variation instruction (Step 21) */
  antiRepetitionInstruction?: string;
  /** IANA timezone name from the user's browser */
  userTimezone?: string;
  /** True when the user is on a live phone call (triggers crisp spoken-reply overlay) */
  callMode?: boolean;
}

export interface ChatResponse {
  message: string;
  error?: string;
}

// ── Image Generation Types ────────────────────────────────

export type ImageStudioMode = "create" | "edit";

export interface ImageGenerationRequest {
  prompt: string;
  /** Model ID from the image-models registry */
  modelId?: string;
  /** "create" or "edit" */
  mode?: ImageStudioMode;
  /** Aspect ratio — mapped to w/h or sent natively depending on model */
  aspect_ratio?: string;
  /** Generation steps */
  steps?: number;
  /** Classifier-free guidance scale */
  cfg_scale?: number;
  /** Negative prompt (only for models that support it) */
  negative_prompt?: string;
  /** Random seed */
  seed?: number;
  /** Base64 data URL of source image (required for edit mode) */
  image?: string;
}

export interface ImageGenerationResponse {
  image: string;
  error?: string;
  /** The enhanced prompt actually sent to the model (absent if unchanged) */
  revisedPrompt?: string;
}

// ── Auto Image Pipeline Types ─────────────────────────────

/** Structured result from the LLM intent classifier */
export interface ImageIntent {
  should_generate: boolean;
  /** Classifier confidence 0–1 */
  confidence: number;
  /** Null when should_generate is false */
  image_type: "self_portrait" | "creative" | "casual" | "realistic_scene" | null;
  /** Enriched prompt ready for the image model */
  refined_prompt: string;
  /** Recommended aspect ratio */
  aspect_ratio: "1:1" | "4:5" | "3:4" | "16:9" | "9:16";
  /** Human-readable reason for logging/debug */
  reason: string;
}

/** Result from the vision-LLM quality verifier */
export interface VerifierResult {
  /** Quality score 0–10 (-1 when verifier was skipped) */
  score: number;
  /** True if score meets the configured threshold (or verifier skipped) */
  pass: boolean;
  /** List of detected issue codes */
  issues: string[];
  /** Short human-readable summary */
  notes: string;
  /** True when the verifier did not actually run (missing key, API error, etc.) */
  skipped?: boolean;
}

/** Response from POST /api/imagine/auto */
export interface AutoImageResult {
  /** Whether an image was generated */
  generated: boolean;
  /** Base64 data URL or Supabase storage URL of the generated image */
  image?: string;
  /** LLM-generated contextual delivery caption */
  caption?: string;
  /** The enhanced prompt actually used */
  revisedPrompt?: string;
  /** Debug info (intent, model, score, attempts) */
  debug?: {
    intent: ImageIntent;
    modelId: string;
    score: number;
    attempts: number;
  };
}

/** State for the Image Studio advanced controls */
export interface ImageStudioState {
  mode: ImageStudioMode;
  modelId: string;
  prompt: string;
  aspect_ratio: string;
  steps?: number;
  cfg_scale?: number;
  negative_prompt?: string;
  seed?: number;
  /** Source image for edit mode (base64 data URL) */
  sourceImage?: string;
  /** Whether the advanced panel is expanded */
  advancedOpen: boolean;
}
