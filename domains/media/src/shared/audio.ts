import { execFile, execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

import {
  isToolDisabled,
  ResourceDisabledError,
} from "../../../../platform/config/runtimeContext.js";
import {
  type AudioAnalysis,
  AudioAnalysisSchema,
  type AudioSilenceRange,
  allDomainTools,
  effectiveTransitionOverlap,
  mapMarkupToCaptions,
  type PluginRegistryConfig,
  type ProjectState,
  StoryboardSchema,
  type SubtitleCue,
  type SubtitleSpan,
} from "./contracts/index.js";
import { parseSubtitleMarkup, stripSubtitleMarkup } from "./contracts/subtitleMarkup.js";
import { sha256String, shortId } from "./hash.js";
import type { IVideoWorkspace } from "./interfaces.js";
import { resolveContainedPath } from "./paths.js";
import { getActiveToolConfig, resolveRuntimeToolCommand } from "./pluginRegistry.js";
import { RevisionConflictError } from "./workspace.js";

export type TtsResponseFormat = "wav" | "mp3" | "opus" | "flac";

export interface TtsSynthesizeOptions {
  voice?: string;
  rate?: string;
  pitch?: string;
  speed?: number;
  instructions?: string;
  style?: string;
  responseFormat?: TtsResponseFormat;
  referenceAudioPath?: string;
}

export interface CaptionEntry {
  text: string;
  startMs: number;
  endMs: number;
  timestampMs: number;
  confidence: number;
  tone?: string;
  color?: string;
}

interface SynthesizedAudio {
  wavBuffer: Buffer;
  durationSec: number;
  captions?: CaptionEntry[];
}

export interface TtsProvider {
  readonly name: string;
  synthesize(text: string, options?: TtsSynthesizeOptions): Promise<SynthesizedAudio>;
}

const TTS_RATE_PATTERN = /^[+-]\d{1,3}%$/;
const TTS_PITCH_PATTERN = /^[+-]\d{1,3}(?:Hz|st)$/i;

export function validateTtsRate(rate: string): string {
  const value = rate.trim();
  if (!TTS_RATE_PATTERN.test(value)) {
    throw new RangeError(
      `Invalid TTS rate '${rate}': expected a signed percentage such as '+15%' or '-10%'`,
    );
  }
  return value;
}

export function validateTtsPitch(pitch: string): string {
  const value = pitch.trim();
  if (!TTS_PITCH_PATTERN.test(value)) {
    throw new RangeError(
      `Invalid TTS pitch '${pitch}': expected a signed offset in Hz or st such as '+5Hz' or '-2st'`,
    );
  }
  return value;
}

interface WavOptions {
  durationSec: number;
  frequencyHz?: number;
  sampleRate?: number;
  amplitude?: number;
}

interface OpenAiTtsOptions {
  apiBaseUrl?: string;
  apiKey?: string;
  model?: string;
  responseFormat?: TtsResponseFormat;
  supportsInstructions?: boolean;
}

interface SyncedShot {
  shotId: string;
  audioAssetId?: string;
  captionAssetId?: string;
  subtitleCueCount?: number;
  durationSec: number;
  durationInFrames: number;
}

export function probeAudioDurationSec(audioPath: string): number {
  let result: string;
  try {
    result = execFileSync(
      resolveRuntimeToolCommand("ffprobe", "ffprobe"),
      [
        "-v",
        "quiet",
        "-show_entries",
        "format=duration",
        "-of",
        "default=noprint_wrappers=1:nokey=1",
        path.resolve(audioPath),
      ],
      { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 },
    );
  } catch (error) {
    throw new Error(`ffprobe could not read the duration of '${audioPath}'`, { cause: error });
  }
  const durationSec = Number(result.trim());
  if (!Number.isFinite(durationSec) || durationSec <= 0) {
    throw new Error(`ffprobe returned an invalid audio duration for '${audioPath}'`);
  }
  return durationSec;
}

function encodePcmWav(
  durationSec: number,
  sampleRate: number,
  amplitude: number,
  sample: (time: number) => number,
): Buffer {
  if (!Number.isFinite(durationSec) || durationSec <= 0) {
    throw new RangeError("WAV durationSec must be finite and positive");
  }
  if (!Number.isInteger(sampleRate) || sampleRate <= 0 || sampleRate > 0x7fff_ffff) {
    throw new RangeError(
      "WAV sampleRate must be a positive integer representable in the PCM header",
    );
  }
  if (!Number.isFinite(amplitude) || amplitude <= 0 || amplitude > 1) {
    throw new RangeError("WAV amplitude must be greater than 0 and at most 1");
  }

  const frames = Math.max(3, Math.round(durationSec * sampleRate));
  const dataBytes = frames * 2;
  if (dataBytes > 0xffff_ffff - 36) {
    throw new RangeError("WAV audio exceeds the RIFF size limit");
  }
  const wav = Buffer.alloc(44 + dataBytes);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(36 + dataBytes, 4);
  wav.write("WAVE", 8);
  wav.write("fmt ", 12);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20); // PCM
  wav.writeUInt16LE(1, 22); // Mono
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * 2, 28);
  wav.writeUInt16LE(2, 32); // Bytes per frame
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(dataBytes, 40);

  const fadeFrames = Math.max(1, Math.min(Math.round(sampleRate * 0.035), Math.floor(frames / 4)));
  const peak = Math.max(1, amplitude * 32767);
  let hasSignal = false;
  for (let frame = 1; frame < frames - 1; frame++) {
    const fade = Math.min(1, frame / fadeFrames, (frames - 1 - frame) / fadeFrames);
    const envelope = fade * fade * (3 - 2 * fade);
    const value = Math.round(sample((frame - 1) / sampleRate) * envelope * peak);
    wav.writeInt16LE(value, 44 + frame * 2);
    hasSignal ||= value !== 0;
  }
  if (!hasSignal) {
    wav.writeInt16LE(1, 44 + Math.floor(frames / 2) * 2);
  }
  return wav;
}

export function generateDeterministicWav(options: WavOptions): Buffer {
  const { durationSec, frequencyHz = 220, sampleRate = 24_000, amplitude = 0.2 } = options;
  if (!Number.isFinite(frequencyHz) || frequencyHz <= 0 || frequencyHz > sampleRate / 2) {
    throw new RangeError("WAV frequencyHz must be positive and at most half the sample rate");
  }
  const radiansPerSecond = 2 * Math.PI * frequencyHz;
  return encodePcmWav(durationSec, sampleRate, amplitude, (time) =>
    Math.cos(radiansPerSecond * time),
  );
}

export class DeterministicTtsProvider implements TtsProvider {
  readonly name = "deterministic";

  async synthesize(
    text: string,
    options?: TtsSynthesizeOptions,
  ): Promise<{ wavBuffer: Buffer; durationSec: number }> {
    if (options?.rate !== undefined) validateTtsRate(options.rate);
    if (options?.pitch !== undefined) validateTtsPitch(options.pitch);
    const words = text.trim().match(/\S+/gu)?.length ?? 0;
    const characters = [...text.replace(/\s/gu, "")].length;
    const duration = Math.min(12, Math.max(1.6, words / 2.7, characters / 13));
    const seed = Number.parseInt(sha256String(`${options?.voice ?? ""}\0${text}`).slice(0, 4), 16);
    const base = 155 + (seed % 65);
    const sampleRate = 24_000;
    const wavBuffer = encodePcmWav(duration, sampleRate, 0.16, (time) => {
      const phase = 2 * Math.PI * base * time;
      const rhythm = 0.72 + 0.28 * Math.cos(2 * Math.PI * 3.4 * time);
      return (
        rhythm * (0.68 * Math.cos(phase) + 0.22 * Math.cos(phase * 1.5) + 0.1 * Math.cos(phase * 2))
      );
    });
    return { wavBuffer, durationSec: (wavBuffer.length - 44) / (2 * sampleRate) };
  }
}

function wavDurationSec(wav: Buffer): number {
  if (
    wav.length >= 12 &&
    wav.toString("ascii", 0, 4) === "RIFF" &&
    wav.toString("ascii", 8, 12) === "WAVE"
  ) {
    let byteRate = 0;
    let dataBytes = 0;
    for (let offset = 12; offset + 8 <= wav.length; ) {
      const chunk = wav.toString("ascii", offset, offset + 4);
      const bytes = wav.readUInt32LE(offset + 4);
      const start = offset + 8;
      if (chunk === "data" && bytes === 0xffff_ffff) {
        // Streaming WAV responses may use an unknown data size until the body ends.
        dataBytes += wav.length - start;
        break;
      }
      if (start + bytes > wav.length) {
        break;
      }
      if (chunk === "fmt " && bytes >= 16) {
        byteRate = wav.readUInt32LE(start + 8);
      } else if (chunk === "data") {
        dataBytes += bytes;
      }
      offset = start + bytes + (bytes % 2);
    }
    if (byteRate > 0 && dataBytes > 0) {
      return dataBytes / byteRate;
    }
  }
  throw new Error("The TTS endpoint returned an invalid or empty WAV file");
}

function isRiffWavBuffer(buffer: Buffer): boolean {
  return (
    buffer.length >= 12 &&
    buffer.toString("ascii", 0, 4) === "RIFF" &&
    buffer.toString("ascii", 8, 12) === "WAVE"
  );
}

function normalizeAudioExtHint(hint?: string): string {
  if (!hint) return "";
  const normalized = hint.toLowerCase().split(";")[0]!.trim();
  const mimeMap: Record<string, string> = {
    "audio/mpeg": "mp3",
    "audio/mp3": "mp3",
    "audio/ogg": "ogg",
    "audio/opus": "opus",
    "audio/flac": "flac",
    "audio/x-flac": "flac",
    "audio/wav": "wav",
    "audio/x-wav": "wav",
    "audio/wave": "wav",
  };
  if (mimeMap[normalized]) return mimeMap[normalized]!;
  const ext = normalized.replace(/^\./, "");
  if (/^[a-z0-9]{2,5}$/.test(ext)) return ext;
  return "";
}

function sniffAudioExtension(buffer: Buffer): string {
  if (isRiffWavBuffer(buffer)) return "wav";
  if (buffer.length >= 4 && buffer.toString("ascii", 0, 4) === "OggS") return "opus";
  if (buffer.length >= 4 && buffer.toString("ascii", 0, 4) === "fLaC") return "flac";
  if (buffer.length >= 3 && buffer.toString("ascii", 0, 3) === "ID3") return "mp3";
  if (buffer.length >= 2 && buffer[0] === 0xff && (buffer[1]! & 0xe0) === 0xe0) return "mp3";
  return "bin";
}

/**
 * Transcodes any decoded TTS response (MP3 / Opus / FLAC / WAV) into a clean
 * 24kHz mono 16-bit PCM WAV buffer so downstream duration probing and Remotion
 * playback behave identically across gateway formats.
 */
export function transcodeAudioBufferToWav(inputBuffer: Buffer, inputExtHint?: string): Buffer {
  if (!Buffer.isBuffer(inputBuffer) || inputBuffer.length === 0) {
    throw new Error("Cannot transcode an empty audio buffer to WAV");
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "videocreator-audio-transcode-"));
  try {
    const sniffed = sniffAudioExtension(inputBuffer);
    const hint = normalizeAudioExtHint(inputExtHint);
    const ext = sniffed !== "bin" ? sniffed : hint || "bin";
    const inputPath = path.join(tmpDir, `input.${ext}`);
    const outputPath = path.join(tmpDir, "output.wav");
    fs.writeFileSync(inputPath, inputBuffer);
    try {
      execFileSync(
        resolveRuntimeToolCommand("ffmpeg", "ffmpeg"),
        [
          "-y",
          "-hide_banner",
          "-loglevel",
          "error",
          "-i",
          inputPath,
          "-vn",
          "-ac",
          "1",
          "-ar",
          "24000",
          "-c:a",
          "pcm_s16le",
          outputPath,
        ],
        { windowsHide: true, stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 },
      );
    } catch (error) {
      const stderr = String((error as { stderr?: Buffer | string }).stderr ?? "");
      throw new Error(
        `FFmpeg failed to transcode TTS audio to WAV${stderr.trim() ? `: ${stderr.trim()}` : ""}`,
        { cause: error },
      );
    }
    const wavBuffer = fs.readFileSync(outputPath);
    wavDurationSec(wavBuffer);
    return wavBuffer;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
export class OpenAiCompatibleTtsProvider implements TtsProvider {
  readonly name = "openai-compatible";
  private readonly apiBaseUrl: string;
  private readonly apiKey?: string;
  private readonly model: string;
  private readonly responseFormat?: TtsResponseFormat;
  private readonly supportsInstructions?: boolean;

  constructor(options: OpenAiTtsOptions = {}) {
    this.apiBaseUrl =
      options.apiBaseUrl ??
      process.env.VIDEOCREATOR_TTS_BASE_URL ??
      process.env.AGENTFORGE_TTS_BASE_URL ??
      process.env.OPENAI_BASE_URL ??
      process.env.OPENAI_API_BASE_URL ??
      "https://api.openai.com/v1";
    this.apiKey =
      options.apiKey ??
      process.env.VIDEOCREATOR_TTS_API_KEY ??
      process.env.AGENTFORGE_TTS_API_KEY ??
      process.env.OPENAI_API_KEY;
    this.model =
      options.model ??
      process.env.VIDEOCREATOR_TTS_MODEL ??
      process.env.AGENTFORGE_TTS_MODEL ??
      process.env.OPENAI_TTS_MODEL ??
      "tts-1";
    this.responseFormat = options.responseFormat;
    this.supportsInstructions = options.supportsInstructions;
  }

  async synthesize(
    text: string,
    options?: TtsSynthesizeOptions,
  ): Promise<{ wavBuffer: Buffer; durationSec: number }> {
    if (options?.rate !== undefined) validateTtsRate(options.rate);
    if (options?.pitch !== undefined) validateTtsPitch(options.pitch);
    if (options?.speed !== undefined && (!Number.isFinite(options.speed) || options.speed <= 0)) {
      throw new RangeError("TTS speed must be a finite positive number");
    }
    if (!this.apiKey?.trim() || !this.apiBaseUrl.trim() || !this.model.trim()) {
      throw new Error(
        "OpenAI-compatible TTS is unconfigured. Set apiKey or VIDEOCREATOR_TTS_API_KEY / OPENAI_API_KEY and provide a valid API base URL and model.",
      );
    }
    const requestedFormat: TtsResponseFormat =
      options?.responseFormat ?? this.responseFormat ?? "wav";
    const payload: Record<string, unknown> = {
      model: this.model,
      input: text,
      voice:
        options?.voice ??
        process.env.VIDEOCREATOR_TTS_VOICE ??
        process.env.AGENTFORGE_TTS_VOICE ??
        "alloy",
      response_format: requestedFormat,
    };
    if (options?.speed !== undefined) payload.speed = options.speed;
    if (options?.instructions?.trim() && this.supportsInstructions !== false) {
      payload.instructions = options.instructions.trim();
    }
    const response = await fetch(`${this.apiBaseUrl.replace(/\/+$/, "")}/audio/speech`, {
      method: "POST",
      headers: { Authorization: `Bearer ${this.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok) {
      throw new Error(`OpenAI-compatible TTS request failed (HTTP ${response.status})`);
    }
    const rawBuffer = Buffer.from(await response.arrayBuffer());
    let wavBuffer: Buffer;
    if (isRiffWavBuffer(rawBuffer)) {
      try {
        wavDurationSec(rawBuffer);
        wavBuffer = rawBuffer;
      } catch {
        wavBuffer = transcodeAudioBufferToWav(rawBuffer, requestedFormat);
      }
    } else {
      const contentType = response.headers.get("content-type") ?? undefined;
      wavBuffer = transcodeAudioBufferToWav(rawBuffer, contentType ?? requestedFormat);
    }
    return { wavBuffer, durationSec: wavDurationSec(wavBuffer) };
  }
}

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

export class EdgeTtsProvider implements TtsProvider {
  readonly name = "edge-tts";
  private readonly command: string;
  private readonly defaultVoice: string;
  private readonly defaultRate?: string;
  private readonly defaultPitch?: string;

  constructor(options?: {
    command?: string;
    defaultVoice?: string;
    defaultRate?: string;
    defaultPitch?: string;
  }) {
    if (isToolDisabled("edge-tts")) {
      throw new ResourceDisabledError("audioTools", "edge-tts");
    }
    const slot = getActiveToolConfig("edge-tts");
    this.command = options?.command ?? resolveRuntimeToolCommand("edge-tts", "edge-tts");
    this.defaultVoice = options?.defaultVoice ?? slot?.defaultVoice ?? "zh-CN-XiaoxiaoNeural";
    this.defaultRate =
      options?.defaultRate !== undefined ? validateTtsRate(options.defaultRate) : undefined;
    this.defaultPitch =
      options?.defaultPitch !== undefined ? validateTtsPitch(options.defaultPitch) : undefined;
  }

  async synthesize(text: string, options?: TtsSynthesizeOptions): Promise<SynthesizedAudio> {
    const voice = options?.voice ?? this.defaultVoice;
    const rate = options?.rate !== undefined ? validateTtsRate(options.rate) : this.defaultRate;
    const pitch =
      options?.pitch !== undefined ? validateTtsPitch(options.pitch) : this.defaultPitch;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "videocreator-edgetts-"));
    const mp3Path = path.join(tmpDir, `${shortId("tts")}.mp3`);
    const wavPath = path.join(tmpDir, `${shortId("tts")}.wav`);
    const vttPath = path.join(tmpDir, "captions.vtt");
    const args = ["--voice", voice];
    if (rate !== undefined) {
      args.push(`--rate=${rate}`);
    }
    if (pitch !== undefined) {
      args.push(`--pitch=${pitch}`);
    }
    args.push("--text", text, "--write-media", mp3Path);
    const runEdge = (argv: string[]) =>
      execFileAsync(this.command, argv, {
        windowsHide: true,
        timeout: 60_000,
        maxBuffer: 4 * 1024 * 1024,
      });
    try {
      try {
        await runEdge([...args, "--write-subtitles", vttPath]);
      } catch (error) {
        // Older CLIs may reject the subtitle option. Propagate unrelated synthesis errors.
        const stderr =
          String((error as { stderr?: string | Buffer }).stderr ?? "") || String(error);
        const unsupportedFlag =
          /(?:unrecognized|unknown|unsupported|no such|invalid) (?:option|argument|flag)/i;
        if (!unsupportedFlag.test(stderr)) throw error;
        await runEdge(args);
      }
      await execFileAsync(
        resolveRuntimeToolCommand("ffmpeg", "ffmpeg"),
        [
          "-y",
          "-hide_banner",
          "-loglevel",
          "error",
          "-i",
          mp3Path,
          "-ac",
          "1",
          "-ar",
          "24000",
          wavPath,
        ],
        { windowsHide: true, timeout: 30_000, maxBuffer: 4 * 1024 * 1024 },
      );
      const wavBuffer = fs.readFileSync(wavPath);
      const audio: SynthesizedAudio = { wavBuffer, durationSec: wavDurationSec(wavBuffer) };
      try {
        if (fs.existsSync(vttPath)) {
          const captions = parseWebVttToCaptions(fs.readFileSync(vttPath, "utf8"));
          if (captions.length) audio.captions = captions;
        }
      } catch {
        // A missing or unreadable subtitle track must not discard a valid WAV.
      }
      return audio;
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
}

export interface CliTtsOptions {
  name?: string;
  command: string;
  args?: string[];
  defaultVoice?: string;
  repoRoot?: string;
}

function isCaptionEntry(value: unknown): value is CaptionEntry {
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

/**
 * Generic pluggable TTS CLI provider. Expands `{{text}}`, `{{output}}`, `{{voice}}`,
 * `{{rate}}`, `{{pitch}}`, `{{speed}}`, `{{referenceAudio}}`, and `{{captionsOutput}}` in `args`.
 * Returns WAV audio and any valid phrase timings written to `{{captionsOutput}}`.
 */
export class CliTtsProvider implements TtsProvider {
  readonly name: string;
  private readonly command: string;
  private readonly args: string[];
  private readonly defaultVoice?: string;
  private readonly repoRoot?: string;

  constructor(options: CliTtsOptions) {
    if (!options.command?.trim()) {
      throw new RangeError("CliTtsProvider requires a non-empty command");
    }
    this.name = options.name ?? "cli-tts";
    this.command = options.command;
    this.args = options.args ? [...options.args] : [];
    this.defaultVoice = options.defaultVoice;
    this.repoRoot = options.repoRoot;
  }

  async synthesize(text: string, options?: TtsSynthesizeOptions): Promise<SynthesizedAudio> {
    const rate = options?.rate !== undefined ? validateTtsRate(options.rate) : undefined;
    const pitch = options?.pitch !== undefined ? validateTtsPitch(options.pitch) : undefined;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "videocreator-tts-cli-"));
    const outPath = path.join(tmpDir, `${shortId("tts")}.wav`);
    const captionsPath = path.join(tmpDir, "captions.json");
    try {
      const placeholders: Record<string, string> = {
        text,
        output: outPath,
        voice: options?.voice ?? this.defaultVoice ?? "",
        rate: rate ?? "",
        pitch: pitch ?? "",
        speed: options?.speed ? String(options.speed) : "1.0",
        referenceAudio: options?.referenceAudioPath ?? "",
        captionsOutput: captionsPath,
      };
      const expand = (arg: string): string =>
        arg.replace(/\{\{(\w+)\}\}/g, (match, key: string) =>
          Object.hasOwn(placeholders, key) ? placeholders[key]! : match,
        );
      const hasOutputPlaceholder = this.args.some((arg) => arg.includes("{{output}}"));
      const argv = this.args.map(expand);
      if (!hasOutputPlaceholder) {
        argv.push("--text", text, "--output", outPath);
      }
      let stdoutBuffer: Buffer | undefined;
      try {
        const raw = execFileSync(this.command, argv, {
          cwd: this.repoRoot,
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
          timeout: 60_000,
          maxBuffer: 64 * 1024 * 1024,
        });
        stdoutBuffer = Buffer.isBuffer(raw) ? raw : undefined;
      } catch (error) {
        const stderr = String((error as { stderr?: Buffer | string }).stderr ?? "");
        throw new Error(
          `TTS CLI '${this.name}' failed${stderr.trim() ? `: ${stderr.trim()}` : ""}`,
          { cause: error },
        );
      }
      let mediaBuffer: Buffer | undefined;
      if (fs.existsSync(outPath) && fs.statSync(outPath).size > 0) {
        mediaBuffer = fs.readFileSync(outPath);
      } else if (stdoutBuffer && stdoutBuffer.length > 0) {
        mediaBuffer = stdoutBuffer;
      }
      if (!mediaBuffer || mediaBuffer.length === 0) {
        throw new Error(
          `TTS CLI '${this.name}' did not produce an audio file at the requested output path`,
        );
      }
      let wavBuffer: Buffer;
      if (isRiffWavBuffer(mediaBuffer)) {
        try {
          wavDurationSec(mediaBuffer);
          wavBuffer = mediaBuffer;
        } catch {
          wavBuffer = transcodeAudioBufferToWav(mediaBuffer);
        }
      } else {
        wavBuffer = transcodeAudioBufferToWav(mediaBuffer);
      }
      const audio: SynthesizedAudio = { wavBuffer, durationSec: wavDurationSec(wavBuffer) };
      if (this.args.some((arg) => arg.includes("{{captionsOutput}}"))) {
        try {
          const payload = JSON.parse(
            fs.readFileSync(captionsPath, "utf8").replace(/^\uFEFF/, ""),
          ) as {
            captions?: unknown;
          } | null;
          if (Array.isArray(payload?.captions) && payload.captions.every(isCaptionEntry)) {
            audio.captions = payload.captions;
          }
        } catch {
          // Timings are optional. The caller can still derive captions from the audio duration.
        }
      }
      return audio;
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
}

export interface AvailableTtsVoice {
  id: string;
  locale: string;
  gender: string;
  styleHint: string;
}

export interface ConfiguredTtsTool {
  id: string;
  name: string;
  enabled: boolean;
  defaultVoice?: string;
  voices?: string[];
  supportsInstructions?: boolean;
}

const CURATED_EDGE_TTS_VOICES: ReadonlyArray<AvailableTtsVoice> = [
  {
    id: "zh-CN-XiaoxiaoNeural",
    locale: "zh-CN",
    gender: "Female",
    styleHint: "warm narration / emotional storytelling",
  },
  {
    id: "zh-CN-XiaoyiNeural",
    locale: "zh-CN",
    gender: "Female",
    styleHint: "lively / youthful promo",
  },
  {
    id: "zh-CN-YunjianNeural",
    locale: "zh-CN",
    gender: "Male",
    styleHint: "passionate / sports & action narration",
  },
  {
    id: "zh-CN-YunxiNeural",
    locale: "zh-CN",
    gender: "Male",
    styleHint: "sunny / young conversational narration",
  },
  {
    id: "zh-CN-YunyangNeural",
    locale: "zh-CN",
    gender: "Male",
    styleHint: "professional / news anchor",
  },
  {
    id: "en-US-AndrewNeural",
    locale: "en-US",
    gender: "Male",
    styleHint: "warm / confident narrator",
  },
  {
    id: "en-US-AriaNeural",
    locale: "en-US",
    gender: "Female",
    styleHint: "expressive / positive presenter",
  },
  {
    id: "en-US-GuyNeural",
    locale: "en-US",
    gender: "Male",
    styleHint: "passionate / news & documentary",
  },
  {
    id: "en-US-JennyNeural",
    locale: "en-US",
    gender: "Female",
    styleHint: "friendly / assistant & explainer",
  },
];

const CURATED_OPENAI_COMPATIBLE_VOICES: readonly string[] = [
  "alloy",
  "ash",
  "ballad",
  "coral",
  "echo",
  "fable",
  "nova",
  "onyx",
  "sage",
  "shimmer",
  "verse",
];

const CURATED_KOKORO_LOCAL_VOICES: ReadonlyArray<AvailableTtsVoice> = [
  { id: "zh-female-warm", locale: "zh-CN", gender: "Female", styleHint: "warm narration" },
  { id: "zh-female-clear", locale: "zh-CN", gender: "Female", styleHint: "clear delivery" },
  { id: "zh-female-gentle", locale: "zh-CN", gender: "Female", styleHint: "gentle narration" },
  { id: "zh-male-steady", locale: "zh-CN", gender: "Male", styleHint: "steady narration" },
  { id: "zh-male-deep", locale: "zh-CN", gender: "Male", styleHint: "deep narration" },
  { id: "en-female-heart", locale: "en-US", gender: "Female", styleHint: "warm narration" },
  { id: "en-male-adam", locale: "en-US", gender: "Male", styleHint: "conversational delivery" },
];

export function listAvailableTtsVoices(registry?: PluginRegistryConfig): {
  edgeTts: AvailableTtsVoice[];
  openaiCompatible: string[];
  kokoroLocal: AvailableTtsVoice[];
  configuredTools: ConfiguredTtsTool[];
} {
  const configuredTools: ConfiguredTtsTool[] = (registry ? allDomainTools(registry) : [])
    .filter((tool) => tool.category === "tts")
    .map((tool) => ({
      id: tool.id,
      name: tool.name,
      enabled: tool.enabled,
      ...(tool.defaultVoice !== undefined ? { defaultVoice: tool.defaultVoice } : {}),
      ...(tool.voices !== undefined ? { voices: [...tool.voices] } : {}),
      ...(tool.supportsInstructions !== undefined
        ? { supportsInstructions: tool.supportsInstructions }
        : {}),
    }));
  return {
    edgeTts: CURATED_EDGE_TTS_VOICES.map((voice) => ({ ...voice })),
    openaiCompatible: [...CURATED_OPENAI_COMPATIBLE_VOICES],
    kokoroLocal: CURATED_KOKORO_LOCAL_VOICES.map((voice) => ({ ...voice })),
    configuredTools,
  };
} // ---------------------------------------------------------------------------
// Deterministic audio track analysis (beats / drops / silence)
// ---------------------------------------------------------------------------

const ANALYSIS_SAMPLE_RATE = 16_000;

function sanitizeAssetFileStem(assetId: string): string {
  let cleaned = assetId
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/\.{2,}/g, "_")
    .replace(/^[._-]+|[._-]+$/g, "")
    .slice(0, 64);
  if (!cleaned || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(cleaned)) {
    cleaned = cleaned ? `audio-${cleaned}` : "audio";
  }
  return cleaned;
}

function decodeMonoPcm16k(audioPath: string): Int16Array {
  const raw = execFileSync(
    resolveRuntimeToolCommand("ffmpeg", "ffmpeg"),
    [
      "-hide_banner",
      "-nostdin",
      "-v",
      "error",
      "-i",
      audioPath,
      "-ac",
      "1",
      "-ar",
      String(ANALYSIS_SAMPLE_RATE),
      "-f",
      "s16le",
      "pipe:1",
    ],
    {
      encoding: "buffer",
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 120_000,
    },
  );
  const buffer = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
  const sampleCount = Math.floor(buffer.length / 2);
  const samples = new Int16Array(sampleCount);
  for (let i = 0; i < sampleCount; i++) {
    samples[i] = buffer.readInt16LE(i * 2);
  }
  return samples;
}

function computeFrameRms(samples: Int16Array, fps: number): number[] {
  const totalFrames = Math.max(1, Math.ceil((samples.length / ANALYSIS_SAMPLE_RATE) * fps));
  const rms: number[] = new Array(totalFrames);
  for (let frame = 0; frame < totalFrames; frame++) {
    const start = Math.min(samples.length, Math.floor((frame * ANALYSIS_SAMPLE_RATE) / fps));
    const end = Math.min(samples.length, Math.floor(((frame + 1) * ANALYSIS_SAMPLE_RATE) / fps));
    if (end <= start) {
      rms[frame] = 0;
      continue;
    }
    let sumSquares = 0;
    for (let i = start; i < end; i++) {
      const value = samples[i]!;
      sumSquares += value * value;
    }
    rms[frame] = Math.sqrt(sumSquares / (end - start)) / 32768;
  }
  return rms;
}

function rollingMean(values: number[], radius: number): number[] {
  const count = values.length;
  const prefix = new Float64Array(count + 1);
  for (let i = 0; i < count; i++) {
    prefix[i + 1] = prefix[i]! + values[i]!;
  }
  const means: number[] = new Array(count);
  for (let i = 0; i < count; i++) {
    const lo = Math.max(0, i - radius);
    const hi = Math.min(count - 1, i + radius);
    means[i] = (prefix[hi + 1]! - prefix[lo]!) / (hi - lo + 1);
  }
  return means;
}

function detectBeatFrames(rms: number[], fps: number, sensitivity: number): number[] {
  const count = rms.length;
  if (count === 0) return [];
  const flux: number[] = new Array(count);
  flux[0] = rms[0]!;
  for (let i = 1; i < count; i++) {
    flux[i] = Math.max(0, rms[i]! - rms[i - 1]!);
  }
  let peakFlux = 0;
  for (const value of flux) {
    if (value > peakFlux) peakFlux = value;
  }
  if (peakFlux <= 1e-6) return [];

  const radius = Math.max(4, Math.round(fps * 0.6));
  const localMean = rollingMean(flux, radius);
  const floor = Math.max(1e-5, peakFlux * 0.12);

  const candidates: Array<{ frame: number; score: number }> = [];
  for (let i = 0; i < count; i++) {
    const value = flux[i]!;
    if (value <= 0) continue;
    const prev = i > 0 ? flux[i - 1]! : 0;
    const next = i + 1 < count ? flux[i + 1]! : 0;
    // Local maximum: must not be below a neighbor and must strictly exceed at least one.
    if (value < prev || value < next) continue;
    if (value === prev && value === next) continue;
    const threshold = Math.max(floor, localMean[i]! * sensitivity);
    if (value < threshold) continue;
    candidates.push({ frame: i, score: value });
  }

  const minSpacing = Math.max(4, Math.round(fps * 0.25));
  candidates.sort((a, b) => b.score - a.score || a.frame - b.frame);
  const accepted: number[] = [];
  for (const candidate of candidates) {
    if (accepted.every((frame) => Math.abs(frame - candidate.frame) >= minSpacing)) {
      accepted.push(candidate.frame);
    }
  }
  return accepted.sort((a, b) => a - b);
}

function estimateBpmFromBeats(beatFrames: number[], fps: number): number {
  if (beatFrames.length < 2) return 0;
  const intervals: number[] = [];
  for (let i = 1; i < beatFrames.length; i++) {
    intervals.push((beatFrames[i]! - beatFrames[i - 1]!) / fps);
  }
  intervals.sort((a, b) => a - b);
  const middle = Math.floor(intervals.length / 2);
  const median =
    intervals.length % 2 === 0
      ? (intervals[middle - 1]! + intervals[middle]!) / 2
      : intervals[middle]!;
  if (!(median > 0)) return 0;
  let bpm = 60 / median;
  while (bpm > 0 && bpm < 60) bpm *= 2;
  while (bpm > 180) bpm /= 2;
  return Math.round(bpm * 100) / 100;
}

function detectDropFrames(rms: number[], fps: number): number[] {
  const count = rms.length;
  const windowFrames = Math.max(1, Math.round(fps * 0.5));
  if (count < windowFrames * 2) return [];
  const sorted = [...rms].sort((a, b) => a - b);
  const medianRms = sorted[Math.floor(sorted.length / 2)] ?? 0;
  const minPost = Math.max(medianRms, 1e-4);
  const candidates: Array<{ frame: number; score: number }> = [];
  for (let i = windowFrames; i + windowFrames <= count; i++) {
    let preSum = 0;
    for (let k = i - windowFrames; k < i; k++) preSum += rms[k]!;
    let postSum = 0;
    for (let k = i; k < i + windowFrames; k++) postSum += rms[k]!;
    const preEnergy = preSum / windowFrames;
    const postEnergy = postSum / windowFrames;
    if (postEnergy < minPost) continue;
    if (postEnergy < preEnergy * 2.2) continue;
    candidates.push({
      frame: i,
      score: preEnergy > 1e-6 ? postEnergy / preEnergy : postEnergy * 1000,
    });
  }
  const minSpacing = Math.max(1, Math.round(fps * 2));
  candidates.sort((a, b) => b.score - a.score || a.frame - b.frame);
  const accepted: number[] = [];
  for (const candidate of candidates) {
    if (accepted.every((frame) => Math.abs(frame - candidate.frame) >= minSpacing)) {
      accepted.push(candidate.frame);
    }
  }
  return accepted.sort((a, b) => a - b);
}

function parseSilenceRanges(stderr: string, fps: number, durationSec: number): AudioSilenceRange[] {
  const ranges: AudioSilenceRange[] = [];
  const maxFrame = Math.max(1, Math.ceil(durationSec * fps));
  const toFrame = (seconds: number): number =>
    Math.max(0, Math.min(maxFrame, Math.round(seconds * fps)));
  const numberPattern = "(-?[0-9]*\\.?[0-9]+(?:[eE][+-]?[0-9]+)?)";
  let pendingStart: number | undefined;

  const pushRange = (startSecRaw: number, endSecRaw: number): void => {
    const startSec = Math.max(0, Math.min(durationSec, startSecRaw));
    const endSec = Math.max(startSec, Math.min(durationSec, Math.max(0, endSecRaw)));
    if (endSec <= startSec) return;
    ranges.push({
      startSec,
      endSec,
      startFrame: toFrame(startSec),
      endFrame: toFrame(endSec),
    });
  };

  for (const line of stderr.split(/\r?\n/)) {
    const startMatch = new RegExp(`silence_start:\\s*${numberPattern}`).exec(line);
    if (startMatch) {
      const value = Number(startMatch[1]);
      if (Number.isFinite(value)) pendingStart = Math.max(0, value);
    }
    const endMatch = new RegExp(`silence_end:\\s*${numberPattern}`).exec(line);
    if (endMatch) {
      const endValue = Number(endMatch[1]);
      if (!Number.isFinite(endValue)) continue;
      let startValue: number;
      if (pendingStart !== undefined) {
        startValue = pendingStart;
      } else {
        const durationMatch = new RegExp(`silence_duration:\\s*${numberPattern}`).exec(line);
        const durationValue = durationMatch ? Number(durationMatch[1]) : 0;
        startValue = Math.max(0, endValue - (Number.isFinite(durationValue) ? durationValue : 0));
      }
      pendingStart = undefined;
      pushRange(startValue, endValue);
    }
  }
  if (pendingStart !== undefined) {
    pushRange(pendingStart, durationSec);
  }
  return ranges;
}

function detectSilenceRanges(
  audioPath: string,
  fps: number,
  durationSec: number,
): AudioSilenceRange[] {
  const result = spawnSync(
    resolveRuntimeToolCommand("ffmpeg", "ffmpeg"),
    [
      "-hide_banner",
      "-nostdin",
      "-i",
      audioPath,
      "-af",
      "silencedetect=n=-45dB:d=0.25",
      "-f",
      "null",
      "-",
    ],
    {
      encoding: "utf8",
      windowsHide: true,
      stdio: ["ignore", "ignore", "pipe"],
      timeout: 120_000,
      maxBuffer: 16 * 1024 * 1024,
    },
  );
  if (result.error) throw result.error;
  const stderr = typeof result.stderr === "string" ? result.stderr : "";
  if (result.status !== 0 && !stderr.includes("silence_")) {
    throw new Error(
      `FFmpeg silencedetect failed for '${audioPath}' (exit ${result.signal ?? result.status}): ${stderr.trim()}`,
    );
  }
  return parseSilenceRanges(stderr, fps, durationSec);
}

/**
 * Deterministically analyzes an audio asset for BPM, beat frames, energy drops and
 * silence ranges. `beatFrames` are derived purely from the decoded waveform (mono 16kHz
 * PCM) with no hardcoded codec/AAC priming offset, so snapping stays objective.
 */
export function analyzeAudioTrack(
  workspace: IVideoWorkspace,
  projectId: string,
  assetId: string,
  options?: { fps?: number; sensitivity?: number },
): AudioAnalysis {
  const audioPath = workspace.resolveAssetAbsolutePath(projectId, assetId);
  const durationSec = probeAudioDurationSec(audioPath);
  const fps = Math.round(options?.fps ?? workspace.loadProject(projectId).storyboard.fps);
  if (!Number.isFinite(fps) || fps < 15 || fps > 60) {
    throw new RangeError(`Audio analysis fps must be between 15 and 60, got ${fps}`);
  }
  const sensitivity = options?.sensitivity ?? 1.35;
  if (!Number.isFinite(sensitivity) || sensitivity <= 0) {
    throw new RangeError("Audio analysis sensitivity must be a positive finite number");
  }

  const samples = decodeMonoPcm16k(audioPath);
  const rms = computeFrameRms(samples, fps);
  const beatFrames = detectBeatFrames(rms, fps, sensitivity);
  const estimatedBpm = estimateBpmFromBeats(beatFrames, fps);
  const dropFrames = detectDropFrames(rms, fps);
  const silenceRanges = detectSilenceRanges(audioPath, fps, durationSec);

  const safeAssetId = sanitizeAssetFileStem(assetId);
  const analysisRelativePath = `audio-analysis/${safeAssetId}.json`;
  const analysis = AudioAnalysisSchema.parse({
    assetId,
    durationSec,
    fps,
    estimatedBpm,
    beatFrames,
    dropFrames,
    silenceRanges,
    analysisRelativePath,
  });
  const projectDir = workspace.getProjectPaths(projectId).projectDir;
  const analysisPath = resolveContainedPath(projectDir, analysisRelativePath);
  fs.mkdirSync(path.dirname(analysisPath), { recursive: true });
  fs.writeFileSync(analysisPath, `${JSON.stringify(analysis, null, 2)}\n`, "utf8");
  return analysis;
}
export async function syncAudioTimeline(
  workspace: IVideoWorkspace,
  projectId: string,
  options?: {
    ttsProvider?: TtsProvider;
    paddingSec?: number;
    generateMissingForNarration?: boolean;
    generateCaptions?: boolean;
    generateSubtitleCues?: boolean;
    maxCueChars?: number;
    overwriteSubtitleCues?: boolean;
    voice?: string;
    rate?: string;
    pitch?: string;
    speed?: number;
    instructions?: string;
    resolveTtsProvider?: (toolId: string) => TtsProvider;
    snapToBeats?: boolean;
    beatFrames?: number[];
  },
): Promise<{ project: ProjectState; syncedShots: SyncedShot[] }> {
  const initial = workspace.loadProject(projectId);
  const paddingSec = options?.paddingSec ?? 0.25;
  if (!Number.isFinite(paddingSec) || paddingSec < 0) {
    throw new RangeError("Audio paddingSec must be finite and nonnegative");
  }
  const globalRate = options?.rate !== undefined ? validateTtsRate(options.rate) : undefined;
  const globalPitch = options?.pitch !== undefined ? validateTtsPitch(options.pitch) : undefined;
  if (options?.speed !== undefined && (!Number.isFinite(options.speed) || options.speed <= 0)) {
    throw new RangeError("Audio speed must be a finite positive number");
  }
  const provider: TtsProvider = options?.ttsProvider ?? new DeterministicTtsProvider();
  const storyboard = StoryboardSchema.parse(initial.storyboard);
  const beatFrames = Array.isArray(options?.beatFrames)
    ? options.beatFrames
        .filter((frame) => Number.isFinite(frame) && frame >= 0)
        .map((frame) => Math.round(frame))
    : [];
  const syncedShots: SyncedShot[] = [];
  const generatedAssets: Array<{
    buffer: Buffer;
    options: Parameters<IVideoWorkspace["writeAssetBuffer"]>[2];
  }> = [];

  let timelineCursor = 0;
  for (let shotIndex = 0; shotIndex < storyboard.shots.length; shotIndex++) {
    const shot = storyboard.shots[shotIndex]!;
    const voiceConfig = shot.voiceConfig;
    const shotProvider =
      voiceConfig?.toolId && options?.resolveTtsProvider
        ? options.resolveTtsProvider(voiceConfig.toolId)
        : provider;

    const effectiveVoice = voiceConfig?.voice ?? options?.voice;
    const effectiveRate =
      voiceConfig?.rate !== undefined ? validateTtsRate(voiceConfig.rate) : globalRate;
    const effectivePitch =
      voiceConfig?.pitch !== undefined ? validateTtsPitch(voiceConfig.pitch) : globalPitch;
    const effectiveSpeed = voiceConfig?.speed ?? options?.speed;
    if (effectiveSpeed !== undefined && (!Number.isFinite(effectiveSpeed) || effectiveSpeed <= 0)) {
      throw new RangeError("Audio speed must be a finite positive number");
    }
    const effectiveInstructions = voiceConfig?.instructions ?? options?.instructions;
    const effectiveStyle = voiceConfig?.style;
    const referenceAudioPath = voiceConfig?.referenceAudioAssetId
      ? workspace.resolveAssetAbsolutePath(projectId, voiceConfig.referenceAudioAssetId)
      : undefined;

    const synthesizeOptions: TtsSynthesizeOptions | undefined =
      effectiveVoice !== undefined ||
      effectiveRate !== undefined ||
      effectivePitch !== undefined ||
      effectiveSpeed !== undefined ||
      effectiveInstructions !== undefined ||
      effectiveStyle !== undefined ||
      referenceAudioPath !== undefined
        ? {
            ...(effectiveVoice !== undefined ? { voice: effectiveVoice } : {}),
            ...(effectiveRate !== undefined ? { rate: effectiveRate } : {}),
            ...(effectivePitch !== undefined ? { pitch: effectivePitch } : {}),
            ...(effectiveSpeed !== undefined ? { speed: effectiveSpeed } : {}),
            ...(effectiveInstructions !== undefined ? { instructions: effectiveInstructions } : {}),
            ...(effectiveStyle !== undefined ? { style: effectiveStyle } : {}),
            ...(referenceAudioPath !== undefined ? { referenceAudioPath } : {}),
          }
        : undefined;

    const isSilentVisualShot = shot.subtitlePolicy === "hidden";
    const rawNarration = isSilentVisualShot
      ? undefined
      : shot.narrationText?.trim() || shot.subtitle?.trim();
    const narration = rawNarration ? stripSubtitleMarkup(rawNarration) : undefined;
    const markupSource = shot.subtitle?.includes("[") ? shot.subtitle : shot.narrationText;

    let durationSec = 0;
    let nativeCaptions: CaptionEntry[] | undefined;
    if (isSilentVisualShot) {
      // Intentional silent breathing beat: skip narration TTS, captions, and subtitle cues.
      durationSec = shot.durationInFrames / storyboard.fps;
    } else if (shot.audioAssetId) {
      durationSec = probeAudioDurationSec(
        workspace.resolveAssetAbsolutePath(projectId, shot.audioAssetId),
      );
    } else if (options?.generateMissingForNarration !== false && narration) {
      const audio = synthesizeOptions
        ? await shotProvider.synthesize(narration, synthesizeOptions)
        : await shotProvider.synthesize(narration);
      if (
        !Number.isFinite(audio.durationSec) ||
        audio.durationSec <= 0 ||
        audio.wavBuffer.length === 0
      ) {
        throw new Error(
          `TTS provider '${shotProvider.name}' returned invalid audio for shot '${shot.id}'`,
        );
      }
      const id = `${shot.id}-${sha256String(audio.wavBuffer).slice(0, 12)}`;
      durationSec = audio.durationSec;
      shot.audioAssetId = id;
      nativeCaptions = audio.captions;
      generatedAssets.push({
        buffer: audio.wavBuffer,
        options: { id, kind: "audio", filename: `narration-${id}.wav`, durationSec },
      });
    }

    let timedCaptions = nativeCaptions?.length ? nativeCaptions : undefined;
    if (
      !isSilentVisualShot &&
      options?.generateCaptions === true &&
      narration &&
      !shot.captionAssetId
    ) {
      timedCaptions ??= buildFallbackCaptions(narration, durationSec);
      let captions = timedCaptions;
      if (markupSource?.includes("[")) {
        captions = mapMarkupToCaptions(
          markupSource,
          captions,
          storyboard.subtitleStyle?.emphasisPalette,
        );
      }
      const buffer = Buffer.from(JSON.stringify({ captions }, null, 2));
      const id = `cap-${shot.id}-${sha256String(buffer).slice(0, 8)}`;
      generatedAssets.push({
        buffer,
        options: { id, kind: "captions", filename: `captions-${shot.id}.json` },
      });
      shot.captionAssetId = id;
    }

    // Timeline position (overlap aware) for beat snapping.
    const overlapWithPrev =
      shotIndex === 0 ? 0 : effectiveTransitionOverlap(storyboard.shots[shotIndex - 1]!, shot);
    const shotStartFrame = Math.max(0, timelineCursor - overlapWithPrev);

    const effectiveTimingMode = shot.timingMode ?? storyboard.timingMode ?? "narration";
    const hasAudio = !isSilentVisualShot && Boolean(shot.audioAssetId);
    const snapBeatActive =
      effectiveTimingMode === "music_beats" &&
      options?.snapToBeats === true &&
      beatFrames.length > 0;
    const effectiveHasAudioOrText = hasAudio || Boolean(narration);
    let summaryDurationSec = durationSec;

    if (effectiveTimingMode === "manual" || (!effectiveHasAudioOrText && !snapBeatActive)) {
      // Manual and silent visual shots keep their authored frame duration untouched.
      summaryDurationSec = shot.durationInFrames / storyboard.fps;
    } else if (snapBeatActive) {
      const desiredDuration = hasAudio
        ? Math.max(30, Math.ceil((durationSec + paddingSec) * storyboard.fps))
        : shot.durationInFrames;
      const targetEndFrame = shotStartFrame + desiredDuration;
      let bestFrame: number | undefined;
      let bestDelta = Number.POSITIVE_INFINITY;
      for (const beatFrame of beatFrames) {
        const candidateDuration = beatFrame - shotStartFrame;
        if (candidateDuration < 15 || candidateDuration > 3600) continue;
        const delta = Math.abs(beatFrame - targetEndFrame);
        if (
          delta < bestDelta ||
          (delta === bestDelta && bestFrame !== undefined && beatFrame < bestFrame)
        ) {
          bestDelta = delta;
          bestFrame = beatFrame;
        }
      }
      shot.durationInFrames =
        bestFrame !== undefined ? bestFrame - shotStartFrame : desiredDuration;
      if (!hasAudio) {
        summaryDurationSec = shot.durationInFrames / storyboard.fps;
      }
    } else {
      // Audio-driven narration shot: exact backward-compatible formula.
      shot.durationInFrames = Math.max(30, Math.ceil((durationSec + paddingSec) * storyboard.fps));
    }
    timelineCursor = shotStartFrame + shot.durationInFrames;

    let subtitleCueCount: number | undefined;
    if (
      !isSilentVisualShot &&
      options?.generateSubtitleCues === true &&
      narration &&
      (options.overwriteSubtitleCues === true || !shot.subtitleCues?.length)
    ) {
      timedCaptions ??= buildFallbackCaptions(narration, durationSec);
      shot.subtitleCues = buildVoiceAlignedSubtitleCues(
        markupSource ?? rawNarration ?? narration,
        timedCaptions,
        storyboard.fps,
        shot.durationInFrames,
        {
          emphasisPalette: storyboard.subtitleStyle?.emphasisPalette,
          emphasisGradients: storyboard.subtitleStyle?.emphasisGradients,
          maxCharsPerCue: options.maxCueChars,
        },
      );
      subtitleCueCount = shot.subtitleCues.length;
    }

    syncedShots.push({
      shotId: shot.id,
      audioAssetId: shot.audioAssetId,
      ...(options?.generateCaptions &&
        shot.captionAssetId && { captionAssetId: shot.captionAssetId }),
      ...(subtitleCueCount !== undefined && { subtitleCueCount }),
      durationSec: summaryDurationSec,
      durationInFrames: shot.durationInFrames,
    });
  }

  const updatedStoryboard = StoryboardSchema.parse(storyboard);
  let project = workspace.loadProject(projectId);
  if (project.revision !== initial.revision) {
    throw new RevisionConflictError(projectId, initial.revision, project.revision);
  }
  for (const { buffer, options: assetOptions } of generatedAssets) {
    project = workspace.writeAssetBuffer(projectId, buffer, assetOptions).project;
  }
  project = workspace.updateStoryboard(projectId, updatedStoryboard, project.revision);
  return { project, syncedShots };
}
