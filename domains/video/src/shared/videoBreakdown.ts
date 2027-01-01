import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { isToolDisabled } from "../../../../platform/config/runtimeContext.js";
import { runFfmpegSync } from "../../../../platform/drivers/ffmpegDriver.js";
import {
  analyzeIntraShotSequence,
  decodeMediumRgbFrameSeries,
} from "../../../../platform/media-utils/imageMetrics.js";
import { analyzeAudioTrack } from "./audio.js";
import {
  type ReferenceAudioSummary,
  type ReferenceBoundarySource,
  ReferenceBreakdownSchema,
  type ReferenceSegment,
} from "./contracts/index.js";
import { sha256File, shortId } from "./hash.js";
import type { IVideoWorkspace } from "./interfaces.js";
import { extractAudioFromVideoAsset, transcribeAudioAssetAsr } from "./mediaEdit.js";
import { probeMedia } from "./mediaProbe.js";
import { resolveContainedPath } from "./paths.js";
import { extractImageVisualTokens } from "./reference.js";

const ImpactFrameCandidateSchema = z.object({
  startSec: z.number().nonnegative(),
  endSec: z.number().positive(),
  durationSec: z.number().positive().lt(0.5),
  confidence: z.number().min(0).max(1),
});

const ReferenceBreakdownWithImpactSchema = ReferenceBreakdownSchema.extend({
  impactFrameCandidates: z.array(ImpactFrameCandidateSchema).optional(),
});
type ReferenceBreakdownWithImpact = z.infer<typeof ReferenceBreakdownWithImpactSchema>;

export interface AnalyzeReferenceVideoOptions {
  sourcePath?: string;
  sourceAssetId?: string;
  sceneThreshold?: number;
  minSegmentSec?: number;
  maxSegments?: number;
  analyzeAudio?: boolean;
  runAsr?: boolean;
  asrModel?: string;
  asrLanguage?: string;
  repoRoot?: string;
  breakdownId?: string;
}

interface CutPoint {
  timeSec: number;
  score?: number;
}

interface FreezeRange {
  startSec: number;
  endSec: number;
}

interface EnergySample {
  timeSec: number;
  energy: number;
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function atomicWriteJson(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, filePath);
}

function runFfmpegChecked(args: string[]): { stdout: string; stderr: string; status: number } {
  const res = runFfmpegSync(["-hide_banner", "-nostdin", ...args], {
    maxBuffer: 16 * 1024 * 1024,
  });
  if (res.error) throw res.error;
  const stdout = Buffer.isBuffer(res.stdout)
    ? res.stdout.toString("utf8")
    : String(res.stdout ?? "");
  const stderr = Buffer.isBuffer(res.stderr)
    ? res.stderr.toString("utf8")
    : String(res.stderr ?? "");
  return { stdout, stderr, status: res.status ?? 1 };
}

function extractFramePng(
  videoPath: string,
  timeSec: number,
  outPath: string,
  scaleFilter?: string,
): boolean {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const res = runFfmpegChecked([
    "-v",
    "error",
    "-y",
    "-ss",
    Math.max(0, timeSec).toFixed(4),
    "-i",
    videoPath,
    "-frames:v",
    "1",
    ...(scaleFilter ? ["-vf", scaleFilter] : []),
    "-threads",
    "1",
    "-update",
    "1",
    outPath,
  ]);
  return res.status === 0 && Boolean(fs.statSync(outPath, { throwIfNoEntry: false })?.size);
}

function buildIntraShotStrip(
  videoPath: string,
  times: number[],
  framesDir: string,
  segmentId: string,
): string | undefined {
  const stripPath = resolveContainedPath(framesDir, `${segmentId}-intra-strip.png`);
  const tempDir = fs.mkdtempSync(path.join(framesDir, `.${segmentId}-intra-`));
  try {
    const inputs: string[] = [];
    for (const [i, time] of times.entries()) {
      const tile = path.join(tempDir, `${i}.png`);
      if (
        !extractFramePng(
          videoPath,
          time,
          tile,
          "scale=320:180:force_original_aspect_ratio=decrease,setsar=1",
        )
      ) {
        return undefined;
      }
      inputs.push("-i", tile);
    }
    const tempStrip = path.join(tempDir, "strip.png");
    const res = runFfmpegChecked([
      "-v",
      "error",
      ...inputs,
      "-filter_complex_threads",
      "1",
      "-filter_complex",
      `hstack=inputs=${times.length}`,
      "-frames:v",
      "1",
      "-threads",
      "1",
      "-update",
      "1",
      tempStrip,
    ]);
    if (res.status !== 0 || !fs.statSync(tempStrip, { throwIfNoEntry: false })?.size)
      return undefined;
    fs.renameSync(tempStrip, stripPath);
    return stripPath;
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 3 });
  }
}

function detectSceneFilterCuts(
  videoPath: string,
  durationSec: number,
  sceneThreshold: number,
): CutPoint[] {
  const normThreshold = Math.max(0.05, Math.min(0.6, sceneThreshold / 100));
  const vf = `select='gt(scene,${normThreshold.toFixed(3)})',metadata=print:key=lavfi.scene_score`;
  const res = runFfmpegChecked([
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
  ]);
  const text = `${res.stderr}\n${res.stdout}`;
  const cuts: CutPoint[] = [];
  let pendingTime: number | undefined;
  for (const line of text.split(/\r?\n/)) {
    const pts = /pts_time:\s*([0-9.]+)/i.exec(line);
    if (pts) {
      pendingTime = Number(pts[1]);
      continue;
    }
    const sc = /lavfi\.scene_score=([0-9.]+)/i.exec(line);
    if (sc && pendingTime !== undefined) {
      const score = Number(sc[1]) * 100;
      if (Number.isFinite(pendingTime) && pendingTime > 0 && pendingTime < durationSec) {
        cuts.push({ timeSec: pendingTime, score: round1(score) });
      }
      pendingTime = undefined;
    }
  }
  return cuts;
}

function findImpactFrameCandidates(
  durationSec: number,
  detectedCuts: CutPoint[],
): Array<z.infer<typeof ImpactFrameCandidateSchema>> {
  if (detectedCuts.length === 0) return [];

  // Both detectors can report the same frame. Deduplicate those reports at millisecond precision.
  const cutsByTime = new Map<number, CutPoint>();
  for (const cut of detectedCuts) {
    const timeMs = Math.round(cut.timeSec * 1000);
    const existing = cutsByTime.get(timeMs);
    if (!existing || (cut.score ?? 0) > (existing.score ?? 0)) cutsByTime.set(timeMs, cut);
  }

  const cuts = [...cutsByTime.values()].sort((a, b) => a.timeSec - b.timeSec);
  const candidates = [];
  let start: CutPoint = { timeSec: 0 };
  for (const end of [...cuts, { timeSec: durationSec }]) {
    const span = Math.round((end.timeSec - start.timeSec) * 1_000_000) / 1_000_000;
    if (span > 0 && span < 0.5) {
      // Use the weaker detected boundary when both boundaries carry a score.
      const score = Math.min(start.score ?? end.score ?? 0, end.score ?? start.score ?? 0);
      candidates.push({
        startSec: start.timeSec,
        endSec: end.timeSec,
        durationSec: span,
        confidence: Math.min(100, score) / 100,
      });
    }
    start = end;
  }
  return candidates;
}

function parseTemporalScan(videoPath: string, durationSec: number, sceneThreshold: number) {
  const vf = `scdet=t=${sceneThreshold},freezedetect=n=-60dB:d=0.5,tblend=all_mode=difference,signalstats,metadata=print:key=lavfi.signalstats.YAVG`;
  const res = runFfmpegChecked([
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
  ]);
  const text = `${res.stderr}\n${res.stdout}`;

  const cuts: CutPoint[] = [];
  const freezes: FreezeRange[] = [];
  const samples: EnergySample[] = [];
  let pendingScore: number | undefined;
  let pendingFreezeStart: number | undefined;
  let pendingPts: number | undefined;

  for (const line of text.split(/\r?\n/)) {
    const scdScore = /lavfi\.scd\.score[:=]\s*([0-9.]+)/i.exec(line);
    if (scdScore) pendingScore = Number(scdScore[1]);

    const scdTime = /lavfi\.scd\.time[:=]\s*([0-9.]+)/i.exec(line);
    if (scdTime) {
      const t = Number(scdTime[1]);
      if (Number.isFinite(t) && t > 0 && t < durationSec) {
        cuts.push({
          timeSec: t,
          ...(pendingScore !== undefined ? { score: round1(pendingScore) } : {}),
        });
      }
      pendingScore = undefined;
      continue;
    }

    const freezeStart = /freeze_start:\s*([0-9.]+)/i.exec(line);
    if (freezeStart) {
      pendingFreezeStart = Number(freezeStart[1]);
      continue;
    }
    const freezeEnd = /freeze_end:\s*([0-9.]+)/i.exec(line);
    if (freezeEnd && pendingFreezeStart !== undefined) {
      freezes.push({ startSec: pendingFreezeStart, endSec: Number(freezeEnd[1]) });
      pendingFreezeStart = undefined;
      continue;
    }

    const ptsMatch = /pts_time:\s*([0-9.]+)/i.exec(line);
    if (ptsMatch) {
      pendingPts = Number(ptsMatch[1]);
      continue;
    }
    const yavgMatch = /lavfi\.signalstats\.YAVG=([0-9.]+)/i.exec(line);
    if (yavgMatch) {
      const yavg = Number(yavgMatch[1]);
      if (Number.isFinite(yavg)) {
        const energy = round1(Math.max(0, Math.min(100, (yavg / 255) * 100 * 4)));
        samples.push({
          timeSec: round3(pendingPts !== undefined && Number.isFinite(pendingPts) ? pendingPts : 0),
          energy,
        });
      }
      pendingPts = undefined;
    }
  }
  if (pendingFreezeStart !== undefined) {
    freezes.push({ startSec: pendingFreezeStart, endSec: durationSec });
  }
  const sceneCuts = detectSceneFilterCuts(videoPath, durationSec, sceneThreshold);
  const impactFrameCandidates = findImpactFrameCandidates(durationSec, [...cuts, ...sceneCuts]);
  // Merge FFmpeg's normalized `scene` detector so equal-luminance color-block cuts are not missed by `scdet`.
  for (const extra of sceneCuts) {
    const existing = cuts.find((c) => Math.abs(c.timeSec - extra.timeSec) < 0.15);
    if (existing) {
      if ((extra.score ?? 0) > (existing.score ?? 0)) existing.score = extra.score;
    } else {
      cuts.push(extra);
    }
  }
  cuts.sort((a, b) => a.timeSec - b.timeSec);
  return { cuts, freezes, samples, impactFrameCandidates };
}

function buildSegmentsFromCuts(options: {
  durationSec: number;
  cuts: CutPoint[];
  minSegmentSec: number;
  maxSegments: number;
}): Array<{
  startSec: number;
  endSec: number;
  boundarySource: ReferenceBoundarySource;
  cutScore?: number;
}> {
  const { durationSec, cuts, minSegmentSec, maxSegments } = options;
  const filtered: CutPoint[] = [];
  for (const cut of [...cuts].sort((a, b) => a.timeSec - b.timeSec)) {
    const prev = filtered.at(-1)?.timeSec ?? 0;
    if (cut.timeSec - prev < minSegmentSec) continue;
    if (durationSec - cut.timeSec < minSegmentSec) continue;
    filtered.push(cut);
  }

  let selectedCuts = filtered;
  if (selectedCuts.length + 1 > maxSegments) {
    selectedCuts = [...filtered]
      .sort((a, b) => (b.score ?? 0) - (a.score ?? 0))
      .slice(0, maxSegments - 1)
      .sort((a, b) => a.timeSec - b.timeSec);
  }

  if (selectedCuts.length === 0) {
    if (durationSec >= 3) {
      const count = Math.min(maxSegments, Math.max(2, Math.round(durationSec / 3)));
      const step = durationSec / count;
      return Array.from({ length: count }, (_, idx) => ({
        startSec: round3(idx * step),
        endSec: round3(idx === count - 1 ? durationSec : (idx + 1) * step),
        boundarySource: "uniform_fallback" as const,
      }));
    }
    return [
      { startSec: 0, endSec: round3(durationSec), boundarySource: "uniform_fallback" as const },
    ];
  }

  const out: Array<{
    startSec: number;
    endSec: number;
    boundarySource: ReferenceBoundarySource;
    cutScore?: number;
  }> = [];
  let cursor = 0;
  for (const cut of selectedCuts) {
    out.push({
      startSec: round3(cursor),
      endSec: round3(cut.timeSec),
      boundarySource: "scdet",
      ...(cut.score !== undefined ? { cutScore: cut.score } : {}),
    });
    cursor = cut.timeSec;
  }
  out.push({
    startSec: round3(cursor),
    endSec: round3(durationSec),
    boundarySource: "scdet",
  });
  return out;
}

function buildContactSheetPng(segments: ReferenceSegment[], outPath: string): void {
  const rowsToShow = segments.slice(0, 8);
  const cellW = 320;
  const cellH = 180;
  const pad = 4;
  const inputs: string[] = [];
  const rowFilters: string[] = [];
  const rowLabels: string[] = [];
  let inputIdx = 0;

  for (let r = 0; r < rowsToShow.length; r++) {
    const seg = rowsToShow[r]!;
    const framePaths = [seg.keyframePaths.first, seg.keyframePaths.mid, seg.keyframePaths.last];
    const scaledLabels: string[] = [];
    for (let c = 0; c < framePaths.length; c++) {
      inputs.push("-i", framePaths[c]!);
      const lbl = `f_${r}_${c}`;
      rowFilters.push(
        `[${inputIdx}:v]scale=${cellW}:${cellH}:force_original_aspect_ratio=decrease,format=rgb24,setsar=1,pad=${cellW}:${cellH}:(ow-iw)/2:(oh-ih)/2:0x101014,pad=iw+${pad}:ih+${pad}:${pad / 2}:${pad / 2}:0x0b0d12[${lbl}]`,
      );
      scaledLabels.push(`[${lbl}]`);
      inputIdx++;
    }
    const rowLbl = `row_${r}`;
    rowFilters.push(`${scaledLabels.join("")}hstack=inputs=3[${rowLbl}]`);
    rowLabels.push(`[${rowLbl}]`);
  }

  const finalFilter =
    rowLabels.length === 1
      ? `${rowFilters.join(";")};${rowLabels[0]}copy[out]`
      : `${rowFilters.join(";")};${rowLabels.join("")}vstack=inputs=${rowLabels.length}[out]`;

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const res = runFfmpegChecked([
    "-v",
    "error",
    "-y",
    ...inputs,
    "-filter_complex",
    finalFilter,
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
    // Fallback gracefully to the first segment mid frame when FFmpeg filter graph fails.
    const fallback = segments[0]?.keyframePaths.mid;
    if (fallback && fs.statSync(fallback, { throwIfNoEntry: false })?.isFile()) {
      fs.copyFileSync(fallback, outPath);
      return;
    }
    throw new Error(
      `Failed to compose reference breakdown contact sheet: ${res.stderr.slice(0, 240)}`,
    );
  }
}

export async function analyzeReferenceVideo(
  workspace: IVideoWorkspace,
  projectId: string,
  options: AnalyzeReferenceVideoOptions,
): Promise<{
  breakdown: ReferenceBreakdownWithImpact;
  breakdownJsonPath: string;
  contactSheetPath: string;
}> {
  const projectPaths = workspace.getProjectPaths(projectId);
  let sourcePath: string | undefined;
  if (options.sourceAssetId?.trim()) {
    sourcePath = workspace.resolveAssetAbsolutePath(projectId, options.sourceAssetId.trim());
  } else if (options.sourcePath?.trim()) {
    sourcePath = path.resolve(options.sourcePath.trim());
  }
  if (!sourcePath || !fs.statSync(sourcePath, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(
      `analyzeReferenceVideo requires an existing video file via 'sourceAssetId' or 'sourcePath' (got '${sourcePath ?? ""}').`,
    );
  }

  const probe = probeMedia(sourcePath);
  if (!(probe.durationSec > 0 && probe.width > 0 && probe.height > 0)) {
    throw new Error("Reference video must have positive duration and frame dimensions.");
  }

  const sceneThreshold = Math.max(4, Math.min(40, options.sceneThreshold ?? 12));
  const minSegmentSec = Math.max(0.25, Math.min(10, options.minSegmentSec ?? 0.5));
  const maxSegments = Math.max(1, Math.min(32, Math.round(options.maxSegments ?? 16)));
  const fps = probe.fps > 0 ? Math.round(probe.fps * 1000) / 1000 : 30;
  const nbFrames = probe.nbFrames ?? Math.max(1, Math.round(probe.durationSec * fps));
  const ratioGcd = (a: number, b: number): number => (b === 0 ? a : ratioGcd(b, a % b));
  const d = ratioGcd(probe.width, probe.height) || 1;
  const aspectRatio = `${Math.round(probe.width / d)}:${Math.round(probe.height / d)}`;

  const breakdownId = options.breakdownId?.trim() || shortId("rb");
  const breakdownDir = resolveContainedPath(
    projectPaths.referencesDir,
    `breakdowns/${breakdownId}`,
  );
  const framesDir = resolveContainedPath(breakdownDir, "frames");
  fs.mkdirSync(framesDir, { recursive: true });

  const { cuts, freezes, samples, impactFrameCandidates } = parseTemporalScan(
    sourcePath,
    probe.durationSec,
    sceneThreshold,
  );
  const rawSegments = buildSegmentsFromCuts({
    durationSec: probe.durationSec,
    cuts,
    minSegmentSec,
    maxSegments,
  });

  const segments: ReferenceSegment[] = [];
  const totalFramesRounded = Math.max(rawSegments.length, Math.round(probe.durationSec * fps));
  let frameCursor = 0;
  let revealSegmentsSampled = 0;

  for (let i = 0; i < rawSegments.length; i++) {
    const raw = rawSegments[i]!;
    const segmentId = `seg_${String(i + 1).padStart(2, "0")}`;
    const durationSec = round3(Math.max(0.05, raw.endSec - raw.startSec));
    const endFrame =
      i === rawSegments.length - 1
        ? totalFramesRounded
        : Math.max(frameCursor + 1, Math.round(raw.endSec * fps));
    const startFrame = frameCursor;
    const durationInFrames = Math.max(1, endFrame - startFrame);
    frameCursor = endFrame;

    const framePad = Math.min(durationSec * 0.2, 1.5 / Math.max(1, fps) + 0.01);
    const safeTail = Math.max(
      raw.startSec,
      Math.min(probe.durationSec - Math.max(0.04, 1 / Math.max(1, fps)), raw.endSec - framePad),
    );
    const firstTime = Math.min(safeTail, raw.startSec + Math.min(0.05, durationSec * 0.1));
    const midTime = Math.min(safeTail, raw.startSec + durationSec * 0.5);
    const lastTime = safeTail;

    const firstPath = resolveContainedPath(framesDir, `${segmentId}-first.png`);
    const midPath = resolveContainedPath(framesDir, `${segmentId}-mid.png`);
    const lastPath = resolveContainedPath(framesDir, `${segmentId}-last.png`);

    const okFirst = extractFramePng(sourcePath, firstTime, firstPath);
    const okMid = extractFramePng(sourcePath, midTime, midPath);
    const okLast = extractFramePng(sourcePath, lastTime, lastPath);
    if (!okMid && okFirst) fs.copyFileSync(firstPath, midPath);
    if (!okFirst && okMid) fs.copyFileSync(midPath, firstPath);
    if (!okLast && okMid) fs.copyFileSync(midPath, lastPath);
    if (!fs.statSync(midPath, { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`Failed to extract representative keyframes for segment '${segmentId}'.`);
    }

    const visualTokens = extractImageVisualTokens(midPath);
    const segSamples = samples.filter((s) => s.timeSec >= raw.startSec && s.timeSec <= raw.endSec);
    const avgEnergy = segSamples.length
      ? round1(segSamples.reduce((acc, s) => acc + s.energy, 0) / segSamples.length)
      : 0;
    const peakSample = segSamples.length
      ? segSamples.reduce((a, b) => (b.energy > a.energy ? b : a))
      : { timeSec: round3(midTime), energy: avgEnergy };
    const pacingHint = avgEnergy < 8 ? "calm" : avgEnergy < 20 ? "moderate" : "energetic";
    const hasFreeze = freezes.some((f) => f.startSec < raw.endSec && f.endSec > raw.startSec);
    const suggestedDriver =
      avgEnergy < 4
        ? "reference_guided_code"
        : avgEnergy >= 18
          ? "diffusion_full_ref"
          : "diffusion_first_last";

    let reveal:
      | Pick<
          ReferenceSegment,
          | "intraShotStripPath"
          | "detectedStructureGrammar"
          | "intraShotRevealEvents"
          | "revealEdgeSharpness"
        >
      | undefined;
    if (durationSec >= 0.75 && durationSec <= 8 && revealSegmentsSampled < 16) {
      revealSegmentsSampled++;
      const count = Math.min(8, Math.max(6, Math.round(durationSec * 4)));
      const safeStart = raw.startSec + 0.04;
      const times = Array.from(
        { length: count },
        (_, j) => safeStart + (j * (safeTail - safeStart)) / (count - 1),
      );
      const frames = decodeMediumRgbFrameSeries(sourcePath, safeStart, safeTail, count);
      const sequence = analyzeIntraShotSequence(frames, fps);
      if (sequence.isProgressiveReveal) {
        const intraShotStripPath = buildIntraShotStrip(sourcePath, times, framesDir, segmentId);
        reveal = {
          ...(intraShotStripPath ? { intraShotStripPath } : {}),
          detectedStructureGrammar: sequence.detectedStructureGrammar,
          intraShotRevealEvents: sequence.events.slice(0, 24),
          revealEdgeSharpness: round3(sequence.meanEdgeSharpness),
        };
      }
    }

    segments.push({
      index: i,
      segmentId,
      startSec: raw.startSec,
      endSec: raw.endSec,
      durationSec,
      startFrame,
      endFrame,
      durationInFrames,
      boundarySource: raw.boundarySource,
      keyframePaths: { first: firstPath, mid: midPath, last: lastPath },
      visualTokens,
      motion: {
        avgEnergy,
        peakEnergy: peakSample.energy,
        peakTimeSec: peakSample.timeSec,
        pacingHint,
        hasFreeze,
        ...(raw.cutScore !== undefined ? { cutScore: raw.cutScore } : {}),
      },
      suggestedDriver,
      ...reveal,
    });
  }

  const contactSheetPath = resolveContainedPath(breakdownDir, "contact-sheet.png");
  buildContactSheetPng(segments, contactSheetPath);
  const contactSheetSha256 = sha256File(contactSheetPath).sha256;
  const sourceSha256 = sha256File(sourcePath).sha256;

  const globalSeg = segments[Math.floor(segments.length / 2)] ?? segments[0]!;
  const globalVisualTokens = globalSeg.visualTokens;
  const suggestedThemeOverrides = {
    bg: globalVisualTokens.suggestedBackgroundHex,
    accent: globalVisualTokens.suggestedAccentHex,
    text: globalVisualTokens.polarity === "dark" ? "#F5F7FA" : "#111827",
  };

  const unverifiedItems: string[] = [
    "Camera movement vectors, lens/shot scale, exact typography, and transition aesthetics require multimodal brain review of contact-sheet.png.",
    "Motion energy reflects pixel-difference intensity rather than optical flow vectors.",
  ];
  if (segments.some((segment) => segment.intraShotStripPath)) {
    unverifiedItems.push(
      "Intra-shot progression strips were generated for multimodal review of inferred reveal timing and structure.",
    );
  }
  if (segments.some((segment) => segment.detectedStructureGrammar && !segment.intraShotStripPath)) {
    unverifiedItems.push(
      "At least one inferred intra-shot reveal could not be rendered as a progression strip.",
    );
  }

  let audioSummary: ReferenceAudioSummary | undefined;
  if (probe.hasAudio && options.analyzeAudio !== false) {
    if (options.sourceAssetId?.trim()) {
      try {
        const extracted = await extractAudioFromVideoAsset(workspace, projectId, {
          sourceAssetId: options.sourceAssetId.trim(),
          format: "wav",
          sampleRate: 16000,
          channels: 1,
        });
        const analysis = analyzeAudioTrack(workspace, projectId, extracted.asset.id, {
          fps: Math.min(60, Math.max(15, Math.round(fps))),
        });
        audioSummary = {
          extractedAudioAssetId: extracted.asset.id,
          estimatedBpm: analysis.estimatedBpm,
          ...(analysis.bpmConfidence !== undefined
            ? { bpmConfidence: analysis.bpmConfidence }
            : {}),
          ...(analysis.bpmCandidates?.length ? { bpmCandidates: analysis.bpmCandidates } : {}),
          ...(analysis.beatPhaseSec !== undefined ? { beatPhaseSec: analysis.beatPhaseSec } : {}),
          ...(analysis.beatGridFrames?.length ? { beatGridFrames: analysis.beatGridFrames } : {}),
          ...(analysis.analysisMethod ? { analysisMethod: analysis.analysisMethod } : {}),
          beatFrames: analysis.beatFrames,
          dropFrames: analysis.dropFrames,
          silenceRanges: analysis.silenceRanges,
        };
      } catch (error) {
        unverifiedItems.push(
          `Audio beat analysis skipped: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    } else {
      unverifiedItems.push(
        "Audio stream detected, but pass 'sourceAssetId' (imported project asset) to enable derived audio extraction and BPM/beat analysis.",
      );
    }

    if (options.runAsr === true) {
      if (isToolDisabled("asr-whisper")) {
        unverifiedItems.push(
          "ASR transcription requested but 'asr-whisper' is disabled in plugin registry (enabled: false).",
        );
      } else if (!options.sourceAssetId?.trim()) {
        unverifiedItems.push(
          "ASR transcription requested, but pass 'sourceAssetId' to persist derived captions JSON.",
        );
      } else {
        try {
          const asr = await transcribeAudioAssetAsr(workspace, projectId, {
            sourceAssetId: options.sourceAssetId.trim(),
            repoRoot: options.repoRoot,
            model: options.asrModel,
            language: options.asrLanguage,
          });
          audioSummary = {
            ...(audioSummary ?? { beatFrames: [], dropFrames: [], silenceRanges: [] }),
            asrCaptionsAssetId: asr.asset.id,
            ...(asr.captionCount !== undefined ? { asrCaptionCount: asr.captionCount } : {}),
          };
        } catch (error) {
          unverifiedItems.push(
            `ASR transcription failed (non-blocking): ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    }
  } else if (options.runAsr === true && !probe.hasAudio) {
    unverifiedItems.push("ASR transcription skipped: reference video contains no audio stream.");
  }

  const downsampledMotion =
    samples.length > 240
      ? samples.filter((_, idx) => idx % Math.ceil(samples.length / 240) === 0)
      : samples;

  const breakdown = ReferenceBreakdownWithImpactSchema.parse({
    schemaVersion: 1,
    breakdownId,
    ...(options.sourceAssetId?.trim() ? { sourceAssetId: options.sourceAssetId.trim() } : {}),
    sourcePath,
    sourceSha256,
    createdAt: new Date().toISOString(),
    probe: {
      durationSec: round3(probe.durationSec),
      width: probe.width,
      height: probe.height,
      fps,
      nbFrames,
      aspectRatio,
      hasAudio: probe.hasAudio,
    },
    sceneThreshold,
    segments,
    ...(impactFrameCandidates.length ? { impactFrameCandidates } : {}),
    contactSheetPath,
    contactSheetSha256,
    globalVisualTokens,
    suggestedThemeOverrides,
    ...(audioSummary ? { audioSummary } : {}),
    motionSamples: downsampledMotion,
    unverifiedItems,
  });

  const breakdownJsonPath = resolveContainedPath(breakdownDir, "breakdown.json");
  const latestPath = resolveContainedPath(projectPaths.referencesDir, "breakdowns/latest.json");
  atomicWriteJson(breakdownJsonPath, breakdown);
  atomicWriteJson(latestPath, {
    breakdownId: breakdown.breakdownId,
    createdAt: breakdown.createdAt,
  });

  return { breakdown, breakdownJsonPath, contactSheetPath };
}

export function loadReferenceBreakdown(
  workspace: IVideoWorkspace,
  projectId: string,
  breakdownId?: string,
): ReferenceBreakdownWithImpact {
  const projectPaths = workspace.getProjectPaths(projectId);
  let targetId = breakdownId?.trim();
  if (!targetId) {
    const latestPath = resolveContainedPath(projectPaths.referencesDir, "breakdowns/latest.json");
    if (!fs.statSync(latestPath, { throwIfNoEntry: false })?.isFile()) {
      throw new Error(
        `No reference video breakdown found in project '${projectId}'. Run analyze_video first.`,
      );
    }
    const pointer = JSON.parse(fs.readFileSync(latestPath, "utf8")) as { breakdownId?: string };
    targetId = pointer.breakdownId;
  }
  if (!targetId) {
    throw new Error(`Invalid latest breakdown pointer in project '${projectId}'.`);
  }
  const jsonPath = resolveContainedPath(
    projectPaths.referencesDir,
    `breakdowns/${targetId}/breakdown.json`,
  );
  return ReferenceBreakdownWithImpactSchema.parse(JSON.parse(fs.readFileSync(jsonPath, "utf8")));
}
