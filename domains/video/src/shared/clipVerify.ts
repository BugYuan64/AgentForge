import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { runFfmpeg, runFfmpegSync, runFfprobe } from "../../../../platform/drivers/ffmpegDriver.js";
import {
  computeDhash64,
  detectOccluderWipeFrame,
  hammingDistanceHex,
} from "../../../../platform/media-utils/imageMetrics.js";
import { shortId } from "./hash.js";
import { composePreviewStrip, type PreviewStripReport } from "./previewInspect.js";
import { readReferencePixels } from "./reference.js";

export const HIGH_DYNAMIC_CAMERA_MOVES: ReadonlySet<string> = new Set([
  "follow_track",
  "dive_drop",
  "fly_through",
  "arc_reveal",
  "orbital_planet",
  "pull_back_reveal",
  "crash_zoom",
  "orbit",
  "crane",
  "whip_pan",
]);

const ClipFrameDiffSchema = z.object({
  timeSec: z.number().nonnegative(),
  yavg: z.number().nonnegative(),
});

export const ClipTemporalMetricsSchema = z.object({
  freezeEvents: z.number().int().nonnegative(),
  frozenRatio: z.number().min(0).max(1),
  sceneChangeCount: z.number().int().nonnegative(),
  sceneChangeTimestamps: z.array(z.number().nonnegative()),
  meanFrameDiff: z.number().nonnegative(),
  maxFrameDiff: z.number().nonnegative(),
  diffSpikeCount: z.number().int().nonnegative(),
  diffSpikeTimestamps: z.array(z.number().nonnegative()),
  flickerScore: z.number().nonnegative(),
  jitterAlert: z.boolean(),
  flickerAlert: z.boolean(),
  frameDiffs: z.array(ClipFrameDiffSchema).optional(),
});
export type ClipTemporalMetrics = z.infer<typeof ClipTemporalMetricsSchema>;

export const ClipAnchorAlignmentSchema = z.object({
  role: z.enum(["first_frame", "last_frame"]),
  refPath: z.string(),
  frameIndex: z.number().int().nonnegative(),
  lumaCorrelation: z.number().min(-1).max(1),
  histogramSimilarity: z.number().min(0).max(1),
  meanRgbDiff: z.number().nonnegative(),
  fidelityScore: z.number().min(0).max(1).optional(),
  aligned: z.boolean(),
  warning: z.string().optional(),
  motionAwareApplied: z.boolean().optional(),
  bestWindowTimeSec: z.number().nonnegative().optional(),
  regionalLumaCorrelation: z.number().min(-1).max(1).optional(),
});
export type ClipAnchorAlignment = z.infer<typeof ClipAnchorAlignmentSchema>;

export const ClipProbeSummarySchema = z.object({
  width: z.number().int().nonnegative(),
  height: z.number().int().nonnegative(),
  fps: z.number().nonnegative(),
  durationSec: z.number().nonnegative(),
  nbFrames: z.number().int().nonnegative(),
  codec: z.string(),
  hasAudio: z.boolean(),
  fileSizeBytes: z.number().int().nonnegative(),
});
export type ClipProbeSummary = z.infer<typeof ClipProbeSummarySchema>;

export const ClipVerifyReportSchema = z.object({
  clipPath: z.string(),
  passed: z.boolean(),
  blockingIssues: z.array(z.string()),
  warnings: z.array(z.string()),
  probe: ClipProbeSummarySchema,
  audioMeanDb: z.number().finite().optional(),
  audioMaxDb: z.number().finite().optional(),
  temporal: ClipTemporalMetricsSchema,
  anchorAlignment: z.array(ClipAnchorAlignmentSchema),
  firstFrameFidelityScore: z.number().min(0).max(1).optional(),
  midClipDriftMaxDist: z.number().int().min(0).max(64).optional(),
  anchorDropped: z.boolean().optional(),
  motionAwareAnchorCheck: z.boolean().optional(),
  stripPath: z.string().optional(),
  stripReport: z.record(z.string(), z.unknown()).optional(),
  checkedAt: z.string(),
});
export type ClipVerifyReport = z.infer<typeof ClipVerifyReportSchema>;

export const DraftFinalConsistencySchema = z.object({
  draftPath: z.string(),
  finalPath: z.string(),
  consistent: z.boolean(),
  samples: z.array(
    z.object({
      position: z.enum(["start", "mid", "end"]),
      lumaCorrelation: z.number().min(-1).max(1),
      histogramSimilarity: z.number().min(0).max(1),
      meanRgbDiff: z.number().nonnegative(),
    }),
  ),
  minHistogramSimilarity: z.number().min(0).max(1),
  maxMeanRgbDiff: z.number().nonnegative(),
  blockingIssues: z.array(z.string()),
  warnings: z.array(z.string()),
  checkedAt: z.string(),
});
export type DraftFinalConsistency = z.infer<typeof DraftFinalConsistencySchema>;

export interface VerifyClipInput {
  clipPath: string;
  expectedDurationSec?: number;
  durationToleranceSec?: number;
  expectedWidth?: number;
  expectedHeight?: number;
  expectedFps?: number;
  requireAudio?: boolean;
  requireSingleTake?: boolean;
  firstFrameRefPath?: string;
  lastFrameRefPath?: string;
  outputDir?: string;
  stripFrameCount?: number;
  skipStrip?: boolean;
  minAnchorSimilarity?: number;
  maxAnchorRgbDiff?: number;
  maxDiffSpikeThreshold?: number;
  /** When true, treat severe first-frame structural anchor drops (e.g. silent server T2V fallback) as blocking. */
  strictFirstFrameAnchor?: boolean;
  cameraMove?: string;
  motionAwareAnchorCheck?: boolean;
}

function parseFrameRate(raw: string | undefined): number {
  if (!raw) return 0;
  const [numStr, denStr] = raw.split("/");
  const num = Number(numStr);
  const den = Number(denStr ?? "1");
  if (!Number.isFinite(num) || !Number.isFinite(den) || den === 0) return 0;
  return Number((num / den).toFixed(3));
}

async function probeClipStrict(clipPath: string): Promise<ClipProbeSummary> {
  const abs = path.resolve(clipPath);
  const stat = fs.statSync(abs, { throwIfNoEntry: false });
  if (!stat?.isFile()) {
    throw new Error(`Clip file not found: ${abs}`);
  }
  const { stdout } = await runFfprobe(
    ["-v", "error", "-show_streams", "-show_format", "-print_format", "json", abs],
    { maxBuffer: 4 * 1024 * 1024 },
  );
  const parsed = JSON.parse(stdout) as {
    streams?: Array<{
      codec_type?: string;
      codec_name?: string;
      width?: number;
      height?: number;
      r_frame_rate?: string;
      avg_frame_rate?: string;
      nb_frames?: string;
      duration?: string;
    }>;
    format?: { duration?: string };
  };
  const video = parsed.streams?.find((s) => s.codec_type === "video");
  if (!video) {
    throw new Error(`No video stream found in clip: ${abs}`);
  }
  const hasAudio = Boolean(parsed.streams?.some((s) => s.codec_type === "audio"));
  const fps = parseFrameRate(video.avg_frame_rate) || parseFrameRate(video.r_frame_rate);
  const durationSec = Number(video.duration ?? parsed.format?.duration ?? "0") || 0;
  const rawFrames = Number(video.nb_frames ?? "0");
  const nbFrames =
    Number.isFinite(rawFrames) && rawFrames > 0
      ? Math.round(rawFrames)
      : fps > 0 && durationSec > 0
        ? Math.max(1, Math.round(durationSec * fps))
        : 0;
  return {
    width: Math.max(0, Math.round(Number(video.width ?? 0))),
    height: Math.max(0, Math.round(Number(video.height ?? 0))),
    fps,
    durationSec: Number(durationSec.toFixed(3)),
    nbFrames,
    codec: video.codec_name ?? "unknown",
    hasAudio,
    fileSizeBytes: stat.size,
  };
}

async function measureClipAudioVolume(
  clipPath: string,
): Promise<Pick<ClipVerifyReport, "audioMeanDb" | "audioMaxDb">> {
  const { stderr } = await runFfmpeg(
    [
      "-hide_banner",
      "-nostdin",
      "-nostats",
      "-loglevel",
      "info",
      "-xerror",
      "-i",
      clipPath,
      "-map",
      "0:a:0",
      "-af",
      "volumedetect",
      "-f",
      "null",
      "-",
    ],
    { maxBuffer: 1024 * 1024, timeoutMs: 10_000 },
  );
  const mean = Number(/mean_volume:\s*([-+\d.]+)\s*dB/.exec(stderr)?.[1]);
  const max = Number(/max_volume:\s*([-+\d.]+)\s*dB/.exec(stderr)?.[1]);
  return {
    ...(Number.isFinite(mean) ? { audioMeanDb: mean } : {}),
    ...(Number.isFinite(max) ? { audioMaxDb: max } : {}),
  };
}

type PixelGrid = { rgb: ArrayLike<number>; luma: ArrayLike<number> };

function compareLuma(a: ArrayLike<number>, b: ArrayLike<number>): number {
  const n = a.length;
  let meanA = 0;
  let meanB = 0;
  for (let i = 0; i < n; i++) {
    meanA += a[i]!;
    meanB += b[i]!;
  }
  meanA /= n;
  meanB /= n;

  let cov = 0;
  let varA = 0;
  let varB = 0;
  for (let i = 0; i < n; i++) {
    const da = a[i]! - meanA;
    const db = b[i]! - meanB;
    cov += da * db;
    varA += da * da;
    varB += db * db;
  }
  if (varA < 1e-6 && varB < 1e-6) {
    return Math.abs(meanA - meanB) < 3 ? 1 : 0;
  }
  if (varA < 1e-6 || varB < 1e-6) return 0;
  return Math.max(-1, Math.min(1, cov / Math.sqrt(varA * varB)));
}

export function comparePixelGridRegions(
  a: PixelGrid,
  b: PixelGrid,
  gridSize = 3,
): { bestRegionLumaCorrelation: number; meanRegionLumaCorrelation: number } {
  const side = Math.round(Math.sqrt(a.luma.length));
  if (side === 0 || side * side !== a.luma.length || b.luma.length !== a.luma.length) {
    return { bestRegionLumaCorrelation: 0, meanRegionLumaCorrelation: 0 };
  }
  const regionsPerSide = Number.isFinite(gridSize)
    ? Math.max(1, Math.min(side, Math.trunc(gridSize)))
    : Math.min(side, 3);
  let bestRegionLumaCorrelation = -1;
  let sum = 0;
  for (let row = 0; row < regionsPerSide; row++) {
    const top = Math.floor((row * side) / regionsPerSide);
    const bottom = Math.floor(((row + 1) * side) / regionsPerSide);
    for (let column = 0; column < regionsPerSide; column++) {
      const left = Math.floor((column * side) / regionsPerSide);
      const right = Math.floor(((column + 1) * side) / regionsPerSide);
      const regionA: number[] = [];
      const regionB: number[] = [];
      for (let y = top; y < bottom; y++) {
        for (let x = left; x < right; x++) {
          const index = y * side + x;
          regionA.push(a.luma[index]!);
          regionB.push(b.luma[index]!);
        }
      }
      const correlation = compareLuma(regionA, regionB);
      bestRegionLumaCorrelation = Math.max(bestRegionLumaCorrelation, correlation);
      sum += correlation;
    }
  }
  return { bestRegionLumaCorrelation, meanRegionLumaCorrelation: sum / regionsPerSide ** 2 };
}

function compareImages(
  a: PixelGrid,
  b: PixelGrid,
): { lumaCorrelation: number; histogramSimilarity: number; meanRgbDiff: number } {
  const n = a.luma.length;
  let rgbDiffSum = 0;
  for (let i = 0; i < a.rgb.length; i++) {
    rgbDiffSum += Math.abs(a.rgb[i]! - b.rgb[i]!);
  }
  const meanRgbDiff = Number((rgbDiffSum / a.rgb.length).toFixed(3));

  const bins = 16;
  const histA = new Float64Array(bins * 3);
  const histB = new Float64Array(bins * 3);
  for (let i = 0; i < n; i++) {
    for (let c = 0; c < 3; c++) {
      const ba = Math.min(bins - 1, Math.floor((a.rgb[i * 3 + c]! / 256) * bins));
      const bb = Math.min(bins - 1, Math.floor((b.rgb[i * 3 + c]! / 256) * bins));
      histA[c * bins + ba]! += 1;
      histB[c * bins + bb]! += 1;
    }
  }
  let intersection = 0;
  for (let i = 0; i < histA.length; i++) {
    intersection += Math.min(histA[i]!, histB[i]!);
  }
  const histogramSimilarity = Math.max(0, Math.min(1, intersection / (n * 3)));

  return {
    lumaCorrelation: Number(compareLuma(a.luma, b.luma).toFixed(4)),
    histogramSimilarity: Number(histogramSimilarity.toFixed(4)),
    meanRgbDiff,
  };
}

type AnchorMetrics = ReturnType<typeof compareImages> & { fidelityScore: number };
type AnchorWindowCandidate = AnchorMetrics & { timeSec: number; regionalLumaCorrelation?: number };

interface MotionAwareAnchorInput {
  frame0Metrics: AnchorMetrics;
  earlyWindowCandidates?: AnchorWindowCandidate[];
  temporal: Pick<
    ClipTemporalMetrics,
    "frozenRatio" | "sceneChangeCount" | "flickerAlert" | "meanFrameDiff"
  >;
  cameraMove?: string;
  motionAwareAnchorCheck?: boolean;
  strictFirstFrameAnchor?: boolean;
  minAnchorSimilarity: number;
  maxAnchorRgbDiff: number;
}

function shouldCheckMotionAwareAnchor(
  input: Pick<
    MotionAwareAnchorInput,
    "cameraMove" | "motionAwareAnchorCheck" | "strictFirstFrameAnchor"
  >,
  temporal: MotionAwareAnchorInput["temporal"],
): boolean {
  const isHighDynamicMove = Boolean(
    input.cameraMove && HIGH_DYNAMIC_CAMERA_MOVES.has(input.cameraMove.trim().toLowerCase()),
  );
  const continuousMotion =
    temporal.frozenRatio < 0.5 &&
    temporal.sceneChangeCount === 0 &&
    !temporal.flickerAlert &&
    temporal.meanFrameDiff >= 1.5;
  return (
    input.strictFirstFrameAnchor !== true &&
    input.motionAwareAnchorCheck !== false &&
    isHighDynamicMove &&
    continuousMotion
  );
}

const clamp01 = (value: number) => Math.max(0, Math.min(1, value));

function scoreAnchorCandidate(candidate: AnchorWindowCandidate): number {
  const luma = Math.max(
    candidate.lumaCorrelation,
    candidate.regionalLumaCorrelation ?? candidate.lumaCorrelation,
  );
  return (
    0.45 * clamp01(luma) +
    0.35 * candidate.histogramSimilarity +
    0.2 * clamp01(1 - candidate.meanRgbDiff / 128)
  );
}

export function evaluateMotionAwareAnchor(input: MotionAwareAnchorInput): {
  aligned: boolean;
  anchorDropped: boolean;
  warning: string | undefined;
  motionAwareApplied: boolean;
  bestWindowTimeSec: number | undefined;
  regionalLumaCorrelation: number | undefined;
} {
  const { frame0Metrics, temporal, minAnchorSimilarity, maxAnchorRgbDiff } = input;
  const { histogramSimilarity, meanRgbDiff, lumaCorrelation, fidelityScore } = frame0Metrics;
  const colorAligned =
    histogramSimilarity >= minAnchorSimilarity && meanRgbDiff <= maxAnchorRgbDiff;
  const structuralDropped = lumaCorrelation < 0.35 || fidelityScore < 0.58;
  const anchorDropped = !colorAligned || structuralDropped;

  if (shouldCheckMotionAwareAnchor(input, temporal)) {
    let best: AnchorWindowCandidate = { ...frame0Metrics, timeSec: 0 };
    let bestScore = scoreAnchorCandidate(best);
    for (const candidate of input.earlyWindowCandidates ?? []) {
      const score = scoreAnchorCandidate(candidate);
      if (score > bestScore) {
        best = candidate;
        bestScore = score;
      }
    }
    const retained =
      best.histogramSimilarity >= Math.max(0.4, minAnchorSimilarity - 0.08) &&
      best.meanRgbDiff <= maxAnchorRgbDiff + 15 &&
      ((best.regionalLumaCorrelation ?? -1) >= 0.42 ||
        best.lumaCorrelation >= 0.35 ||
        best.fidelityScore >= 0.58);
    let warning: string | undefined;
    if (!retained) {
      warning = `Motion-aware anchor check found insufficient color or structural agreement across the early window (best at ${best.timeSec}s, histogramSimilarity=${best.histogramSimilarity}, meanRgbDiff=${best.meanRgbDiff}, lumaCorrelation=${best.lumaCorrelation}, regionalLumaCorrelation=${best.regionalLumaCorrelation ?? "unavailable"}, fidelityScore=${best.fidelityScore}).`;
    } else if (anchorDropped) {
      warning = `Motion-aware anchor check retained the first-frame anchor at ${best.timeSec}s after frame 0 flagged drift (histogramSimilarity=${histogramSimilarity}, lumaCorrelation=${lumaCorrelation}, meanRgbDiff=${meanRgbDiff}, fidelityScore=${fidelityScore}).`;
    }
    return {
      aligned: retained || colorAligned,
      anchorDropped: !retained,
      warning,
      motionAwareApplied: true,
      bestWindowTimeSec: best.timeSec,
      regionalLumaCorrelation: best.regionalLumaCorrelation,
    };
  }

  let warning: string | undefined;
  if (!colorAligned) {
    warning = `First frame drifted from anchor (histogramSimilarity=${histogramSimilarity}, lumaCorrelation=${lumaCorrelation}, meanRgbDiff=${meanRgbDiff}, fidelityScore=${fidelityScore}).`;
  } else if (structuralDropped) {
    warning = `First-frame structural anchor dropped (lumaCorrelation=${lumaCorrelation}, fidelityScore=${fidelityScore}): provider may have silently downgraded i2v to t2v.`;
  } else if (fidelityScore < 0.65) {
    warning = `First frame fidelity below ideal threshold (firstFrameFidelityScore=${fidelityScore} < 0.65).`;
  }
  return {
    aligned: colorAligned && (input.strictFirstFrameAnchor !== true || !structuralDropped),
    anchorDropped,
    warning,
    motionAwareApplied: false,
    bestWindowTimeSec: undefined,
    regionalLumaCorrelation: undefined,
  };
}

async function extractFramePng(
  clipPath: string,
  targetPath: string,
  options: { timeSec?: number; fromEndSec?: number },
): Promise<void> {
  const args = ["-hide_banner", "-loglevel", "error", "-nostdin", "-y"];
  if (options.fromEndSec !== undefined) {
    args.push("-sseof", `-${Math.max(0.05, options.fromEndSec).toFixed(3)}`);
  } else if (options.timeSec !== undefined && options.timeSec > 0) {
    args.push("-ss", options.timeSec.toFixed(3));
  }
  args.push("-i", path.resolve(clipPath), "-frames:v", "1", path.resolve(targetPath));
  await runFfmpeg(args, { maxBuffer: 4 * 1024 * 1024 });
}

function temporalFilterArgs(clipPath: string): string[] {
  return [
    "-hide_banner",
    "-nostdin",
    "-loglevel",
    "info",
    "-i",
    path.resolve(clipPath),
    "-map",
    "0:v:0",
    "-an",
    "-vf",
    "freezedetect=n=-60dB:d=0.5,scdet=t=12,tblend=all_mode=difference,signalstats,metadata=print:key=lavfi.signalstats.YAVG",
    "-f",
    "null",
    "-",
  ];
}

export function computeTemporalFlicker(diffs: readonly (number | undefined)[]) {
  let diffCount = 0;
  let diffSum = 0;
  let pairCount = 0;
  let secondOrderSum = 0;
  let previous: number | undefined;
  for (const value of diffs) {
    if (value !== undefined) {
      diffCount++;
      diffSum += value;
      if (previous !== undefined) {
        pairCount++;
        secondOrderSum += Math.abs(value - previous);
      }
    }
    previous = value;
  }
  const meanFrameDiff = diffCount ? diffSum / diffCount : 0;
  const flickerScore = pairCount ? secondOrderSum / pairCount : 0;
  const strobeFlicker = diffCount >= 3 && meanFrameDiff >= 45;
  return { meanFrameDiff, flickerScore, flickerAlert: flickerScore >= 6 || strobeFlicker };
}

function parseTemporalStderr(
  stderr: string,
  durationSec: number,
  fps: number,
  maxDiffSpikeThreshold?: number,
  includeFrameDiffs?: boolean,
): ClipTemporalMetrics {
  let freezeEvents = 0;
  let totalFrozenSec = 0;
  let openFreezeStart: number | undefined;
  const sceneChangeTimestamps: number[] = [];
  const frameDiffs: Array<{ timeSec: number; yavg: number }> = [];
  let currentPtsTime = 0;

  for (const line of stderr.split(/\r?\n/)) {
    const freezeStartMatch = line.match(/freeze_start:\s*([0-9.]+)/);
    if (freezeStartMatch) {
      freezeEvents += 1;
      openFreezeStart = Number(freezeStartMatch[1]);
    }
    const freezeDurMatch = line.match(/freeze_duration:\s*([0-9.]+)/);
    if (freezeDurMatch) {
      totalFrozenSec += Number(freezeDurMatch[1]);
      openFreezeStart = undefined;
    }
    const scdMatch = line.match(/lavfi\.scd\.time:\s*([0-9.]+)/);
    if (scdMatch) {
      sceneChangeTimestamps.push(Number(Number(scdMatch[1]).toFixed(3)));
    }
    const ptsMatch = line.match(/pts_time:\s*([\d.eE+-]+)/);
    if (ptsMatch) {
      currentPtsTime = Number(ptsMatch[1]);
    }
    const yavgMatch = line.match(/lavfi\.signalstats\.YAVG=([0-9.]+)/);
    if (yavgMatch) {
      frameDiffs.push({
        timeSec: Math.max(0, currentPtsTime),
        yavg: Number(yavgMatch[1]),
      });
    }
  }
  if (openFreezeStart !== undefined && durationSec > openFreezeStart) {
    totalFrozenSec += durationSec - openFreezeStart;
  }

  const safeFps = fps > 0 ? fps : 24;
  const diffs = frameDiffs.map((d) => d.yavg);
  const { meanFrameDiff, flickerScore, flickerAlert } = computeTemporalFlicker(diffs);
  const maxFrameDiff = diffs.reduce((max, value) => Math.max(max, value), 0);
  const spikeThreshold = maxDiffSpikeThreshold ?? Math.max(12, meanFrameDiff * 3 + 6);
  const diffSpikeTimestamps = frameDiffs
    .filter((entry) => entry.yavg > spikeThreshold)
    .map((entry, idx) => {
      const timeSec = Number(entry.timeSec.toFixed(3));
      return timeSec > 0 ? timeSec : Number((idx / safeFps).toFixed(3));
    });

  const frozenRatio = durationSec > 0 ? Math.min(1, totalFrozenSec / durationSec) : 0;
  const sceneChangeCount = sceneChangeTimestamps.length;
  const diffSpikeCount = diffSpikeTimestamps.length;
  const jitterAlert = sceneChangeCount > 0 || diffSpikeCount >= 2 || maxFrameDiff >= 38;

  return {
    freezeEvents,
    frozenRatio: Number(frozenRatio.toFixed(4)),
    sceneChangeCount,
    sceneChangeTimestamps: sceneChangeTimestamps.slice(0, 24),
    meanFrameDiff: Number(meanFrameDiff.toFixed(3)),
    maxFrameDiff: Number(maxFrameDiff.toFixed(3)),
    diffSpikeCount,
    diffSpikeTimestamps: diffSpikeTimestamps.slice(0, 24),
    flickerScore: Number(flickerScore.toFixed(3)),
    jitterAlert,
    flickerAlert,
    ...(includeFrameDiffs ? { frameDiffs } : {}),
  };
}

export async function analyzeTemporalMetrics(
  clipPath: string,
  durationSec: number,
  fps: number,
  maxDiffSpikeThreshold?: number,
  options?: { includeFrameDiffs?: boolean },
): Promise<ClipTemporalMetrics> {
  const { stderr } = await runFfmpeg(temporalFilterArgs(clipPath), {
    maxBuffer: 16 * 1024 * 1024,
  });
  return parseTemporalStderr(
    stderr,
    durationSec,
    fps,
    maxDiffSpikeThreshold,
    options?.includeFrameDiffs,
  );
}

export function analyzeTemporalMetricsSync(
  clipPath: string,
  durationSec: number,
  fps: number,
  maxDiffSpikeThreshold?: number,
  options?: { includeFrameDiffs?: boolean },
): ClipTemporalMetrics {
  const result = runFfmpegSync(temporalFilterArgs(clipPath), {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `FFmpeg temporal analysis failed (exit ${result.status}): ${String(result.stderr ?? "").slice(0, 300)}`,
    );
  }
  return parseTemporalStderr(
    String(result.stderr ?? ""),
    durationSec,
    fps,
    maxDiffSpikeThreshold,
    options?.includeFrameDiffs,
  );
}

export async function verifyClipFile(input: VerifyClipInput): Promise<ClipVerifyReport> {
  const clipPath = path.resolve(input.clipPath);
  const probe = await probeClipStrict(clipPath);
  const blockingIssues: string[] = [];
  const warnings: string[] = [];

  if (probe.fileSizeBytes === 0) blockingIssues.push("Clip file is empty (0 bytes).");
  if (probe.width <= 0 || probe.height <= 0) {
    blockingIssues.push("Clip reports invalid video dimensions.");
  }
  if (probe.durationSec <= 0) {
    blockingIssues.push("Clip reports non-positive duration.");
  }
  if (input.expectedWidth && probe.width !== input.expectedWidth) {
    blockingIssues.push(`Width mismatch: expected ${input.expectedWidth}, got ${probe.width}.`);
  }
  if (input.expectedHeight && probe.height !== input.expectedHeight) {
    blockingIssues.push(`Height mismatch: expected ${input.expectedHeight}, got ${probe.height}.`);
  }
  if (input.expectedFps && Math.abs(probe.fps - input.expectedFps) > 1.5) {
    warnings.push(`FPS differs from target: expected ${input.expectedFps}, got ${probe.fps}.`);
  }
  if (input.expectedDurationSec !== undefined) {
    const tol = input.durationToleranceSec ?? 0.6;
    if (Math.abs(probe.durationSec - input.expectedDurationSec) > tol) {
      warnings.push(
        `Duration differs from target: expected ${input.expectedDurationSec}s ±${tol}s, got ${probe.durationSec}s.`,
      );
    }
  }
  if (input.requireAudio && !probe.hasAudio) {
    blockingIssues.push("Clip is missing required audio stream.");
  }
  let audioVolume: Awaited<ReturnType<typeof measureClipAudioVolume>> = {};
  if (probe.hasAudio) {
    try {
      audioVolume = await measureClipAudioVolume(clipPath);
    } catch {
      warnings.push("Native audio loudness diagnostics unavailable.");
    }
  }

  const temporal = await analyzeTemporalMetrics(
    clipPath,
    probe.durationSec,
    probe.fps,
    input.maxDiffSpikeThreshold,
  );
  if (temporal.frozenRatio >= 0.8 && probe.durationSec >= 1) {
    blockingIssues.push(
      `Clip is severely frozen (${Math.round(temporal.frozenRatio * 100)}% frozen frames).`,
    );
  } else if (temporal.freezeEvents > 0) {
    warnings.push(
      `Detected ${temporal.freezeEvents} freeze interval(s) (${Math.round(temporal.frozenRatio * 100)}% of clip).`,
    );
  }
  if (temporal.sceneChangeCount > 0) {
    const message = `Detected ${temporal.sceneChangeCount} abrupt scene change(s) at ${temporal.sceneChangeTimestamps.join("s, ")}s.`;
    if (input.requireSingleTake) {
      blockingIssues.push(`Single-take clip contains jump cuts. ${message}`);
    } else {
      warnings.push(message);
    }
  }
  if (temporal.jitterAlert) {
    warnings.push(
      `Temporal jitter alert: maxFrameDiff=${temporal.maxFrameDiff}, spikes=${temporal.diffSpikeCount}, sceneChanges=${temporal.sceneChangeCount}.`,
    );
  }
  if (temporal.flickerAlert) {
    warnings.push(`Temporal flicker alert: flickerScore=${temporal.flickerScore} (>= 6.0).`);
  }

  const minAnchor = input.minAnchorSimilarity ?? 0.45;
  const maxAnchorRgbDiff = input.maxAnchorRgbDiff ?? 85;
  const motionAwareAnchorCheck =
    input.motionAwareAnchorCheck ?? input.strictFirstFrameAnchor !== true;
  const anchorAlignment: ClipAnchorAlignment[] = [];
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vc-clip-verify-"));
  const extractedFrames = new Map<number, string>();
  const getFrame = async (timeSec: number) => {
    const time = Number(timeSec.toFixed(3));
    const existing = extractedFrames.get(time);
    if (existing) return existing;
    const imagePath = path.join(tmpDir, `frame-${time.toFixed(3)}.png`);
    await extractFramePng(clipPath, imagePath, { timeSec: time });
    extractedFrames.set(time, imagePath);
    return imagePath;
  };
  const tailSec = Math.max(
    0,
    probe.durationSec -
      Math.max(1 / (probe.fps || 24), Math.min(0.15, Math.max(0.05, probe.durationSec * 0.08))),
  );
  let stripPath: string | undefined;
  let stripReport: PreviewStripReport | undefined;
  let midClipDriftMaxDist: number | undefined;

  const computeFidelityScore = (m: {
    histogramSimilarity: number;
    lumaCorrelation: number;
    meanRgbDiff: number;
  }): number => {
    // Weight structural luminance correlation highest so unrelated T2V compositions with similar color palettes cannot pass silently.
    const clampedLuma = clamp01(m.lumaCorrelation);
    const rgbPart = clamp01(1 - m.meanRgbDiff / 128);
    return Number((0.55 * clampedLuma + 0.3 * m.histogramSimilarity + 0.15 * rgbPart).toFixed(4));
  };

  let anchorDropped = false;
  try {
    if (input.firstFrameRefPath) {
      const refPath = path.resolve(input.firstFrameRefPath);
      const firstPng = await getFrame(0);
      const refGrid = readReferencePixels(refPath);
      const metrics = compareImages(refGrid, readReferencePixels(firstPng));
      const fidelityScore = computeFidelityScore(metrics);
      const earlyWindowCandidates: AnchorWindowCandidate[] = [];
      if (shouldCheckMotionAwareAnchor(input, temporal)) {
        const windowEnd = Math.min(0.25, probe.durationSec * 0.25);
        const sampleTimes = [1 / 3, 2 / 3, 1].map((fraction) => {
          const targetSec = windowEnd * fraction;
          const sampleSec =
            probe.fps > 0 ? Math.floor(targetSec * probe.fps) / probe.fps : targetSec;
          return Math.floor(sampleSec * 1000) / 1000;
        });
        for (const timeSec of new Set(sampleTimes)) {
          if (timeSec === 0) continue;
          try {
            const sampleGrid = readReferencePixels(await getFrame(timeSec));
            const sampleMetrics = compareImages(refGrid, sampleGrid);
            earlyWindowCandidates.push({
              timeSec,
              ...sampleMetrics,
              fidelityScore: computeFidelityScore(sampleMetrics),
              regionalLumaCorrelation: comparePixelGridRegions(refGrid, sampleGrid)
                .bestRegionLumaCorrelation,
            });
          } catch (error) {
            warnings.push(
              `Could not inspect the early anchor sample at ${timeSec}s: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }
      }
      const { anchorDropped: dropped, ...decision } = evaluateMotionAwareAnchor({
        frame0Metrics: { ...metrics, fidelityScore },
        earlyWindowCandidates,
        temporal,
        cameraMove: input.cameraMove,
        motionAwareAnchorCheck,
        strictFirstFrameAnchor: input.strictFirstFrameAnchor,
        minAnchorSimilarity: minAnchor,
        maxAnchorRgbDiff,
      });
      anchorDropped = dropped;
      const { aligned, warning } = decision;
      if (!aligned && warning) blockingIssues.push(warning);
      else if (warning) warnings.push(warning);
      anchorAlignment.push({
        role: "first_frame",
        refPath,
        frameIndex: 0,
        ...metrics,
        fidelityScore,
        ...decision,
      });
    }
    if (input.lastFrameRefPath) {
      const refPath = path.resolve(input.lastFrameRefPath);
      const lastPng = path.join(tmpDir, "last.png");
      await extractFramePng(clipPath, lastPng, { fromEndSec: 0.15 });
      const metrics = compareImages(readReferencePixels(refPath), readReferencePixels(lastPng));
      const fidelityScore = computeFidelityScore(metrics);
      const aligned =
        metrics.histogramSimilarity >= minAnchor && metrics.meanRgbDiff <= maxAnchorRgbDiff;
      const warning = aligned
        ? undefined
        : `Last frame drifted from anchor (histogramSimilarity=${metrics.histogramSimilarity}, meanRgbDiff=${metrics.meanRgbDiff}, fidelityScore=${fidelityScore}).`;
      if (warning) blockingIssues.push(warning);
      anchorAlignment.push({
        role: "last_frame",
        refPath,
        frameIndex: Math.max(0, probe.nbFrames - 1),
        ...metrics,
        fidelityScore,
        aligned,
        warning,
      });
    }

    if (probe.durationSec >= 1.5) {
      try {
        const times = [
          0,
          ...[0.25, 0.5, 0.75].map((fraction) => probe.durationSec * fraction),
          tailSec,
        ];
        const grids = [];
        for (const time of times) grids.push(readReferencePixels(await getFrame(time)));
        const firstHash = computeDhash64(grids[0]!);
        const distances = grids
          .slice(1)
          .map((grid) => hammingDistanceHex(firstHash, computeDhash64(grid)));
        midClipDriftMaxDist = Math.max(...distances);
        if (midClipDriftMaxDist > 28) {
          const time = times[distances.indexOf(midClipDriftMaxDist) + 1]!;
          warnings.push(
            `Severe visual drift from the first frame at ${time.toFixed(2)}s (dHash distance ${midClipDriftMaxDist}/64).`,
          );
        }
        for (let index = 1; index < grids.length - 1; index++) {
          const wipe = detectOccluderWipeFrame(grids[index]!, [
            grids[index - 1]!,
            grids[index + 1]!,
          ]);
          if (wipe.isWipe) {
            warnings.push(
              `Possible unintended foreground occluder wipe at ${times[index]!.toFixed(2)}s: a dominant solid color obscures frame detail.`,
            );
          }
        }
      } catch (error) {
        warnings.push(
          `Could not inspect sampled frames for visual drift or occluder wipes: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    if (!input.skipStrip && input.outputDir && probe.durationSec > 0) {
      const count = Math.max(3, Math.min(5, Math.trunc(input.stripFrameCount ?? 5)));
      const samples: Array<{ frame: number; tag: string; timeSec: number; imagePath: string }> = [];
      for (let i = 0; i < count; i++) {
        const frac = count === 1 ? 0 : i / (count - 1);
        const timeSec = i === count - 1 ? tailSec : probe.durationSec * frac;
        const imagePath = await getFrame(timeSec);
        const frame = Math.min(
          Math.max(0, probe.nbFrames - 1),
          Math.round(timeSec * (probe.fps || 24)),
        );
        const tag = i === 0 ? "open" : i === count - 1 ? "end" : `t${i}`;
        samples.push({ frame, tag, timeSec: Number(timeSec.toFixed(3)), imagePath });
      }
      const outDir = path.resolve(input.outputDir);
      fs.mkdirSync(outDir, { recursive: true });
      const stem = path.basename(clipPath, path.extname(clipPath));
      const targetStrip = path.join(outDir, `${stem}-${shortId("vs")}.png`);
      stripReport = await composePreviewStrip(samples, targetStrip);
      stripPath = stripReport.stripPath;
      if (stripReport.hasBlockingAlert) {
        blockingIssues.push("Preview strip detected near-black or near-white frame(s).");
      }
      warnings.push(...stripReport.warnings);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  const firstFrameFidelityScore = anchorAlignment.find(
    ({ role }) => role === "first_frame",
  )?.fidelityScore;
  return ClipVerifyReportSchema.parse({
    clipPath,
    passed: blockingIssues.length === 0,
    blockingIssues,
    warnings: [...new Set(warnings)],
    probe,
    ...audioVolume,
    temporal,
    anchorAlignment,
    ...(midClipDriftMaxDist !== undefined ? { midClipDriftMaxDist } : {}),
    ...(firstFrameFidelityScore !== undefined ? { firstFrameFidelityScore, anchorDropped } : {}),
    ...(input.firstFrameRefPath || input.motionAwareAnchorCheck !== undefined
      ? { motionAwareAnchorCheck }
      : {}),
    ...(stripPath ? { stripPath } : {}),
    ...(stripReport ? { stripReport: stripReport as unknown as Record<string, unknown> } : {}),
    checkedAt: new Date().toISOString(),
  });
}

export async function verifyDraftFinalConsistency(input: {
  draftPath: string;
  finalPath: string;
  minHistogramSimilarity?: number;
  maxMeanRgbDiff?: number;
}): Promise<DraftFinalConsistency> {
  const draftPath = path.resolve(input.draftPath);
  const finalPath = path.resolve(input.finalPath);
  const [draftProbe, finalProbe] = await Promise.all([
    probeClipStrict(draftPath),
    probeClipStrict(finalPath),
  ]);
  const positions: Array<{ position: "start" | "mid" | "end"; frac: number }> = [
    { position: "start", frac: 0.1 },
    { position: "mid", frac: 0.5 },
    { position: "end", frac: 0.9 },
  ];
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vc-draft-final-"));
  const samples: DraftFinalConsistency["samples"] = [];
  const blockingIssues: string[] = [];
  const warnings: string[] = [];
  try {
    for (const item of positions) {
      const draftPng = path.join(tmpDir, `draft-${item.position}.png`);
      const finalPng = path.join(tmpDir, `final-${item.position}.png`);
      await extractFramePng(draftPath, draftPng, {
        timeSec: Math.max(0, draftProbe.durationSec * item.frac),
      });
      await extractFramePng(finalPath, finalPng, {
        timeSec: Math.max(0, finalProbe.durationSec * item.frac),
      });
      samples.push({
        position: item.position,
        ...compareImages(readReferencePixels(draftPng), readReferencePixels(finalPng)),
      });
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  const minHistogramSimilarity = Math.min(...samples.map((s) => s.histogramSimilarity));
  const maxMeanRgbDiff = Math.max(...samples.map((s) => s.meanRgbDiff));
  const minAllowed = input.minHistogramSimilarity ?? 0.55;
  const maxAllowedDiff = input.maxMeanRgbDiff ?? 42;
  if (minHistogramSimilarity < minAllowed) {
    blockingIssues.push(
      `Draft-to-final color/composition drifted (minHistogramSimilarity=${minHistogramSimilarity} < ${minAllowed}).`,
    );
  }
  if (maxMeanRgbDiff > maxAllowedDiff) {
    blockingIssues.push(
      `Draft-to-final RGB delta exceeded limit (maxMeanRgbDiff=${maxMeanRgbDiff} > ${maxAllowedDiff}).`,
    );
  }
  if (Math.abs(draftProbe.durationSec - finalProbe.durationSec) > 0.5) {
    warnings.push(
      `Duration changed between draft (${draftProbe.durationSec}s) and final (${finalProbe.durationSec}s).`,
    );
  }

  return DraftFinalConsistencySchema.parse({
    draftPath,
    finalPath,
    consistent: blockingIssues.length === 0,
    samples,
    minHistogramSimilarity: Number(minHistogramSimilarity.toFixed(4)),
    maxMeanRgbDiff: Number(maxMeanRgbDiff.toFixed(3)),
    blockingIssues,
    warnings,
    checkedAt: new Date().toISOString(),
  });
}
