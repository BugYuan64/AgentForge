import fs from "node:fs";
import path from "node:path";

import {
  type AssetRecord,
  effectiveTransitionOverlap,
  type ProjectState,
  StoryboardSchema,
  type SubtitleCue,
  type SubtitleSpan,
} from "../contracts/index.js";
import { parseSubtitleMarkup } from "../contracts/subtitleMarkup.js";
import { sha256String } from "../hash.js";
import type { IVideoWorkspace } from "../interfaces.js";
import { sanitizeAssetFileStem } from "./pcmWav.js";
import type { CaptionEntry } from "./types.js";

const cjkCharacter = /[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/;
const clauseEnd = /[，。！？；、,!?;.]$/;

function fitsCaption(text: string): boolean {
  return cjkCharacter.test(text) ? [...text].length <= 24 : text.split(/\s+/).length <= 12;
}

function splitCaptionPhrases(text: string): string[] {
  const phrases: string[] = [];
  const clauses = text
    .trim()
    .split(/(?<=[，。！？；、,!?;]|\.(?=\s|$))(?![，。！？；、,!?;.])\s*/u);
  for (const clause of clauses) {
    let phrase = "";
    // Keep Latin words intact and allow breaks between unspaced CJK characters.
    for (const part of clause.match(
      /\s*[^\s\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]+|\s*\S[，。！？；、,!?;.]*/gu,
    ) ?? []) {
      if (phrase && !fitsCaption(phrase + part)) {
        phrases.push(phrase);
        phrase = "";
      }
      phrase += phrase ? part : part.trimStart();
    }
    if (phrase) phrases.push(phrase);
  }
  return phrases;
}

function timedPhrases(text: string, startMs: number, endMs: number): CaptionEntry[] {
  const phrases = splitCaptionPhrases(text);
  const weights = phrases.map((phrase) => [...phrase.replace(/\s/g, "")].length);
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  let elapsed = 0;
  let cursor = startMs;
  return phrases.map((phrase, i) => {
    const start = cursor;
    elapsed += weights[i]!;
    const boundary = startMs + (endMs - startMs) * (elapsed / total);
    // Keep sub-millisecond boundaries for unusually short cues to avoid zero-length phrases.
    cursor = elapsed === total ? endMs : endMs - startMs < total ? boundary : Math.round(boundary);
    return {
      text: i ? ` ${phrase}` : phrase,
      startMs: start,
      endMs: cursor,
      timestampMs: (start + cursor) / 2,
      confidence: 1,
    };
  });
}

export function buildFallbackCaptions(text: string, durationSec: number): CaptionEntry[] {
  return timedPhrases(text, 80, Math.max(500, durationSec * 1000 - 80));
}

type SubtitleCharacter = { text: string; style?: Omit<SubtitleSpan, "text"> };

const subtitleWords = new Intl.Segmenter(undefined, { granularity: "word" });
const subtitlePunctuation = /\p{P}/u;

function splitSubtitleCueText(characters: SubtitleCharacter[], maxChars: number): SubtitleSpan[][] {
  const text = characters.map((character) => character.text).join("");
  const wordBoundaries = new Set(Array.from(subtitleWords.segment(text), ({ index }) => index));
  const chunks: SubtitleSpan[][] = [];
  let start = 0;
  let offset = 0;
  while (start < characters.length) {
    let end = start;
    let length = 0;
    let spanCount = 0;
    let lastWord = start;
    let lastClause = start;
    let previousStyle: SubtitleCharacter["style"];
    for (; end < characters.length; end++) {
      const character = characters[end]!;
      if (end === start || character.style !== previousStyle) spanCount++;
      if (length + character.text.length > maxChars || spanCount > 24) break;
      length += character.text.length;
      previousStyle = character.style;
      const next = characters[end + 1]?.text;
      if (clauseEnd.test(character.text) && (!next || !subtitlePunctuation.test(next))) {
        lastClause = end + 1;
      }
      if (wordBoundaries.has(offset + length) && next && !subtitlePunctuation.test(next)) {
        lastWord = end + 1;
      }
    }
    if (end < characters.length) {
      if (lastClause > start) end = lastClause;
      else if (lastWord > start) end = lastWord;
      else end = Math.max(start + 1, end);
    }
    const spans: SubtitleSpan[] = [];
    for (let i = start; i < end; i++) {
      const { text: part, style } = characters[i]!;
      offset += part.length;
      if (part === " " && (i === start || i === end - 1)) continue;
      if (spans.length > 0 && style === characters[i - 1]?.style) spans.at(-1)!.text += part;
      else spans.push({ text: part, ...style });
    }
    if (spans.length > 0) chunks.push(spans);
    start = end;
  }
  return chunks;
}

export function buildVoiceAlignedSubtitleCues(
  markupSource: string,
  captions: readonly CaptionEntry[],
  fps: number,
  durationInFrames: number,
  options?: {
    emphasisPalette?: Record<string, string>;
    emphasisGradients?: Record<string, [string, string]>;
    maxCharsPerCue?: number;
    position?: "bottom" | "center" | "top";
  },
): SubtitleCue[] {
  if (
    !Number.isFinite(fps) ||
    fps <= 0 ||
    !Number.isSafeInteger(durationInFrames) ||
    durationInFrames < 1
  ) {
    return [];
  }
  const limit = options?.maxCharsPerCue;
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) {
    throw new RangeError("Subtitle maxCharsPerCue must be a positive integer");
  }
  const normalize = (text: string) => text.normalize("NFKC").toLowerCase();
  const source = parseSubtitleMarkup(
    markupSource,
    options?.emphasisPalette,
    options?.emphasisGradients,
  ).flatMap(({ text, color, ...attributes }) => {
    const validColor = color && /^#[0-9a-f]{6}$/i.test(color) ? color : undefined;
    const style =
      Object.keys(attributes).length || validColor
        ? { ...attributes, ...(validColor && { color: validColor }) }
        : undefined;
    return [...normalize(text)]
      .filter((character) => !/\s/u.test(character))
      .map((character) => ({ character, style }));
  });
  const cues: SubtitleCue[] = [];
  const framesPerMs = fps / 1000;
  let cursor = 0;
  for (const { text: rawText, startMs, endMs } of [...captions].sort(
    (a, b) => a.startMs - b.startMs,
  )) {
    if (cues.length === 40) break;
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) continue;
    const text = rawText.replace(/\s+/gu, " ").trim();
    const characters: SubtitleCharacter[] = [];
    for (const ch of text) {
      const character = normalize(ch);
      if (ch === " ") {
        const previousStyle = characters.at(-1)?.style;
        characters.push({
          text: ch,
          style: source[cursor]?.style === previousStyle ? previousStyle : undefined,
        });
        continue;
      }
      // Look ahead for omitted punctuation or small transcription differences.
      let match = cursor;
      const searchEnd = Math.min(source.length, cursor + (subtitlePunctuation.test(ch) ? 1 : 12));
      while (match < searchEnd && source[match]!.character !== character) match++;
      if (match < searchEnd) cursor = match + 1;
      characters.push({ text: ch, style: match < searchEnd ? source[match]!.style : undefined });
    }
    const startFrame = Math.max(0, Math.floor(startMs * framesPerMs));
    const endFrame = Math.min(durationInFrames, Math.ceil(endMs * framesPerMs));
    let nextFrame = Math.max(startFrame, cues.at(-1)?.endFrame ?? 0);
    if (nextFrame >= endFrame) continue;
    const chunks = splitSubtitleCueText(
      characters,
      Math.min(240, limit ?? (cjkCharacter.test(text) ? 22 : 48)),
    );
    const texts = chunks.map((spans) => spans.map((span) => span.text).join(""));
    const weights = texts.map((part) => part.replaceAll(" ", "").length);
    const total = weights.reduce((sum, weight) => sum + weight, 0);
    let elapsed = 0;
    for (const [i, spans] of chunks.entries()) {
      if (nextFrame >= endFrame || cues.length === 40) break;
      elapsed += weights[i]!;
      const idealEnd = Math.round((startMs + (endMs - startMs) * (elapsed / total)) * framesPerMs);
      const latestEnd = Math.max(nextFrame + 1, endFrame - (chunks.length - i - 1));
      const cueEnd =
        i === chunks.length - 1 ? endFrame : Math.min(latestEnd, Math.max(nextFrame + 1, idealEnd));
      cues.push({
        startFrame: nextFrame,
        endFrame: cueEnd,
        text: texts[i]!,
        spans,
        position: options?.position,
      });
      nextFrame = cueEnd;
    }
  }
  return cues;
}

function cueTimeMs(value: string): number {
  const [time, ms] = value.split(/[.,]/);
  const seconds = time!.split(":").reduce((total, part) => total * 60 + Number(part), 0);
  return seconds * 1000 + Number(ms);
}

export function parseWebVttToCaptions(vtt: string): CaptionEntry[] {
  const captions: CaptionEntry[] = [];
  // Some edge-tts versions write SRT timestamps even for a .vtt destination.
  const timing =
    /^((?:\d+:)?[0-5]\d:[0-5]\d[.,]\d{3})\s+-->\s+((?:\d+:)?[0-5]\d:[0-5]\d[.,]\d{3})(?:\s|$)/;
  for (const block of vtt
    .replace(/\r\n?/g, "\n")
    .trim()
    .split(/\n[ \t]*\n+/)) {
    if (/^(?:NOTE|STYLE|REGION)(?:\s|$)/.test(block)) continue;
    const lines = block.split("\n");
    const index = lines.findIndex((line) => line.includes("-->"));
    if (index < 0) continue;
    const match = lines[index]!.trim().match(timing);
    if (!match) continue;
    const startMs = Math.max(cueTimeMs(match[1]!), captions.at(-1)?.endMs ?? 0);
    const endMs = cueTimeMs(match[2]!);
    if (!Number.isSafeInteger(endMs) || endMs <= startMs) continue;
    const text = lines
      .slice(index + 1)
      .join(" ")
      .replace(/<[^>]*>/g, "")
      .replaceAll("&nbsp;", " ")
      .replaceAll("&lt;", "<")
      .replaceAll("&gt;", ">")
      .replaceAll("&amp;", "&")
      .replace(/\s+/g, " ")
      .trim();
    for (const cue of timedPhrases(text, startMs, endMs)) {
      const previous = captions.at(-1);
      const fragment = cue.text.trimStart();
      // Preserve phrase-sized native cues and pauses between utterances.
      if (
        previous &&
        cue.startMs - previous.endMs < 400 &&
        cue.endMs - cue.startMs <= 1000 &&
        !clauseEnd.test(previous.text)
      ) {
        const joinDirectly =
          (cjkCharacter.test(previous.text.at(-1)!) && cjkCharacter.test(fragment[0]!)) ||
          /^[，。！？；、,!?;.]/.test(fragment);
        const combined = previous.text + (joinDirectly ? "" : " ") + fragment;
        if (fitsCaption(combined.trimStart())) {
          previous.text = combined;
          previous.endMs = cue.endMs;
          previous.timestampMs = (previous.startMs + cue.endMs) / 2;
          continue;
        }
      }
      captions.push({ ...cue, text: previous ? ` ${fragment}` : fragment });
    }
  }
  return captions;
}

export function parseSrtToCaptions(srtText: string): CaptionEntry[] {
  return parseWebVttToCaptions(srtText.replace(/^\uFEFF/, ""));
}

export function parseLrcToCaptions(
  lrcText: string,
  totalDurationSec?: number,
  options?: { maxLineDurationMs?: number },
): CaptionEntry[] {
  const cleaned = lrcText.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  let offsetMs = 0;
  const timedLines: Array<{ startMs: number; text: string }> = [];
  const timeTagRe = /\[(\d{1,3}):([0-5]?\d)(?:[.:](\d{1,3}))?\]/g;
  const metaTagRe = /^\[(?:ti|ar|al|by|au|re|ve|length|id|la):/i;

  for (const rawLine of cleaned.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    const offsetMatch = /^\[offset:\s*([+-]?\d+)\s*\]$/i.exec(line);
    if (offsetMatch) {
      const parsed = Number(offsetMatch[1]);
      if (Number.isFinite(parsed)) offsetMs = parsed;
      continue;
    }
    if (metaTagRe.test(line) && !timeTagRe.test(line)) {
      timeTagRe.lastIndex = 0;
      continue;
    }
    timeTagRe.lastIndex = 0;
    const timestamps: number[] = [];
    for (const match of line.matchAll(timeTagRe)) {
      const minutes = Number(match[1]);
      const seconds = Number(match[2]);
      const fracRaw = match[3] ?? "0";
      const ms =
        fracRaw.length === 1
          ? Number(fracRaw) * 100
          : fracRaw.length === 2
            ? Number(fracRaw) * 10
            : Number(fracRaw.slice(0, 3));
      const ts = Math.max(0, Math.round(minutes * 60_000 + seconds * 1000 + ms - offsetMs));
      timestamps.push(ts);
    }
    if (timestamps.length === 0) continue;
    const lyricText = line.replace(timeTagRe, "").trim();
    for (const startMs of timestamps) {
      timedLines.push({ startMs, text: lyricText });
    }
  }

  timedLines.sort((a, b) => a.startMs - b.startMs);
  const maxEndMs =
    totalDurationSec && Number.isFinite(totalDurationSec) && totalDurationSec > 0
      ? Math.round(totalDurationSec * 1000)
      : undefined;

  const captions: CaptionEntry[] = [];
  for (let i = 0; i < timedLines.length; i++) {
    const current = timedLines[i]!;
    if (!current.text) continue;
    const nextStart = timedLines[i + 1]?.startMs;
    const fallbackEnd =
      nextStart !== undefined && nextStart > current.startMs
        ? nextStart
        : maxEndMs !== undefined && maxEndMs > current.startMs
          ? Math.min(maxEndMs, current.startMs + 4000)
          : current.startMs + 3500;
    const uncappedEnd = Math.max(current.startMs + 100, fallbackEnd);
    const maxCap =
      options?.maxLineDurationMs !== undefined &&
      Number.isFinite(options.maxLineDurationMs) &&
      options.maxLineDurationMs > 0
        ? Math.max(current.startMs + 100, current.startMs + Math.round(options.maxLineDurationMs))
        : undefined;
    const endMs = maxCap !== undefined ? Math.min(uncappedEnd, maxCap) : uncappedEnd;
    captions.push({
      text: captions.length > 0 ? ` ${current.text}` : current.text,
      startMs: current.startMs,
      endMs,
      timestampMs: Math.round((current.startMs + endMs) / 2),
      confidence: 1,
    });
  }
  return captions;
}

export function importLyricCaptionsAsset(
  workspace: IVideoWorkspace,
  projectId: string,
  sourcePath: string,
  options?: {
    format?: "auto" | "lrc" | "srt" | "vtt";
    assetId?: string;
    durationSec?: number;
    maxLineDurationMs?: number;
    applyToStoryboard?: boolean;
    snapToBeats?: boolean;
    beatFrames?: number[];
    leadFrames?: number;
  },
): {
  project: ProjectState;
  asset: AssetRecord;
  captionCount: number;
  format: "lrc" | "srt" | "vtt";
  cuesApplied: number;
  snappedCues: number;
} {
  const resolvedPath = path.resolve(sourcePath);
  if (!fs.statSync(resolvedPath, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`Lyric/subtitle file not found: '${resolvedPath}'`);
  }
  const rawText = fs.readFileSync(resolvedPath, "utf8").replace(/^\uFEFF/, "");
  const ext = path.extname(resolvedPath).toLowerCase();
  const requested = options?.format ?? "auto";
  const detectedFormat: "lrc" | "srt" | "vtt" =
    requested !== "auto"
      ? requested
      : ext === ".lrc"
        ? "lrc"
        : ext === ".vtt"
          ? "vtt"
          : ext === ".srt"
            ? "srt"
            : rawText.includes("-->")
              ? /^WEBVTT\b/m.test(rawText)
                ? "vtt"
                : "srt"
              : "lrc";

  const captions =
    detectedFormat === "lrc"
      ? parseLrcToCaptions(rawText, options?.durationSec, {
          maxLineDurationMs: options?.maxLineDurationMs,
        })
      : detectedFormat === "srt"
        ? parseSrtToCaptions(rawText)
        : parseWebVttToCaptions(rawText);

  if (captions.length === 0) {
    throw new Error(
      `No valid lyric/subtitle cues found in '${resolvedPath}' (format='${detectedFormat}').`,
    );
  }
  const buffer = Buffer.from(
    `${JSON.stringify({ format: detectedFormat, sourceFilename: path.basename(resolvedPath), captions }, null, 2)}\n`,
    "utf8",
  );
  const id = options?.assetId?.trim() || `lyrics-${sha256String(buffer).slice(0, 10)}`;
  const saved = workspace.writeAssetBuffer(projectId, buffer, {
    id,
    kind: "captions",
    filename: `lyrics-${sanitizeAssetFileStem(id)}.json`,
  });

  let project = saved.project;
  let cuesApplied = 0;
  let snappedCues = 0;
  if (options?.applyToStoryboard === true) {
    const storyboard = StoryboardSchema.parse(project.storyboard);
    const fps = storyboard.fps;
    const beatGrid =
      (options.beatFrames?.length ? options.beatFrames : storyboard.beatFrames) ?? [];
    const snapTolerance = Math.max(2, Math.round(fps * 0.16));
    const leadFrames = Number.isFinite(options.leadFrames) ? Math.round(options.leadFrames!) : 0;
    const snapFrameToBeat = (frameVal: number): { frame: number; snapped: boolean } => {
      if (options.snapToBeats !== true || beatGrid.length === 0) {
        return { frame: frameVal, snapped: false };
      }
      let best = frameVal;
      let bestDelta = snapTolerance + 1;
      for (const b of beatGrid) {
        const d = Math.abs(b - frameVal);
        if (d < bestDelta) {
          bestDelta = d;
          best = b;
        }
      }
      return bestDelta <= snapTolerance
        ? { frame: best, snapped: true }
        : { frame: frameVal, snapped: false };
    };
    let cursorFrame = 0;
    const nextShots = storyboard.shots.map((shot, idx) => {
      const overlap = idx === 0 ? 0 : effectiveTransitionOverlap(storyboard.shots[idx - 1]!, shot);
      const shotStartFrame = Math.max(0, cursorFrame - overlap);
      const shotEndFrame = shotStartFrame + shot.durationInFrames;
      cursorFrame = shotEndFrame;
      if (shot.subtitlePolicy === "hidden") return shot;
      const cues: SubtitleCue[] = [];
      for (const cap of captions) {
        const rawStart = Math.round((cap.startMs * fps) / 1000);
        const snapped = snapFrameToBeat(rawStart);
        const capStart = Math.max(0, snapped.frame + leadFrames);
        const capEnd = Math.round((cap.endMs * fps) / 1000);
        if (capEnd <= shotStartFrame || capStart >= shotEndFrame) continue;
        const localStart = Math.max(0, capStart - shotStartFrame);
        const localEnd = Math.min(shot.durationInFrames, capEnd - shotStartFrame);
        if (localEnd <= localStart) continue;
        const text = cap.text.trim();
        if (!text) continue;
        if (snapped.snapped) snappedCues += 1;
        cues.push({ startFrame: localStart, endFrame: localEnd, text });
        if (cues.length === 40) break;
      }
      if (cues.length > 0) {
        cuesApplied += cues.length;
        return { ...shot, subtitleCues: cues };
      }
      return shot;
    });
    project = workspace.updateStoryboard(projectId, { ...storyboard, shots: nextShots });
  }

  return {
    project,
    asset: saved.asset,
    captionCount: captions.length,
    format: detectedFormat,
    cuesApplied,
    snappedCues,
  };
}

export function isCaptionEntry(value: unknown): value is CaptionEntry {
  if (!value || typeof value !== "object") return false;
  const { text, startMs, endMs, timestampMs, confidence, tone, color } =
    value as Partial<CaptionEntry>;
  return (
    typeof text === "string" &&
    text.trim().length > 0 &&
    typeof startMs === "number" &&
    Number.isFinite(startMs) &&
    startMs >= 0 &&
    typeof endMs === "number" &&
    Number.isFinite(endMs) &&
    endMs > startMs &&
    typeof timestampMs === "number" &&
    Number.isFinite(timestampMs) &&
    typeof confidence === "number" &&
    Number.isFinite(confidence) &&
    (tone === undefined || typeof tone === "string") &&
    (color === undefined || typeof color === "string")
  );
}
