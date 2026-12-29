import fs from "node:fs";
import path from "node:path";
import { runFfprobeSync } from "../../../platform/drivers/ffmpegDriver.js";

/**
 * Expands `{{variable}}` placeholders across strings, arrays, and nested objects.
 * Exact placeholder strings (`"{{key}}"`) preserve the underlying JS value type;
 * embedded placeholders coerce to string. Undefined keys/values are omitted.
 */
export function expandMcpArgsTemplate(
  template: unknown,
  variables: Record<string, unknown>,
): Record<string, unknown> {
  function expand(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(expand).filter((item) => item !== undefined);
    if (value && typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value)
          .map(([key, item]) => [key, expand(item)])
          .filter(([, item]) => item !== undefined),
      );
    }
    if (typeof value !== "string") return value;
    const exact = /^{{(\w+)}}$/.exec(value)?.[1];
    if (exact && Object.hasOwn(variables, exact)) return variables[exact];
    return value.replace(/{{(\w+)}}/g, (match, key: string) =>
      Object.hasOwn(variables, key) ? String(variables[key] ?? "") : match,
    );
  }
  const result = expand(template);
  return result && typeof result === "object" && !Array.isArray(result)
    ? (result as Record<string, unknown>)
    : {};
}

export type McpMediaOutput = { file: string } | { imageBase64: string; mimeType?: string };

export function parseMcpOutputCandidate(value: string, isBase64 = false): McpMediaOutput {
  const data = /data:(image\/[\w.+-]+);base64,([a-z\d+/=]+)/i.exec(value);
  if (data) return { imageBase64: data[2]!, mimeType: data[1] };
  if (isBase64 || /^(?:iVBORw0KGgo|\/9j\/|UklGR)[a-z\d+/=]+$/i.test(value)) {
    return { imageBase64: value };
  }
  const file = value
    .trim()
    .replace(/^(?:output(?: path)?|image(?: path)?|video(?: path)?|saved to|file):\s+/i, "");
  return { file: file.replace(/^["']|["']$/g, "") };
}

export function* extractMcpOutputs(value: unknown, depth = 0): Generator<McpMediaOutput> {
  if (typeof value === "string") {
    yield parseMcpOutputCandidate(value);
  } else if (value && typeof value === "object" && depth < 5) {
    if (Array.isArray(value)) {
      for (const item of value.slice(0, 8)) {
        yield* extractMcpOutputs(item, depth + 1);
      }
      return;
    }
    const record = value as Record<string, unknown>;
    for (const key of ["imageBase64", "b64_json"]) {
      const encoded = record[key];
      if (typeof encoded === "string" && encoded) yield parseMcpOutputCandidate(encoded, true);
    }
    for (const key of [
      "outputPath",
      "output_path",
      "image_path",
      "imagePath",
      "video_path",
      "videoPath",
      "path",
      "file",
      "images",
      "videos",
      "outputs",
      "files",
      "data",
    ]) {
      yield* extractMcpOutputs(record[key], depth + 1);
    }
  }
}

export function* extractMcpTextOutputs(text: string): Generator<McpMediaOutput> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed) yield parseMcpOutputCandidate(trimmed);
    }
    return;
  }
  yield* extractMcpOutputs(parsed);
}

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp"]);
const VIDEO_EXTENSIONS = new Set([".mp4", ".mov", ".webm", ".mkv"]);

function probeLocalMediaFile(filename: string): {
  width: number;
  height: number;
  durationSec: number;
  videoCodec: string;
} {
  const res = runFfprobeSync([
    "-v",
    "error",
    "-print_format",
    "json",
    "-show_format",
    "-show_streams",
    filename,
  ]);
  if (res.error || res.status !== 0 || !res.stdout) {
    throw new Error(`ffprobe failed for ${filename}`);
  }
  const parsed = JSON.parse(res.stdout) as {
    format?: { duration?: string };
    streams?: Array<{
      codec_type?: string;
      codec_name?: string;
      width?: number;
      height?: number;
      duration?: string;
    }>;
  };
  const videoStream = parsed.streams?.find((s) => s.codec_type === "video");
  const width = Number(videoStream?.width ?? 0);
  const height = Number(videoStream?.height ?? 0);
  const durationSec = Number(parsed.format?.duration ?? videoStream?.duration ?? 0);
  const videoCodec = String(videoStream?.codec_name ?? "").toLowerCase();
  return {
    width: Number.isFinite(width) ? width : 0,
    height: Number.isFinite(height) ? height : 0,
    durationSec: Number.isFinite(durationSec) ? durationSec : 0,
    videoCodec,
  };
}

export function isVerifiedLocalMediaFile(
  filename: string,
  expectedKind: "image" | "video",
): boolean {
  if (!filename || filename.includes("\0") || /^[\\/]{2}/.test(filename)) return false;
  const ext = path.extname(filename).toLowerCase();
  if (expectedKind === "image" && !IMAGE_EXTENSIONS.has(ext)) return false;
  if (expectedKind === "video" && !VIDEO_EXTENSIONS.has(ext)) return false;
  try {
    if (!fs.lstatSync(filename, { throwIfNoEntry: false })?.isFile()) return false;
    const { width, height, durationSec, videoCodec } = probeLocalMediaFile(filename);
    return (
      width > 0 &&
      height > 0 &&
      (expectedKind === "video" ? durationSec > 0 : ["png", "mjpeg", "webp"].includes(videoCodec))
    );
  } catch {
    return false;
  }
}
