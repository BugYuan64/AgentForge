export interface ParsedSubtitleSpan {
  text: string;
  tone?: string;
  color?: string;
  gradient?: [string, string];
  scale?: number;
  bold?: boolean;
  strike?: boolean;
}

export const DEFAULT_EMPHASIS_PALETTE: Record<string, string> = {
  gold: "#F5C451",
  danger: "#E04A32",
  accent: "#6EE7FF",
  muted: "#B8B2A6",
  emerald: "#34D399",
};

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const MARKUP_RE = /(?<!\\)\[(#[0-9a-fA-F]{6}|[a-zA-Z][a-zA-Z0-9_-]{0,31}):([^\]]+)\]/g;

/**
 * Parses lightweight inline emphasis markup such as:
 *   "赢家：[gold:他]，也只能[danger:赌]一次[#FF6B35:命运]"
 * Plain text without markup returns a single unstyled span.
 * Escaped brackets (`\[`) are preserved literally.
 */
export function parseSubtitleMarkup(
  rawText: string,
  emphasisPalette?: Record<string, string>,
  emphasisGradients?: Record<string, [string, string]>,
): ParsedSubtitleSpan[] {
  if (!rawText) return [];
  const palette = emphasisPalette
    ? { ...DEFAULT_EMPHASIS_PALETTE, ...emphasisPalette }
    : DEFAULT_EMPHASIS_PALETTE;
  const spans: ParsedSubtitleSpan[] = [];
  let lastIndex = 0;

  for (const match of rawText.matchAll(MARKUP_RE)) {
    const start = match.index ?? 0;
    if (start > lastIndex) {
      spans.push({ text: rawText.slice(lastIndex, start).replaceAll("\\[", "[") });
    }
    const key = match[1]!;
    const content = match[2]!.replaceAll("\\[", "[");
    if (HEX_COLOR_RE.test(key)) {
      spans.push({ text: content, color: key, bold: true });
    } else if (emphasisGradients && Object.hasOwn(emphasisGradients, key)) {
      const pair = emphasisGradients[key]!;
      spans.push({ text: content, tone: key, color: pair[0], gradient: pair, bold: true });
    } else if (Object.hasOwn(palette, key)) {
      spans.push({ text: content, tone: key, color: palette[key], bold: true });
    } else {
      // Unknown tone name still preserves content and records tone for custom styling.
      spans.push({ text: content, tone: key, bold: true });
    }
    lastIndex = start + match[0].length;
  }

  if (lastIndex < rawText.length) {
    spans.push({ text: rawText.slice(lastIndex).replaceAll("\\[", "[") });
  }
  return spans.filter((span) => span.text.length > 0);
}

/** Strips inline emphasis markup so TTS, fallback captions, and plain text reports stay clean. */
export function stripSubtitleMarkup(rawText: string): string {
  if (!rawText?.includes("[")) return rawText;
  return parseSubtitleMarkup(rawText)
    .map((span) => span.text)
    .join("");
}

/**
 * Maps `[tone:word]` / `[#HEX:word]` markup from authored source text onto timed word/phrase captions
 * by aligning non-whitespace characters sequentially.
 */
export function mapMarkupToCaptions<T extends { text: string; startMs: number; endMs: number }>(
  rawText: string,
  captions: readonly T[],
  emphasisPalette?: Record<string, string>,
): Array<T & { tone?: string; color?: string }> {
  if (!rawText.includes("[") || captions.length === 0) {
    return captions.map((item) => ({ ...item }));
  }
  const spans = parseSubtitleMarkup(rawText, emphasisPalette);
  const styledChars: Array<{ ch: string; tone?: string; color?: string }> = [];
  for (const span of spans) {
    for (const ch of span.text) {
      if (/\s/u.test(ch)) continue;
      styledChars.push({
        ch: ch.toLowerCase(),
        ...(span.tone ? { tone: span.tone } : {}),
        ...(span.color ? { color: span.color } : {}),
      });
    }
  }
  if (styledChars.length === 0) {
    return captions.map((item) => ({ ...item }));
  }

  let cursor = 0;
  return captions.map((entry) => {
    const tokenChars = [...entry.text].filter((ch) => !/\s/u.test(ch));
    let matchedTone: string | undefined;
    let matchedColor: string | undefined;
    for (const rawCh of tokenChars) {
      const target = rawCh.toLowerCase();
      // Search ahead within a small window to survive minor punctuation/ASR normalization differences.
      const limit = Math.min(styledChars.length, cursor + 12);
      let foundIndex = -1;
      for (let i = cursor; i < limit; i++) {
        if (styledChars[i]?.ch === target) {
          foundIndex = i;
          break;
        }
      }
      if (foundIndex !== -1) {
        const meta = styledChars[foundIndex]!;
        if (!matchedColor && meta.color) {
          matchedColor = meta.color;
          matchedTone = meta.tone;
        } else if (!matchedTone && meta.tone) {
          matchedTone = meta.tone;
        }
        cursor = foundIndex + 1;
      }
    }
    return {
      ...entry,
      ...(matchedTone ? { tone: matchedTone } : {}),
      ...(matchedColor ? { color: matchedColor } : {}),
    };
  });
}
