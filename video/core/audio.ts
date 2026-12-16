import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type ProjectState, StoryboardSchema } from "../contracts/index.js";
import { sha256String, shortId } from "./hash.js";
import type { IVideoWorkspace } from "./interfaces.js";
import { getActiveToolConfig, resolveRuntimeToolCommand } from "./pluginRegistry.js";
import { RevisionConflictError } from "./workspace.js";

export interface TtsSynthesizeOptions {
  voice?: string;
  rate?: string;
  pitch?: string;
}

export interface TtsProvider {
  readonly name: string;
  synthesize(
    text: string,
    options?: TtsSynthesizeOptions,
  ): Promise<{ wavBuffer: Buffer; durationSec: number }>;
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
}

interface SyncedShot {
  shotId: string;
  audioAssetId?: string;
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
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 },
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

export class OpenAiCompatibleTtsProvider implements TtsProvider {
  readonly name = "openai-compatible";
  private readonly apiBaseUrl: string;
  private readonly apiKey?: string;
  private readonly model: string;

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
  }

  async synthesize(
    text: string,
    options?: TtsSynthesizeOptions,
  ): Promise<{ wavBuffer: Buffer; durationSec: number }> {
    if (options?.rate !== undefined) validateTtsRate(options.rate);
    if (options?.pitch !== undefined) validateTtsPitch(options.pitch);
    if (!this.apiKey?.trim() || !this.apiBaseUrl.trim() || !this.model.trim()) {
      throw new Error(
        "OpenAI-compatible TTS is unconfigured. Set apiKey or VIDEOCREATOR_TTS_API_KEY / OPENAI_API_KEY and provide a valid API base URL and model.",
      );
    }
    const response = await fetch(`${this.apiBaseUrl.replace(/\/+$/, "")}/audio/speech`, {
      method: "POST",
      headers: { Authorization: `Bearer ${this.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: this.model,
        input: text,
        voice:
          options?.voice ??
          process.env.VIDEOCREATOR_TTS_VOICE ??
          process.env.AGENTFORGE_TTS_VOICE ??
          "alloy",
        response_format: "wav",
      }),
      signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok) {
      throw new Error(`OpenAI-compatible TTS request failed (HTTP ${response.status})`);
    }
    const wavBuffer = Buffer.from(await response.arrayBuffer());
    return { wavBuffer, durationSec: wavDurationSec(wavBuffer) };
  }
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
    const slot = getActiveToolConfig("edge-tts");
    this.command = options?.command ?? resolveRuntimeToolCommand("edge-tts", "edge-tts");
    this.defaultVoice = options?.defaultVoice ?? slot?.defaultVoice ?? "zh-CN-XiaoxiaoNeural";
    this.defaultRate =
      options?.defaultRate !== undefined ? validateTtsRate(options.defaultRate) : undefined;
    this.defaultPitch =
      options?.defaultPitch !== undefined ? validateTtsPitch(options.defaultPitch) : undefined;
  }

  async synthesize(
    text: string,
    options?: TtsSynthesizeOptions,
  ): Promise<{ wavBuffer: Buffer; durationSec: number }> {
    const voice = options?.voice ?? this.defaultVoice;
    const rate = options?.rate !== undefined ? validateTtsRate(options.rate) : this.defaultRate;
    const pitch =
      options?.pitch !== undefined ? validateTtsPitch(options.pitch) : this.defaultPitch;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "videocreator-edgetts-"));
    const mp3Path = path.join(tmpDir, `${shortId("tts")}.mp3`);
    const wavPath = path.join(tmpDir, `${shortId("tts")}.wav`);
    const args = ["--voice", voice];
    if (rate !== undefined) {
      args.push(`--rate=${rate}`);
    }
    if (pitch !== undefined) {
      args.push(`--pitch=${pitch}`);
    }
    args.push("--text", text, "--write-media", mp3Path);
    try {
      execFileSync(this.command, args, {
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 60_000,
      });
      execFileSync(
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
        { windowsHide: true, stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 },
      );
      const wavBuffer = fs.readFileSync(wavPath);
      return { wavBuffer, durationSec: wavDurationSec(wavBuffer) };
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
}

export async function syncAudioTimeline(
  workspace: IVideoWorkspace,
  projectId: string,
  options?: {
    ttsProvider?: TtsProvider;
    paddingSec?: number;
    generateMissingForNarration?: boolean;
    voice?: string;
    rate?: string;
    pitch?: string;
  },
): Promise<{ project: ProjectState; syncedShots: SyncedShot[] }> {
  const initial = workspace.loadProject(projectId);
  const paddingSec = options?.paddingSec ?? 0.25;
  if (!Number.isFinite(paddingSec) || paddingSec < 0) {
    throw new RangeError("Audio paddingSec must be finite and nonnegative");
  }
  const rate = options?.rate !== undefined ? validateTtsRate(options.rate) : undefined;
  const pitch = options?.pitch !== undefined ? validateTtsPitch(options.pitch) : undefined;
  const synthesizeOptions: TtsSynthesizeOptions | undefined =
    options?.voice !== undefined || rate !== undefined || pitch !== undefined
      ? {
          ...(options?.voice !== undefined ? { voice: options.voice } : {}),
          ...(rate !== undefined ? { rate } : {}),
          ...(pitch !== undefined ? { pitch } : {}),
        }
      : undefined;
  const provider = options?.ttsProvider ?? new DeterministicTtsProvider();
  const storyboard = StoryboardSchema.parse(initial.storyboard);
  const syncedShots: SyncedShot[] = [];
  const generatedAssets: Array<{ id: string; wavBuffer: Buffer; durationSec: number }> = [];

  for (const shot of storyboard.shots) {
    let durationSec = 0;
    const narration = shot.narrationText?.trim() || shot.subtitle?.trim();
    if (shot.audioAssetId) {
      durationSec = probeAudioDurationSec(
        workspace.resolveAssetAbsolutePath(projectId, shot.audioAssetId),
      );
    } else if (options?.generateMissingForNarration !== false && narration) {
      const audio = synthesizeOptions
        ? await provider.synthesize(narration, synthesizeOptions)
        : await provider.synthesize(narration);
      if (
        !Number.isFinite(audio.durationSec) ||
        audio.durationSec <= 0 ||
        audio.wavBuffer.length === 0
      ) {
        throw new Error(
          `TTS provider '${provider.name}' returned invalid audio for shot '${shot.id}'`,
        );
      }
      const id = `${shot.id}-${sha256String(audio.wavBuffer).slice(0, 12)}`;
      durationSec = audio.durationSec;
      shot.audioAssetId = id;
      generatedAssets.push({ id, ...audio });
    }
    shot.durationInFrames = Math.max(30, Math.ceil((durationSec + paddingSec) * storyboard.fps));
    syncedShots.push({
      shotId: shot.id,
      audioAssetId: shot.audioAssetId,
      durationSec,
      durationInFrames: shot.durationInFrames,
    });
  }

  const updatedStoryboard = StoryboardSchema.parse(storyboard);
  let project = workspace.loadProject(projectId);
  if (project.revision !== initial.revision) {
    throw new RevisionConflictError(projectId, initial.revision, project.revision);
  }
  for (const asset of generatedAssets) {
    const result = workspace.writeAssetBuffer(projectId, asset.wavBuffer, {
      id: asset.id,
      kind: "audio",
      filename: `narration-${asset.id}.wav`,
      durationSec: asset.durationSec,
    });
    project = result.project;
  }
  project = workspace.updateStoryboard(projectId, updatedStoryboard, project.revision);
  return { project, syncedShots };
}
