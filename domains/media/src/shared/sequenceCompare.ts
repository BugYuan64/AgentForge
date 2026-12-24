import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runFfmpegSync } from "../../../../platform/drivers/ffmpegDriver.js";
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
  candidateVideoPath: string;
  outputDir?: string;
  sampleCount?: number;
  sceneThreshold?: number;
}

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
): MotionScanResult {
  const vf = `scdet=t=${threshold},tblend=all_mode=difference,signalstats,metadata=print:key=lavfi.signalstats.YAVG`;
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

export async function compareVideoSequences(
  options: CompareVideoSequenceOptions,
): Promise<VideoSequenceCompareReport> {
  const referenceVideoPath = path.resolve(
    options.referenceVideoPath ?? options.breakdown?.sourcePath ?? "",
  );
  const candidateVideoPath = path.resolve(options.candidateVideoPath);
  if (
    !referenceVideoPath ||
    !fs.statSync(referenceVideoPath, { throwIfNoEntry: false })?.isFile()
  ) {
    throw new Error(`Reference video not found: '${referenceVideoPath}'`);
  }
  if (!fs.statSync(candidateVideoPath, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`Candidate video not found: '${candidateVideoPath}'`);
  }

  const refProbe = probeMedia(referenceVideoPath);
  const candProbe = probeMedia(candidateVideoPath);
  if (!(refProbe.durationSec > 0 && candProbe.durationSec > 0)) {
    throw new Error("Both reference and candidate videos must have positive duration.");
  }

  const threshold = options.sceneThreshold ?? options.breakdown?.sceneThreshold ?? 12;
  const candScan = scanVideoMotion(candidateVideoPath, candProbe.durationSec, threshold);
  const refScan = options.breakdown?.motionSamples?.length
    ? {
        cutsSec: options.breakdown.segments
          .slice(1)
          .filter((s) => s.boundarySource === "scdet")
          .map((s) => s.startSec),
        energies: options.breakdown.motionSamples.map((s) => s.energy),
        avgEnergy:
          options.breakdown.motionSamples.reduce((sum, s) => sum + s.energy, 0) /
          options.breakdown.motionSamples.length,
      }
    : scanVideoMotion(referenceVideoPath, refProbe.durationSec, threshold);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "af-seq-cmp-"));
  const comparisonId = shortId("vcmp");
  const outputDir = path.resolve(options.outputDir ?? path.dirname(candidateVideoPath));
  fs.mkdirSync(outputDir, { recursive: true });
  const comparisonStripPath = path.join(outputDir, `${comparisonId}-strip.png`);

  try {
    const sampleSpecs: Array<{
      segmentId: string;
      refSec: number;
      candSec: number;
      existingRefPng?: string;
    }> = options.breakdown?.segments?.length
      ? options.breakdown.segments.slice(0, 16).map((seg) => {
          const refMid = (seg.startSec + seg.endSec) / 2;
          const frac = Math.max(
            0,
            Math.min(0.99, refMid / Math.max(0.05, options.breakdown!.probe.durationSec)),
          );
          return {
            segmentId: seg.segmentId,
            refSec: Math.min(Math.max(0, refProbe.durationSec - 0.04), refMid),
            candSec: Math.min(
              Math.max(0, candProbe.durationSec - 0.04),
              frac * candProbe.durationSec,
            ),
            existingRefPng: fs.statSync(seg.keyframePaths.mid, { throwIfNoEntry: false })?.isFile()
              ? seg.keyframePaths.mid
              : undefined,
          };
        })
      : (() => {
          const sampleLen = Math.max(2, Math.min(12, options.sampleCount ?? 6));
          return Array.from({ length: sampleLen }, (_, i) => {
            const frac = (i + 0.5) / sampleLen;
            return {
              segmentId: `sample_${String(i + 1).padStart(2, "0")}`,
              refSec: Math.min(
                Math.max(0, refProbe.durationSec - 0.04),
                frac * refProbe.durationSec,
              ),
              candSec: Math.min(
                Math.max(0, candProbe.durationSec - 0.04),
                frac * candProbe.durationSec,
              ),
            };
          });
        })();

    const segments: VideoSequenceSegmentCompare[] = [];
    const pairs: Array<{ ref: string; cand: string }> = [];

    for (const spec of sampleSpecs) {
      const refPng = spec.existingRefPng ?? path.join(tmpDir, `${spec.segmentId}-ref.png`);
      if (!spec.existingRefPng) extractFrame(referenceVideoPath, spec.refSec, refPng);
      const candPng = path.join(tmpDir, `${spec.segmentId}-cand.png`);
      extractFrame(candidateVideoPath, spec.candSec, candPng);

      const refTokens = extractImageVisualTokens(refPng);
      const candTokens = extractImageVisualTokens(candPng);
      const metrics = computePairAlignmentMetrics(
        refPng,
        candPng,
        refTokens,
        candTokens,
        "style_reference",
      );
      segments.push({
        segmentId: spec.segmentId,
        referenceMidSec: round3(spec.refSec),
        candidateMidSec: round3(spec.candSec),
        colorHarmonyScore: metrics.colorHarmonyScore,
        lumaDelta: metrics.lumaDelta,
        contrastDelta: metrics.contrastDelta,
        layoutSimilarity: metrics.layoutSimilarity,
        overallAlignmentHint: metrics.overallAlignmentHint,
      });
      pairs.push({ ref: refPng, cand: candPng });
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

    let avgCutErrorMs: number | undefined;
    if (refScan.cutsSec.length > 0 && candScan.cutsSec.length > 0) {
      const errs = refScan.cutsSec.map((rc) => {
        let best = Math.abs(rc - candScan.cutsSec[0]!);
        for (const cc of candScan.cutsSec) {
          const d = Math.abs(rc - cc);
          if (d < best) best = d;
        }
        return best * 1000;
      });
      avgCutErrorMs = Math.round(errs.reduce((a, b) => a + b, 0) / errs.length);
    }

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
    if (advisoryNotes.length === 0) {
      advisoryNotes.push(
        "Sequence palette, layout, and motion pacing align closely with reference.",
      );
    }

    return VideoSequenceCompareReportSchema.parse({
      schemaVersion: 1,
      comparisonId,
      ...(options.breakdown?.breakdownId ? { breakdownId: options.breakdown.breakdownId } : {}),
      referenceVideoPath,
      candidateVideoPath,
      durationDeltaSec,
      referenceDurationSec: round3(refProbe.durationSec),
      candidateDurationSec: round3(candProbe.durationSec),
      referenceCutCount: refScan.cutsSec.length,
      candidateCutCount: candScan.cutsSec.length,
      segmentCountMatch: refScan.cutsSec.length === candScan.cutsSec.length,
      ...(avgCutErrorMs !== undefined ? { avgCutErrorMs } : {}),
      colorHarmonyScore,
      layoutSimilarity,
      lumaDelta,
      contrastDelta,
      motionCurveCorrelation,
      pacingMatch,
      overallScore,
      overallAlignmentHint,
      segments,
      comparisonStripPath,
      advisoryNotes,
      createdAt: new Date().toISOString(),
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3 });
  }
}
