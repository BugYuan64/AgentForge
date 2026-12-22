import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { Shot } from "../shared/contracts/index.js";
import { shortId } from "../shared/hash.js";
import { resolveRuntimeToolCommand } from "../shared/pluginRegistry.js";
import { readReferencePixels } from "../shared/reference.js";

export interface BeatSampleFrame {
  frame: number;
  tag: string;
  timeSec: number;
}

export interface FrameVisualMetrics {
  meanLuma: number;
  lumaStdDev: number;
  darkPixelRatio: number;
  brightPixelRatio: number;
  borderEdgeDensity: number;
  isNearBlack: boolean;
  isNearWhite: boolean;
  warnings: string[];
}

export interface PreviewStripReport {
  stripPath: string;
  width: number;
  height: number;
  frames: Array<BeatSampleFrame & { imagePath: string; metrics: FrameVisualMetrics }>;
  frozenFrameAlert: boolean;
  warnings: string[];
  hasBlockingAlert: boolean;
}

export function planBeatSampleFrames(
  shot: Shot,
  fps: number,
  options?: { maxFrames?: number },
): BeatSampleFrame[] {
  if (!Number.isFinite(fps) || fps <= 0) throw new RangeError("Preview fps must be positive");
  const last = shot.durationInFrames - 1;
  if (last < 0) return [];
  const limit = Math.max(3, Math.min(5, Math.trunc(options?.maxFrames ?? 5))) || 5;
  const open =
    shot.transition === "cut"
      ? Math.min(last, Math.round(fps * 0.1))
      : Math.min(last, Math.max(Math.round(fps * 0.25), Math.floor(last * 0.08)));
  const end = Math.max(0, last - Math.min(Math.round(fps * 0.15), Math.floor(last * 0.1)));

  // Reserve both holds before filling the remaining slots with shot-specific beats.
  const candidates = [
    { frame: open, tag: "open" },
    { frame: end, tag: "end" },
  ];
  const peak = shot.impactProfile?.peakFrame;
  if (peak !== undefined && peak >= 0 && peak <= last) {
    candidates.push({ frame: peak, tag: "peak" });
  }
  const cue = shot.subtitleCues?.[0]?.startFrame;
  if (cue !== undefined) {
    candidates.push({ frame: Math.max(0, Math.min(last, cue)), tag: "cue" });
  }
  candidates.push(
    { frame: Math.floor(last * 0.5), tag: "mid" },
    { frame: Math.floor(last * 0.8), tag: "late" },
  );
  // In a three-frame shot the holds can coincide and both fractional beats round to 1.
  if (last === 2) candidates.push({ frame: 0, tag: "open" });

  const samples: BeatSampleFrame[] = [];
  const spacing = Math.max(1, Math.min(Math.round(fps * 0.1), Math.floor(last * 0.05)));
  for (const gap of [spacing, 1]) {
    for (const { frame, tag } of candidates) {
      if (samples.length >= limit) break;
      if (samples.some((sample) => Math.abs(sample.frame - frame) < gap)) continue;
      samples.push({ frame, tag, timeSec: Number((frame / fps).toFixed(3)) });
    }
  }
  return samples.sort((a, b) => a.frame - b.frame);
}

// The shared FFmpeg decoder returns matched 64x64 RGB24 and Rec. 709 luma samples.
function inspectFrame(imagePath: string): { rgb: Buffer; metrics: FrameVisualMetrics } {
  const { rgb, luma } = readReferencePixels(imagePath);
  const meanLuma = luma.reduce((sum, value) => sum + value, 0) / luma.length;
  let squaredDeviation = 0;
  let dark = 0;
  let bright = 0;
  let borderGradient = 0;
  let borderPixels = 0;
  const side = Math.sqrt(luma.length);
  for (const [i, value] of luma.entries()) {
    squaredDeviation += (value - meanLuma) ** 2;
    if (value < 12) dark++;
    if (value > 243) bright++;

    // Compare each pixel in the outer two rows/columns to the nearest interior pixel.
    const x = i % side;
    const y = Math.floor(i / side);
    const innerX = Math.max(2, Math.min(side - 3, x));
    const innerY = Math.max(2, Math.min(side - 3, y));
    if (innerX !== x || innerY !== y) {
      borderGradient += Math.abs(value - luma[innerY * side + innerX]!);
      borderPixels++;
    }
  }
  const lumaStdDev = Math.sqrt(squaredDeviation / luma.length);
  const borderEdgeDensity = (100 * borderGradient) / (255 * borderPixels);
  const isNearBlack = meanLuma < 8 && lumaStdDev < 6;
  const isNearWhite = meanLuma > 247 && lumaStdDev < 6;
  const warnings: string[] = [];
  if (isNearBlack) warnings.push("Frame is near-black with very little contrast");
  if (isNearWhite) warnings.push("Frame is near-white with very little contrast");
  if (borderEdgeDensity > 45) {
    warnings.push("High border edge density (possible edge clipping or text bleed)");
  }
  return {
    rgb,
    metrics: {
      meanLuma,
      lumaStdDev,
      darkPixelRatio: dark / luma.length,
      brightPixelRatio: bright / luma.length,
      borderEdgeDensity,
      isNearBlack,
      isNearWhite,
      warnings,
    },
  };
}

export function analyzeFrameImageMetrics(imagePath: string): FrameVisualMetrics {
  return inspectFrame(imagePath).metrics;
}

const runFile = promisify(execFile);

export async function composePreviewStrip(
  frames: Array<BeatSampleFrame & { imagePath: string }>,
  outputPath: string,
  options?: { tileWidth?: number; tileHeight?: number },
): Promise<PreviewStripReport> {
  if (!frames.length) throw new RangeError("A preview strip requires at least one frame");
  const { tileWidth = 640, tileHeight = -1 } = options ?? {};
  if (!Number.isSafeInteger(tileWidth) || tileWidth < 1) {
    throw new RangeError("Preview tile width must be a positive integer");
  }
  if (!Number.isSafeInteger(tileHeight) || (tileHeight < 1 && tileHeight !== -1)) {
    throw new RangeError("Preview tile height must be a positive integer or -1");
  }

  let previous: Buffer | undefined;
  let maxMeanDiff = 0;
  const warnings: string[] = [];
  const samples = frames.map((frame) => {
    const { rgb, metrics } = inspectFrame(frame.imagePath);
    if (previous) {
      let difference = 0;
      for (let i = 0; i < rgb.length; i++) difference += Math.abs(rgb[i]! - previous[i]!);
      maxMeanDiff = Math.max(maxMeanDiff, difference / rgb.length);
    }
    previous = rgb;
    for (const warning of metrics.warnings) {
      warnings.push(`Frame ${frame.frame} (${frame.tag}) — ${warning}`);
    }
    return { ...frame, metrics };
  });
  const frozenFrameAlert = samples.length >= 3 && maxMeanDiff < 0.5;
  if (frozenFrameAlert) {
    warnings.push(
      "All sampled preview frames are visually identical (possible static/frozen render)",
    );
  }

  const stripPath = path.resolve(outputPath);
  const outputDir = path.dirname(stripPath);
  fs.mkdirSync(outputDir, { recursive: true });
  const staged = path.join(outputDir, `.${shortId("strip")}.png`);
  const width = 2 * Math.ceil(tileWidth / 2);
  const height = tileHeight === -1 ? -2 : 2 * Math.ceil(tileHeight / 2);
  const inputs = frames.flatMap(({ imagePath }) => ["-i", path.resolve(imagePath)]);
  const scales = frames.map(
    (_, i) => `[${i}:v]scale=${width}:${height}:flags=lanczos,format=rgb24,setsar=1[t${i}]`,
  );
  const labels = frames.map((_, i) => `[t${i}]`).join("");
  const tile = `tile=${frames.length}x1:padding=6:margin=6:color=0x111318`;
  try {
    await runFile(
      resolveRuntimeToolCommand("ffmpeg", "ffmpeg"),
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-nostdin",
        ...inputs,
        "-filter_complex",
        `${scales.join(";")};${labels}concat=n=${frames.length}:v=1:a=0,${tile}`,
        "-frames:v",
        "1",
        "-update",
        "1",
        staged,
      ],
      { windowsHide: true },
    );
    // Read the actual IHDR dimensions after FFmpeg's aspect-ratio rounding.
    const png = fs.readFileSync(staged);
    const report = {
      stripPath,
      width: png.readUInt32BE(16),
      height: png.readUInt32BE(20),
      frames: samples,
      frozenFrameAlert,
      warnings,
      hasBlockingAlert: samples.some(({ metrics }) => metrics.isNearBlack || metrics.isNearWhite),
    };
    fs.renameSync(staged, stripPath);
    return report;
  } finally {
    fs.rmSync(staged, { force: true });
  }
}
