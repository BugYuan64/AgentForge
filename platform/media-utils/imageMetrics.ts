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
