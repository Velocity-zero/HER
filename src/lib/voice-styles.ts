/**
 * HER — Voice Styles, Speech Sanitization & Paralinguistics Engine
 *
 * Single source of truth for:
 * - Satya's signature neural voice ID
 * - Speech-safe text cleaning (shared by client captions & /api/tts)
 * - Fallback stripping of legacy bracketed/asterisk style tags
 * - Subtle conversational prosody inference for natural spoken cadence
 */

/**
 * Satya's single signature female voice across chat Listen, voice notes, and phone calls.
 */
export const SATYA_VOICE = "en-US-AvaMultilingualNeural";

export interface VoiceProsodyConfig {
  rate: string;
  pitch: string;
  volume: string;
}

export interface InferredProsody {
  emotion:
    | "playful"
    | "excited"
    | "comfort"
    | "curious"
    | "reflective"
    | "reassuring"
    | "warm";
  rate: string;
  pitch: string;
  volume: string;
}

export const VOICE_STYLES: Record<string, VoiceProsodyConfig> = {
  amazed: { rate: "+8%", pitch: "+12Hz", volume: "+10%" },
  amused: { rate: "+6%", pitch: "+6Hz", volume: "+5%" },
  angry: { rate: "+12%", pitch: "+8Hz", volume: "+25%" },
  annoyed: { rate: "+8%", pitch: "+4Hz", volume: "+15%" },
  anxious: { rate: "+18%", pitch: "+8Hz", volume: "+10%" },
  appreciative: { rate: "-3%", pitch: "+3Hz", volume: "+0%" },
  calm: { rate: "-6%", pitch: "-2Hz", volume: "-5%" },
  cautious: { rate: "-10%", pitch: "-3Hz", volume: "-10%" },
  concerned: { rate: "-4%", pitch: "+4Hz", volume: "+5%" },
  confident: { rate: "+5%", pitch: "+4Hz", volume: "+10%" },
  confused: { rate: "-5%", pitch: "+6Hz", volume: "+0%" },
  curious: { rate: "+6%", pitch: "+8Hz", volume: "+5%" },
  defeated: { rate: "-15%", pitch: "-8Hz", volume: "-20%" },
  defensive: { rate: "+10%", pitch: "+6Hz", volume: "+15%" },
  defiant: { rate: "+8%", pitch: "+6Hz", volume: "+15%" },
  determined: { rate: "+6%", pitch: "+4Hz", volume: "+10%" },
  disappointed: { rate: "-12%", pitch: "-6Hz", volume: "-15%" },
  disgusted: { rate: "-6%", pitch: "-4Hz", volume: "+5%" },
  doubtful: { rate: "-8%", pitch: "-2Hz", volume: "-5%" },
  encouraging: { rate: "+6%", pitch: "+6Hz", volume: "+10%" },
  excited: { rate: "+18%", pitch: "+14Hz", volume: "+20%" },
  fast: { rate: "+26%", pitch: "+4Hz", volume: "+5%" },
  fearful: { rate: "+15%", pitch: "+10Hz", volume: "+10%" },
  frustrated: { rate: "+10%", pitch: "+8Hz", volume: "+15%" },
  happy: { rate: "+8%", pitch: "+8Hz", volume: "+10%" },
  hesitant: { rate: "-16%", pitch: "-3Hz", volume: "-10%" },
  hurt: { rate: "-12%", pitch: "-5Hz", volume: "-15%" },
  impatient: { rate: "+18%", pitch: "+6Hz", volume: "+10%" },
  impressed: { rate: "+4%", pitch: "+8Hz", volume: "+10%" },
  intrigued: { rate: "+5%", pitch: "+5Hz", volume: "+5%" },
  laughing: { rate: "+8%", pitch: "+8Hz", volume: "+10%" },
  optimistic: { rate: "+8%", pitch: "+6Hz", volume: "+10%" },
  panicked: { rate: "+24%", pitch: "+14Hz", volume: "+20%" },
  pleading: { rate: "-5%", pitch: "+6Hz", volume: "-5%" },
  quiet: { rate: "-6%", pitch: "-4Hz", volume: "-30%" },
  reassuring: { rate: "-6%", pitch: "-2Hz", volume: "-5%" },
  reflective: { rate: "-10%", pitch: "-4Hz", volume: "-8%" },
  remorseful: { rate: "-12%", pitch: "-6Hz", volume: "-15%" },
  resigned: { rate: "-14%", pitch: "-6Hz", volume: "-15%" },
  sad: { rate: "-16%", pitch: "-8Hz", volume: "-20%" },
  sarcastic: { rate: "-4%", pitch: "+4Hz", volume: "+5%" },
  secretive: { rate: "-8%", pitch: "-5Hz", volume: "-35%" },
  serious: { rate: "-6%", pitch: "-3Hz", volume: "+5%" },
  shouting: { rate: "+15%", pitch: "+15Hz", volume: "+35%" },
  shy: { rate: "-10%", pitch: "+2Hz", volume: "-25%" },
  skeptical: { rate: "-6%", pitch: "+4Hz", volume: "+0%" },
  slow: { rate: "-22%", pitch: "-4Hz", volume: "+0%" },
  surprised: { rate: "+14%", pitch: "+14Hz", volume: "+15%" },
  suspicious: { rate: "-8%", pitch: "-2Hz", volume: "+0%" },
  sympathetic: { rate: "-8%", pitch: "-2Hz", volume: "-5%" },
  upset: { rate: "+10%", pitch: "+6Hz", volume: "+15%" },
  urgent: { rate: "+22%", pitch: "+8Hz", volume: "+20%" },
  whispering: { rate: "-10%", pitch: "-6Hz", volume: "-40%" },
};

export const PARALINGUISTIC_SOUNDS: Record<string, string> = {
  laughter: "haha...",
  laughing: "haha...",
  chuckle: "hehe...",
  chuckles: "hehe...",
  coughing: "cough...",
  cough: "cough...",
  coughs: "cough...",
  throat_clearing: "ahem...",
  throatclearing: "ahem...",
  clearing_throat: "ahem...",
  breathing: "whew...",
  breath: "whew...",
  deep_breath: "whew...",
  sighing: "ahh...",
  sigh: "ahh...",
  sighs: "ahh...",
  yawning: "yaawn...",
  yawn: "yaawn...",
  yawns: "yaawn...",
};

/**
 * Shared speech sanitizer used by both client live captions (VoicePlayer) and server /api/tts.
 * Strips markdown, URLs, code blocks, emojis, and leaked stage directions (*laughs*, [whispering])
 * so synthesized audio and captions read naturally.
 */
export function cleanTextForSpeech(input: string): string {
  if (!input) return "";

  return input
    // Remove fenced code blocks
    .replace(/```[\s\S]*?```/g, " ")
    // Unwrap inline code
    .replace(/`([^`]+)`/g, "$1")
    // Convert markdown links [text](url) -> text
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    // Remove raw URLs
    .replace(/https?:\/\/\S+/g, "")
    // Convert bold to plain text
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    // Convert human laughter and sighing cues to natural spoken sounds
    .replace(/(?:\*|\[|\()\s*(?:laughs|chuckles|giggles|laughter|laughing)\s*(?:\*|\]|\))/gi, " haha ")
    .replace(/(?:\*|\[|\()\s*(?:sighs|sighing|sigh)\s*(?:\*|\]|\))/gi, " ahh... ")
    .replace(/(?:\*|\[|\()\s*(?:clears throat|throat clearing)\s*(?:\*|\]|\))/gi, " ahem... ")
    .replace(/(?:\*|\[|\()\s*(?:yawns|yawning)\s*(?:\*|\]|\))/gi, " ")
    // Strip roleplay action verbs in asterisks e.g. *smiles*, *pauses*, *looks away*
    .replace(/\*\s*(?:smiles?|grins?|pauses?|blushes?|looks?|leans?|winks?|chuckles?|gasps?|sighs?|whispers?|nods?|gently|softly)[^*]*\*/gi, " ")
    // Strip bracketed style tags ([whispering], [calm], [warmly])
    .replace(/\[[^\]]+\]/g, " ")
    // Strip parenthetical stage directions
    .replace(/\((?:whispering|softly|gently|warmly|smiling|pause|laughing|calm|quietly|excited)\)/gi, " ")
    // Convert remaining single asterisks / underscores (italics) to plain words
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/_([^_]+)_/g, "$1")
    // Remove markdown headers, list bullets, blockquotes at start of line
    .replace(/^[#>\s*-]+/gm, " ")
    // Remove emojis
    .replace(
      /[\u{1F600}-\u{1F64F}\u{1F300}-\u{1F5FF}\u{1F680}-\u{1F6FF}\u{1F1E0}-\u{1F1FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\u{1F900}-\u{1F9FF}\u{1FA70}-\u{1FAFF}]/gu,
      ""
    )
    // Normalize ellipsis
    .replace(/\.{3,}/g, "...")
    // Collapse excess whitespace
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Extract legacy explicit style tags and paralinguistics if present in raw text.
 */
export function processSpeechText(
  rawText: string,
  initialRate: string = "+0%",
  initialPitch: string = "+0Hz"
): {
  cleanText: string;
  rate: string;
  pitch: string;
  volume: string;
  detectedStyle?: string;
} {
  if (!rawText) {
    return { cleanText: "", rate: initialRate, pitch: initialPitch, volume: "+0%" };
  }

  let text = rawText;
  let rate = initialRate;
  let pitch = initialPitch;
  let volume = "+0%";
  let detectedStyle: string | undefined;

  for (const [styleName, prosody] of Object.entries(VOICE_STYLES)) {
    const styleRegex = new RegExp(
      `(?:\\[|\\*|\\()\\s*(${styleName}|${styleName}ly)?\\s*(?:\\]|\\*|\\))`,
      "gi"
    );
    if (styleRegex.test(text)) {
      rate = prosody.rate;
      pitch = prosody.pitch;
      volume = prosody.volume;
      detectedStyle = styleName;
      text = text.replace(styleRegex, " ");
      break;
    }
  }

  for (const [tag, sound] of Object.entries(PARALINGUISTIC_SOUNDS)) {
    const paraRegex = new RegExp(
      `(?:\\[|\\*|\\()\\s*(${tag}|clears throat|takes a breath|takes a deep breath)\\s*(?:\\]|\\*|\\))`,
      "gi"
    );
    if (paraRegex.test(text)) {
      text = text.replace(paraRegex, ` ${sound} `);
    }
  }

  text = text.replace(/\[[a-zA-Z_\s-]+\]/g, " ");

  return {
    cleanText: text.replace(/\s+/g, " ").trim(),
    rate,
    pitch,
    volume,
    detectedStyle,
  };
}

/**
 * Infers natural conversational emotion & subtle prosody from plain text.
 * Keeps spoken delivery warm and alive without synthetic distortion.
 */
export function inferConversationalProsody(
  text: string,
  mode?: string
): InferredProsody {
  const t = text.trim();
  const lower = t.toLowerCase();

  if (
    /\b(haha|hehe|lmao|lol|hilarious|kidding|teasing|ridiculous|wild|chaotic|no way)\b/.test(lower) ||
    /😂|😄|😆|😜|😏/.test(t)
  ) {
    return { emotion: "playful", rate: "+4%", pitch: "+3Hz", volume: "+2%" };
  }

  if (
    /!/.test(t) &&
    /\b(yes|wait|oh|omg|amazing|awesome|proud|incredible|love that|congrats|finally|whoa|so good|yay)\b/.test(lower)
  ) {
    return { emotion: "excited", rate: "+6%", pitch: "+4Hz", volume: "+4%" };
  }

  if (
    mode === "comfort" ||
    /\b(i'm sorry|that's heavy|that sounds hard|exhausting|overwhelming|take a breath|right here|it's okay|no rush|tough day|rough|hurts|drained|tired|breathe|gentle)\b/.test(
      lower
    )
  ) {
    return { emotion: "comfort", rate: "-5%", pitch: "-2Hz", volume: "-2%" };
  }

  if (
    mode === "deep" ||
    /\b(honestly|i wonder|makes me think|meaning|feels like|quietly|underneath|truth is|sometimes|realize)\b/.test(
      lower
    ) ||
    /\.{3}|—/.test(t)
  ) {
    return { emotion: "reflective", rate: "-4%", pitch: "-1Hz", volume: "-1%" };
  }

  if (mode === "curious" || /\?$/.test(t)) {
    return { emotion: "curious", rate: "+2%", pitch: "+2Hz", volume: "+1%" };
  }

  if (mode === "playful") {
    return { emotion: "playful", rate: "+3%", pitch: "+2Hz", volume: "+2%" };
  }

  if (/\b(i got you|don't worry|you've got this|all good|we can figure|i'm here)\b/.test(lower)) {
    return { emotion: "reassuring", rate: "-2%", pitch: "+1Hz", volume: "+0%" };
  }

  return { emotion: "warm", rate: "+1%", pitch: "+1Hz", volume: "+0%" };
}

/**
 * Server-side TTS synthesis for notification voice notes and background audio generation.
 */
export async function synthesizeVoiceNoteAudio(
  text: string,
  preferredVoice: string = SATYA_VOICE,
  mode?: string
): Promise<{ audioUrl: string; duration: number } | null> {
  try {
    const processed = processSpeechText(text);
    const cleanText = cleanTextForSpeech(processed.cleanText);
    if (!cleanText) return null;

    const inferred = inferConversationalProsody(cleanText, mode);
    const rate = processed.detectedStyle ? processed.rate : inferred.rate;
    const pitch = processed.detectedStyle ? processed.pitch : inferred.pitch;
    const volume = processed.detectedStyle ? processed.volume : inferred.volume;

    const { synthesizeEdgeTTSDirect } = await import("./edge-tts-direct");
    const audioBytes = await synthesizeEdgeTTSDirect(cleanText, preferredVoice, rate, pitch, volume);
    if (!audioBytes || audioBytes.byteLength === 0) return null;

    const base64 = Buffer.from(audioBytes).toString("base64");
    const audioUrl = `data:audio/mpeg;base64,${base64}`;
    const wordCount = cleanText.split(/\s+/).filter(Boolean).length;
    const duration = Math.max(2, Math.round(wordCount * 0.4));
    return { audioUrl, duration };
  } catch (err) {
    console.warn("[VoiceNote Synthesize]", err);
    return null;
  }
}
