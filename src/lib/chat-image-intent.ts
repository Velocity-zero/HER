import type { ImageType } from "@/lib/image-router";

const IMAGE_PATTERNS = [
  /\b(generate|create|make|paint|draw|sketch|design)\b.{0,20}\b(image|picture|photo|illustration|art|painting|portrait|drawing)\b/i,
  /\b(imagine|visualize)\b.{0,30}\b(of|for|with|a|an|the|me)\b/i,
  /\b(can you draw|can you paint|can you create|can you make)\b.{0,20}\b(image|picture|photo|illustration|art|painting|portrait|drawing|a|an|the|me)\b/i,
  /\bdraw\s+(me\s+)?a\b(?!\s+(bath|blank|conclusion|line|comparison|parallel|breath|crowd|salary|paycheck))/i,
  /\bpaint\s+(me\s+)?a\b/i,
  /\bsketch\s+(me\s+)?a\b/i,
];

const IMAGE_NEGATIVE_PATTERNS = [
  /\bdraw\s+(a\s+)?bath\b/i,
  /\bdraw\s+(a\s+)?(blank|conclusion|line|comparison|parallel|breath)\b/i,
  /\bpicture\s+(this|that|it)\b/i,
  /\bcan\s+you\s+picture\b/i,
  /\bshow\s+me\s+(how|what|where|why|when|around|the\s+way)\b/i,
  /\bbig\s+picture\b/i,
  /\bget\s+the\s+picture\b/i,
  /\bpaint\s+(a\s+)?picture\s+of\s+(what|how|the\s+situation)\b/i,
  /\bdraw\s+(a\s+)?line\b/i,
  /\bcreate\s+(a\s+)?(plan|list|schedule|account|profile|password|playlist)\b/i,
  /\bmake\s+(a\s+)?(plan|list|decision|choice|call|point|deal|joke|move|mess|mistake|change|difference)\b/i,
  /\bdesign\s+(a\s+)?(plan|system|strategy|approach|workflow|process)\b/i,
];

/** Detect if a user message is explicitly asking for image generation */
export function isImageRequest(text: string): boolean {
  if (IMAGE_NEGATIVE_PATTERNS.some((pattern) => pattern.test(text))) return false;
  return IMAGE_PATTERNS.some((pattern) => pattern.test(text));
}

/** Strip intent boilerplate to get a clean visual prompt */
export function extractImagePrompt(text: string): string {
  let prompt = text
    .replace(/\b(please|can you|could you|would you|i'd like you to|i want you to)\b/gi, "")
    .replace(/\b(generate|create|make|draw|sketch|design|paint|imagine|visualize|picture|show me)\b/gi, "")
    .replace(/\b(an? |the |me |of |for )\b/gi, " ")
    .replace(/\b(image|picture|photo|illustration|art|painting|portrait|drawing)\b/gi, "")
    .replace(/\s{2,}/g, " ")
    .trim();

  if (prompt.length < 5) prompt = text.trim();
  return prompt;
}

/** Lightweight client-side image-type heuristic matching routeImageType() */
export function detectExplicitImageType(originalText: string): ImageType {
  const t = originalText.toLowerCase();

  if (
    /\b(of\s+)?yourself\b/.test(t) ||
    /\bselfie\b/.test(t) ||
    /\b(picture|photo|image|portrait)\s+of\s+you\b/.test(t) ||
    /\bhow\s+(you|do\s+you)\s+look\b/.test(t) ||
    /\byour\s+(face|appearance|outfit)\b/.test(t)
  ) {
    return "self_portrait";
  }

  if (/\b(painting|sketch|illustration|artwork|fantasy|abstract|surreal|anime|cartoon)\b/.test(t)) {
    return "creative";
  }

  return "realistic_scene";
}
