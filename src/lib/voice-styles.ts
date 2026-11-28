/**
 * HER — Voice Styles & Paralinguistics Engine
 *
 * Provides granular emotional prosody and realistic paralinguistic vocalizations
 * for speech synthesis and conversational expression.
 *
 * Supports:
 * - 53 emotional & delivery styles (amazed, amused, angry, annoyed, anxious, etc.)
 * - Realistic human paralinguistics (laughter, coughing, throat clearing, breathing, sighing, yawning)
 * - Automatic extraction of inline tags like [whispering], *sighs*, [laughter], [excited]
 */

/**
 * Satya's single signature female voice across chat Listen, voice notes, and phone calls.
 * Microsoft Ava Multilingual Neural HD — warm, natural, emotionally expressive, zero daily cap.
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
  /** Natural acting direction for expressive neural TTS engines */
  actingStyle: string;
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

/**
 * Phonetic approximations of human paralinguistic utterances
 * for seamless speech synthesis.
 */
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
 * Extract styles and paralinguistics from input text.
 * Returns the prosody parameters and the natural speech text with vocalizations.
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

  // 1. Detect bracketed or starred styles (e.g., [whispering], *whispers*, [excited])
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

  // 2. Replace paralinguistics with natural phonetic vocalizations
  for (const [tag, sound] of Object.entries(PARALINGUISTIC_SOUNDS)) {
    const paraRegex = new RegExp(
      `(?:\\[|\\*|\\()\\s*(${tag}|clears throat|takes a breath|takes a deep breath)\\s*(?:\\]|\\*|\\))`,
      "gi"
    );
    if (paraRegex.test(text)) {
      text = text.replace(paraRegex, ` ${sound} `);
    }
  }

  // 3. Clean up loose emotion brackets e.g. [amazed] or [sympathetic]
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
 * Infers natural conversational emotion & prosody from plain text and conversation mode.
 * Prevents flat, robotic +0%/+0Hz delivery even when the model emits clean, tag-free prose
 * (as enforced in call mode and style.ts).
 */
export function inferConversationalProsody(
  text: string,
  mode?: string
): InferredProsody {
  const t = text.trim();
  const lower = t.toLowerCase();

  // 1. Playful / laughing / teasing cues (subtle pitch lift avoids synthetic distortion)
  if (
    /\b(haha|hehe|lmao|lol|hilarious|kidding|teasing|ridiculous|wild|chaotic|no way)\b/.test(lower) ||
    /😂|😄|😆|😜|😏/.test(t)
  ) {
    return {
      emotion: "playful",
      rate: "+4%",
      pitch: "+3Hz",
      volume: "+2%",
      actingStyle: "Speak warmly with a light, playful smile and natural conversational rhythm, as a close friend laughing softly.",
    };
  }

  // 2. Excited / celebratory cues
  if (
    /!/.test(t) &&
    /\b(yes|wait|oh|omg|amazing|awesome|proud|incredible|love that|congrats|finally|whoa|so good|yay)\b/.test(lower)
  ) {
    return {
      emotion: "excited",
      rate: "+6%",
      pitch: "+4Hz",
      volume: "+4%",
      actingStyle: "Speak with genuine warmth, bright energy, and natural enthusiasm, like a best friend sharing exciting news.",
    };
  }

  // 3. Comfort / tender / empathetic cues (or comfort mode)
  if (
    mode === "comfort" ||
    /\b(i'm sorry|that's heavy|that sounds hard|exhausting|overwhelming|take a breath|right here|it's okay|no rush|tough day|rough|hurts|drained|tired|breathe|gentle)\b/.test(
      lower
    )
  ) {
    return {
      emotion: "comfort",
      rate: "-5%",
      pitch: "-2Hz",
      volume: "-2%",
      actingStyle: "Speak softly, gently, and unhurriedly with deep warmth and closeness, like comforting someone you care about.",
    };
  }

  // 4. Deep / reflective cues (or deep mode)
  if (
    mode === "deep" ||
    /\b(honestly|i wonder|makes me think|meaning|feels like|quietly|underneath|truth is|sometimes|realize)\b/.test(
      lower
    ) ||
    /\.{3}|—/.test(t)
  ) {
    return {
      emotion: "reflective",
      rate: "-4%",
      pitch: "-1Hz",
      volume: "-1%",
      actingStyle: "Speak thoughtfully and intimately at a relaxed pace, with natural pauses and quiet sincerity.",
    };
  }

  // 5. Curious / engaging question cues (or curious mode)
  if (mode === "curious" || /\?$/.test(t)) {
    return {
      emotion: "curious",
      rate: "+2%",
      pitch: "+2Hz",
      volume: "+1%",
      actingStyle: "Speak with genuine curiosity, lightness, and an engaged conversational lift at the end.",
    };
  }

  // 6. Playful mode baseline
  if (mode === "playful") {
    return {
      emotion: "playful",
      rate: "+3%",
      pitch: "+2Hz",
      volume: "+2%",
      actingStyle: "Speak in a lively, warm, slightly teasing tone with relaxed everyday cadence.",
    };
  }

  // 7. Reassuring short check-ins
  if (/\b(i got you|don't worry|you've got this|all good|we can figure|i'm here)\b/.test(lower)) {
    return {
      emotion: "reassuring",
      rate: "-2%",
      pitch: "+1Hz",
      volume: "+0%",
      actingStyle: "Speak steadily and warmly with calm reassurance and natural human phrasing.",
    };
  }

  // 8. Default warm human baseline — subtle natural lift, never dead flat +0% / +0Hz
  return {
    emotion: "warm",
    rate: "+1%",
    pitch: "+1Hz",
    volume: "+0%",
    actingStyle: "Speak naturally, warmly, and conversationally like a close friend on a real phone call — relaxed, intimate, and unscripted.",
  };
}

/**
 * Formats text for Gemini 3.8 Flash Lite TTS with subtle natural inline vocal cues
 * (e.g. <laugh>, <sigh>, <short pause>) without changing the spoken words.
 */
export function formatForExpressiveTTS(cleanText: string): string {
  return cleanText
    .replace(/\b(haha+|hehe+)\b/gi, "<laugh> $1")
    .replace(/\bahh\.\.\./gi, "<sigh>")
    .replace(/\s*—\s*/g, " <short pause> ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Server-side TTS synthesis for notification voice notes and background audio generation.
 * Uses direct Edge Neural TTS v2 with inferred emotional prosody.
 */
export async function synthesizeVoiceNoteAudio(
  text: string,
  preferredVoice: string = "en-US-AvaMultilingualNeural",
  mode?: string
): Promise<{ audioUrl: string; duration: number } | null> {
  try {
    const processed = processSpeechText(text);
    const cleanText = processed.cleanText;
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


