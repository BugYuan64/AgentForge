import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runFfmpegSync } from "../../../../platform/drivers/ffmpegDriver.js";
import {
  analyzeIntraShotSequence,
  compareRevealFidelity,
  decodeMediumRgbFrameSeries,
  type RevealFidelityMetrics,
} from "../../../../platform/media-utils/imageMetrics.js";
import {
  type ReferenceBreakdown,
  type VideoSequenceCompareReport,
  VideoSequenceCompareReportSchema,
  type VideoSequenceSegmentCompare,
} from "./contracts/index.js";
import { shortId } from "./hash.js";
import { probeMedia } from "./mediaProbe.js";
import { extractImageVisualTokens } from "./reference.js";
import { computePairAlignmentMetrics } from "./visualCompare.js";

export interface CompareVideoSequenceOptions {
  breakdown?: ReferenceBreakdown;
  referenceVideoPath?: string;
  candidateVideoPath?: string;
  outputDir?: string;
  sampleCount?: number;
  sceneThreshold?: number;
  candidateCutTimesSec?: number[];
  referenceCutTimesSec?: number[];
  /** Set to false to compute cut metrics without comparing frames. */
  compareVisuals?: boolean;
}

export type VideoCutRhythmReport = Pick<
  VideoSequenceCompareReport,
  | "schemaVersion"
  | "comparisonId"
  | "breakdownId"
  | "referenceVideoPath"
  | "candidateVideoPath"
  | "referenceCutCount"
  | "candidateCutCount"
  | "segmentCountMatch"
  | "avgCutErrorMs"
  | "createdAt"
> & { mode: "cut_rhythm"; comparisonStripPath: "" };

interface MotionScanResult {
  cutsSec: number[];
  energies: number[];
  avgEnergy: number;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function pacingFromEnergy(avgEnergy: number): "calm" | "moderate" | "energetic" {
  return avgEnergy < 8 ? "calm" : avgEnergy < 20 ? "moderate" : "energetic";
}

function scanVideoMotion(
  videoPath: string,
  durationSec: number,
  threshold: number,
  detectCuts = true,
): MotionScanResult {
  const sceneFilter = detectCuts ? `scdet=t=${threshold},` : "";
  const vf = `${sceneFilter}tblend=all_mode=difference,signalstats,metadata=print:key=lavfi.signalstats.YAVG`;
  const res = runFfmpegSync(
    [
      "-hide_banner",
      "-nostdin",
      "-v",
      "info",
      "-i",
      videoPath,
      "-an",
      "-vf",
      vf,
      "-f",
      "null",
      "-",
    ],
    { maxBuffer: 16 * 1024 * 1024 },
  );
  if (res.error) throw res.error;
  const text = `${Buffer.isBuffer(res.stderr) ? res.stderr.toString("utf8") : String(res.stderr ?? "")}\n${Buffer.isBuffer(res.stdout) ? res.stdout.toString("utf8") : String(res.stdout ?? "")}`;

  const cutsSec: number[] = [];
  const energies: number[] = [];
  for (const line of text.split(/\r?\n/)) {
    const scd = /lavfi\.scd\.time[:=]\s*([0-9.]+)/i.exec(line);
    if (scd) {
      const t = Number(scd[1]);
      if (Number.isFinite(t) && t > 0 && t < durationSec) cutsSec.push(t);
      continue;
    }
    const yavg = /lavfi\.signalstats\.YAVG=([0-9.]+)/i.exec(line);
    if (yavg) {
      const v = Number(yavg[1]);
      if (Number.isFinite(v)) energies.push(Math.max(0, Math.min(100, (v / 255) * 100 * 4)));
    }
  }
  const avgEnergy = energies.length ? energies.reduce((sum, v) => sum + v, 0) / energies.length : 0;
  if (!detectCuts) return { cutsSec, energies, avgEnergy };

  // Supplement `scdet` with FFmpeg's normalized `scene` score for equal-luminance cuts.
  const normThreshold = Math.max(0.05, Math.min(0.6, threshold / 100));
  const sceneRes = runFfmpegSync(
    [
      "-hide_banner",
      "-nostdin",
      "-v",
      "info",
      "-i",
      videoPath,
      "-an",
      "-vf",
      `select='gt(scene,${normThreshold.toFixed(3)})',metadata=print:key=lavfi.scene_score`,
      "-f",
      "null",
      "-",
    ],
    { maxBuffer: 8 * 1024 * 1024 },
  );
  const sceneText = `${Buffer.isBuffer(sceneRes.stderr) ? sceneRes.stderr.toString("utf8") : String(sceneRes.stderr ?? "")}\n${Buffer.isBuffer(sceneRes.stdout) ? sceneRes.stdout.toString("utf8") : String(sceneRes.stdout ?? "")}`;
  for (const line of sceneText.split(/\r?\n/)) {
    const pts = /pts_time:\s*([0-9.]+)/i.exec(line);
    if (!pts) continue;
    const t = Number(pts[1]);
    if (
      Number.isFinite(t) &&
      t > 0 &&
      t < durationSec &&
      !cutsSec.some((c) => Math.abs(c - t) < 0.15)
    ) {
      cutsSec.push(t);
    }
  }
  cutsSec.sort((a, b) => a - b);
  return { cutsSec, energies, avgEnergy };
}

function resample(values: number[], targetBins = 32): number[] {
  if (values.length === 0) return new Array<number>(targetBins).fill(0);
  if (values.length === 1) return new Array<number>(targetBins).fill(values[0]!);
  const out: number[] = [];
  for (let i = 0; i < targetBins; i++) {
    const pos = (i / (targetBins - 1)) * (values.length - 1);
    const lo = Math.floor(pos);
    const hi = Math.min(values.length - 1, Math.ceil(pos));
    const t = pos - lo;
    out.push(values[lo]! * (1 - t) + values[hi]! * t);
  }
  return out;
}

function pearson(a: number[], b: number[]): number {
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
  if (varA < 1e-6 && varB < 1e-6) return 1;
  if (varA < 1e-6 || varB < 1e-6) return 0;
  return Math.max(-1, Math.min(1, cov / Math.sqrt(varA * varB)));
}

function medianValue(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1]! + sorted[mid]!) / 2 : sorted[mid]!;
}

function chooseSafeSegmentSampleTimes(
  startSec: number,
  endSec: number,
  durationSec: number,
  cutsSec: readonly number[],
): number[] {
  const maxTime = Math.max(0, durationSec - 0.04);
  const clampedStart = Math.max(0, Math.min(maxTime, startSec));
  const clampedEnd = Math.max(clampedStart, Math.min(maxTime, endSec));
  const span = clampedEnd - clampedStart;
  if (span <= 0.12) {
    return [Math.min(maxTime, Math.max(0, (clampedStart + clampedEnd) / 2))];
  }
  const margin = Math.min(0.14, span * 0.18);
  const safeLo = clampedStart + margin;
  const safeHi = Math.max(safeLo, clampedEnd - margin);
  const nearCut = (t: number) => cutsSec.some((cut) => Math.abs(cut - t) <= 0.12);
  const rawTargets = [0.35, 0.5, 0.65].map((frac) => clampedStart + span * frac);
  const chosen: number[] = [];
  for (const target of rawTargets) {
    let candidate = Math.max(safeLo, Math.min(safeHi, target));
    if (nearCut(candidate)) {
      const nudges = [0.18, -0.18, 0.3, -0.3, 0.45, -0.45];
      const safeAlt = nudges
        .map((delta) => Math.max(safeLo, Math.min(safeHi, candidate + delta)))
        .find((alt) => !nearCut(alt));
      if (safeAlt !== undefined) candidate = safeAlt;
    }
    if (chosen.every((prev) => Math.abs(prev - candidate) > 0.04)) {
      chosen.push(candidate);
    }
  }
  return chosen.length > 0 ? chosen : [Math.min(maxTime, (safeLo + safeHi) / 2)];
}

function sampleRevealSequence(
  videoPath: string,
  startSec: number,
  endSec: number,
  durationSec: number,
  fps: number,
): ReturnType<typeof analyzeIntraShotSequence> | undefined {
  const span = Math.max(0, Math.min(endSec, durationSec) - startSec);
  const pad = Math.min(span / 4, Math.max(0.04, 1.5 / (fps > 0 ? fps : 30)));
  const frames = decodeMediumRgbFrameSeries(videoPath, startSec + pad, startSec + span - pad, 6);
  return frames.length >= 3 ? analyzeIntraShotSequence(frames, fps) : undefined;
}

function aggregateRevealFidelity(
  segments: VideoSequenceSegmentCompare[],
): RevealFidelityMetrics | undefined {
  const metrics = segments.flatMap(({ revealFidelity }) =>
    revealFidelity ? [revealFidelity] : [],
  );
  if (!metrics.length) return undefined;
  const mean = (key: Exclude<keyof RevealFidelityMetrics, "warning">) =>
    metrics.reduce((sum, report) => sum + report[key], 0) / metrics.length;
  const warnings: string[] = [];
  if (metrics.some((report) => report.edgeSharpnessCandidate < report.edgeSharpnessRef - 0.15)) {
    warnings.push("Candidate reveal edges are significantly softer in at least one segment.");
  }
  if (metrics.some((report) => report.stepCountDelta >= 2)) {
    warnings.push("Candidate discrete reveal step counts differ in at least one segment.");
  }
  return {
    activationCurveCorrelation: round3(mean("activationCurveCorrelation")),
    edgeSharpnessRef: round3(mean("edgeSharpnessRef")),
    edgeSharpnessCandidate: round3(mean("edgeSharpnessCandidate")),
    edgeSharpnessMatch: round3(mean("edgeSharpnessMatch")),
    discreteStepCountRef: Math.round(mean("discreteStepCountRef")),
    discreteStepCountCandidate: Math.round(mean("discreteStepCountCandidate")),
    stepCountDelta: Math.round(mean("stepCountDelta")),
    score: round1(mean("score")),
    ...(warnings.length ? { warning: warnings.join(" ") } : {}),
  };
}

function extractFrame(videoPath: string, timeSec: number, outPath: string): void {
  const res = runFfmpegSync([
    "-hide_banner",
    "-nostdin",
    "-v",
    "error",
    "-y",
    "-ss",
    Math.max(0, timeSec).toFixed(4),
    "-i",
    videoPath,
    "-frames:v",
    "1",
    "-threads",
    "1",
    "-update",
    "1",
    outPath,
  ]);
  if (res.error) throw res.error;
  if (res.status !== 0 || !fs.statSync(outPath, { throwIfNoEntry: false })?.size) {
    throw new Error(
      `Failed to extract comparison frame from '${videoPath}' at ${timeSec.toFixed(2)}s`,
    );
  }
}

function composeTopBottomStrip(pairs: Array<{ ref: string; cand: string }>, outPath: string): void {
  const limited = pairs.slice(0, 8);
  const w = 280;
  const h = 158;
  const pad = 4;
  const inputs: string[] = [];
  const filters: string[] = [];
  const topLabels: string[] = [];
  const botLabels: string[] = [];
  let idx = 0;

  for (let i = 0; i < limited.length; i++) {
    const pair = limited[i]!;
    inputs.push("-i", pair.ref);
    const tl = `t_${i}`;
    filters.push(
      `[${idx}:v]scale=${w}:${h}:force_original_aspect_ratio=decrease,format=rgb24,setsar=1,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:0x101014,pad=iw+${pad}:ih+${pad}:${pad / 2}:${pad / 2}:0xf2b451[${tl}]`,
    );
    topLabels.push(`[${tl}]`);
    idx++;

    inputs.push("-i", pair.cand);
    const bl = `b_${i}`;
    filters.push(
      `[${idx}:v]scale=${w}:${h}:force_original_aspect_ratio=decrease,format=rgb24,setsar=1,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:0x101014,pad=iw+${pad}:ih+${pad}:${pad / 2}:${pad / 2}:0x46dce8[${bl}]`,
    );
    botLabels.push(`[${bl}]`);
    idx++;
  }

  const graph =
    limited.length === 1
      ? `${filters.join(";")};${topLabels[0]}${botLabels[0]}vstack=inputs=2[out]`
      : `${filters.join(";")};${topLabels.join("")}hstack=inputs=${limited.length}[top];${botLabels.join("")}hstack=inputs=${limited.length}[bot];[top][bot]vstack=inputs=2[out]`;

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const res = runFfmpegSync([
    "-hide_banner",
    "-nostdin",
    "-v",
    "error",
    "-y",
    ...inputs,
    "-filter_complex",
    graph,
    "-map",
    "[out]",
    "-frames:v",
    "1",
    "-threads",
    "1",
    "-update",
    "1",
    outPath,
  ]);
  if (res.status !== 0 || !fs.statSync(outPath, { throwIfNoEntry: false })?.size) {
    fs.copyFileSync(pairs[0]!.cand, outPath);
  }
}

function cutMetrics(refCuts: number[], candCuts: number[]) {
  let avgCutErrorMs: number | undefined;
  if (refCuts.length > 0 && candCuts.length > 0) {
    const totalErrorSec = refCuts.reduce((sum, refCut) => {
      let nearest = Number.POSITIVE_INFINITY;
      for (const candCut of candCuts) nearest = Math.min(nearest, Math.abs(refCut - candCut));
      return sum + nearest;
    }, 0);
    avgCutErrorMs = Math.round((totalErrorSec * 1000) / refCuts.length);
  }
  return {
    referenceCutCount: refCuts.length,
    candidateCutCount: candCuts.length,
    segmentCountMatch: refCuts.length === candCuts.length,
    ...(avgCutErrorMs !== undefined ? { avgCutErrorMs } : {}),
  };
}

function scanCuts(videoPath: string, label: string, threshold: number): number[] {
  if (!isVideoFile(videoPath)) {
    throw new Error(`${label} video not found: '${videoPath}'`);
  }
  const { durationSec } = probeMedia(videoPath);
  if (!(durationSec > 0)) throw new Error(`${label} video must have positive duration.`);
  return scanVideoMotion(videoPath, durationSec, threshold).cutsSec;
}

function isVideoFile(videoPath: string): boolean {
  return Boolean(videoPath && fs.statSync(videoPath, { throwIfNoEntry: false })?.isFile());
}

export function compareVideoSequences(
  options: CompareVideoSequenceOptions & { compareVisuals: false },
): Promise<VideoCutRhythmReport>;
export function compareVideoSequences(
  options: CompareVideoSequenceOptions & { compareVisuals: true },
): Promise<VideoSequenceCompareReport>;
export function compareVideoSequences(
  options: CompareVideoSequenceOptions & {
    compareVisuals?: true;
    breakdown?: undefined;
    referenceCutTimesSec?: undefined;
    candidateCutTimesSec?: undefined;
  },
): Promise<VideoSequenceCompareReport>;
export function compareVideoSequences(
  options: CompareVideoSequenceOptions,
): Promise<VideoSequenceCompareReport | VideoCutRhythmReport>;
export async function compareVideoSequences(
  options: CompareVideoSequenceOptions,
): Promise<VideoSequenceCompareReport | VideoCutRhythmReport> {
  const referencePath = options.referenceVideoPath ?? options.breakdown?.sourcePath;
  const referenceVideoPath = referencePath ? path.resolve(referencePath) : "";
  const candidateVideoPath = options.candidateVideoPath
    ? path.resolve(options.candidateVideoPath)
    : "";
  const threshold = options.sceneThreshold ?? options.breakdown?.sceneThreshold ?? 12;
  const breakdownCuts = options.breakdown?.segments
    .slice(1)
    .filter((segment) => segment.boundarySource === "scdet")
    .map((segment) => segment.startSec);
  const referenceCuts = options.referenceCutTimesSec ?? breakdownCuts;
  const reportIdentity = {
    schemaVersion: 1 as const,
    comparisonId: shortId("vcmp"),
    ...(options.breakdown?.breakdownId ? { breakdownId: options.breakdown.breakdownId } : {}),
    referenceVideoPath,
    candidateVideoPath,
  };

  if (
    options.compareVisuals === false ||
    (options.compareVisuals === undefined &&
      ((referenceCuts !== undefined && !isVideoFile(referenceVideoPath)) ||
        (options.candidateCutTimesSec !== undefined && !isVideoFile(candidateVideoPath))))
  ) {
    const refCuts = referenceCuts ?? scanCuts(referenceVideoPath, "Reference", threshold);
    const candCuts =
      options.candidateCutTimesSec ?? scanCuts(candidateVideoPath, "Candidate", threshold);
    return {
      ...reportIdentity,
      ...cutMetrics(refCuts, candCuts),
      mode: "cut_rhythm",
      comparisonStripPath: "",
      createdAt: new Date().toISOString(),
    };
  }

  if (!isVideoFile(referenceVideoPath)) {
    throw new Error(`Reference video not found: '${referenceVideoPath}'`);
  }
  if (!isVideoFile(candidateVideoPath)) {
    throw new Error(`Candidate video not found: '${candidateVideoPath}'`);
  }

  const refProbe = probeMedia(referenceVideoPath);
  const candProbe = probeMedia(candidateVideoPath);
  if (!(refProbe.durationSec > 0 && candProbe.durationSec > 0)) {
    throw new Error("Both reference and candidate videos must have positive duration.");
  }

  const candScan = scanVideoMotion(
    candidateVideoPath,
    candProbe.durationSec,
    threshold,
    options.candidateCutTimesSec === undefined,
  );
  const refScan = options.breakdown?.motionSamples?.length
    ? {
        cutsSec: breakdownCuts ?? [],
        energies: options.breakdown.motionSamples.map((s) => s.energy),
        avgEnergy:
          options.breakdown.motionSamples.reduce((sum, s) => sum + s.energy, 0) /
          options.breakdown.motionSamples.length,
      }
    : scanVideoMotion(
        referenceVideoPath,
        refProbe.durationSec,
        threshold,
        options.referenceCutTimesSec === undefined,
      );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "af-seq-cmp-"));
  const outputDir = path.resolve(options.outputDir ?? path.dirname(candidateVideoPath));
  fs.mkdirSync(outputDir, { recursive: true });
  const comparisonStripPath = path.join(outputDir, `${reportIdentity.comparisonId}-strip.png`);

  try {
    const refCuts = options.referenceCutTimesSec ?? refScan.cutsSec;
    const candCuts = options.candidateCutTimesSec ?? candScan.cutsSec;
    const sampleSpecs: Array<{
      segmentId: string;
      refStartSec: number;
      refEndSec: number;
      candStartSec: number;
      candEndSec: number;
      existingRefPng?: string;
    }> = options.breakdown?.segments?.length
      ? options.breakdown.segments.slice(0, 16).map((seg) => {
          const refTotal = Math.max(0.05, options.breakdown!.probe.durationSec);
          const startFrac = Math.max(0, Math.min(0.99, seg.startSec / refTotal));
          const endFrac = Math.max(startFrac, Math.min(1, seg.endSec / refTotal));
          return {
            segmentId: seg.segmentId,
            refStartSec: seg.startSec,
            refEndSec: seg.endSec,
            candStartSec: startFrac * candProbe.durationSec,
            candEndSec: endFrac * candProbe.durationSec,
            existingRefPng: fs.statSync(seg.keyframePaths.mid, { throwIfNoEntry: false })?.isFile()
              ? seg.keyframePaths.mid
              : undefined,
          };
        })
      : (() => {
          const sampleLen = Math.max(2, Math.min(12, options.sampleCount ?? 6));
          return Array.from({ length: sampleLen }, (_, i) => {
            const startFrac = i / sampleLen;
            const endFrac = (i + 1) / sampleLen;
            return {
              segmentId: `sample_${String(i + 1).padStart(2, "0")}`,
              refStartSec: startFrac * refProbe.durationSec,
              refEndSec: endFrac * refProbe.durationSec,
              candStartSec: startFrac * candProbe.durationSec,
              candEndSec: endFrac * candProbe.durationSec,
            };
          });
        })();

    const segments: VideoSequenceSegmentCompare[] = [];
    const pairs: Array<{ ref: string; cand: string }> = [];

    for (const spec of sampleSpecs) {
      const refTimes = chooseSafeSegmentSampleTimes(
        spec.refStartSec,
        spec.refEndSec,
        refProbe.durationSec,
        refCuts,
      );
      const candTimes = chooseSafeSegmentSampleTimes(
        spec.candStartSec,
        spec.candEndSec,
        candProbe.durationSec,
        candCuts,
      );
      const sampleCount = Math.min(refTimes.length, candTimes.length);
      const subSamples: Array<{
        refSec: number;
        candSec: number;
        refPng: string;
        candPng: string;
        metrics: ReturnType<typeof computePairAlignmentMetrics>;
      }> = [];
      for (let idx = 0; idx < sampleCount; idx++) {
        const refSec = refTimes[idx]!;
        const candSec = candTimes[idx]!;
        const useExisting = idx === 0 && sampleCount === 1 && spec.existingRefPng;
        const refPng = useExisting
          ? spec.existingRefPng!
          : path.join(tmpDir, `${spec.segmentId}-ref-${idx}.png`);
        if (!useExisting) extractFrame(referenceVideoPath, refSec, refPng);
        const candPng = path.join(tmpDir, `${spec.segmentId}-cand-${idx}.png`);
        extractFrame(candidateVideoPath, candSec, candPng);
        const refTokens = extractImageVisualTokens(refPng);
        const candTokens = extractImageVisualTokens(candPng);
        const metrics = computePairAlignmentMetrics(
          refPng,
          candPng,
          refTokens,
          candTokens,
          "style_reference",
        );
        subSamples.push({ refSec, candSec, refPng, candPng, metrics });
      }
      const medColor = round1(medianValue(subSamples.map((s) => s.metrics.colorHarmonyScore)));
      const medLuma = round1(medianValue(subSamples.map((s) => s.metrics.lumaDelta)));
      const medContrast = round1(medianValue(subSamples.map((s) => s.metrics.contrastDelta)));
      const medLayout = round1(medianValue(subSamples.map((s) => s.metrics.layoutSimilarity)));
      const representative = [...subSamples].sort(
        (a, b) =>
          Math.abs(a.metrics.colorHarmonyScore - medColor) -
          Math.abs(b.metrics.colorHarmonyScore - medColor),
      )[0]!;
      const overallHint =
        medColor >= 70 && medLayout >= 65
          ? "strong"
          : medColor >= 45 || medLayout >= 45
            ? "moderate"
            : "divergent";
      const refSeq = sampleRevealSequence(
        referenceVideoPath,
        spec.refStartSec,
        spec.refEndSec,
        refProbe.durationSec,
        refProbe.fps,
      );
      const candSeq = sampleRevealSequence(
        candidateVideoPath,
        spec.candStartSec,
        spec.candEndSec,
        candProbe.durationSec,
        candProbe.fps,
      );
      const revealFidelity =
        refSeq && candSeq && (refSeq.isProgressiveReveal || candSeq.isProgressiveReveal)
          ? compareRevealFidelity(refSeq, candSeq)
          : undefined;
      segments.push({
        segmentId: spec.segmentId,
        referenceMidSec: round3(representative.refSec),
        candidateMidSec: round3(representative.candSec),
        colorHarmonyScore: medColor,
        lumaDelta: medLuma,
        contrastDelta: medContrast,
        layoutSimilarity: medLayout,
        overallAlignmentHint: overallHint,
        ...(revealFidelity ? { revealFidelity } : {}),
      });
      pairs.push({ ref: representative.refPng, cand: representative.candPng });
    }

    composeTopBottomStrip(pairs, comparisonStripPath);

    const avg = (fn: (s: VideoSequenceSegmentCompare) => number) =>
      segments.reduce((acc, s) => acc + fn(s), 0) / Math.max(1, segments.length);

    const colorHarmonyScore = round1(avg((s) => s.colorHarmonyScore));
    const layoutSimilarity = round1(avg((s) => s.layoutSimilarity));
    const lumaDelta = round1(avg((s) => s.lumaDelta));
    const contrastDelta = round1(avg((s) => s.contrastDelta));
    const motionCurveCorrelation = round3(
      pearson(resample(refScan.energies, 32), resample(candScan.energies, 32)),
    );
    const pacingMatch =
      pacingFromEnergy(refScan.avgEnergy) === pacingFromEnergy(candScan.avgEnergy);

    const cuts = cutMetrics(refCuts, candCuts);
    const { avgCutErrorMs } = cuts;

    const durationDeltaSec = round3(candProbe.durationSec - refProbe.durationSec);
    const durationScore = Math.max(
      0,
      100 - (Math.abs(durationDeltaSec) / Math.max(1, refProbe.durationSec)) * 100,
    );
    const brightnessScore = Math.max(0, 100 - (Math.abs(lumaDelta) * 100) / 255);
    const motionScore = ((motionCurveCorrelation + 1) / 2) * 100;
    const overallScore = round1(
      0.35 * colorHarmonyScore +
        0.3 * layoutSimilarity +
        0.15 * motionScore +
        0.1 * brightnessScore +
        0.1 * durationScore,
    );
    const overallAlignmentHint =
      overallScore >= 72 ? "strong" : overallScore >= 48 ? "moderate" : "divergent";

    const advisoryNotes: string[] = [];
    const revealFidelity = aggregateRevealFidelity(segments);
    if (colorHarmonyScore < 60) {
      advisoryNotes.push(
        `Palette harmony is low (${colorHarmonyScore}%). Adjust themeOverrides/lighting toward reference dominant colors.`,
      );
    }
    if (layoutSimilarity < 55) {
      advisoryNotes.push(
        `Composition layout diverges (${layoutSimilarity}%). Review comparison strip top vs bottom rows.`,
      );
    }
    if (!pacingMatch || motionCurveCorrelation < 0.35) {
      advisoryNotes.push(
        `Motion pacing differs (corr=${motionCurveCorrelation}, pacingMatch=${pacingMatch}). Adjust transition timing or shot energy.`,
      );
    }
    if (avgCutErrorMs !== undefined && avgCutErrorMs > 300) {
      advisoryNotes.push(
        `Average cut-point delta is ${avgCutErrorMs}ms. Re-align shot durationInFrames with reference boundaries.`,
      );
    }
    if (revealFidelity && (revealFidelity.score < 65 || revealFidelity.warning)) {
      advisoryNotes.push(
        `Intra-shot reveal fidelity scored ${round1(revealFidelity.score)}/100. ${revealFidelity.warning ?? "Review activation timing and reveal edges."}`,
      );
    }
    if (advisoryNotes.length === 0) {
      advisoryNotes.push(
        "Sequence palette, layout, and motion pacing align closely with reference.",
      );
    }

    return VideoSequenceCompareReportSchema.parse({
      ...reportIdentity,
      durationDeltaSec,
      referenceDurationSec: round3(refProbe.durationSec),
      candidateDurationSec: round3(candProbe.durationSec),
      ...cuts,
      colorHarmonyScore,
      layoutSimilarity,
      lumaDelta,
      contrastDelta,
      motionCurveCorrelation,
      pacingMatch,
      overallScore,
      overallAlignmentHint,
      segments,
      ...(revealFidelity ? { revealFidelity } : {}),
      comparisonStripPath,
      advisoryNotes,
      createdAt: new Date().toISOString(),
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3 });
  }
}
