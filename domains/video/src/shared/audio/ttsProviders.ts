import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import execa from "execa";

import {
  isToolDisabled,
  ResourceDisabledError,
} from "../../../../../platform/config/runtimeContext.js";
import { runFfmpeg } from "../../../../../platform/drivers/ffmpegDriver.js";
import { DEFAULT_KOKORO_TTS_TOOL } from "../../../../../resources/src/catalogDefaults.js";
import { edgeTtsToolDriver } from "../../drivers/edgeTtsDriver.js";
import { kokoroToolDriver } from "../../drivers/kokoroDriver.js";
import { openaiTtsToolDriver } from "../../drivers/openaiTtsDriver.js";
import { allDomainTools, type PluginRegistryConfig } from "../contracts/index.js";
import { sha256String, shortId } from "../hash.js";
import { getActiveToolConfig, resolveRuntimeToolCommand } from "../pluginRegistry.js";
import { isCaptionEntry, parseWebVttToCaptions } from "./captions.js";
import {
  encodePcmWav,
  isRiffWavBuffer,
  transcodeAudioBufferToWav,
  validateTtsPitch,
  validateTtsRate,
  wavDurationSec,
} from "./pcmWav.js";
import type {
  AvailableTtsVoice,
  CliTtsOptions,
  ConfiguredTtsTool,
  OpenAiTtsOptions,
  SynthesizedAudio,
  TtsProvider,
  TtsResponseFormat,
  TtsSynthesizeOptions,
} from "./types.js";

const DEFAULT_EDGE_VOICE = "zh-CN-XiaoxiaoNeural";
const DEFAULT_OPENAI_VOICE = "alloy";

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
    const voice =
      options?.voice ??
      process.env.VIDEOCREATOR_TTS_VOICE ??
      process.env.AGENTFORGE_TTS_VOICE ??
      DEFAULT_OPENAI_VOICE;
    const instructions =
      this.supportsInstructions !== false ? options?.instructions?.trim() : undefined;
    const { buffer: rawBuffer, formatHint } = await this.requestAudio(
      text,
      voice,
      requestedFormat,
      instructions,
      options?.speed,
    );
    let wavBuffer: Buffer;
    if (isRiffWavBuffer(rawBuffer)) {
      try {
        wavDurationSec(rawBuffer);
        wavBuffer = rawBuffer;
      } catch {
        wavBuffer = transcodeAudioBufferToWav(rawBuffer, requestedFormat);
      }
    } else {
      wavBuffer = transcodeAudioBufferToWav(rawBuffer, formatHint);
    }
    return { wavBuffer, durationSec: wavDurationSec(wavBuffer) };
  }

  private async requestAudio(
    text: string,
    voice: string,
    format: TtsResponseFormat,
    instructions?: string,
    speed?: number,
  ): Promise<{ buffer: Buffer; formatHint: string }> {
    if (speed === undefined && text.trim() && voice && voice === voice.trim()) {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "videocreator-openai-tts-"));
      const outputPath = path.join(tmpDir, `speech.${format}`);
      try {
        await openaiTtsToolDriver.invoke(undefined, {
          action: "synthesize",
          args: {
            text,
            voice,
            model: this.model,
            responseFormat: format,
            instructions,
            outputPath,
          },
          env: {
            VIDEOCREATOR_TTS_BASE_URL: this.apiBaseUrl,
            VIDEOCREATOR_TTS_API_KEY: this.apiKey,
          },
        });
        return { buffer: fs.readFileSync(outputPath), formatHint: format };
      } catch (error) {
        const status = error instanceof Error && /^openai-tts HTTP (\d+):/.exec(error.message)?.[1];
        if (status) throw new Error(`OpenAI-compatible TTS request failed (HTTP ${status})`);
        throw error;
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }

    // Keep speed and verbatim input support until the OpenAI driver accepts them.
    const payload: Record<string, unknown> = {
      model: this.model,
      input: text,
      voice,
      response_format: format,
    };
    if (speed !== undefined) payload.speed = speed;
    if (instructions) payload.instructions = instructions;
    const response = await fetch(`${this.apiBaseUrl.replace(/\/+$/, "")}/audio/speech`, {
      method: "POST",
      headers: { Authorization: `Bearer ${this.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok) {
      throw new Error(`OpenAI-compatible TTS request failed (HTTP ${response.status})`);
    }
    return {
      buffer: Buffer.from(await response.arrayBuffer()),
      formatHint: response.headers.get("content-type") ?? format,
    };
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
    if (isToolDisabled("edge-tts")) {
      throw new ResourceDisabledError("audioTools", "edge-tts");
    }
    const slot = getActiveToolConfig("edge-tts");
    this.command = options?.command ?? resolveRuntimeToolCommand("edge-tts", "edge-tts");
    this.defaultVoice = options?.defaultVoice ?? slot?.defaultVoice ?? DEFAULT_EDGE_VOICE;
    this.defaultRate =
      options?.defaultRate !== undefined ? validateTtsRate(options.defaultRate) : undefined;
    this.defaultPitch =
      options?.defaultPitch !== undefined ? validateTtsPitch(options.defaultPitch) : undefined;
  }

  async synthesize(text: string, options?: TtsSynthesizeOptions): Promise<SynthesizedAudio> {
    if (isToolDisabled("edge-tts")) throw new ResourceDisabledError("audioTools", "edge-tts");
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
    try {
      try {
        // Subtitle sidecars require a CLI flag the Edge driver does not expose yet.
        await execa(this.command, [...args, "--write-subtitles", vttPath], {
          windowsHide: true,
          timeout: 60_000,
          maxBuffer: 4 * 1024 * 1024,
        });
      } catch (error) {
        // Older CLIs may reject the subtitle option. Propagate unrelated synthesis errors.
        const stderr =
          String((error as { stderr?: string | Buffer }).stderr ?? "") || String(error);
        const unsupportedFlag =
          /(?:unrecognized|unknown|unsupported|no such|invalid) (?:option|argument|flag)/i;
        if (!unsupportedFlag.test(stderr)) throw error;
        await edgeTtsToolDriver.invoke(
          { id: "edge-tts", command: this.command },
          { action: "synthesize", args: { text, voice, rate, pitch, outputPath: mp3Path } },
        );
      }
      await runFfmpeg(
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
        { timeoutMs: 30_000, maxBuffer: 4 * 1024 * 1024 },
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
        const [script, ...scriptArgs] = this.args;
        const defaultArgs = DEFAULT_KOKORO_TTS_TOOL.args;
        if (
          this.name === "kokoro-local" &&
          script &&
          /\.py$/i.test(script) &&
          scriptArgs.length === defaultArgs.length - 1 &&
          scriptArgs.every((arg, i) => arg === defaultArgs[i + 1])
        ) {
          await kokoroToolDriver.invoke(
            { id: this.name, command: this.command, args: this.args },
            {
              action: "synthesize",
              repoRoot: this.repoRoot,
              args: {
                text,
                outputPath: outPath,
                voice: placeholders.voice,
                speed: Number(placeholders.speed),
                captionsOutput: captionsPath,
              },
            },
          );
        } else {
          // Custom templates can use arbitrary arguments and deliver binary audio on stdout.
          const result = execa.sync(this.command, argv, {
            cwd: this.repoRoot,
            windowsHide: true,
            stdin: "ignore",
            encoding: null,
            stripFinalNewline: false,
            timeout: 60_000,
            maxBuffer: 64 * 1024 * 1024,
          });
          stdoutBuffer = result.stdout;
        }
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

const CURATED_EDGE_TTS_VOICES: ReadonlyArray<AvailableTtsVoice> = [
  {
    id: DEFAULT_EDGE_VOICE,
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
  DEFAULT_OPENAI_VOICE,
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
}
