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
  type AssetRecord,
  type AudioAnalysis,
  AudioAnalysisSchema,
  type AudioFrameEnergyEnvelope,
  type AudioSilenceRange,
  allDomainTools,
  type BpmCandidate,
  computeShotTimeline,
  effectiveTransitionOverlap,
  type MusicSection,
  type MusicSectionRole,
  mapMarkupToCaptions,
  type PluginRegistryConfig,
  type ProjectState,
  StoryboardSchema,
  type SubtitleCue,
  type SubtitleSpan,
  type TransitionType,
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

export interface AutoSfxCuePlanItem {
  id: string;
  presetId: string;
  assetId: string;
  frame: number;
  volume: number;
  durationSec?: number;
  reason: "drop_riser" | "drop_impact" | "transition_whoosh";
  shotId?: string;
}

export interface AutoSfxPlanResult {
  cues: AutoSfxCuePlanItem[];
  importedAssetIds: string[];
  appliedToStoryboard: boolean;
  project?: ProjectState;
}

const FAST_WHOOSH = { presetId: "whoosh-fast", volume: 0.42, durationSec: 0.36 };
const DEEP_WHOOSH = { presetId: "whoosh-deep", volume: 0.45, durationSec: 0.65 };
const TRANSITION_SFX: Partial<Record<TransitionType, typeof FAST_WHOOSH>> = {
  whip_pan: FAST_WHOOSH,
  slide_left: FAST_WHOOSH,
  zoom: FAST_WHOOSH,
  curtain: DEEP_WHOOSH,
  iris: DEEP_WHOOSH,
  steam_cloud: { presetId: "swoosh-reverse", volume: 0.42, durationSec: 0.68 },
  wipe_ink: { presetId: "paper-749880", volume: 0.5, durationSec: 0.68 },
  flash_cut: { presetId: "camera-shutter", volume: 0.42, durationSec: 0.14 },
};

export function planAutoSfxCues(
  workspace: IVideoWorkspace,
  projectId: string,
  options?: {
    repoRoot?: string;
    replaceExisting?: boolean;
    volumeScale?: number;
    includeTransitions?: boolean;
    includeDrops?: boolean;
    applyToStoryboard?: boolean;
  },
): AutoSfxPlanResult {
  let project = workspace.loadProject(projectId);
  const sb = StoryboardSchema.parse(project.storyboard);
  const fps = sb.fps;
  const volumeScale = options?.volumeScale ?? 1.0;
  const includeTransitions = options?.includeTransitions !== false;
  const includeDrops = options?.includeDrops !== false;
  const timeline = computeShotTimeline(sb);
  const lastShot = timeline.at(-1);
  const totalFrames = lastShot ? lastShot.startFrame + lastShot.shot.durationInFrames : 0;
  const maxFrame = Math.max(0, totalFrames - 1);
  const candidates: AutoSfxCuePlanItem[] = [];
  const lastCueFrame = new Map<string, number>();
  const addCue = (cue: Omit<AutoSfxCuePlanItem, "id" | "assetId">): void => {
    const frame = Math.min(maxFrame, Math.max(0, cue.frame));
    const previousFrame = lastCueFrame.get(cue.presetId);
    if (previousFrame !== undefined && frame - previousFrame < 8) return;
    lastCueFrame.set(cue.presetId, frame);
    candidates.push({
      ...cue,
      id: `auto-sfx-${cue.presetId}-${frame}`,
      assetId: `sfx-${cue.presetId}`,
      frame,
      volume: cue.volume * volumeScale,
    });
  };

  if (includeDrops) {
    const dropShots = new Map(
      timeline
        .filter(({ shot }) => shot.beatIntent === "drop")
        .map(({ shot, startFrame }) => [startFrame, shot.id] as const),
    );
    const dropFrames = [
      ...(sb.musicSections ?? [])
        .filter((section) => section.role === "drop")
        .map((section) => section.startFrame),
      ...dropShots.keys(),
    ].sort((a, b) => a - b);
    const minDropGap = Math.round(fps * 0.8);
    const riserLead = Math.round(fps * 1.25);
    const minRiserFrame = Math.round(fps * 0.6);
    let lastDropFrame = -Infinity;
    for (const dropFrame of dropFrames) {
      if (dropFrame - lastDropFrame <= minDropGap) continue;
      lastDropFrame = dropFrame;
      const shotId = dropShots.get(dropFrame);
      const shotContext = shotId === undefined ? {} : { shotId };
      if (dropFrame >= minRiserFrame) {
        addCue({
          presetId: "riser-tension",
          frame: Math.max(0, dropFrame - riserLead),
          volume: 0.45,
          durationSec: 1.25,
          reason: "drop_riser",
          ...shotContext,
        });
      }
      addCue({
        presetId: "bass-drop",
        frame: dropFrame,
        volume: 0.62,
        durationSec: 1.1,
        reason: "drop_impact",
        ...shotContext,
      });
    }
  }

  if (includeTransitions) {
    const transitionLead = Math.round(fps * 0.08);
    for (const { shot, startFrame } of timeline.slice(1)) {
      const preset = TRANSITION_SFX[shot.transition];
      if (!preset) continue;
      addCue({
        ...preset,
        frame: Math.max(0, startFrame - transitionLead),
        reason: "transition_whoosh",
        shotId: shot.id,
      });
    }
  }

  candidates.sort((a, b) => a.frame - b.frame);
  if (options?.applyToStoryboard !== true) {
    return { cues: candidates, importedAssetIds: [], appliedToStoryboard: false };
  }

  const presetDir = path.resolve(
    options.repoRoot ?? process.cwd(),
    "domains/video/presets/audio/sfx",
  );
  const availableAssetIds = new Set(project.assets.map(({ id }) => id));
  const importedAssetIds: string[] = [];
  const usedPresets = new Map(candidates.map(({ presetId, assetId }) => [presetId, assetId]));
  for (const [presetId, assetId] of usedPresets) {
    if (availableAssetIds.has(assetId)) continue;
    const wavPath = path.join(presetDir, `${presetId}.wav`);
    if (!fs.statSync(wavPath, { throwIfNoEntry: false })?.isFile()) continue;
    const registered = workspace.registerAssetFromFile(projectId, wavPath, {
      id: assetId,
      kind: "audio",
      filename: `${assetId}.wav`,
    });
    project = registered.project;
    availableAssetIds.add(assetId);
    importedAssetIds.push(assetId);
  }

  const cues = candidates.filter(({ assetId }) => availableAssetIds.has(assetId));
  const plannedIds = new Set(cues.map(({ id }) => id));
  const existing =
    options.replaceExisting === true
      ? []
      : (sb.sfxCues ?? []).filter(({ id }) => id === undefined || !plannedIds.has(id));
  const sfxCues = cues.map(({ id, assetId, frame, volume, durationSec }) => ({
    id,
    assetId,
    frame,
    volume,
    durationSec,
  }));
  const updated = workspace.updateStoryboard(
    projectId,
    { ...sb, sfxCues: [...existing, ...sfxCues] },
    project.revision,
  );
  return { cues, importedAssetIds, appliedToStoryboard: true, project: updated };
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

function fftRadix2(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  let j = 0;
  for (let i = 1; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const tmpR = re[i]!;
      re[i] = re[j]!;
      re[j] = tmpR;
      const tmpI = im[i]!;
      im[i] = im[j]!;
      im[j] = tmpI;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1;
    const angle = (-2 * Math.PI) / len;
    const wCos = Math.cos(angle);
    const wSin = Math.sin(angle);
    for (let i = 0; i < n; i += len) {
      let curCos = 1;
      let curSin = 0;
      for (let k = 0; k < half; k++) {
        const evenIdx = i + k;
        const oddIdx = evenIdx + half;
        const tRe = curCos * re[oddIdx]! - curSin * im[oddIdx]!;
        const tIm = curCos * im[oddIdx]! + curSin * re[oddIdx]!;
        re[oddIdx] = re[evenIdx]! - tRe;
        im[oddIdx] = im[evenIdx]! - tIm;
        re[evenIdx] = re[evenIdx]! + tRe;
        im[evenIdx] = im[evenIdx]! + tIm;
        const nextCos = curCos * wCos - curSin * wSin;
        curSin = curCos * wSin + curSin * wCos;
        curCos = nextCos;
      }
    }
  }
}

export interface TempoEstimationResult {
  estimatedBpm: number;
  bpmConfidence: number;
  bpmCandidates: BpmCandidate[];
  beatPhaseSec: number;
  beatGridFrames: number[];
  beatFrames: number[];
  dropFrames: number[];
  analysisMethod: "multiband_spectral_flux_comb";
}

function sampleEnvelopeAt(envelope: Float64Array, pos: number): number {
  if (pos < 0 || pos >= envelope.length) return 0;
  const lo = Math.floor(pos);
  const hi = Math.min(envelope.length - 1, lo + 1);
  const frac = pos - lo;
  return envelope[lo]! * (1 - frac) + envelope[hi]! * frac;
}

/**
 * Pure TypeScript multi-band weighted spectral flux + autocorrelation/comb-filter
 * tempo estimator with phase-aligned regular beat grid fitting.
 */
export function estimateTempoFromSamples(
  samples: Int16Array,
  sampleRate: number,
  fps: number,
  sensitivity = 1.35,
): TempoEstimationResult {
  const durationSec = samples.length / Math.max(1, sampleRate);
  if (samples.length < 256 || durationSec <= 0) {
    return {
      estimatedBpm: 0,
      bpmConfidence: 0,
      bpmCandidates: [],
      beatPhaseSec: 0,
      beatGridFrames: [],
      beatFrames: [],
      dropFrames: [],
      analysisMethod: "multiband_spectral_flux_comb",
    };
  }

  const fftSize = 512;
  const hopSize = Math.max(128, Math.round(sampleRate / 100)); // ~100 Hz onset envelope
  const envRate = sampleRate / hopSize;
  const frameCount = Math.max(1, Math.floor((samples.length - fftSize) / hopSize) + 1);
  const hann = new Float64Array(fftSize);
  for (let i = 0; i < fftSize; i++) {
    hann[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (fftSize - 1));
  }

  const binHz = sampleRate / fftSize;
  const lowEnd = Math.min(fftSize / 2 - 1, Math.max(2, Math.round(180 / binHz)));
  const midEnd = Math.min(fftSize / 2 - 1, Math.max(lowEnd + 1, Math.round(2000 / binHz)));
  const highEnd = Math.min(fftSize / 2 - 1, Math.max(midEnd + 1, Math.round(6000 / binHz)));
  const lowStart = Math.max(1, Math.round(40 / binHz));

  const re = new Float64Array(fftSize);
  const im = new Float64Array(fftSize);
  const prevMag = new Float64Array(fftSize / 2);
  const rawFlux = new Float64Array(frameCount);
  const lowEnergy = new Float64Array(frameCount);
  let maxRawFlux = 0;

  for (let t = 0; t < frameCount; t++) {
    const start = t * hopSize;
    for (let i = 0; i < fftSize; i++) {
      const s = start + i < samples.length ? samples[start + i]! / 32768 : 0;
      re[i] = s * hann[i]!;
      im[i] = 0;
    }
    fftRadix2(re, im);

    let lowFlux = 0;
    let midFlux = 0;
    let highFlux = 0;
    let lowSum = 0;
    for (let b = lowStart; b <= highEnd; b++) {
      const mag = Math.hypot(re[b]!, im[b]!);
      const comp = Math.log1p(10 * mag);
      const diff = t === 0 ? 0 : Math.max(0, comp - prevMag[b]!);
      prevMag[b] = comp;
      if (b <= lowEnd) {
        lowFlux += diff;
        lowSum += mag * mag;
      } else if (b <= midEnd) {
        midFlux += diff;
      } else {
        highFlux += diff;
      }
    }
    const lowNorm = lowFlux / Math.max(1, lowEnd - lowStart + 1);
    const midNorm = midFlux / Math.max(1, midEnd - lowEnd);
    const highNorm = highFlux / Math.max(1, highEnd - midEnd);
    const weighted = 0.55 * lowNorm + 0.3 * midNorm + 0.15 * highNorm;
    rawFlux[t] = weighted;
    lowEnergy[t] = Math.sqrt(lowSum / Math.max(1, lowEnd - lowStart + 1));
    if (weighted > maxRawFlux) maxRawFlux = weighted;
  }

  const rms = computeFrameRms(samples, fps);
  let maxRms = 0;
  for (const r of rms) {
    if (r > maxRms) maxRms = r;
  }
  if (maxRawFlux <= 1e-5 || maxRms <= 1e-4) {
    return {
      estimatedBpm: 0,
      bpmConfidence: 0,
      bpmCandidates: [],
      beatPhaseSec: 0,
      beatGridFrames: [],
      beatFrames: [],
      dropFrames: [],
      analysisMethod: "multiband_spectral_flux_comb",
    };
  }

  // Adaptive local mean subtraction sharpens percussive transients against sustained pads.
  const fluxArr = Array.from(rawFlux);
  const fluxBaseline = rollingMean(fluxArr, Math.max(6, Math.round(envRate * 0.15)));
  const onset = new Float64Array(frameCount);
  let maxOnset = 0;
  for (let t = 0; t < frameCount; t++) {
    const val = Math.max(0, rawFlux[t]! - 0.65 * fluxBaseline[t]!);
    onset[t] = val;
    if (val > maxOnset) maxOnset = val;
  }
  if (maxOnset <= 1e-5) {
    return {
      estimatedBpm: 0,
      bpmConfidence: 0,
      bpmCandidates: [],
      beatPhaseSec: 0,
      beatGridFrames: [],
      beatFrames: [],
      dropFrames: [],
      analysisMethod: "multiband_spectral_flux_comb",
    };
  }
  for (let t = 0; t < frameCount; t++) onset[t] = onset[t]! / maxOnset;

  // Compute onset autocorrelation once across lags covering 60..200 BPM (+ harmonics up to 4s).
  const maxLag = Math.min(frameCount - 1, Math.round(envRate * 4.0));
  const minLag = Math.max(8, Math.round((60 / 205) * envRate));
  const acf = new Float64Array(maxLag + 1);
  let maxAcf = 0;
  for (let lag = minLag; lag <= maxLag; lag++) {
    let sum = 0;
    const count = frameCount - lag;
    for (let t = 0; t < count; t++) {
      sum += onset[t]! * onset[t + lag]!;
    }
    const norm = count > 0 ? sum / count : 0;
    acf[lag] = norm;
    if (norm > maxAcf) maxAcf = norm;
  }
  if (maxAcf > 0) {
    for (let lag = minLag; lag <= maxLag; lag++) acf[lag] = acf[lag]! / maxAcf;
  }

  const scoreBpmComb = (bpm: number): { score: number; phaseFrame: number; acfScore: number } => {
    const period = (60 / bpm) * envRate;
    const acfScore =
      0.5 * sampleEnvelopeAt(acf, period) +
      0.28 * sampleEnvelopeAt(acf, period * 2) +
      0.14 * sampleEnvelopeAt(acf, period * 3) +
      0.08 * sampleEnvelopeAt(acf, period * 4);
    // Gentle prior centered around 128 BPM to discourage extreme octave aliasing without suppressing 154 BPM.
    const prior = Math.exp(-0.5 * (Math.log2(bpm / 128) / 0.72) ** 2);
    // Sweep candidate phase in 0.5-frame steps using ±1-frame local peak matching.
    let bestComb = 0;
    let bestPhase = 0;
    const step = Math.max(0.5, period / 80);
    for (let phase = 0; phase < period; phase += step) {
      let sum = 0;
      let beats = 0;
      for (let pos = phase; pos < frameCount; pos += period) {
        const idx = Math.round(pos);
        let localMax = onset[Math.min(frameCount - 1, Math.max(0, idx))]!;
        if (idx > 0 && onset[idx - 1]! > localMax) localMax = onset[idx - 1]!;
        if (idx + 1 < frameCount && onset[idx + 1]! > localMax) localMax = onset[idx + 1]!;
        sum += localMax;
        beats++;
      }
      const meanHit = beats > 0 ? sum / beats : 0;
      if (meanHit > bestComb) {
        bestComb = meanHit;
        bestPhase = phase;
      }
    }
    const rawScore = (0.62 * bestComb + 0.38 * acfScore) * (0.86 + 0.14 * prior);
    return { score: rawScore, phaseFrame: bestPhase, acfScore };
  };

  // Coarse sweep (60..200 BPM, step 1 BPM), then fine sweep (±1.5 BPM, step 0.25 BPM) around top peaks.
  const coarse: Array<{ bpm: number; score: number; phaseFrame: number }> = [];
  for (let bpm = 60; bpm <= 200; bpm += 1) {
    const { score, phaseFrame } = scoreBpmComb(bpm);
    coarse.push({ bpm, score, phaseFrame });
  }
  coarse.sort((a, b) => b.score - a.score);

  const peaks: Array<{ bpm: number; score: number; phaseFrame: number }> = [];
  for (const item of coarse) {
    if (peaks.every((p) => Math.abs(p.bpm - item.bpm) >= 3)) {
      peaks.push(item);
      if (peaks.length >= 6) break;
    }
  }
  const refined: Array<{ bpm: number; score: number; phaseFrame: number }> = [];
  for (const peak of peaks) {
    let best = peak;
    for (
      let bpm = Math.max(55, peak.bpm - 1.5);
      bpm <= Math.min(205, peak.bpm + 1.5);
      bpm += 0.25
    ) {
      const candidate = scoreBpmComb(bpm);
      if (candidate.score > best.score) {
        best = {
          bpm: Math.round(bpm * 100) / 100,
          score: candidate.score,
          phaseFrame: candidate.phaseFrame,
        };
      }
    }
    if (refined.every((r) => Math.abs(r.bpm - best.bpm) >= 2)) {
      refined.push(best);
    }
  }
  refined.sort((a, b) => b.score - a.score);
  let top = refined[0]!;
  if (top.bpm < 102 && top.bpm * 2 <= 205) {
    const doubleBpm = Math.round(top.bpm * 2 * 100) / 100;
    const doubleRes = scoreBpmComb(doubleBpm);
    const period = (60 / top.bpm) * envRate;
    const meanOnset = (start: number): number => {
      let sum = 0;
      let beats = 0;
      for (let pos = start; pos < onset.length; pos += period) {
        const idx = Math.min(onset.length - 1, Math.round(pos));
        sum += Math.max(onset[idx - 1] ?? 0, onset[idx]!, onset[idx + 1] ?? 0);
        beats++;
      }
      return beats > 0 ? sum / beats : 0;
    };
    // Loud alternating beats can win the comb at half the underlying tempo.
    const mainMean = meanOnset(top.phaseFrame);
    const midMean = meanOnset(top.phaseFrame + period * 0.5);
    if (midMean >= 0.48 * mainMean && doubleRes.score >= 0.78 * top.score) {
      top = {
        bpm: doubleBpm,
        score: Math.max(doubleRes.score, top.score * 1.02),
        phaseFrame: doubleRes.phaseFrame,
      };
    }
  }
  const bestScore = Math.max(1e-6, top.score);
  const estimatedBpm = Math.round(top.bpm * 100) / 100;
  const secondScore = refined[1]?.score ?? 0;
  const margin = Math.max(0, Math.min(1, (bestScore - secondScore) / bestScore));
  const bpmConfidence =
    Math.round(Math.max(0.25, Math.min(0.99, 0.55 * bestScore + 0.45 * Math.sqrt(margin))) * 1000) /
    1000;

  const bpmCandidates: BpmCandidate[] = [
    { bpm: estimatedBpm, confidence: bpmConfidence, ratioLabel: "1x" },
  ];
  const harmonicSpecs: Array<{ mult: number; label: string }> = [
    { mult: 0.5, label: "0.5x" },
    { mult: 2, label: "2x" },
    { mult: 2 / 3, label: "2/3x" },
    { mult: 1.5, label: "3/2x" },
  ];
  for (const spec of harmonicSpecs) {
    const hBpm = Math.round(estimatedBpm * spec.mult * 100) / 100;
    if (hBpm < 50 || hBpm > 260) continue;
    const hScore = scoreBpmComb(hBpm).score;
    const hConf =
      Math.round(Math.max(0.05, Math.min(0.98, (hScore / bestScore) * bpmConfidence)) * 1000) /
      1000;
    if (bpmCandidates.every((c) => Math.abs(c.bpm - hBpm) >= 2)) {
      bpmCandidates.push({ bpm: hBpm, confidence: hConf, ratioLabel: spec.label });
    }
  }
  bpmCandidates.sort((a, b) => b.confidence - a.confidence);

  // Regular beat grid across the entire track duration using fitted phase.
  const periodSec = 60 / estimatedBpm;
  let beatPhaseSec = Math.round(((top.phaseFrame / envRate) % periodSec) * 10000) / 10000;
  if (beatPhaseSec < 0) beatPhaseSec = 0;
  const maxVideoFrame = Math.max(0, Math.ceil(durationSec * fps));
  const beatGridFrames: number[] = [];
  for (let t = beatPhaseSec; t < durationSec; t += periodSec) {
    const f = Math.round(t * fps);
    if (f >= 0 && f <= maxVideoFrame && beatGridFrames.at(-1) !== f) {
      beatGridFrames.push(f);
    }
  }

  // Onset-detected beat frames mapped to video fps (snapped using multi-band flux peaks).
  const onsetArr = Array.from(onset);
  const localMean = rollingMean(onsetArr, Math.max(8, Math.round(envRate * 0.55)));
  const minEnvSpacing = Math.max(12, Math.round(envRate * Math.min(0.28, periodSec * 0.6)));
  const peakCandidates: Array<{ envFrame: number; score: number }> = [];
  for (let t = 0; t < frameCount; t++) {
    const val = onset[t]!;
    if (val <= 0.14) continue;
    const prev = t > 0 ? onset[t - 1]! : 0;
    const next = t + 1 < frameCount ? onset[t + 1]! : 0;
    if (val < prev || val < next) continue;
    if (val < Math.max(0.16, localMean[t]! * sensitivity)) continue;
    peakCandidates.push({ envFrame: t, score: val });
  }
  peakCandidates.sort((a, b) => b.score - a.score || a.envFrame - b.envFrame);
  const acceptedEnv: number[] = [];
  for (const c of peakCandidates) {
    if (acceptedEnv.every((prev) => Math.abs(prev - c.envFrame) >= minEnvSpacing)) {
      acceptedEnv.push(c.envFrame);
    }
  }
  acceptedEnv.sort((a, b) => a - b);
  const detectedBeatFrames = [
    ...new Set(
      acceptedEnv.map((envFrame) =>
        Math.min(maxVideoFrame, Math.round((envFrame / envRate) * fps)),
      ),
    ),
  ].sort((a, b) => a - b);
  const beatFrames = detectedBeatFrames.length >= 2 ? detectedBeatFrames : beatGridFrames;

  // Enhanced drop detection combining full-band RMS jump and low-band bass/kick energy jump.
  const rmsDrops = detectDropFrames(rms, fps);
  const lowVideoFrames: number[] = new Array(rms.length).fill(0);
  const lowVideoCounts: number[] = new Array(rms.length).fill(0);
  for (let t = 0; t < frameCount; t++) {
    const vf = Math.min(rms.length - 1, Math.floor((t / envRate) * fps));
    lowVideoFrames[vf] = lowVideoFrames[vf]! + lowEnergy[t]!;
    lowVideoCounts[vf] = lowVideoCounts[vf]! + 1;
  }
  for (let vf = 0; vf < lowVideoFrames.length; vf++) {
    if (lowVideoCounts[vf]! > 0) lowVideoFrames[vf] = lowVideoFrames[vf]! / lowVideoCounts[vf]!;
  }
  const lowDrops = detectDropFrames(lowVideoFrames, fps, 2.0);
  const mergedDrops: number[] = [];
  const dropSpacing = Math.max(1, Math.round(fps * 2));
  for (const d of [...rmsDrops, ...lowDrops].sort((a, b) => a - b)) {
    if (mergedDrops.every((prev) => Math.abs(prev - d) >= dropSpacing)) {
      mergedDrops.push(d);
    }
  }

  return {
    estimatedBpm,
    bpmConfidence,
    bpmCandidates,
    beatPhaseSec,
    beatGridFrames,
    beatFrames,
    dropFrames: mergedDrops,
    analysisMethod: "multiband_spectral_flux_comb",
  };
}

function detectDropFrames(rms: number[], fps: number, ratioThreshold = 2.2): number[] {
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
    if (postEnergy < preEnergy * ratioThreshold) continue;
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

function percentileValue(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.max(0, Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p)));
  return sorted[idx]!;
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

/**
 * Extracts per-frame multi-band energy envelopes (kick 30-160Hz, vocal 300-3400Hz,
 * hihat 4-12kHz, broadband rms) and deterministic musical section segmentation.
 */
export function extractAudioStructureFromSamples(
  samples: Int16Array,
  sampleRate: number,
  fps: number,
  tempo: TempoEstimationResult,
): {
  frameEnergyEnvelope: AudioFrameEnergyEnvelope;
  sections: MusicSection[];
  estimatedRmsLufs?: number;
} {
  const durationSec = samples.length / Math.max(1, sampleRate);
  const totalVideoFrames = Math.max(1, Math.round(durationSec * fps));
  if (samples.length < 256 || durationSec <= 0) {
    return {
      frameEnergyEnvelope: {
        fps,
        kick: [0],
        vocal: [0],
        hihat: [0],
        rms: [0],
      },
      sections: [
        {
          id: "sec-1",
          role: "intro",
          startFrame: 0,
          endFrame: totalVideoFrames,
          targetEnergy: 2,
          recommendedBeatsPerCut: [4, 8],
        },
      ],
    };
  }

  const fftSize = 512;
  const hann = new Float64Array(fftSize);
  for (let i = 0; i < fftSize; i++) {
    hann[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (fftSize - 1));
  }
  const binHz = sampleRate / fftSize;
  const nyquistBin = fftSize / 2 - 1;
  const kickStart = Math.max(1, Math.floor(30 / binHz));
  const kickEnd = Math.min(nyquistBin, Math.max(kickStart, Math.ceil(160 / binHz)));
  const vocalStart = Math.min(nyquistBin, Math.max(kickEnd + 1, Math.floor(300 / binHz)));
  const vocalEnd = Math.min(nyquistBin, Math.max(vocalStart, Math.ceil(3400 / binHz)));
  const hihatStart = Math.min(nyquistBin, Math.max(vocalEnd + 1, Math.floor(4000 / binHz)));
  const hihatEnd = Math.min(nyquistBin, Math.max(hihatStart, Math.ceil(12000 / binHz)));

  const re = new Float64Array(fftSize);
  const im = new Float64Array(fftSize);
  const rawKick: number[] = new Array(totalVideoFrames).fill(0);
  const rawVocal: number[] = new Array(totalVideoFrames).fill(0);
  const rawHihat: number[] = new Array(totalVideoFrames).fill(0);
  const rawRms: number[] = new Array(totalVideoFrames).fill(0);
  let totalSq = 0;

  for (let vf = 0; vf < totalVideoFrames; vf++) {
    const centerSample = Math.floor(((vf + 0.5) / fps) * sampleRate);
    const startSample = Math.max(0, Math.min(samples.length - 1, centerSample - fftSize / 2));
    let sq = 0;
    let count = 0;
    for (let i = 0; i < fftSize; i++) {
      const idx = startSample + i;
      const s = idx < samples.length ? samples[idx]! / 32768 : 0;
      if (idx < samples.length) {
        sq += s * s;
        count++;
      }
      re[i] = s * hann[i]!;
      im[i] = 0;
    }
    const frameRms = count > 0 ? Math.sqrt(sq / count) : 0;
    rawRms[vf] = frameRms;
    totalSq += frameRms * frameRms;
    fftRadix2(re, im);

    let kSum = 0;
    for (let b = kickStart; b <= kickEnd; b++) kSum += Math.hypot(re[b]!, im[b]!);
    let vSum = 0;
    for (let b = vocalStart; b <= vocalEnd; b++) vSum += Math.hypot(re[b]!, im[b]!);
    let hSum = 0;
    for (let b = hihatStart; b <= hihatEnd; b++) hSum += Math.hypot(re[b]!, im[b]!);
    rawKick[vf] = kSum / Math.max(1, kickEnd - kickStart + 1);
    rawVocal[vf] = vSum / Math.max(1, vocalEnd - vocalStart + 1);
    rawHihat[vf] = hSum / Math.max(1, hihatEnd - hihatStart + 1);
  }

  const normArray = (arr: readonly number[]): number[] => {
    const ref = Math.max(1e-5, percentileValue(arr, 0.98));
    return arr.map((v) => round3(Math.max(0, Math.min(1, v / ref))));
  };
  const kick = normArray(rawKick);
  const vocal = normArray(rawVocal);
  const hihat = normArray(rawHihat);
  const rms = normArray(rawRms);
  const overallRms = Math.sqrt(totalSq / Math.max(1, totalVideoFrames));
  const estimatedRmsLufs =
    overallRms > 1e-6 ? Math.round((20 * Math.log10(overallRms) - 0.7) * 10) / 10 : undefined;

  // Build musical window boundaries aligned to ~2.5s bars or beatGridFrames.
  const beatGrid = tempo.beatGridFrames.length >= 4 ? tempo.beatGridFrames : tempo.beatFrames;
  const barFrames =
    tempo.estimatedBpm >= 60
      ? Math.max(Math.round(fps * 1.5), Math.round((60 / tempo.estimatedBpm) * 8 * fps))
      : Math.round(fps * 2.5);
  const snapToGrid = (f: number): number => {
    if (beatGrid.length === 0) return f;
    let best = f;
    let bestD = Math.round(fps * 0.45);
    for (const b of beatGrid) {
      const d = Math.abs(b - f);
      if (d < bestD) {
        bestD = d;
        best = b;
      }
    }
    return best;
  };

  const splitPoints = new Set<number>([0, totalVideoFrames]);
  const minWindow = Math.max(Math.round(fps * 1.25), 15);
  for (const dropFrame of tempo.dropFrames) {
    if (dropFrame >= minWindow && totalVideoFrames - dropFrame >= minWindow) {
      splitPoints.add(snapToGrid(dropFrame));
      const preDropStart = snapToGrid(Math.max(0, dropFrame - Math.round(fps * 2.2)));
      if (preDropStart >= minWindow && dropFrame - preDropStart >= Math.round(fps * 1.0)) {
        splitPoints.add(preDropStart);
      }
    }
  }
  const openCut = snapToGrid(Math.min(totalVideoFrames, Math.round(fps * 2.8)));
  if (openCut >= minWindow && totalVideoFrames - openCut >= minWindow) {
    splitPoints.add(openCut);
  }
  const outroCut = snapToGrid(Math.max(0, totalVideoFrames - Math.round(fps * 2.5)));
  if (outroCut >= minWindow && totalVideoFrames - outroCut >= Math.round(fps * 1.0)) {
    splitPoints.add(outroCut);
  }
  for (let cursor = barFrames; cursor < totalVideoFrames - minWindow; cursor += barFrames) {
    splitPoints.add(snapToGrid(cursor));
  }

  // Merge overly narrow splits so every segment has meaningful duration.
  const rawBounds = [...splitPoints].sort((a, b) => a - b);
  const bounds: number[] = [0];
  for (let i = 1; i < rawBounds.length; i++) {
    const pt = rawBounds[i]!;
    if (pt === totalVideoFrames) {
      if (totalVideoFrames - bounds.at(-1)! < Math.round(fps * 0.8) && bounds.length > 1) {
        bounds[bounds.length - 1] = totalVideoFrames;
      } else if (pt > bounds.at(-1)!) {
        bounds.push(pt);
      }
      break;
    }
    if (pt - bounds.at(-1)! >= Math.round(fps * 1.2)) {
      bounds.push(pt);
    }
  }
  if (bounds.at(-1)! < totalVideoFrames) bounds.push(totalVideoFrames);

  const rawRmsDb = rawRms.map((v) => 20 * Math.log10(Math.max(v, 1e-5)));
  const medianDb = percentileValue(rawRmsDb, 0.5);
  const p70Db = percentileValue(rawRmsDb, 0.7);
  const sliceMean = (arr: readonly number[], s: number, e: number): number => {
    let sum = 0;
    const len = Math.max(1, e - s);
    for (let i = s; i < e; i++) sum += arr[i] ?? 0;
    return sum / len;
  };

  interface RawSegment {
    startFrame: number;
    endFrame: number;
    meanDb: number;
    kickMean: number;
    vocalMean: number;
    hihatMean: number;
    hasDropNearStart: boolean;
    role: MusicSectionRole;
    targetEnergy: number;
    recommendedBeatsPerCut: [number, number];
  }

  const segs: RawSegment[] = [];
  for (let i = 0; i < bounds.length - 1; i++) {
    const startFrame = bounds[i]!;
    const endFrame = bounds[i + 1]!;
    if (endFrame <= startFrame) continue;
    const meanDb = Math.round(sliceMean(rawRmsDb, startFrame, endFrame) * 100) / 100;
    const kickMean = round3(sliceMean(kick, startFrame, endFrame));
    const vocalMean = round3(sliceMean(vocal, startFrame, endFrame));
    const hihatMean = round3(sliceMean(hihat, startFrame, endFrame));
    const hasDropNearStart = tempo.dropFrames.some(
      (d) => d >= startFrame - Math.round(fps * 0.6) && d <= startFrame + Math.round(fps * 1.2),
    );
    segs.push({
      startFrame,
      endFrame,
      meanDb,
      kickMean,
      vocalMean,
      hihatMean,
      hasDropNearStart,
      role: "verse",
      targetEnergy: 3,
      recommendedBeatsPerCut: [4, 8],
    });
  }

  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i]!;
    const next = segs[i + 1];
    const isFirst = i === 0;
    const isLast = i === segs.length - 1 && segs.length >= 2;
    if (isFirst) {
      if (seg.meanDb >= medianDb - 2.0 || seg.kickMean >= 0.45) {
        seg.role = "cold_open";
        seg.targetEnergy = 4;
        seg.recommendedBeatsPerCut = [1, 4];
      } else {
        seg.role = "intro";
        seg.targetEnergy = 2;
        seg.recommendedBeatsPerCut = [4, 8];
      }
      continue;
    }
    if (isLast && seg.meanDb <= medianDb - 3.5) {
      seg.role = "outro";
      seg.targetEnergy = 2;
      seg.recommendedBeatsPerCut = [4, 8];
      continue;
    }
    const followedByBigJump =
      next !== undefined &&
      (next.hasDropNearStart || next.meanDb - seg.meanDb >= 2.2) &&
      (seg.meanDb <= medianDb - 1.2 || seg.kickMean < 0.35);
    if (followedByBigJump) {
      seg.role = "pre_drop";
      seg.targetEnergy = 2;
      seg.recommendedBeatsPerCut = [2, 4];
      continue;
    }
    if (
      seg.hasDropNearStart ||
      (i > 0 && seg.meanDb - segs[i - 1]!.meanDb >= 2.2 && seg.meanDb >= medianDb)
    ) {
      seg.role = "drop";
      seg.targetEnergy = 5;
      seg.recommendedBeatsPerCut = [0.5, 2];
      continue;
    }
    if (seg.meanDb >= p70Db && (seg.vocalMean >= 0.45 || seg.hihatMean >= 0.35)) {
      seg.role = "chorus";
      seg.targetEnergy = seg.meanDb >= p70Db + 1.0 ? 5 : 4;
      seg.recommendedBeatsPerCut = [1, 4];
      continue;
    }
    seg.role = "verse";
    seg.targetEnergy = 3;
    seg.recommendedBeatsPerCut = [4, 8];
  }

  // Merge adjacent segments that share the same role (except distinct cold_open/drop hits).
  const merged: Required<MusicSection>[] = [];
  for (const seg of segs) {
    const prev = merged.at(-1);
    if (prev && prev.role === seg.role && seg.role !== "drop") {
      prev.endFrame = seg.endFrame;
      prev.targetEnergy = Math.max(prev.targetEnergy, seg.targetEnergy);
      prev.meanRmsDb =
        prev.meanRmsDb !== undefined
          ? Math.round(((prev.meanRmsDb + seg.meanDb) / 2) * 100) / 100
          : seg.meanDb;
      prev.lowBandMean =
        prev.lowBandMean !== undefined
          ? round3((prev.lowBandMean + seg.kickMean) / 2)
          : seg.kickMean;
    } else {
      merged.push({
        id: `sec-${merged.length + 1}-${seg.role}`,
        role: seg.role,
        startFrame: seg.startFrame,
        endFrame: seg.endFrame,
        targetEnergy: seg.targetEnergy,
        recommendedBeatsPerCut: seg.recommendedBeatsPerCut,
        meanRmsDb: seg.meanDb,
        lowBandMean: seg.kickMean,
      });
    }
  }

  const MAX_ADAPTIVE_SECTIONS = 24;
  if (merged.length > MAX_ADAPTIVE_SECTIONS) {
    const isBookend = (role: MusicSectionRole) => role === "cold_open" || role === "outro";
    while (merged.length > MAX_ADAPTIVE_SECTIONS) {
      let bestIndex = -1;
      let bestPriority = Infinity;
      let bestScore = Infinity;
      for (let i = 0; i < merged.length - 1; i++) {
        const a = merged[i]!;
        const b = merged[i + 1]!;
        // Preserve bookends first, then drop boundaries, before comparing duration and energy.
        const priority =
          (isBookend(a.role) || isBookend(b.role) ? 2 : 0) +
          (a.role === "drop" || b.role === "drop" ? 1 : 0);
        const score = b.endFrame - a.startFrame + Math.abs(a.targetEnergy - b.targetEnergy) * 600;
        if (priority < bestPriority || (priority === bestPriority && score < bestScore)) {
          bestIndex = i;
          bestPriority = priority;
          bestScore = score;
        }
      }
      if (bestIndex < 0) break;

      const a = merged[bestIndex]!;
      const b = merged[bestIndex + 1]!;
      const aDuration = a.endFrame - a.startFrame;
      const bDuration = b.endFrame - b.startFrame;
      const totalDuration = aDuration + bDuration;
      const includesDrop = a.role === "drop" || b.role === "drop";
      const longer = aDuration >= bDuration ? a : b;
      const dominant =
        includesDrop && a.targetEnergy !== b.targetEnergy
          ? a.targetEnergy > b.targetEnergy
            ? a
            : b
          : longer;
      const meanRmsDb = (a.meanRmsDb * aDuration + b.meanRmsDb * bDuration) / totalDuration;
      const lowBandMean = (a.lowBandMean * aDuration + b.lowBandMean * bDuration) / totalDuration;
      merged.splice(bestIndex, 2, {
        id: dominant.id,
        role: dominant.role,
        startFrame: a.startFrame,
        endFrame: b.endFrame,
        targetEnergy: Math.max(a.targetEnergy, b.targetEnergy),
        meanRmsDb: Math.round(meanRmsDb * 100) / 100,
        lowBandMean: round3(lowBandMean),
        recommendedBeatsPerCut: includesDrop
          ? [
              Math.min(a.recommendedBeatsPerCut[0], b.recommendedBeatsPerCut[0]),
              Math.min(a.recommendedBeatsPerCut[1], b.recommendedBeatsPerCut[1]),
            ]
          : longer.recommendedBeatsPerCut,
      });
    }

    for (const [index, section] of merged.entries()) {
      section.id = `sec-${index + 1}-${section.role}`;
    }
  }

  return {
    frameEnergyEnvelope: { fps, kick, vocal, hihat, rms },
    sections: merged,
    estimatedRmsLufs,
  };
}

function measureTrackLoudnessStats(audioPath: string): {
  integratedLufs?: number;
  truePeakDbtp?: number;
} {
  try {
    const result = spawnSync(
      resolveRuntimeToolCommand("ffmpeg", "ffmpeg"),
      [
        "-hide_banner",
        "-nostdin",
        "-i",
        audioPath,
        "-af",
        "ebur128=peak=true:framelog=quiet",
        "-f",
        "null",
        "-",
      ],
      {
        encoding: "utf8",
        windowsHide: true,
        stdio: ["ignore", "ignore", "pipe"],
        timeout: 60_000,
        maxBuffer: 8 * 1024 * 1024,
      },
    );
    const stderr = typeof result.stderr === "string" ? result.stderr : "";
    const summaryStart = stderr.lastIndexOf("Summary:");
    if (summaryStart < 0) return {};
    const summary = stderr.slice(summaryStart);
    const integratedLufs = Number(/I:\s*([-+\d.]+)\s*LUFS/.exec(summary)?.[1]);
    const truePeakDbtp = Number(/Peak:\s*([-+\d.]+)\s*dBFS/.exec(summary)?.[1]);
    return {
      integratedLufs:
        Number.isFinite(integratedLufs) && integratedLufs > -70
          ? Math.round(integratedLufs * 10) / 10
          : undefined,
      truePeakDbtp: Number.isFinite(truePeakDbtp) ? truePeakDbtp : undefined,
    };
  } catch {
    return {};
  }
}

/**
 * Deterministically analyzes an audio asset for BPM, beat frames, energy drops and
 * silence ranges. `beatFrames` are derived purely from the decoded waveform (mono 16kHz
 * PCM) with no hardcoded codec/AAC priming offset, so snapping stays objective.
 */
/**
 * Computes a recommended `backgroundAudioVolume` gain from measured integrated LUFS
 * so music-only MVs using `music_preserve` land cleanly inside strict EBU R128 bounds
 * (-16.5 to -11.5 LUFS, targeting -13.8 LUFS) instead of narration-ducked 0.22 (-20+ LUFS).
 */
export function computeRecommendedMusicVolume(
  integratedLufs: number | undefined,
  targetLufs = -13.8,
  truePeakDbtp?: number,
): number {
  const lufsGain =
    integratedLufs !== undefined && Number.isFinite(integratedLufs)
      ? 10 ** ((targetLufs - integratedLufs) / 20)
      : 0.65;
  let gain = lufsGain;
  if (truePeakDbtp !== undefined && Number.isFinite(truePeakDbtp)) {
    const peakSafeGain = 10 ** ((-1.2 - truePeakDbtp) / 20);
    gain = Math.min(lufsGain, peakSafeGain);
  }
  const clamped = Math.max(0.35, Math.min(1, gain));
  return Math.round(clamped * 100) / 100;
}

/**
 * Analyzes an audio asset in a project to detect BPM, beat timestamps, energy
 * peaks/drops, musical sections, and silence ranges.
 */
export function analyzeAudioTrack(
  workspace: IVideoWorkspace,
  projectId: string,
  assetId: string,
  options?: { fps?: number; sensitivity?: number; includeEnvelope?: boolean },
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
  const tempo = estimateTempoFromSamples(samples, ANALYSIS_SAMPLE_RATE, fps, sensitivity);
  const structure = extractAudioStructureFromSamples(samples, ANALYSIS_SAMPLE_RATE, fps, tempo);
  const silenceRanges = detectSilenceRanges(audioPath, fps, durationSec);
  const { integratedLufs: measuredLufs, truePeakDbtp } = measureTrackLoudnessStats(audioPath);
  const integratedLufs = measuredLufs ?? structure.estimatedRmsLufs;
  const audioMasteringRecommendation: "broadcast_lufs14" | "music_preserve" =
    integratedLufs !== undefined && integratedLufs >= -12.5 && integratedLufs <= -6.0
      ? "music_preserve"
      : "broadcast_lufs14";
  const recommendedBackgroundVolume = computeRecommendedMusicVolume(
    integratedLufs,
    undefined,
    truePeakDbtp,
  );

  const safeAssetId = sanitizeAssetFileStem(assetId);
  const analysisRelativePath = `audio-analysis/${safeAssetId}.json`;
  const analysis = AudioAnalysisSchema.parse({
    assetId,
    durationSec,
    fps,
    estimatedBpm: tempo.estimatedBpm,
    bpmConfidence: tempo.bpmConfidence,
    bpmCandidates: tempo.bpmCandidates,
    beatPhaseSec: tempo.beatPhaseSec,
    beatGridFrames: tempo.beatGridFrames,
    analysisMethod: tempo.analysisMethod,
    beatFrames: tempo.beatFrames,
    dropFrames: tempo.dropFrames,
    sections: structure.sections,
    ...(options?.includeEnvelope !== false
      ? { frameEnergyEnvelope: structure.frameEnergyEnvelope }
      : {}),
    ...(integratedLufs !== undefined ? { integratedLufs } : {}),
    ...(truePeakDbtp !== undefined ? { truePeakDbtp } : {}),
    audioMasteringRecommendation,
    recommendedBackgroundVolume,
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
