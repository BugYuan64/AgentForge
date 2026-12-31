import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { runFfmpegSync, runFfprobeSync } from "../../../../../platform/drivers/ffmpegDriver.js";
import type { WavOptions } from "./types.js";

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

export function probeAudioDurationSec(audioPath: string): number {
  let result: string;
  try {
    const probe = runFfprobeSync(
      [
        "-v",
        "quiet",
        "-show_entries",
        "format=duration",
        "-of",
        "default=noprint_wrappers=1:nokey=1",
        path.resolve(audioPath),
      ],
      { timeoutMs: 30_000, maxBuffer: 1024 * 1024 },
    );
    if (probe.error) throw probe.error;
    if (probe.status !== 0) {
      throw new Error(probe.stderr.trim() || `ffprobe exited with ${probe.signal ?? probe.status}`);
    }
    result = probe.stdout;
  } catch (error) {
    throw new Error(`ffprobe could not read the duration of '${audioPath}'`, { cause: error });
  }
  const durationSec = Number(result.trim());
  if (!Number.isFinite(durationSec) || durationSec <= 0) {
    throw new Error(`ffprobe returned an invalid audio duration for '${audioPath}'`);
  }
  return durationSec;
}

export function encodePcmWav(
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

export function wavDurationSec(wav: Buffer): number {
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

export function isRiffWavBuffer(buffer: Buffer): boolean {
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
      const result = runFfmpegSync(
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
        { encoding: "utf8", timeoutMs: 60_000, maxBuffer: 1024 * 1024 },
      );
      if (result.error || result.status !== 0) {
        const failure =
          result.error ?? new Error(`FFmpeg exited with ${result.signal ?? result.status}`);
        throw Object.assign(failure, { stderr: result.stderr });
      }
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

export function sanitizeAssetFileStem(assetId: string): string {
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
