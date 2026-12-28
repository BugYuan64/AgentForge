import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { type MediaProbe, MediaProbeSchema } from "./contracts/index.js";
import { resolveRuntimeToolCommand } from "./pluginRegistry.js";

interface ProbeStream {
  codec_type?: string;
  codec_name?: string;
  avg_frame_rate?: string;
  r_frame_rate?: string;
  nb_frames?: string | number;
  nb_read_frames?: string | number;
  duration?: string;
  width?: number;
  height?: number;
  sample_aspect_ratio?: string;
  pix_fmt?: string;
  color_space?: string;
  color_range?: string;
  color_primaries?: string;
  color_transfer?: string;
  sample_rate?: string;
}

function nonnegative(value: unknown): number | undefined {
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return undefined;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : undefined;
}

function frameRate(value: string | undefined): number {
  const [numerator = "0", denominator = "1"] = value?.split("/") ?? [];
  return nonnegative(Number(numerator) / Number(denominator)) ?? 0;
}

/**
 * Shared FFprobe media metadata inspector placed under `shared/` so media helpers
 * do not reverse-import from `video-code/qc.ts`.
 */
export function probeMedia(videoPath: string): MediaProbe {
  const output = execFileSync(
    resolveRuntimeToolCommand("ffprobe", "ffprobe"),
    [
      "-v",
      "quiet",
      "-print_format",
      "json",
      "-show_format",
      "-show_streams",
      path.resolve(videoPath),
    ],
    { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
  );
  const { streams = [], format } = JSON.parse(output) as {
    streams?: ProbeStream[];
    format?: { duration?: string; bit_rate?: string; size?: string };
  };
  const video = streams.find((stream) => stream.codec_type === "video");
  const audio = streams.find((stream) => stream.codec_type === "audio");
  const nbFrames = [video?.nb_frames, video?.nb_read_frames]
    .map(nonnegative)
    .find((count) => count !== undefined && Number.isSafeInteger(count) && count > 0);
  const cleanTag = (value: string | undefined): string | undefined =>
    typeof value === "string" && value.trim() && value.trim().toLowerCase() !== "unknown"
      ? value.trim()
      : undefined;
  return MediaProbeSchema.parse({
    durationSec: nonnegative(format?.duration) ?? nonnegative(video?.duration) ?? 0,
    width: video?.width ?? 0,
    height: video?.height ?? 0,
    fps: frameRate(video?.avg_frame_rate) || frameRate(video?.r_frame_rate),
    nbFrames,
    videoCodec: video?.codec_name ?? "unknown",
    sampleAspectRatio: cleanTag(video?.sample_aspect_ratio),
    pixFmt: cleanTag(video?.pix_fmt),
    colorSpace: cleanTag(video?.color_space),
    ...(video?.color_range ? { colorRange: video.color_range } : {}),
    colorPrimaries: cleanTag(video?.color_primaries),
    colorTransfer: cleanTag(video?.color_transfer),
    hasAudio: Boolean(audio),
    audioCodec: audio?.codec_name,
    audioSampleRate: nonnegative(audio?.sample_rate) || undefined,
    bitRate: nonnegative(format?.bit_rate),
    fileBytes: nonnegative(format?.size) ?? fs.statSync(videoPath).size,
  });
}
