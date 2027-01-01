import path from "node:path";
import { runFfmpegSync, runFfprobeSync } from "../drivers/ffmpegDriver.js";

const SIDE = 64;
const PIXELS = SIDE * SIDE;
const REGIONS = [
  "top-left",
  "top-center",
  "top-right",
  "middle-left",
  "center",
  "middle-right",
  "bottom-left",
  "bottom-center",
  "bottom-right",
] as const;

export type FocalRegion = (typeof REGIONS)[number];

export interface ImagePixelGrid64 {
  rgb: Buffer;
  luma: Float64Array;
}

export interface ExtractedImagePalette {
  dominantColors: string[];
  suggestedBackgroundHex: string;
  suggestedAccentHex: string;
}

export interface PlatformImageVisualTokens {
  width: number;
  height: number;
  aspectRatio: string;
  dominantColors: string[];
  suggestedBackgroundHex: string;
  suggestedAccentHex: string;
  averageLuminance: number;
  contrastSpread: number;
  compositionGrid3x3: number[];
  focalRegion: FocalRegion;
}

export interface ImagePairAlignmentMetrics {
  meanAbsRgbDiff: number;
  lumaCorrelation: number;
  compositionCorrelation: number;
  dominantColorMatchScore: number;
  overallScore: number;
}

type RgbColor = [number, number, number];

const round1 = (value: number) => Math.round(value * 10) / 10;
const round3 = (value: number) => Math.round(value * 1000) / 1000;

function colorDist(a: RgbColor, b: RgbColor): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

function rgbToHex(color: RgbColor): string {
  return `#${Buffer.from(color).toString("hex").toUpperCase()}`;
}

function colorSaturation(color: RgbColor): number {
  const max = Math.max(...color);
  return max === 0 ? 0 : (max - Math.min(...color)) / max;
}

function colorChroma(color: RgbColor): number {
  return Math.max(...color) - Math.min(...color);
}

function colorLuma([r, g, b]: RgbColor): number {
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function gcd(a: number, b: number): number {
  return b === 0 ? a : gcd(b, a % b);
}

/**
 * Workspace-free image dimension probe backed strictly by `ffprobeToolDriver`.
 */
export function probeImageDimensions(imagePath: string): { width: number; height: number } {
  const res = runFfprobeSync([
    "-v",
    "error",
    "-select_streams",
    "v:0",
    "-show_entries",
    "stream=width,height",
    "-of",
    "json",
    path.resolve(imagePath),
  ]);
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`ffprobe failed for '${imagePath}': ${(res.stderr || "").trim()}`);
  }
  const parsed = JSON.parse(res.stdout || "{}") as {
    streams?: Array<{ width?: number; height?: number }>;
  };
  const stream = parsed.streams?.[0];
  const width = Number(stream?.width ?? 0);
  const height = Number(stream?.height ?? 0);
  if (!(width > 0 && height > 0)) {
    throw new Error(`Could not determine valid image dimensions for '${imagePath}'.`);
  }
  return { width, height };
}

/**
 * Workspace-free 64x64 RGB24 pixel grid extraction backed strictly by `ffmpegToolDriver`.
 */
export function readImagePixels64x64(imagePath: string): ImagePixelGrid64 {
  const result = runFfmpegSync(
    [
      "-hide_banner",
      "-nostdin",
      "-v",
      "error",
      "-i",
      path.resolve(imagePath),
      "-frames:v",
      "1",
      "-vf",
      "scale=64:64:flags=area",
      "-f",
      "rawvideo",
      "-pix_fmt",
      "rgb24",
      "pipe:1",
    ],
    { maxBuffer: 8 * 1024 * 1024 },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `FFmpeg exited with ${result.signal ?? result.status}: ${String(result.stderr ?? "").trim()}`,
    );
  }
  const rgb = Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.from(result.stdout ?? "");
  if (rgb.length !== PIXELS * 3) {
    throw new Error("Expected one complete 64x64 RGB frame");
  }
  const luma = new Float64Array(PIXELS);
  for (let i = 0; i < PIXELS; i++) {
    luma[i] = 0.2126 * rgb[3 * i]! + 0.7152 * rgb[3 * i + 1]! + 0.0722 * rgb[3 * i + 2]!;
  }
  return { rgb, luma };
}

/** Extracts area-dominant swatches, border-voted background, and vibrant accent from 64x64 RGB24. */
export function extractPaletteFromRgb64(rgb: Buffer): ExtractedImagePalette {
  if (rgb.length !== PIXELS * 3) throw new Error("Expected one complete 64x64 RGB frame");
  const histogram = new Map<number, { count: number; r: number; g: number; b: number }>();
  const border: RgbColor[] = [];
  for (let i = 0; i < PIXELS; i++) {
    const r = rgb[3 * i]!;
    const g = rgb[3 * i + 1]!;
    const b = rgb[3 * i + 2]!;
    const key = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
    const bucket = histogram.get(key) ?? { count: 0, r: 0, g: 0, b: 0 };
    bucket.count++;
    bucket.r += r;
    bucket.g += g;
    bucket.b += b;
    histogram.set(key, bucket);
    if (i < SIDE || i >= PIXELS - SIDE || i % SIDE === 0 || i % SIDE === SIDE - 1) {
      border.push([r, g, b]);
    }
  }
  const sortedBuckets = [...histogram.values()].sort((a, b) => b.count - a.count);
  const colors: RgbColor[] = [];
  for (const { count, r, g, b } of sortedBuckets) {
    const color: RgbColor = [Math.round(r / count), Math.round(g / count), Math.round(b / count)];
    if (colors.every((other) => colorDist(color, other) >= 28)) colors.push(color);
    if (colors.length === 6) break;
  }
  const votes = colors.map(() => 0);
  for (const pixel of border) {
    const distances = colors.map((color) => colorDist(pixel, color));
    votes[distances.indexOf(Math.min(...distances))]!++;
  }
  const background = colors[votes.indexOf(Math.max(...votes))]!;
  const bgLuma = colorLuma(background);

  let bestVibrant: { color: RgbColor; score: number } | undefined;
  for (const { count, r, g, b } of sortedBuckets) {
    if (count < 2) continue;
    const color: RgbColor = [Math.round(r / count), Math.round(g / count), Math.round(b / count)];
    const distBg = colorDist(color, background);
    const ch = colorChroma(color);
    const sat = colorSaturation(color);
    const luma = colorLuma(color);
    if (distBg >= 42 && ch >= 45 && sat >= 0.3 && (bgLuma < 128 ? luma >= 55 : luma <= 215)) {
      const score = sat * (ch / 255) * Math.min(1, distBg / 160) * count ** 0.25;
      if (!bestVibrant || score > bestVibrant.score) {
        bestVibrant = { color, score };
      }
    }
  }

  let accent = bestVibrant?.color;
  if (accent && colors.length < 6 && colors.every((other) => colorDist(accent!, other) >= 28)) {
    colors.push(accent);
  }
  if (!accent) {
    const fallbackScore = (color: RgbColor) => {
      const distBg = colorDist(color, background);
      const lumaDiff = Math.abs(colorLuma(color) - bgLuma);
      return (
        (distBg / 441.67) * 0.55 +
        (lumaDiff / 255) * 0.25 +
        colorSaturation(color) * (colorChroma(color) / 255) * 0.2
      );
    };
    accent = colors
      .filter((color) => color !== background)
      .sort((a, b) => fallbackScore(b) - fallbackScore(a))[0];
  }

  return {
    dominantColors: colors.map(rgbToHex),
    suggestedBackgroundHex: rgbToHex(background),
    suggestedAccentHex: accent ? rgbToHex(accent) : bgLuma < 128 ? "#FFFFFF" : "#000000",
  };
}

export function computeComposition3x3(luma: Float64Array): {
  compositionGrid3x3: number[];
  focalRegion: FocalRegion;
} {
  const cells = REGIONS.map(() => ({ count: 0, sum: 0, squares: 0, gradient: 0 }));
  for (let i = 0; i < PIXELS; i++) {
    const x = i % SIDE;
    const y = Math.floor(i / SIDE);
    const cell = cells[3 * Math.floor((y * 3) / SIDE) + Math.floor((x * 3) / SIDE)]!;
    const value = luma[i]!;
    const dx = luma[x === SIDE - 1 ? i : i + 1]! - luma[x === 0 ? i : i - 1]!;
    const dy = luma[y === SIDE - 1 ? i : i + SIDE]! - luma[y === 0 ? i : i - SIDE]!;
    cell.count++;
    cell.sum += value;
    cell.squares += value * value;
    cell.gradient += Math.hypot(dx, dy);
  }
  const energy = cells.map(
    ({ count, sum, squares, gradient }) =>
      gradient / count + Math.sqrt(Math.max(0, squares / count - (sum / count) ** 2)),
  );
  const peak = Math.max(...energy);
  const compositionGrid3x3 = energy.map((value) =>
    peak < 0.001 ? 0 : round1((100 * value) / peak),
  );
  return {
    compositionGrid3x3,
    focalRegion: REGIONS[peak < 0.001 ? 4 : energy.indexOf(peak)]!,
  };
}

/**
 * Extracts workspace-free visual tokens (dimensions, aspectRatio, palette, luminance, 3x3 focal map).
 */
export function extractPlatformImageVisualTokens(imagePath: string): PlatformImageVisualTokens {
  const { width, height } = probeImageDimensions(imagePath);
  const divisor = gcd(width, height);
  const { rgb, luma } = readImagePixels64x64(imagePath);
  const palette = extractPaletteFromRgb64(rgb);
  let sum = 0;
  for (let i = 0; i < luma.length; i++) sum += luma[i]!;
  const avg = sum / luma.length;
  let variance = 0;
  for (let i = 0; i < luma.length; i++) variance += (luma[i]! - avg) ** 2;
  const std = Math.sqrt(variance / luma.length);
  const comp = computeComposition3x3(luma);
  return {
    width,
    height,
    aspectRatio: `${width / divisor}:${height / divisor}`,
    ...palette,
    averageLuminance: round1(avg),
    contrastSpread: round1(std),
    ...comp,
  };
}

function pearsonCorrelation(a: ArrayLike<number>, b: ArrayLike<number>): number {
  const n = Math.min(a.length, b.length);
  if (n === 0) return 0;
  let sumA = 0;
  let sumB = 0;
  for (let i = 0; i < n; i++) {
    sumA += a[i]!;
    sumB += b[i]!;
  }
  const meanA = sumA / n;
  const meanB = sumB / n;
  let num = 0;
  let denA = 0;
  let denB = 0;
  for (let i = 0; i < n; i++) {
    const da = a[i]! - meanA;
    const db = b[i]! - meanB;
    num += da * db;
    denA += da * da;
    denB += db * db;
  }
  const denom = Math.sqrt(denA * denB);
  return denom < 1e-9 ? 1 : Math.max(-1, Math.min(1, num / denom));
}

function parseHexColor(hexStr: string): RgbColor {
  const clean = hexStr.replace(/^#/, "");
  return [
    Number.parseInt(clean.slice(0, 2), 16) || 0,
    Number.parseInt(clean.slice(2, 4), 16) || 0,
    Number.parseInt(clean.slice(4, 6), 16) || 0,
  ];
}

/**
 * Computes workspace-free visual alignment metrics between two local images.
 */
export function computeImagePairAlignmentMetrics(
  imagePathA: string,
  imagePathB: string,
): ImagePairAlignmentMetrics {
  const a = readImagePixels64x64(imagePathA);
  const b = readImagePixels64x64(imagePathB);
  let diffSum = 0;
  for (let i = 0; i < a.rgb.length; i++) {
    diffSum += Math.abs(a.rgb[i]! - b.rgb[i]!);
  }
  const meanAbsRgbDiff = round3(diffSum / a.rgb.length);
  const lumaCorrelation = round3(pearsonCorrelation(a.luma, b.luma));
  const compA = computeComposition3x3(a.luma).compositionGrid3x3;
  const compB = computeComposition3x3(b.luma).compositionGrid3x3;
  const compositionCorrelation = round3(pearsonCorrelation(compA, compB));

  const palA = extractPaletteFromRgb64(a.rgb).dominantColors.map(parseHexColor);
  const palB = extractPaletteFromRgb64(b.rgb).dominantColors.map(parseHexColor);
  const minDists = palA.map((cA) => Math.min(...palB.map((cB) => colorDist(cA, cB))));
  const avgPaletteDist = minDists.length
    ? minDists.reduce((acc, d) => acc + d, 0) / minDists.length
    : 441.67;
  const dominantColorMatchScore = round3(Math.max(0, 1 - avgPaletteDist / 441.67));

  const pixelSim = Math.max(0, 1 - meanAbsRgbDiff / 255);
  const lumaSim = (lumaCorrelation + 1) / 2;
  const compSim = (compositionCorrelation + 1) / 2;
  const overallScore = round3(
    pixelSim * 0.3 + lumaSim * 0.25 + compSim * 0.2 + dominantColorMatchScore * 0.25,
  );
  return {
    meanAbsRgbDiff,
    lumaCorrelation,
    compositionCorrelation,
    dominantColorMatchScore,
    overallScore,
  };
}

/** A row-major difference hash from eight rows of nine area-averaged luma samples. */
export function computeDhash64(grid: ImagePixelGrid64): string {
  const rows = 8;
  const columns = 9;
  const rowHeight = SIDE / rows;
  let hash = 0n;
  for (let row = 0; row < rows; row++) {
    // Center luma around a shared value so uniform rows compare exactly equal.
    const reference = grid.luma[row * rowHeight * SIDE]!;
    let previousMean = 0;
    for (let column = 0; column < columns; column++) {
      const left = Math.floor((column * SIDE) / columns);
      const right = Math.floor(((column + 1) * SIDE) / columns);
      let sum = 0;
      for (let y = row * rowHeight; y < (row + 1) * rowHeight; y++) {
        for (let x = left; x < right; x++) {
          sum += grid.luma[y * SIDE + x]! - reference;
        }
      }
      const mean = sum / ((right - left) * rowHeight);
      if (column > 0) hash = (hash << 1n) | (previousMean > mean ? 1n : 0n);
      previousMean = mean;
    }
  }
  return hash.toString(16).padStart(16, "0");
}

/** Returns Infinity for invalid hex or unequal lengths. Hex digits are case-insensitive. */
export function hammingDistanceHex(a: string, b: string): number {
  if (a.length !== b.length || /[^0-9a-f]/i.test(a) || /[^0-9a-f]/i.test(b)) return Infinity;

  const bitCounts = [0, 1, 1, 2, 1, 2, 2, 3, 1, 2, 2, 3, 2, 3, 3, 4];
  let distance = 0;
  for (let i = 0; i < a.length; i++) {
    const differingBits = Number.parseInt(a[i]!, 16) ^ Number.parseInt(b[i]!, 16);
    distance += bitCounts[differingBits]!;
  }
  return distance;
}

function meanSobelEdgeStrength(luma: Float64Array): number {
  let sum = 0;
  for (let y = 0; y < SIDE; y++) {
    const top = Math.max(0, y - 1) * SIDE;
    const middle = y * SIDE;
    const bottom = Math.min(SIDE - 1, y + 1) * SIDE;
    for (let x = 0; x < SIDE; x++) {
      const left = Math.max(0, x - 1);
      const right = Math.min(SIDE - 1, x + 1);
      const dx =
        luma[top + right]! -
        luma[top + left]! +
        2 * (luma[middle + right]! - luma[middle + left]!) +
        (luma[bottom + right]! - luma[bottom + left]!);
      const dy =
        luma[bottom + left]! -
        luma[top + left]! +
        2 * (luma[bottom + x]! - luma[top + x]!) +
        (luma[bottom + right]! - luma[top + right]!);
      sum += Math.hypot(dx, dy);
    }
  }
  return sum / PIXELS;
}

export function measureEdgeDensityAndDominantRatio(grid: ImagePixelGrid64): {
  meanEdgeStrength: number;
  dominantBinRatio: number;
} {
  const histogram = new Uint16Array(64);
  let dominantCount = 0;
  for (let i = 0; i < grid.rgb.length; i += 3) {
    const r = grid.rgb[i]! >> 6;
    const g = grid.rgb[i + 1]! >> 6;
    const b = grid.rgb[i + 2]! >> 6;
    const bin = (r << 4) | (g << 2) | b;
    dominantCount = Math.max(dominantCount, ++histogram[bin]!);
  }
  return {
    meanEdgeStrength: meanSobelEdgeStrength(grid.luma),
    dominantBinRatio: dominantCount / PIXELS,
  };
}

export function detectOccluderWipeFrame(
  candidate: ImagePixelGrid64,
  neighbors: readonly ImagePixelGrid64[],
): { isWipe: boolean; edgeDropRatio: number; dominantBinRatio: number; reason?: string } {
  const { meanEdgeStrength, dominantBinRatio } = measureEdgeDensityAndDominantRatio(candidate);
  const neighborMeanEdge =
    neighbors.length === 0
      ? 0
      : neighbors.reduce((sum, grid) => sum + meanSobelEdgeStrength(grid.luma), 0) /
        neighbors.length;
  const edgeDropRatio =
    neighborMeanEdge > 0 ? Math.max(0, 1 - meanEdgeStrength / neighborMeanEdge) : 0;
  const isWipe = meanEdgeStrength < neighborMeanEdge * 0.35 && dominantBinRatio > 0.55;
  const result = { isWipe, edgeDropRatio, dominantBinRatio };
  if (!isWipe) return result;
  return {
    ...result,
    reason: "Edge strength dropped by over 65% and one color bin covers over 55% of the frame",
  };
}

export const MEDIUM_FRAME_WIDTH = 256;
export const MEDIUM_FRAME_HEIGHT = 144;

export interface MediumRgbFrame {
  width: number;
  height: number;
  rgb: Buffer;
  luma: Float32Array;
  sat: Float32Array;
}

export interface IntraShotRevealEventMetrics {
  tOffsetSec: number;
  regionHint: string;
  dominantHueChange?: string;
  edgeSharpness: number;
  attackFrames?: number;
  areaDeltaRatio: number;
}

export type InferredStructureGrammar =
  | "sweep_axis"
  | "center_out"
  | "perimeter_then_core"
  | "bottom_up_tiers"
  | "element_stagger"
  | "split_half"
  | "progressive_unknown";

export interface IntraShotSequenceMetrics {
  isProgressiveReveal: boolean;
  detectedStructureGrammar: InferredStructureGrammar;
  events: IntraShotRevealEventMetrics[];
  meanEdgeSharpness: number;
  discreteStepCount: number;
  activationCurve: number[];
  quadActivationCurves: number[][];
}

export interface RevealFidelityMetrics {
  activationCurveCorrelation: number;
  edgeSharpnessRef: number;
  edgeSharpnessCandidate: number;
  edgeSharpnessMatch: number;
  discreteStepCountRef: number;
  discreteStepCountCandidate: number;
  stepCountDelta: number;
  score: number;
  warning?: string;
}

function validFrameSize(width: number, height: number): boolean {
  return (
    Number.isInteger(width) &&
    width > 0 &&
    Number.isInteger(height) &&
    height > 0 &&
    Number.isSafeInteger(width * height * 3)
  );
}

export function buildMediumRgbFrameFromRaw(
  rgb: Buffer,
  width = MEDIUM_FRAME_WIDTH,
  height = MEDIUM_FRAME_HEIGHT,
): MediumRgbFrame {
  if (!validFrameSize(width, height) || rgb.length !== width * height * 3) {
    throw new RangeError("Expected one complete RGB24 frame with positive integer dimensions.");
  }
  const luma = new Float32Array(width * height);
  const sat = new Float32Array(width * height);
  for (let i = 0; i < luma.length; i++) {
    const r = rgb[3 * i]!;
    const g = rgb[3 * i + 1]!;
    const b = rgb[3 * i + 2]!;
    const max = Math.max(r, g, b);
    luma[i] = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    sat[i] = max === 0 ? 0 : (max - Math.min(r, g, b)) / max;
  }
  return { width, height, rgb, luma, sat };
}

export function decodeMediumRgbFrame(
  mediaPath: string,
  timeSec: number,
  width = MEDIUM_FRAME_WIDTH,
  height = MEDIUM_FRAME_HEIGHT,
): MediumRgbFrame | undefined {
  if (!Number.isFinite(timeSec) || !validFrameSize(width, height)) return undefined;
  const result = runFfmpegSync(
    [
      "-hide_banner",
      "-nostdin",
      "-v",
      "error",
      "-ss",
      Math.max(0, timeSec).toFixed(4),
      "-threads",
      "1",
      "-i",
      path.resolve(mediaPath),
      "-frames:v",
      "1",
      "-vf",
      `scale=${width}:${height}:flags=area`,
      "-threads",
      "1",
      "-f",
      "rawvideo",
      "-pix_fmt",
      "rgb24",
      "pipe:1",
    ],
    { maxBuffer: Math.max(1024 * 1024, width * height * 3) },
  );
  if (
    result.status !== 0 ||
    !Buffer.isBuffer(result.stdout) ||
    result.stdout.length !== width * height * 3
  ) {
    return undefined;
  }
  return buildMediumRgbFrameFromRaw(result.stdout, width, height);
}

/**
 * Decode `count` evenly spaced medium-resolution RGB24 frames inside `[startSec, endSec]`
 * in a single FFmpeg pass (8x–15x faster than per-frame `-ss` spawns).
 */
export function decodeMediumRgbFrameSeries(
  mediaPath: string,
  startSec: number,
  endSec: number,
  count: number,
  width = MEDIUM_FRAME_WIDTH,
  height = MEDIUM_FRAME_HEIGHT,
): Array<{ tOffsetSec: number; frame: MediumRgbFrame }> {
  const safeCount = Math.max(1, Math.min(32, Math.round(count)));
  const span = endSec - startSec;
  if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || span <= 0.04) return [];
  if (!validFrameSize(width, height)) return [];
  const frameBytes = width * height * 3;
  const targetFps = Math.max(0.1, safeCount / span);
  const result = runFfmpegSync(
    [
      "-hide_banner",
      "-nostdin",
      "-v",
      "error",
      "-ss",
      Math.max(0, startSec).toFixed(4),
      "-t",
      span.toFixed(4),
      "-threads",
      "1",
      "-i",
      path.resolve(mediaPath),
      "-vf",
      `fps=${targetFps.toFixed(4)},scale=${width}:${height}:flags=area`,
      "-frames:v",
      String(safeCount),
      "-threads",
      "1",
      "-f",
      "rawvideo",
      "-pix_fmt",
      "rgb24",
      "pipe:1",
    ],
    { maxBuffer: Math.max(4 * 1024 * 1024, frameBytes * safeCount) },
  );
  if (result.status !== 0 || !Buffer.isBuffer(result.stdout)) return [];
  const decodedCount = Math.floor(result.stdout.length / frameBytes);
  const frames: Array<{ tOffsetSec: number; frame: MediumRgbFrame }> = [];
  for (let i = 0; i < decodedCount; i++) {
    const slice = result.stdout.subarray(i * frameBytes, (i + 1) * frameBytes);
    const tOffsetSec = decodedCount > 1 ? (i * span) / (decodedCount - 1) : 0;
    frames.push({
      tOffsetSec: Math.round(tOffsetSec * 1000) / 1000,
      frame: buildMediumRgbFrameFromRaw(slice, width, height),
    });
  }
  return frames;
}

const ACTIVATION_THRESHOLD = 0.1;
const HUE_BUCKETS = [
  "crimson",
  "warm-gold",
  "emerald",
  "cyan",
  "cobalt-blue",
  "violet",
  "magenta",
] as const;

function hueBucket(rgb: Buffer, pixel: number): number {
  const r = rgb[3 * pixel]!;
  const g = rgb[3 * pixel + 1]!;
  const b = rgb[3 * pixel + 2]!;
  const max = Math.max(r, g, b);
  const chroma = max - Math.min(r, g, b);
  if (chroma === 0) return 0;
  const sector =
    max === r ? (g - b) / chroma : max === g ? 2 + (b - r) / chroma : 4 + (r - g) / chroma;
  const hue = (sector * 60 + 360) % 360;
  if (hue < 20 || hue >= 345) return 0;
  if (hue < 75) return 1;
  if (hue < 165) return 2;
  if (hue < 200) return 3;
  if (hue < 260) return 4;
  return hue < 295 ? 5 : 6;
}

function measureActivationEdge(activation: Float32Array, width: number, height: number): number {
  // Suppress pixel-scale texture so the gradient reflects the mask boundary.
  const horizontal = new Float32Array(activation.length);
  const map = new Float32Array(activation.length);
  for (let i = 0; i < activation.length; i++) {
    const x = i % width;
    horizontal[i] =
      (activation[x > 0 ? i - 1 : i]! + activation[i]! + activation[x < width - 1 ? i + 1 : i]!) /
      3;
  }
  for (let i = 0; i < map.length; i++) {
    map[i] =
      (horizontal[i >= width ? i - width : i]! +
        horizontal[i]! +
        horizontal[i + width < map.length ? i + width : i]!) /
      3;
  }
  const histogram = new Uint32Array(21);
  let activeCount = 0;
  let borderCount = 0;
  let slopeSum = 0;
  for (let i = 0; i < map.length; i++) {
    const value = map[i]!;
    if (value < ACTIVATION_THRESHOLD) continue;
    histogram[Math.floor(value * 20)]!++;
    activeCount++;
    const x = i % width;
    const y = Math.floor(i / width);
    if (
      (x === 0 || map[i - 1]! >= ACTIVATION_THRESHOLD) &&
      (x === width - 1 || map[i + 1]! >= ACTIVATION_THRESHOLD) &&
      (y === 0 || map[i - width]! >= ACTIVATION_THRESHOLD) &&
      (y === height - 1 || map[i + width]! >= ACTIVATION_THRESHOLD)
    )
      continue;

    // Measure across six pixels at the contour so a few antialiased pixels still read as crisp.
    const dx = map[i + Math.min(3, width - 1 - x)]! - map[i - Math.min(3, x)]!;
    const dy = map[i + Math.min(3, height - 1 - y) * width]! - map[i - Math.min(3, y) * width]!;
    slopeSum += Math.hypot(dx, dy);
    borderCount++;
  }
  if (borderCount === 0) return 0;
  // A high percentile estimates the activation peak without letting a few hot pixels set the scale.
  let peakBin = histogram.length - 1;
  for (let remaining = 0; peakBin > 2; peakBin--) {
    remaining += histogram[peakBin]!;
    if (remaining >= activeCount * 0.1) break;
  }
  return Math.min(1, (1.1 * slopeSum) / (borderCount * ((peakBin + 0.5) / 20)));
}

interface RevealRegion {
  x: number;
  y: number;
  center: number;
  perimeter: number;
  radius: number;
  left: number;
  top: number;
}

function describeRevealRegion(region: RevealRegion): string {
  const { x, y, center, perimeter, left, top } = region;
  if (perimeter >= 0.65 && center <= 0.1 && Math.hypot(x - 0.5, y - 0.5) < 0.18) return "perimeter";
  if (left >= 0.85 && Math.abs(y - 0.5) < 0.18) return "left-half";
  if (left <= 0.15 && Math.abs(y - 0.5) < 0.18) return "right-half";
  if (top >= 0.85 && Math.abs(x - 0.5) < 0.18) return "top-band";
  if (top <= 0.15 && Math.abs(x - 0.5) < 0.18) return "bottom-band";
  return REGIONS[Math.floor(y * 3) * 3 + Math.floor(x * 3)]!;
}

interface RevealTransition {
  event: IntraShotRevealEventMetrics;
  region: RevealRegion;
  sampleIndex: number;
  activeFraction: number;
  lostFraction: number;
}

function inferStructureGrammar(transitions: RevealTransition[]): InferredStructureGrammar {
  const first = transitions[0];
  const last = transitions.at(-1);
  if (!first || !last || first === last) return "progressive_unknown";

  const a = first.region;
  const b = last.region;
  const reachesOppositeHalf = (start: number, end: number) => Math.abs(start - end) >= 0.7;
  if (
    transitions.length === 2 &&
    transitions.every(({ event }) => event.areaDeltaRatio >= 0.3 && event.edgeSharpness >= 0.55) &&
    ((reachesOppositeHalf(a.left, b.left) && Math.abs(a.y - b.y) < 0.18) ||
      (reachesOppositeHalf(a.top, b.top) && Math.abs(a.x - b.x) < 0.18))
  )
    return "split_half";
  if (a.center >= 0.35 && a.radius < 0.24 && b.radius - a.radius >= 0.12) return "center_out";
  if (first.event.regionHint === "perimeter" && b.center >= 0.25) return "perimeter_then_core";

  const trend = (axis: "x" | "y", direction: number) => {
    const crossAxis = axis === "x" ? "y" : "x";
    const span = (b[axis] - a[axis]) * direction;
    const across = transitions.map(({ region }) => region[crossAxis]);
    return (
      span >= 0.22 &&
      Math.max(...across) - Math.min(...across) <= Math.max(0.18, span * 0.65) &&
      transitions
        .slice(1)
        .every(({ region }, i) => (region[axis] - transitions[i]!.region[axis]) * direction > 0.025)
    );
  };
  if (trend("y", -1)) return "bottom_up_tiers";
  if (trend("x", Math.sign(b.x - a.x)) || trend("y", 1)) return "sweep_axis";
  if (
    new Set(transitions.map(({ event }) => event.regionHint)).size >= 3 &&
    transitions.filter(({ event }) => event.areaDeltaRatio < 0.25).length > transitions.length / 2
  )
    return "element_stagger";
  return "progressive_unknown";
}

export function analyzeIntraShotSequence(
  frames: ReadonlyArray<{ tOffsetSec: number; frame: MediumRgbFrame }>,
  fps?: number,
): IntraShotSequenceMetrics {
  const activationCurve: number[] = [];
  const quadActivationCurves: number[][] = [[], [], [], []];
  const transitions: RevealTransition[] = [];
  const baseline = frames[0]?.frame;
  let totalGained = 0;
  let totalLost = 0;
  let maxSingleStep = 0;
  let netSaturation = 0;
  let snapSatPixels = 0;
  let changedSatPixels = 0;
  if (baseline) {
    const { width, height } = baseline;
    const pixels = width * height;
    const activation = new Float32Array(pixels);
    const activeFromBaseline = new Uint8Array(pixels);
    const leftWidth = Math.floor(width / 2);
    const topHeight = Math.floor(height / 2);
    const quadrantAreas = [
      leftWidth * topHeight,
      (width - leftWidth) * topHeight,
      leftWidth * (height - topHeight),
      (width - leftWidth) * (height - topHeight),
    ];
    activationCurve.push(0);
    for (const curve of quadActivationCurves) curve.push(0);

    for (let t = 1; t < frames.length; t++) {
      const { frame, tOffsetSec } = frames[t]!;
      const previous = frames[t - 1]!;
      if (frame.width !== width || frame.height !== height)
        throw new RangeError("Intra-shot frames must share dimensions.");

      const quadrants = [0, 0, 0, 0];
      const hues = new Float64Array(HUE_BUCKETS.length);
      const region: RevealRegion = {
        x: 0,
        y: 0,
        center: 0,
        perimeter: 0,
        radius: 0,
        left: 0,
        top: 0,
      };
      let changed = 0;
      let gained = 0;
      let lost = 0;
      let deltaSatSum = 0;
      let regionWeight = 0;
      for (let i = 0; i < pixels; i++) {
        const x = ((i % width) + 0.5) / width;
        const y = (Math.floor(i / width) + 0.5) / height;
        const sat = frame.sat[i]!;
        const deltaS = sat - previous.frame.sat[i]!;
        const deltaL = Math.abs(frame.luma[i]! - previous.frame.luma[i]!) / 255;
        const delta = Math.max(deltaS, 0.75 * deltaL);
        activation[i] = delta;
        deltaSatSum += deltaS;
        if (deltaS >= 0.03) changedSatPixels++;
        if (deltaS >= 0.14) snapSatPixels++;
        const active =
          (sat >= 0.14 && sat - baseline.sat[i]! >= 0.08) ||
          Math.abs(frame.luma[i]! - baseline.luma[i]!) / 255 >= 0.08;
        const newlyActive = active && activeFromBaseline[i] === 0;
        if (newlyActive) gained++;
        if (!active && activeFromBaseline[i] === 1) lost++;
        activeFromBaseline[i] = Number(active);
        if (active) quadrants[Number(y >= 0.5) * 2 + Number(x >= 0.5)]!++;

        const changedNow = delta >= ACTIVATION_THRESHOLD;
        if (changedNow) changed++;
        const weight = changedNow ? 1 : newlyActive ? 0.5 : 0;
        if (weight === 0) continue;
        regionWeight += weight;
        region.x += x * weight;
        region.y += y * weight;
        region.radius += Math.hypot(x - 0.5, y - 0.5) * weight;
        if (x < 0.5) region.left += weight;
        if (y < 0.5) region.top += weight;
        if (Math.abs(x - 0.5) < 0.2 && Math.abs(y - 0.5) < 0.2) region.center += weight;
        if (x < 0.15 || x > 0.85 || y < 0.15 || y > 0.85) region.perimeter += weight;
        if (sat >= 0.14 && deltaS >= 0.04) hues[hueBucket(frame.rgb, i)]! += deltaS * weight;
      }

      activationCurve.push(quadrants.reduce((sum, count) => sum + count, 0) / pixels);
      quadActivationCurves.forEach((curve, i) => {
        curve.push(quadrants[i]! / Math.max(1, quadrantAreas[i]!));
      });
      const gainFraction = gained / pixels;
      const lostFraction = lost / pixels;
      const activeFraction = changed / pixels;
      const meanSatGain = deltaSatSum / pixels;
      totalGained += gainFraction;
      totalLost += lostFraction;
      maxSingleStep = Math.max(maxSingleStep, gainFraction, activeFraction);
      netSaturation += meanSatGain;
      if (
        (activeFraction < 0.025 && meanSatGain < 0.015 && gainFraction < 0.025) ||
        regionWeight === 0
      )
        continue;

      for (const key of Object.keys(region) as Array<keyof RevealRegion>)
        region[key] /= regionWeight;
      const huePeak = Math.max(...hues);
      const edgeSharpness = measureActivationEdge(activation, width, height);
      const frameInterval = (tOffsetSec - previous.tOffsetSec) * (fps ?? 0);
      transitions.push({
        region,
        sampleIndex: t,
        activeFraction,
        lostFraction,
        event: {
          tOffsetSec,
          regionHint: describeRevealRegion(region),
          dominantHueChange: huePeak > 0 ? HUE_BUCKETS[hues.indexOf(huePeak)]! : "neutral-luma",
          edgeSharpness,
          ...(frameInterval >= 0.75 && frameInterval <= 1.25 ? { attackFrames: 1 } : {}),
          areaDeltaRatio: gainFraction,
        },
      });
    }
  }

  const advances = transitions.filter(
    ({ event, lostFraction }) =>
      event.areaDeltaRatio >= 0.015 && event.areaDeltaRatio > lostFraction,
  );
  const discreteStepCount = advances.filter(({ event, activeFraction, sampleIndex }) => {
    const gain = event.areaDeltaRatio;
    const before = activationCurve[sampleIndex - 1]!;
    const after = activationCurve[sampleIndex]!;
    const nearbyGain = Math.max(
      before - (activationCurve[sampleIndex - 2] ?? before),
      (activationCurve[sampleIndex + 1] ?? after) - after,
    );
    return (
      event.edgeSharpness >= 0.35 &&
      (gain >= 0.03 ||
        (after - before >= 0.02 && activeFraction >= 0.03 && after - before > 1.5 * nearbyGain))
    );
  }).length;
  const finalArea = activationCurve.at(-1) ?? 0;
  const retainsActivation = totalLost <= Math.max(0.04, totalGained * 0.3);
  const isProgressiveReveal =
    advances.length > 0 &&
    retainsActivation &&
    (finalArea >= 0.1 ||
      (discreteStepCount >= 2 && (finalArea >= 0.025 || netSaturation >= 0.02))) &&
    (maxSingleStep < 0.9 || advances.length >= 2);
  const spatialEdgeSharpness =
    advances.length === 0
      ? 0
      : advances.reduce((sum, { event }) => sum + event.edgeSharpness, 0) / advances.length;
  // Blend spatial boundary steepness with temporal snap ratio (binary mask switch vs gradual feather drizzle)
  // when sufficient chroma transitions exist; fall back to spatial edge sharpness on pure-luma reveals.
  const meanEdgeSharpness =
    changedSatPixels >= 200
      ? Math.min(
          1,
          Math.max(0, 0.45 * spatialEdgeSharpness + 0.55 * (snapSatPixels / changedSatPixels)),
        )
      : spatialEdgeSharpness;
  return {
    isProgressiveReveal,
    detectedStructureGrammar: isProgressiveReveal
      ? inferStructureGrammar(advances)
      : "progressive_unknown",
    events: transitions.map(({ event }) => event),
    meanEdgeSharpness,
    discreteStepCount,
    activationCurve,
    quadActivationCurves,
  };
}

function resampleActivationCurve(curve: number[]): number[] {
  return Array.from({ length: 8 }, (_, i) => {
    const sample = (i * Math.max(0, curve.length - 1)) / 7;
    const lo = Math.floor(sample);
    const fraction = sample - lo;
    return (curve[lo] ?? 0) * (1 - fraction) + (curve[Math.ceil(sample)] ?? 0) * fraction;
  });
}

export function compareRevealFidelity(
  ref: IntraShotSequenceMetrics,
  cand: IntraShotSequenceMetrics,
): RevealFidelityMetrics {
  const refCurve = resampleActivationCurve(ref.activationCurve);
  const candCurve = resampleActivationCurve(cand.activationCurve);
  const isFlat = (curve: number[]) => Math.max(...curve) - Math.min(...curve) < 1e-9;
  const refFlat = isFlat(refCurve);
  const candFlat = isFlat(candCurve);
  const activationCurveCorrelation =
    refFlat || candFlat ? Number(refFlat && candFlat) : pearsonCorrelation(refCurve, candCurve);
  const edgeSharpnessRef = ref.meanEdgeSharpness;
  const edgeSharpnessCandidate = cand.meanEdgeSharpness;
  const edgeSharpnessMatch = Math.max(0, 1 - Math.abs(edgeSharpnessRef - edgeSharpnessCandidate));
  const discreteStepCountRef = ref.discreteStepCount;
  const discreteStepCountCandidate = cand.discreteStepCount;
  const stepCountDelta = Math.abs(discreteStepCountRef - discreteStepCountCandidate);
  const stepMatch = Math.max(
    0,
    1 - stepCountDelta / Math.max(2, discreteStepCountRef, discreteStepCountCandidate),
  );
  const warnings: string[] = [];
  if (edgeSharpnessCandidate < edgeSharpnessRef - 0.15) {
    warnings.push(
      "Candidate reveal edges are significantly softer than reference (possible wide feather wash instead of discrete structural masks).",
    );
  }
  if (stepCountDelta >= 2)
    warnings.push(
      `Candidate discrete reveal steps differ (reference ${discreteStepCountRef}, candidate ${discreteStepCountCandidate}).`,
    );
  return {
    activationCurveCorrelation,
    edgeSharpnessRef,
    edgeSharpnessCandidate,
    edgeSharpnessMatch,
    discreteStepCountRef,
    discreteStepCountCandidate,
    stepCountDelta,
    score: 35 * ((activationCurveCorrelation + 1) / 2) + 40 * edgeSharpnessMatch + 25 * stepMatch,
    ...(warnings.length ? { warning: warnings.join(" ") } : {}),
  };
}
