import { VOICE_STYLES, PARALINGUISTIC_SOUNDS } from "./voice-styles";

/**
 * Lightweight, zero-dependency, XSS-safe Markdown parser for Satya's chat bubbles.
 *
 * Supports:
 * - Fenced code blocks (```lang ... ```)
 * - Unordered lists (- / *) and ordered lists (1. / 2.)
 * - Paragraphs with preserved soft line breaks
 * - Inline: **bold**, *italic*, `code`, safe [label](https://...) links,
 *   and recognized voice prosody tags ([whispering], [excited], etc.)
 */

export type InlineToken =
  | { type: "text"; text: string }
  | { type: "bold"; text: string }
  | { type: "italic"; text: string }
  | { type: "code"; text: string }
  | { type: "link"; label: string; href: string }
  | { type: "voice-tag"; tag: string };

export type MarkdownBlock =
  | { type: "code-block"; language: string; code: string }
  | { type: "ul"; items: InlineToken[][] }
  | { type: "ol"; items: InlineToken[][] }
  | { type: "paragraph"; lines: InlineToken[][] };

const KNOWN_VOICE_TAGS = new Set<string>([
  ...Object.keys(VOICE_STYLES),
  ...Object.keys(VOICE_STYLES).map((k) => `${k}ly`),
  ...Object.keys(PARALINGUISTIC_SOUNDS),
  "clears throat",
  "takes a breath",
  "takes a deep breath",
]);

/** Only allow safe http/https/mailto URLs to prevent javascript: XSS links. */
export function isSafeHref(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  return /^(https?:\/\/|mailto:)/i.test(trimmed);
}

/** Check if a bracketed label is a known voice/paralinguistic tag. */
export function isKnownVoiceTag(rawTag: string): boolean {
  const normalized = rawTag.trim().toLowerCase().replace(/[\s-]+/g, "_");
  const spaced = rawTag.trim().toLowerCase();
  return KNOWN_VOICE_TAGS.has(spaced) || KNOWN_VOICE_TAGS.has(normalized);
}

/**
 * Tokenize a single line of text into inline markdown tokens.
 */
export function parseInlineMarkdown(line: string): InlineToken[] {
  if (!line) return [];

  const tokens: InlineToken[] = [];
  // Order matters: inline code -> links -> bold -> italic -> known bracketed voice tags
  const pattern =
    /(`[^`\n]+`)|(\[([^\]\n]+)\]\(([^)\s]+)\))|(\*\*([^*\n]+?)\*\*)|(\*([^*\n]+?)\*)|(\[([a-zA-Z_\s-]+)\])/g;

  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = pattern.exec(line)) !== null) {
    if (match.index > lastIndex) {
      tokens.push({ type: "text", text: line.slice(lastIndex, match.index) });
    }

    if (match[1]) {
      // `inline code`
      tokens.push({ type: "code", text: match[1].slice(1, -1) });
    } else if (match[2] && match[3] !== undefined && match[4] !== undefined) {
      // [label](href)
      const label = match[3];
      const href = match[4];
      if (isSafeHref(href)) {
        tokens.push({ type: "link", label, href });
      } else {
        tokens.push({ type: "text", text: label });
      }
    } else if (match[5] && match[6] !== undefined) {
      // **bold**
      tokens.push({ type: "bold", text: match[6] });
    } else if (match[7] && match[8] !== undefined) {
      // *italic* (strip surrounding asterisks)
      const inner = match[8];
      // Avoid matching lone math/spacing like "* foo *"
      if (inner.trim().length > 0 && !inner.startsWith(" ") && !inner.endsWith(" ")) {
        tokens.push({ type: "italic", text: inner });
      } else {
        tokens.push({ type: "text", text: match[7] });
      }
    } else if (match[9] && match[10] !== undefined) {
      // [tag] — only render as voice pill if recognized
      const tag = match[10].trim();
      if (isKnownVoiceTag(tag)) {
        tokens.push({ type: "voice-tag", tag });
      } else {
        tokens.push({ type: "text", text: match[9] });
      }
    }

    lastIndex = pattern.lastIndex;
  }

  if (lastIndex < line.length) {
    tokens.push({ type: "text", text: line.slice(lastIndex) });
  }

  return tokens;
}

/**
 * Parse a markdown message into structured blocks.
 */
export function parseMarkdownBlocks(input: string): MarkdownBlock[] {
  if (!input) return [];

  const normalized = input.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  const blocks: MarkdownBlock[] = [];

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];

    // 1. Fenced code block
    const fenceMatch = line.match(/^```([a-zA-Z0-9_-]*)\s*$/);
    if (fenceMatch) {
      const language = fenceMatch[1] || "";
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !lines[i].match(/^```\s*$/)) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++; // skip closing fence if present
      blocks.push({
        type: "code-block",
        language,
        code: codeLines.join("\n"),
      });
      continue;
    }

    // 2. Blank line separator
    if (line.trim() === "") {
      i++;
      continue;
    }

    // 3. Unordered list (- item or * item)
    if (/^\s*[-*]\s+/.test(line)) {
      const items: InlineToken[][] = [];
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
        const itemText = lines[i].replace(/^\s*[-*]\s+/, "");
        items.push(parseInlineMarkdown(itemText));
        i++;
      }
      blocks.push({ type: "ul", items });
      continue;
    }

    // 4. Ordered list (1. item)
    if (/^\s*\d+\.\s+/.test(line)) {
      const items: InlineToken[][] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        const itemText = lines[i].replace(/^\s*\d+\.\s+/, "");
        items.push(parseInlineMarkdown(itemText));
        i++;
      }
      blocks.push({ type: "ol", items });
      continue;
    }

    // 5. Paragraph (collect contiguous non-empty, non-list, non-fence lines)
    const paraLines: InlineToken[][] = [];
    while (
      i < lines.length &&
      lines[i].trim() !== "" &&
      !lines[i].match(/^```/) &&
      !/^\s*[-*]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i])
    ) {
      paraLines.push(parseInlineMarkdown(lines[i]));
      i++;
    }
    if (paraLines.length > 0) {
      blocks.push({ type: "paragraph", lines: paraLines });
    }
  }

  return blocks;
}
