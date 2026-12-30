import fs from "node:fs";
import path from "node:path";
import { runFfmpegSync } from "../../../../platform/drivers/ffmpegDriver.js";
import {
  analyzeTemporalMetricsSync,
  type ClipTemporalMetrics,
  computeTemporalFlicker,
} from "../shared/clipVerify.js";
import {
  type AudioMasteringMode,
  type CrossShotStyleDrift,
  computeShotTimeline,
  type MediaProbe,
  type QcCheckResult,
  type QcReport,
  QcReportSchema,
  type QcShowResult,
  type Shot,
  type Storyboard,
  type TripleReviewSheets,
  totalStoryboardFrames,
} from "../shared/contracts/index.js";
import { sha256File, shortId } from "../shared/hash.js";
import type { IVideoWorkspace } from "../shared/interfaces.js";
import { probeMedia } from "../shared/mediaProbe.js";
import { resolveContainedPath } from "../shared/paths.js";

export { probeMedia };

const unverifiedItems = [
  "Subjective visual aesthetics and typography harmony require human or VLM review",
  "Copy factual accuracy and brand tone require human review",
  "Human acceptance requires a separate decision",
];
const unavailableHash = "0".repeat(64);

function runFfmpeg(args: string[], options: { log?: boolean; cwd?: string } = {}): string {
  // execFileSync returns stdout only. FFmpeg's report filters write to stderr.
  const result = runFfmpegSync(
    ["-hide_banner", "-nostdin", "-nostats", "-loglevel", options.log ? "info" : "error", ...args],
    {
      cwd: options.cwd,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `FFmpeg exited with ${result.signal ?? result.status}: ${String(result.stderr ?? "").trim()}`,
    );
  }
  return String(result.stderr ?? "");
}

function detectedRatio(output: string, pattern: RegExp, durationSec: number): number {
  const seconds = Array.from(output.matchAll(pattern), (match) => Number(match[1])).reduce(
    (total, seconds) => total + seconds,
    0,
  );
  return Math.max(0, Math.min(1, seconds / durationSec));
}

export function detectBlackFrames(videoPath: string, durationSec: number): number {
  if (!(durationSec > 0)) return 0;
  const output = runFfmpeg(
    [
      "-i",
      path.resolve(videoPath),
      "-vf",
      "blackdetect=d=0.1:pix_th=0.10",
      "-an",
      "-f",
      "null",
      "-",
    ],
    { log: true },
  );
  return detectedRatio(output, /black_duration:\s*([\d.eE+-]+)/g, durationSec);
}

export function measureOpeningHookActivity(
  videoPath: string,
  durationSec: number,
  _fps: number,
  options?: { cropLetterbox?: boolean; minimalMotionActing?: boolean },
) {
  const winSec = Math.min(3, durationSec);
  if (!(winSec > 0)) throw new Error("Opening hook measurement requires a positive duration");

  const sampleFps = 2;
  const width = 160;
  const height = 90;
  const frameBytes = width * height * 3;
  const result = runFfmpegSync(
    [
      "-hide_banner",
      "-nostdin",
      "-loglevel",
      "error",
      "-i",
      path.resolve(videoPath),
      "-map",
      "0:v:0",
      "-t",
      String(winSec),
      "-vf",
      `fps=${sampleFps},scale=${width}:${height}:flags=area`,
      "-f",
      "rawvideo",
      "-pix_fmt",
      "rgb24",
      "pipe:1",
    ],
    {
      maxBuffer: 1024 * 1024,
    },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `FFmpeg exited with ${result.signal ?? result.status}: ${result.stderr.toString("utf8").trim()}`,
    );
  }

  const frames = result.stdout as Buffer;
  const sampledFrames = Math.floor(frames.length / frameBytes);
  if (sampledFrames === 0) throw new Error("FFmpeg returned no opening frames");

  // Scale the Rec. 709 coefficients by 10,000 to keep the cutoffs exact.
  const lumaAt = (offset: number) =>
    2126 * frames[offset]! + 7152 * frames[offset + 1]! + 722 * frames[offset + 2]!;
  const rowBytes = width * 3;
  const hasBlackMean = (top: number, bottom: number) => {
    let lumaSum = 0;
    for (let offset = top * rowBytes; offset < bottom * rowBytes; offset += 3) {
      lumaSum += lumaAt(offset);
    }
    return lumaSum < (bottom - top) * width * 8 * 10000;
  };
  let activeTopRow = 0;
  let activeBottomRow = height;
  if (options?.cropLetterbox === true || (hasBlackMean(0, 8) && hasBlackMean(height - 8, height))) {
    const maxBandRows = Math.floor(height * 0.2);
    while (activeTopRow < maxBandRows && hasBlackMean(activeTopRow, activeTopRow + 1)) {
      activeTopRow++;
    }
    while (
      activeBottomRow > height - maxBandRows &&
      hasBlackMean(activeBottomRow - 1, activeBottomRow)
    ) {
      activeBottomRow--;
    }
  }
  const activeStart = activeTopRow * rowBytes;
  const activeEnd = activeBottomRow * rowBytes;
  const activeBytes = activeEnd - activeStart;
  const activePixelCount = activeBytes / 3;
  const firstSecondFrames = Math.min(sampledFrames, sampleFps);
  let blackPixels = 0;
  let maxOpeningFrameBlackRatio = 0;
  for (let frame = 0; frame < firstSecondFrames; frame++) {
    const start = frame * frameBytes;
    let frameBlackPixels = 0;
    for (let offset = start + activeStart; offset < start + activeEnd; offset += 3) {
      if (lumaAt(offset) < 18 * 10000) frameBlackPixels++;
    }
    blackPixels += frameBlackPixels;
    maxOpeningFrameBlackRatio = Math.max(
      maxOpeningFrameBlackRatio,
      frameBlackPixels / activePixelCount,
    );
  }

  let deltaSum = 0;
  let stillRun = 0;
  let maxStillRun = 0;
  for (let frame = 1; frame < sampledFrames; frame++) {
    const start = frame * frameBytes;
    let channelDeltaSum = 0;
    for (let offset = start + activeStart; offset < start + activeEnd; offset++) {
      channelDeltaSum += Math.abs(frames[offset]! - frames[offset - frameBytes]!);
    }
    const delta = channelDeltaSum / activeBytes;
    deltaSum += delta;
    stillRun = delta < 2 ? stillRun + 1 : 0;
    maxStillRun = Math.max(maxStillRun, stillRun);
  }

  return {
    opening1sBlackRatio: blackPixels / (firstSecondFrames * activePixelCount),
    maxOpeningFrameBlackRatio,
    opening3sMeanDelta: sampledFrames > 1 ? deltaSum / (sampledFrames - 1) : 0,
    maxStillRunSec: maxStillRun / sampleFps,
    sampledFrames,
  };
}

export function evaluateOpeningHookCheck({
  opening1sBlackRatio,
  maxOpeningFrameBlackRatio,
  opening3sMeanDelta,
  maxStillRunSec,
  blackRatioLimit,
  stillRunLimit,
  lowKey,
  productionTrack,
}: {
  opening1sBlackRatio: number;
  maxOpeningFrameBlackRatio: number;
  opening3sMeanDelta: number;
  maxStillRunSec: number;
  blackRatioLimit: number;
  stillRunLimit: number;
  lowKey: boolean;
  productionTrack: Storyboard["productionTrack"];
}) {
  const activeDarkOpening =
    !lowKey &&
    productionTrack === "diffusion_cinema" &&
    opening1sBlackRatio <= 0.85 &&
    maxOpeningFrameBlackRatio < 0.9 &&
    maxStillRunSec < stillRunLimit &&
    opening3sMeanDelta >= 20;
  const passed =
    (opening1sBlackRatio <= blackRatioLimit || activeDarkOpening) &&
    maxOpeningFrameBlackRatio < 0.9 &&
    maxStillRunSec < stillRunLimit;
  const note =
    activeDarkOpening && opening1sBlackRatio > blackRatioLimit
      ? " Active high-motion dark opening detected on diffusion_cinema; confirm dark start is intentional."
      : "";
  return { passed, note };
}

export function evaluateBeatCutAlignment(storyboard: Storyboard) {
  const { beatFrames, category, fps, timingMode } = storyboard;
  if (
    (timingMode !== "music_beats" && category !== "music_video") ||
    !beatFrames ||
    beatFrames.length < 4 ||
    storyboard.shots.length < 2
  ) {
    return undefined;
  }

  const errorsMs = computeShotTimeline(storyboard)
    .slice(1)
    .map(({ startFrame }) => {
      let deltaFrames = Infinity;
      for (const beatFrame of beatFrames) {
        deltaFrames = Math.min(deltaFrames, Math.abs(startFrame - beatFrame));
      }
      return (deltaFrames / fps) * 1000;
    })
    .sort((a, b) => a - b);
  const cutCount = errorsMs.length;
  const middle = Math.floor(cutCount / 2);
  const medianErrorMs =
    cutCount % 2 === 0 ? (errorsMs[middle - 1]! + errorsMs[middle]!) / 2 : errorsMs[middle]!;
  return {
    cutCount,
    medianErrorMs,
    maxErrorMs: errorsMs[cutCount - 1]!,
    within55msPct: (errorsMs.filter((error) => error <= 55).length / cutCount) * 100,
    passed: medianErrorMs <= 55,
  };
}

export function detectSilenceRatio(videoPath: string, durationSec: number): number {
  if (!(durationSec > 0)) return 0;
  const output = runFfmpeg(
    ["-i", path.resolve(videoPath), "-af", "silencedetect=n=-50dB:d=0.3", "-vn", "-f", "null", "-"],
    { log: true },
  );
  return detectedRatio(output, /silence_duration:\s*([\d.eE+-]+)/g, durationSec);
}

export function measureAudioLoudness(
  videoPath: string,
): { integratedLufs: number; truePeakDbtp?: number; lra?: number } | undefined {
  const output = runFfmpeg(
    ["-i", path.resolve(videoPath), "-af", "ebur128=peak=true", "-vn", "-f", "null", "-"],
    { log: true },
  );
  // The periodic meter readings also contain I and LRA. Only use the final summary.
  const summaryStart = output.lastIndexOf("Summary:");
  if (summaryStart < 0) return undefined;
  const summary = output.slice(summaryStart);
  const integratedLufs = Number(/I:\s*([-+\d.]+)\s*LUFS/.exec(summary)?.[1]);
  if (!Number.isFinite(integratedLufs) || integratedLufs <= -70) return undefined;
  const truePeakDbtp = Number(/Peak:\s*([-+\d.]+)\s*dBFS/.exec(summary)?.[1]);
  const lra = Number(/LRA:\s*([-+\d.]+)\s*LU/.exec(summary)?.[1]);
  return {
    integratedLufs,
    truePeakDbtp: Number.isFinite(truePeakDbtp) ? truePeakDbtp : undefined,
    lra: Number.isFinite(lra) ? lra : undefined,
  };
}

export function evaluateLoudnessCheck(input: {
  loudnessLufs?: number;
  truePeakDbtp?: number;
  strictDelivery: boolean;
  audioMasteringMode?: AudioMasteringMode;
  loudnessError?: string;
}): Pick<QcCheckResult, "passed" | "expected" | "actual" | "message" | "severity"> {
  const { loudnessLufs, truePeakDbtp, strictDelivery, audioMasteringMode, loudnessError } = input;
  const strictMinLufs = -16.5;
  const minLufs = strictDelivery ? strictMinLufs : -32;
  const maxLufs = strictDelivery ? -11.5 : -8;
  const maxPeak = strictDelivery ? -0.5 : 0.5;
  const peak = truePeakDbtp === undefined ? "" : `, ${truePeakDbtp} dBTP`;
  const quietMusicPreserve =
    audioMasteringMode === "music_preserve" &&
    loudnessLufs !== undefined &&
    loudnessLufs < strictMinLufs;
  return {
    passed:
      loudnessLufs !== undefined &&
      loudnessLufs >= minLufs &&
      loudnessLufs <= maxLufs &&
      (truePeakDbtp === undefined || truePeakDbtp <= maxPeak),
    expected: `${minLufs} to ${maxLufs} LUFS, true peak ≤ ${maxPeak} dBTP`,
    actual: loudnessLufs === undefined ? "Unavailable" : `${loudnessLufs} LUFS${peak}`,
    message: quietMusicPreserve
      ? "For strict delivery, set allowQuietBoost=true with music_preserve to apply quiet-track boost (music_preserve_boosted), or choose broadcast_lufs14 and re-render."
      : (loudnessError ?? "Measured using FFmpeg ebur128 with true peak detection"),
    severity: strictDelivery ? "blocking" : "warning",
  };
}

const dynamicCameraMoves = new Set(["orbit", "crane", "whip_pan", "crash_zoom", "handheld"]);
const explicitComplexMotionCue = /3d|\b(?:physics|cloth|fluid)\b|物理|布料|流体/i;
const complexMotionCue =
  /\b(?:blender|flight|flythrough|particle|bezier|spline|trajectory)\b|飞行|粒子|轨迹|曲线/i;

export interface PacingDurationVarietyReport {
  shotCount: number;
  minSec: number;
  maxSec: number;
  meanSec: number;
  cv: number;
  maxMinRatio: number;
  longestUniformRun: number;
  blueprintContrastRatio?: number;
  passed: boolean;
  summary: string;
}

export function evaluatePacingDurationVariety(storyboard: Storyboard): PacingDurationVarietyReport {
  const fps = Math.max(1, storyboard.fps);
  const durs = storyboard.shots.map((shot) => shot.durationInFrames / fps);
  const shotCount = durs.length;
  if (shotCount === 0) {
    return {
      shotCount: 0,
      minSec: 0,
      maxSec: 0,
      meanSec: 0,
      cv: 0,
      maxMinRatio: 1,
      longestUniformRun: 0,
      passed: true,
      summary: "No shots to evaluate",
    };
  }
  const minSec = Number(Math.min(...durs).toFixed(2));
  const maxSec = Number(Math.max(...durs).toFixed(2));
  const meanSec = Number((durs.reduce((sum, d) => sum + d, 0) / shotCount).toFixed(2));
  const variance = durs.reduce((sum, d) => sum + (d - meanSec) ** 2, 0) / shotCount;
  const cv = meanSec > 0 ? Number((Math.sqrt(variance) / meanSec).toFixed(3)) : 0;
  const maxMinRatio = minSec > 0 ? Number((maxSec / minSec).toFixed(2)) : 1;
  let longestUniformRun = 0;
  let curRun = 0;
  for (const d of durs) {
    if (meanSec > 0 && Math.abs(d - meanSec) / meanSec <= 0.15) {
      curRun += 1;
      if (curRun > longestUniformRun) longestUniformRun = curRun;
    } else {
      curRun = 0;
    }
  }
  const passed = shotCount < 5 || (cv >= 0.2 && maxMinRatio >= 1.75 && longestUniformRun < 6);
  const blueprintContrastRatio = storyboard.pacingBlueprint?.contrastRatio;
  const summary = `min=${minSec}s, max=${maxSec}s, mean=${meanSec}s, CV=${(cv * 100).toFixed(1)}%, max/min=${maxMinRatio}x, longest±15%Run=${longestUniformRun}${
    blueprintContrastRatio ? ` (blueprint target ${blueprintContrastRatio.toFixed(2)}x)` : ""
  }`;
  return {
    shotCount,
    minSec,
    maxSec,
    meanSec,
    cv,
    maxMinRatio,
    longestUniformRun,
    ...(blueprintContrastRatio ? { blueprintContrastRatio } : {}),
    passed,
    summary,
  };
}

export interface CodeAnimationVitalityReport {
  totalShots: number;
  proceduralAnimatedShots: number;
  plateSlideshowShots: number;
  slideshowRatio: number;
  flaggedShotIds: string[];
  passed: boolean;
  summary: string;
}

const LEGACY_SLIDESHOW_PATTERN =
  /\b(?:PlateMotionStage|CodeMvPlateStage|LayeredParallaxScene|ParallaxStage)\b/;
const IMG_TAG_PATTERN = /<Img\b/;
const REMOTE_IMG_SRC_PATTERN = /<Img\b[^>]*src\s*=\s*(?:\{\s*)?["']https?:\/\//i;

function extractShotReferencedAssetIds(code: string): string[] {
  const ids = new Set<string>();
  for (const m of code.matchAll(/\bassets\s*\[\s*["']([^"']+)["']\s*\]/g)) {
    if (m[1]) ids.add(m[1]);
  }
  for (const m of code.matchAll(/\bassets\.([A-Za-z_][A-Za-z0-9_]*)\b/g)) {
    if (m[1]) ids.add(m[1]);
  }
  for (const m of code.matchAll(/\bresolveAsset\w*\(\s*["']([^"']+)["']/g)) {
    if (m[1]) ids.add(m[1]);
  }
  return [...ids];
}

function isAllowedUserArtworkImgShot(
  source: string,
  policy: Storyboard["userArtworkMotionPolicy"],
  assets: readonly { id: string; kind: string; origin?: string }[] | undefined,
): boolean {
  if (policy !== "user_supplied_only") return false;
  if (LEGACY_SLIDESHOW_PATTERN.test(source) || REMOTE_IMG_SRC_PATTERN.test(source)) return false;
  if (!assets?.some((a) => a.kind === "image" && a.origin === "user_import")) {
    return false;
  }
  const byId = new Map(assets.map((a) => [a.id, a]));
  for (const id of extractShotReferencedAssetIds(source)) {
    const asset = byId.get(id);
    if (asset?.origin !== "user_import") return false;
  }
  return /\b(?:interpolate|spring|useSpringMotion)\b/.test(source) || hasProceduralCraft(source);
}
const PROCEDURAL_SIGNAL_PATTERN =
  /\b(?:useShotPhases|BeatChoreographyStage|GenerativeWorldShader|ProceduralCanvasStage|MorphingVectorStage|Procedural3DStage|EditorialKineticStage|WebGLShaderLayer|ThreeCanvas|SvgPathDraw|KineticLyricStage|KineticText|OrbitDiagram|MetricCompareBar|TimelineTrack|RuleMatrixCard|useAudioEnergy)\b|<canvas\b/;
const SHARED_SHOT_IMPORT_PATTERN = /\b(?:from\s*|import\s*(?:\(\s*)?)["']\.\/_shared\//;
const PROCEDURAL_CRAFT_PATTERN =
  /<canvas\b|\bgetContext\s*\(\s*["']2d["']|\bwebgl2?\b|\bTHREE\.|\b(?:GenerativeWorldShader|ProceduralCanvasStage|LayeredDepthCanvas|MorphingVectorStage|MorphPath2D|Procedural3DStage|EditorialKineticStage|ProceduralCamera2D)\b/;

function readCustomShotSource(projectDir: string, shotId: string, customFile?: string) {
  const shotPath = resolveContainedPath(projectDir, customFile ?? `shots/${shotId}.tsx`);
  try {
    return fs.readFileSync(shotPath, "utf8");
  } catch {
    return undefined;
  }
}

function hasProceduralCraft(source: string): boolean {
  if (SHARED_SHOT_IMPORT_PATTERN.test(source) || PROCEDURAL_CRAFT_PATTERN.test(source)) {
    return true;
  }
  return [...source.matchAll(/<svg\b[\s\S]*?<\/svg>/g)].some(
    ([svg]) =>
      (svg.match(/<(?:path|rect|circle|ellipse|line|polygon|polyline)\b/g)?.length ?? 0) >= 3,
  );
}

export interface ProceduralCraftDensityReport {
  totalCustomShots: number;
  craftedShots: number;
  sparseShotIds: string[];
  passed: boolean;
  summary: string;
}

export function evaluateProceduralCraftDensity(
  projectDir: string,
  storyboard: Storyboard,
): ProceduralCraftDensityReport | undefined {
  if (storyboard.productionTrack !== "code_motion") return undefined;
  const customShots = storyboard.shots.filter((shot) => shot.kind === "custom");
  if (customShots.length === 0) return undefined;

  let craftedShots = 0;
  const sparseShotIds: string[] = [];
  for (const shot of customShots) {
    const source = readCustomShotSource(projectDir, shot.id, shot.customFile);
    if (source === undefined) continue;
    if (hasProceduralCraft(source)) {
      craftedShots += 1;
    } else {
      sparseShotIds.push(shot.id);
    }
  }
  const totalCustomShots = craftedShots + sparseShotIds.length;
  if (totalCustomShots === 0) return undefined;
  const passed = sparseShotIds.length * 2 < totalCustomShots;
  return {
    totalCustomShots,
    craftedShots,
    sparseShotIds,
    passed,
    summary: `${craftedShots}/${totalCustomShots} custom shots render substantive procedural/shared-world visuals`,
  };
}

export function evaluateCodeAnimationVitality(
  projectDir: string,
  storyboard: Storyboard,
  assets?: readonly { id: string; kind: string; origin?: string }[],
): CodeAnimationVitalityReport | undefined {
  const shots = storyboard.shots;
  if (shots.length === 0) return undefined;
  const diffusionCount = shots.filter((s) => s.visualDriver?.startsWith("diffusion_")).length;
  if (storyboard.productionTrack === "diffusion_cinema") return undefined;
  const explicitCodeMotion = storyboard.productionTrack === "code_motion";
  const codeCount = shots.filter(
    (s) => s.visualDriver === "code_only" || s.visualDriver === "code_motion",
  ).length;
  const isCodeProject =
    explicitCodeMotion || (diffusionCount === 0 && codeCount >= Math.ceil(shots.length * 0.5));
  if (!isCodeProject) return undefined;

  let sharedBundle = "";
  const sharedDir = resolveContainedPath(projectDir, "shots/_shared");
  if (fs.statSync(sharedDir, { throwIfNoEntry: false })?.isDirectory()) {
    for (const entry of fs.readdirSync(sharedDir)) {
      if (!/\.(?:tsx?|jsx?)$/.test(entry)) continue;
      try {
        sharedBundle += `\n${fs.readFileSync(path.join(sharedDir, entry), "utf8")}`;
      } catch {
        // Ignore unreadable shared files.
      }
    }
  }

  let proceduralAnimatedShots = 0;
  let plateSlideshowShots = 0;
  const flaggedShotIds: string[] = [];

  for (const shot of shots) {
    if (shot.kind === "template") {
      if (shot.componentId === "video_clip") continue;
      proceduralAnimatedShots += 1;
      continue;
    }
    const source = readCustomShotSource(projectDir, shot.id, shot.customFile);
    if (source === undefined) continue;
    const usesShared = SHARED_SHOT_IMPORT_PATTERN.test(source);
    const combined = usesShared ? `${source}\n${sharedBundle}` : source;
    const hasProcedural =
      PROCEDURAL_SIGNAL_PATTERN.test(source) ||
      (/\binterpolate\(/.test(source) && /<svg\b/.test(source)) ||
      (usesShared &&
        /\b(?:GenerativeWorldShader|ProceduralCanvasStage|MorphingVectorStage|Procedural3DStage|EditorialKineticStage|useShotPhases)\b/.test(
          combined,
        ));
    const hasLegacySlideshow = LEGACY_SLIDESHOW_PATTERN.test(source);
    const hasDisallowedImg =
      IMG_TAG_PATTERN.test(source) &&
      !isAllowedUserArtworkImgShot(source, storyboard.userArtworkMotionPolicy, assets);
    const looksSlideshow =
      (hasLegacySlideshow || hasDisallowedImg) && (explicitCodeMotion || !hasProcedural);
    if (looksSlideshow) {
      plateSlideshowShots += 1;
      flaggedShotIds.push(shot.id);
    } else if (hasProcedural || /\b(?:interpolate|spring|useSpringMotion)\b/.test(source)) {
      proceduralAnimatedShots += 1;
    }
  }

  const totalShots = shots.length;
  const slideshowRatio = Number((plateSlideshowShots / Math.max(1, totalShots)).toFixed(3));
  const passed = explicitCodeMotion ? plateSlideshowShots === 0 : slideshowRatio <= 0.3;
  const summary = `${proceduralAnimatedShots}/${totalShots} procedural animated shots, ${plateSlideshowShots}/${totalShots} plate-slideshow shots (${(slideshowRatio * 100).toFixed(0)}%)`;
  return {
    totalShots,
    proceduralAnimatedShots,
    plateSlideshowShots,
    slideshowRatio,
    flaggedShotIds,
    passed,
    summary,
  };
}

export function classifyShotMotionRisk(shot: Shot): {
  level: "high" | "standard";
  reasons: string[];
} {
  const reasons: string[] = [];
  let score = 0;
  if (
    shot.visualDriver === "diffusion_i2v" ||
    shot.visualDriver === "diffusion_first_last" ||
    shot.visualDriver === "diffusion_t2v"
  ) {
    reasons.push("diffusion_motion");
    score += 1;
  }
  if (shot.kind === "template" && shot.componentId === "model_3d_showcase") {
    reasons.push("3d_showcase_motion");
    score += 2;
  }
  const moves = [shot.cameraMove, shot.cameraDirection?.cameraMove];
  if (moves.some((move) => move && dynamicCameraMoves.has(move))) {
    reasons.push("dynamic_camera_move");
    score += 2;
  }
  const motionText = [shot.title, shot.notes, shot.metaPrompt].join(" ");
  const explicitMotion = explicitComplexMotionCue.test(motionText);
  if (explicitMotion || complexMotionCue.test(motionText)) {
    reasons.push("complex_motion_cue");
    score += explicitMotion ? 2 : 1.5;
  }
  if (
    (shot.impactProfile?.energy ?? 0) >= 4 &&
    (score > 0 || shot.visualDriver === "diffusion_full_ref")
  ) {
    reasons.push("high_impact_energy");
    score += 1;
  }
  return { level: score >= 2 ? "high" : "standard", reasons };
}

function createTemporalWindowClassifier(
  storyboard: Storyboard,
  fps: number,
  timeline = computeShotTimeline(storyboard),
) {
  const cutWindows = timeline.slice(1).map(({ shot, startFrame, overlapWithPrev }) => {
    const hasFlashOrWhipEdge = shot.transition === "flash_cut" || shot.transition === "whip_pan";
    return {
      startSec: (startFrame - (hasFlashOrWhipEdge ? 3 : 2)) / fps,
      endSec: (startFrame + Math.max(overlapWithPrev + 2, hasFlashOrWhipEdge ? 4 : 2)) / fps,
    };
  });
  const { beatFrames } = storyboard;
  const impactWindows = beatFrames?.length
    ? timeline
        .filter(({ shot }) => shot.beatIntent === "drop" || (shot.impactProfile?.energy ?? 0) >= 4)
        .map(({ shot, startFrame }) => ({
          startSec: startFrame / fps,
          endSec: (startFrame + shot.durationInFrames) / fps,
        }))
    : [];
  const flashWindows: Array<{ startSec: number; endSec: number }> = [];
  for (const { shot, startFrame } of timeline) {
    let hasExplicitFlash = false;
    const rawFreeze =
      shot.props && typeof shot.props === "object"
        ? (shot.props as Record<string, unknown>).freezeAtFrame
        : undefined;
    if (typeof rawFreeze === "number" && Number.isFinite(rawFreeze) && rawFreeze >= 0) {
      hasExplicitFlash = true;
      flashWindows.push({
        startSec: (startFrame + rawFreeze - 1) / fps,
        endSec: (startFrame + rawFreeze + 5) / fps,
      });
    }
    for (const localFrame of shot.impactProfile?.flashFrames ?? []) {
      hasExplicitFlash = true;
      flashWindows.push({
        startSec: (startFrame + localFrame - 1) / fps,
        endSec: (startFrame + localFrame + 4) / fps,
      });
    }
    if (shot.beatIntent === "freeze") {
      if (shot.impactProfile?.peakFrame !== undefined) {
        hasExplicitFlash = true;
        flashWindows.push({
          startSec: (startFrame + shot.impactProfile.peakFrame - 1) / fps,
          endSec: (startFrame + shot.impactProfile.peakFrame + 5) / fps,
        });
      }
      if (!hasExplicitFlash && beatFrames?.length) {
        const shotEnd = startFrame + shot.durationInFrames;
        for (const bf of beatFrames) {
          if (bf >= startFrame && bf < shotEnd) {
            flashWindows.push({
              startSec: (bf - 1.5) / fps,
              endSec: (bf + 5.5) / fps,
            });
          }
        }
      }
    }
  }
  return (timestamp: number) => {
    const isCutSpike = cutWindows.some(
      ({ startSec, endSec }) => timestamp >= startSec && timestamp <= endSec,
    );
    const isBeatImpact = Boolean(
      impactWindows.some(({ startSec, endSec }) => timestamp >= startSec && timestamp < endSec) &&
        beatFrames?.some(
          (frame) => timestamp >= (frame - 1.5) / fps && timestamp <= (frame + 1.5) / fps,
        ),
    );
    const isIntentionalFlash = flashWindows.some(
      ({ startSec, endSec }) => timestamp >= startSec && timestamp <= endSec,
    );
    return { isCutSpike, isBeatImpact, isIntentionalFlash };
  };
}

function classifyTemporalSpikes(
  spikeTimestampsSec: readonly number[],
  classify: ReturnType<typeof createTemporalWindowClassifier>,
) {
  const unexpected: number[] = [];
  const masked: number[] = [];
  const maskedBeatImpacts: number[] = [];
  const maskedIntentionalFlashes: number[] = [];
  for (const timestamp of spikeTimestampsSec) {
    const { isCutSpike, isBeatImpact, isIntentionalFlash } = classify(timestamp);
    if (isCutSpike) masked.push(timestamp);
    if (isBeatImpact) maskedBeatImpacts.push(timestamp);
    if (isIntentionalFlash) maskedIntentionalFlashes.push(timestamp);
    if (!isCutSpike && !isBeatImpact && !isIntentionalFlash) unexpected.push(timestamp);
  }
  return { unexpected, masked, maskedBeatImpacts, maskedIntentionalFlashes };
}

export function filterSpikesOutsideCutWindows(
  spikeTimestampsSec: readonly number[],
  storyboard: Storyboard,
  fps: number,
) {
  return classifyTemporalSpikes(
    spikeTimestampsSec,
    createTemporalWindowClassifier(storyboard, fps),
  );
}

function measureIntraShotFlicker(
  frameDiffs: NonNullable<ClipTemporalMetrics["frameDiffs"]>,
  cutStarts: readonly number[],
  fps: number,
  classify: ReturnType<typeof createTemporalWindowClassifier>,
) {
  const intraShotDiffs: Array<Array<number | undefined>> = [[]];
  let shotIndex = 0;
  let maskedCount = 0;
  for (const { timeSec, yavg } of frameDiffs) {
    const frame = Math.round(timeSec * fps);
    if (frame >= (cutStarts[shotIndex] ?? Infinity)) {
      while (frame >= (cutStarts[shotIndex] ?? Infinity)) shotIndex++;
      intraShotDiffs.push([]);
    }
    const { isCutSpike, isBeatImpact, isIntentionalFlash } = classify(frame / fps);
    const masked = isCutSpike || isBeatImpact || isIntentionalFlash;
    if (masked) maskedCount++;
    // Preserve gaps so the flicker calculation only compares consecutive unmasked diffs.
    intraShotDiffs.at(-1)!.push(masked ? undefined : yavg);
  }
  const perShot = intraShotDiffs.map(computeTemporalFlicker);
  return {
    maskedCount,
    flickerScore: Math.max(...perShot.map((shot) => shot.flickerScore)),
    flickerAlert: perShot.some((shot) => shot.flickerAlert),
  };
}

function computeEvenSampleTimestamps(durationSec: number, fps: number, count: number): number[] {
  const lastFrame = fps > 0 ? Math.max(0, Math.floor(durationSec * fps + 0.001) - 1) : undefined;
  return Array.from({ length: count }, (_, index) => {
    const fraction = (index + 0.5) / count;
    return lastFrame === undefined
      ? fraction * durationSec
      : Math.round(fraction * lastFrame) / fps;
  });
}

export type QcSampleMode = "even" | "per_shot";

export function computePerShotSampleTimestamps(
  storyboard: Storyboard,
  maxDurationSec?: number,
  fraction = 0.55,
): number[] {
  const timeline = computeShotTimeline(storyboard);
  const maxSafeSec = Math.max(0, (maxDurationSec ?? Infinity) - 1 / storyboard.fps);
  return timeline.map((entry, i) => {
    const nextOverlap = timeline[i + 1]?.overlapWithPrev ?? 0;
    const visibleStart = entry.startFrame + entry.overlapWithPrev;
    const visibleEnd = Math.max(
      visibleStart,
      entry.startFrame + entry.shot.durationInFrames - nextOverlap,
    );
    const frame = visibleStart + Math.floor((visibleEnd - visibleStart) * fraction);
    return Math.max(0, Math.min(frame / storyboard.fps, maxSafeSec));
  });
}

function sampleReviewShots(storyboard: Storyboard, durationSec: number) {
  const timestamps = computePerShotSampleTimestamps(storyboard, durationSec);
  const count = Math.min(25, timestamps.length);
  return Array.from({ length: count }, (_, index) => {
    const shotIndex =
      count === timestamps.length
        ? index
        : Math.round((index * (timestamps.length - 1)) / (count - 1));
    return {
      shotIndex,
      shotId: storyboard.shots[shotIndex]!.id,
      timestamp: timestamps[shotIndex]!,
    };
  });
}

function formatFrameSeek(timestamp: number): string {
  return (Math.floor(timestamp * 1_000_000) / 1_000_000).toFixed(6);
}

function measureFrameStyle(videoPath: string, timestamp: number) {
  const width = 64;
  const height = 36;
  const pixelCount = width * height;
  const result = runFfmpegSync(
    [
      "-hide_banner",
      "-nostdin",
      "-loglevel",
      "error",
      "-ss",
      formatFrameSeek(timestamp),
      "-i",
      path.resolve(videoPath),
      "-frames:v",
      "1",
      "-vf",
      `scale=${width}:${height}:flags=area`,
      "-f",
      "rawvideo",
      "-pix_fmt",
      "rgb24",
      "pipe:1",
    ],
    { maxBuffer: 256 * 1024 },
  );
  if (result.error) throw result.error;
  if (result.status !== 0 || result.stdout.length !== pixelCount * 3) {
    const detail = result.stderr.toString().trim() || "No complete RGB frame";
    throw new Error(`Could not extract a style sample at ${timestamp.toFixed(3)}s: ${detail}`);
  }

  const luma = new Float64Array(pixelCount);
  let saturationSum = 0;
  let lumaSum = 0;
  let lumaSquaredSum = 0;
  let gradientSum = 0;
  const rawFrame = result.stdout as Buffer;
  for (let index = 0; index < pixelCount; index++) {
    const offset = index * 3;
    const red = rawFrame[offset]!;
    const green = rawFrame[offset + 1]!;
    const blue = rawFrame[offset + 2]!;
    const max = Math.max(red, green, blue);
    if (max > 0) saturationSum += (max - Math.min(red, green, blue)) / max;

    const value = 0.2126 * red + 0.7152 * green + 0.0722 * blue;
    luma[index] = value;
    lumaSum += value;
    lumaSquaredSum += value * value;
    if (index % width > 0) gradientSum += Math.abs(value - luma[index - 1]!);
    if (index >= width) gradientSum += Math.abs(value - luma[index - width]!);
  }
  return {
    saturation: saturationSum / pixelCount,
    contrast: Math.sqrt(Math.max(0, lumaSquaredSum / pixelCount - (lumaSum / pixelCount) ** 2)),
    edgeDensity: gradientSum / (height * (width - 1) + width * (height - 1)),
  };
}

export function measureCrossShotStyleDrift(
  videoPath: string,
  storyboard: Storyboard,
  durationSec: number,
): CrossShotStyleDrift | undefined {
  if (storyboard.shots.length < 3 || !(durationSec > 0)) return undefined;

  const samples = sampleReviewShots(storyboard, durationSec).map(({ shotId, timestamp }) => ({
    shotId,
    ...measureFrameStyle(videoPath, timestamp),
  }));
  const median = (metric: "saturation" | "contrast" | "edgeDensity") => {
    const values = samples.map((sample) => sample[metric]).sort((a, b) => a - b);
    const middle = Math.floor(values.length / 2);
    return (values[Math.floor((values.length - 1) / 2)]! + values[middle]!) / 2;
  };
  const medianSaturation = median("saturation");
  const medianContrast = median("contrast");
  const medianEdgeDensity = median("edgeDensity");
  const outlierShotIds: string[] = [];
  let maxDriftScore = 0;
  for (const { shotId, saturation, contrast, edgeDensity } of samples) {
    const score = Math.hypot(
      (saturation - medianSaturation) / Math.max(0.12, medianSaturation * 0.4),
      (contrast - medianContrast) / Math.max(12, medianContrast * 0.45),
      (edgeDensity - medianEdgeDensity) / Math.max(2.5, medianEdgeDensity * 0.5),
    );
    if (score >= 2.8) outlierShotIds.push(shotId);
    maxDriftScore = Math.max(maxDriftScore, score);
  }
  const round = (value: number) => Number(value.toFixed(3));
  return {
    sampledShotIds: samples.map(({ shotId }) => shotId),
    outlierShotIds,
    maxDriftScore: round(maxDriftScore),
    medianContrast: round(medianContrast),
    medianSaturation: round(medianSaturation),
    medianEdgeDensity: round(medianEdgeDensity),
    passed: outlierShotIds.length === 0,
  };
}

function extractSheetAtTimestamps(
  videoPath: string,
  outDir: string,
  sheetName: string,
  timestampsSec: number[],
  cols: number,
  rows: number,
  prefix: string,
): string {
  const input = path.resolve(videoPath);
  const outputDir = path.resolve(outDir);
  fs.mkdirSync(outputDir, { recursive: true });
  const tempFiles: string[] = [];
  try {
    timestampsSec.forEach((timestamp, index) => {
      const filename = `${prefix}-${String(index + 1).padStart(2, "0")}.png`;
      tempFiles.push(path.join(outputDir, filename));
      runFfmpeg(
        [
          "-y",
          "-ss",
          formatFrameSeek(timestamp),
          "-i",
          input,
          "-frames:v",
          "1",
          "-threads",
          "1",
          "-update",
          "1",
          filename,
        ],
        { cwd: outputDir },
      );
      if (!fs.existsSync(path.join(outputDir, filename))) {
        throw new Error(`No video frame was found at ${timestamp.toFixed(3)}s`);
      }
    });
    runFfmpeg(
      [
        "-y",
        "-framerate",
        "1",
        "-start_number",
        "1",
        "-t",
        String(timestampsSec.length),
        "-i",
        `${prefix}-%02d.png`,
        "-vf",
        `scale=480:-1:flags=lanczos,tile=${cols}x${rows}:color=0x232833`,
        "-frames:v",
        "1",
        "-threads",
        "1",
        "-update",
        "1",
        sheetName,
      ],
      { cwd: outputDir },
    );
    const sheetPath = path.join(outputDir, sheetName);
    if (!fs.existsSync(sheetPath)) {
      throw new Error(`FFmpeg produced no review sheet: ${sheetName}`);
    }
    return sheetPath;
  } finally {
    for (const tmp of tempFiles) {
      fs.rmSync(tmp, { force: true });
    }
  }
}

export function findClimaxFrameRange(
  storyboard: Storyboard,
  fps: number,
): { startFrame: number; endFrame: number; shotId?: string } | undefined {
  const timeline = computeShotTimeline(storyboard);
  const musicSections = storyboard.musicSections ?? [];
  const scoreSectionOverlap = (startFrame: number, endFrame: number) => {
    let meanRmsDb = -Infinity;
    let targetEnergy = 0;
    for (const section of musicSections) {
      if (section.startFrame >= endFrame || section.endFrame <= startFrame) continue;
      meanRmsDb = Math.max(meanRmsDb, section.meanRmsDb ?? -Infinity);
      targetEnergy = Math.max(targetEnergy, section.targetEnergy ?? 0);
    }
    return { meanRmsDb, targetEnergy };
  };
  const dropShots = timeline.flatMap(({ shot, startFrame }, index) => {
    if (shot.beatIntent !== "drop") return [];
    const endFrame = startFrame + shot.durationInFrames;
    const { meanRmsDb, targetEnergy } = scoreSectionOverlap(startFrame, endFrame);
    return [{ index, shotId: shot.id, startFrame, endFrame, meanRmsDb, targetEnergy }];
  });
  const drop = dropShots.sort((a, b) =>
    a.meanRmsDb === b.meanRmsDb
      ? b.targetEnergy - a.targetEnergy || b.startFrame - a.startFrame
      : b.meanRmsDb - a.meanRmsDb,
  )[0];

  const sectionDropShots = timeline
    .flatMap(({ shot, startFrame }) => {
      if (shot.sectionRole !== "drop") return [];
      const endFrame = startFrame + shot.durationInFrames;
      const { meanRmsDb, targetEnergy } = scoreSectionOverlap(startFrame, endFrame);
      const isClimaxRelease = shot.narrativeSpec?.narrativeFunction === "climax_release" ? 1 : 0;
      return [
        {
          shotId: shot.id,
          startFrame,
          endFrame,
          duration: shot.durationInFrames,
          meanRmsDb,
          targetEnergy,
          isClimaxRelease,
        },
      ];
    })
    .sort((a, b) =>
      a.meanRmsDb === b.meanRmsDb
        ? b.targetEnergy - a.targetEnergy ||
          b.isClimaxRelease - a.isClimaxRelease ||
          b.duration - a.duration ||
          b.startFrame - a.startFrame
        : b.meanRmsDb - a.meanRmsDb,
    );
  const sectionDrop = sectionDropShots[0];

  const climaxReleaseShot = timeline
    .filter(({ shot }) => shot.narrativeSpec?.narrativeFunction === "climax_release")
    .sort(
      (a, b) => b.shot.durationInFrames - a.shot.durationInFrames || b.startFrame - a.startFrame,
    )[0];

  const climaxSection = musicSections
    .filter(({ role }) => role === "drop" || role === "chorus")
    .sort(
      (a, b) =>
        (b.targetEnergy ?? 0) - (a.targetEnergy ?? 0) ||
        (b.meanRmsDb ?? -99) - (a.meanRmsDb ?? -99) ||
        (b.lowBandMean ?? 0) - (a.lowBandMean ?? 0),
    )[0];
  const plannedDropStart =
    drop?.startFrame ??
    sectionDrop?.startFrame ??
    climaxReleaseShot?.startFrame ??
    (climaxSection?.role === "drop" ? climaxSection.startFrame : undefined);
  const totalFrames = totalStoryboardFrames(storyboard);
  const duckingCue = storyboard.audioDuckingCues
    ?.filter(
      ({ startFrame, endFrame, gainDb }) =>
        startFrame < totalFrames && endFrame > startFrame && gainDb < 0,
    )
    .sort((a, b) => {
      const byDropProximity =
        plannedDropStart === undefined
          ? 0
          : Math.abs(a.startFrame - plannedDropStart) - Math.abs(b.startFrame - plannedDropStart);
      return byDropProximity || a.gainDb - b.gainDb || a.startFrame - b.startFrame;
    })[0];
  if (duckingCue) {
    const dropStart = duckingCue.startFrame;
    return {
      startFrame: Math.max(0, dropStart - fps * 0.5),
      endFrame: dropStart + fps * 3,
    };
  }
  if (drop) {
    let { startFrame, endFrame } = drop;
    const maxSpanFrames = Math.floor(fps * 4.5);
    for (let index = drop.index - 1; index >= 0; index--) {
      const { shot, startFrame: previousStart } = timeline[index]!;
      if (shot.beatIntent !== "drop" || endFrame - previousStart > maxSpanFrames) break;
      startFrame = previousStart;
    }
    for (let index = drop.index + 1; index < timeline.length; index++) {
      const { shot, startFrame: nextStart } = timeline[index]!;
      const nextEnd = nextStart + shot.durationInFrames;
      if (shot.beatIntent !== "drop" || nextEnd - startFrame > maxSpanFrames) break;
      endFrame = nextEnd;
    }
    return { startFrame, endFrame, shotId: drop.shotId };
  }
  if (sectionDrop) {
    return {
      startFrame: sectionDrop.startFrame,
      endFrame: sectionDrop.endFrame,
      shotId: sectionDrop.shotId,
    };
  }
  if (climaxReleaseShot) {
    return {
      startFrame: climaxReleaseShot.startFrame,
      endFrame: climaxReleaseShot.startFrame + climaxReleaseShot.shot.durationInFrames,
      shotId: climaxReleaseShot.shot.id,
    };
  }
  if (climaxSection) return climaxSection;

  const payoffEntry = timeline.find(({ shot }) => shot.beatIntent === "payoff");
  const climaxEntry = payoffEntry ?? timeline.find(({ shot }) => shot.beatIntent === "escalation");
  if (!climaxEntry) return undefined;
  const { startFrame, shot } = climaxEntry;
  return { startFrame, endFrame: startFrame + shot.durationInFrames, shotId: shot.id };
}

export function extractTripleReviewSheets(
  videoPath: string,
  outDir: string,
  storyboard: Storyboard,
  durationSec: number,
  relativeToDir?: string,
): TripleReviewSheets {
  if (!Number.isFinite(durationSec) || durationSec <= 0) {
    throw new Error("Triple review sheets require a positive video duration");
  }
  const fps = Math.max(1, storyboard.fps || 24);
  const maxSafeSec = Math.max(0, durationSec - 1 / fps);
  const baseDir = relativeToDir ?? outDir;
  const rel = (abs: string) => relativeVideoPath(baseDir, abs);

  // 1. Opening strip, starting on the first frame and emphasizing the opening beat.
  const openingTimes = [0, 0.35, 0.85, 1.45, 2.15, 2.85].map((time) =>
    Math.min(maxSafeSec, time * Math.min(1, durationSec / 3)),
  );
  const openingAbs = extractSheetAtTimestamps(
    videoPath,
    outDir,
    "opening-strip-0-3s.png",
    openingTimes,
    openingTimes.length,
    1,
    "_opening",
  );

  // 2. Continuity sheet, with early and late coverage where the shot count allows it.
  const continuityShots = sampleReviewShots(storyboard, durationSec);
  const detailedContinuity = storyboard.shots.length <= 12;
  const starts = detailedContinuity
    ? computePerShotSampleTimestamps(storyboard, durationSec, 0.15)
    : [];
  const tails = computePerShotSampleTimestamps(storyboard, durationSec, 0.92);
  const finalShotIndex = storyboard.shots.length - 1;
  const continuityTimes = continuityShots.flatMap(({ shotIndex, timestamp }) => {
    const shot = storyboard.shots[shotIndex]!;
    const isFinal = shotIndex === finalShotIndex;
    if (
      detailedContinuity &&
      (isFinal ||
        shot.durationInFrames >= 3 * fps ||
        shot.diffusionExecutionMode === "subclip_burst")
    ) {
      return [starts[shotIndex]!, timestamp, tails[shotIndex]!];
    }
    return isFinal ? [timestamp, tails[shotIndex]!] : [timestamp];
  });
  const continuityCols =
    continuityTimes.length > 16 ? 5 : Math.min(4, Math.max(1, continuityTimes.length));
  const continuityRows = Math.max(1, Math.ceil(continuityTimes.length / continuityCols));
  const continuityAbs = extractSheetAtTimestamps(
    videoPath,
    outDir,
    "continuity-sheet.png",
    continuityTimes,
    continuityCols,
    continuityRows,
    "_continuity",
  );

  // 3. Drop / climax strip (ducking cue, drop shots, music section, or narrative beat).
  const climaxRange = findClimaxFrameRange(storyboard, fps);
  const climaxStart = Math.max(
    0,
    Math.min(maxSafeSec, climaxRange ? climaxRange.startFrame / fps : durationSec * 0.6),
  );
  const climaxEnd = Math.max(
    climaxStart,
    Math.min(maxSafeSec, climaxRange ? climaxRange.endFrame / fps : durationSec * 0.85),
  );
  const climaxCount = 6;
  const climaxSpan = Math.max(0, climaxEnd - climaxStart);
  const climaxTimes = Array.from({ length: climaxCount }, (_, index) =>
    Math.min(maxSafeSec, climaxStart + (climaxSpan * (index + 0.5)) / climaxCount),
  );
  const climaxAbs = extractSheetAtTimestamps(
    videoPath,
    outDir,
    "drop-climax-strip.png",
    climaxTimes,
    climaxCount,
    1,
    "_climax",
  );

  return {
    openingStripRelativePath: rel(openingAbs),
    continuitySheetRelativePath: rel(continuityAbs),
    dropClimaxStripRelativePath: rel(climaxAbs),
  };
}

export function extractKeyframesAtTimestamps(
  videoPath: string,
  outDir: string,
  timestampsSec: number[],
  options?: { maxCols?: number },
): { keyframePaths: string[]; contactSheetPath: string } {
  const count = timestampsSec.length;
  if (!count || timestampsSec.some((time) => !Number.isFinite(time) || time < 0))
    throw new RangeError("Keyframes require finite nonnegative timestamps");
  const maxCols = options?.maxCols ?? 3;
  if (!Number.isSafeInteger(maxCols) || maxCols < 1)
    throw new RangeError("maxCols must be a positive integer");
  const cols = Math.min(maxCols, count);
  return extractFramesAndSheet(videoPath, outDir, timestampsSec, cols, Math.ceil(count / cols));
}

function extractFramesAndSheet(
  videoPath: string,
  outDir: string,
  timestampsSec: number[],
  cols: number,
  rows: number,
  selection?: string,
) {
  const input = path.resolve(videoPath);
  const outputDir = path.resolve(outDir);
  fs.mkdirSync(outputDir, { recursive: true });
  const count = timestampsSec.length;
  const keyframePaths = timestampsSec.map((timestamp, index) => {
    const seekTime = (Math.floor(timestamp * 1_000_000) / 1_000_000).toFixed(6);
    const filename = `keyframe-${String(index + 1).padStart(2, "0")}.png`;
    runFfmpeg(
      [
        "-y",
        "-ss",
        seekTime,
        "-i",
        input,
        "-frames:v",
        "1",
        "-threads",
        "1",
        "-update",
        "1",
        filename,
      ],
      { cwd: outputDir },
    );
    const absolutePath = path.join(outputDir, filename);
    if (!fs.existsSync(absolutePath))
      throw new Error(`No video frame was found at ${timestamp.toFixed(3)}s`);
    return absolutePath;
  });
  const sheetName = "contact-sheet.png";
  const filters = [
    selection && `select=${selection}`,
    "scale=640:-1:flags=lanczos",
    `tile=${cols}x${rows}:color=0x232833`,
  ]
    .filter(Boolean)
    .join(",");
  runFfmpeg(
    [
      "-y",
      "-framerate",
      "1",
      "-start_number",
      "1",
      "-t",
      String(count),
      "-i",
      "keyframe-%02d.png",
      "-vf",
      filters,
      "-frames:v",
      "1",
      "-threads",
      "1",
      "-update",
      "1",
      sheetName,
    ],
    { cwd: outputDir },
  );
  const contactSheetPath = path.join(outputDir, sheetName);
  if (!fs.existsSync(contactSheetPath)) throw new Error("FFmpeg produced no contact sheet");
  return { keyframePaths, contactSheetPath };
}

function isFile(filename: string): boolean {
  return fs.statSync(filename, { throwIfNoEntry: false })?.isFile() ?? false;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function selectStratifiedShotIndices(storyboard: Storyboard, count: number): number[] {
  const maxSamples = 18;
  const chosen = new Set<number>();
  if (count <= 0) return [];
  const target = Math.min(maxSamples, count);
  chosen.add(0);
  chosen.add(count - 1);

  // Prioritize beat changes and scene-group transitions, then fill evenly.
  const priority: number[] = [];
  for (let index = 1; index < count - 1; index++) {
    const shot = storyboard.shots[index];
    if (!shot) continue;
    const previous = storyboard.shots[index - 1];
    const hasBeat = Boolean(shot.beatIntent);
    const sceneChanged = Boolean(shot.sceneGroup && shot.sceneGroup !== previous?.sceneGroup);
    if (hasBeat || sceneChanged) priority.push(index);
  }
  for (const index of priority) {
    if (chosen.size >= target - 1) break;
    chosen.add(index);
  }
  if (chosen.size < target && count > 2) {
    const remaining = target - chosen.size;
    for (let step = 1; step <= remaining; step++) {
      const index = Math.round((step * (count - 1)) / (remaining + 1));
      if (index > 0 && index < count - 1) chosen.add(index);
    }
  }
  if (chosen.size < target) {
    const remaining = [...chosen].sort((a, b) => a - b);
    for (let i = 0; i < remaining.length - 1 && chosen.size < target; i++) {
      for (let index = remaining[i]! + 1; index < remaining[i + 1]!; index++) {
        if (chosen.size < target) chosen.add(index);
        else break;
      }
    }
  }
  if (chosen.size < target) {
    for (let index = 0; index < count && chosen.size < target; index++) {
      chosen.add(index);
    }
  }
  return [...chosen].sort((a, b) => a - b).slice(0, target);
}

function relativeVideoPath(projectDir: string, filename: string): string {
  const relative = path.relative(projectDir, filename);
  const outside =
    relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
  return (outside || !relative ? filename : relative).replaceAll("\\", "/");
}

export class QcVerifier {
  constructor(private readonly workspace: IVideoWorkspace) {}

  verifyProject(
    projectId: string,
    options?: {
      videoPath?: string;
      requireAudio?: boolean;
      maxBlackFrameRatio?: number;
      durationToleranceSec?: number;
      sampleMode?: QcSampleMode;
      strictDelivery?: boolean;
      includeTripleSheets?: boolean;
    },
  ): QcReport {
    const project = this.workspace.loadProject(projectId);
    const contentHash = this.workspace.computeLiveContentHash(projectId);
    const { projectDir } = this.workspace.getProjectPaths(projectId);
    const { storyboard, latestFinalRender } = project;
    const noBgmConstraint = (storyboard as Record<string, unknown>).noBgmConstraint === true;
    const latestPath =
      latestFinalRender && resolveContainedPath(projectDir, latestFinalRender.relativePath);
    const videoPath =
      options?.videoPath !== undefined
        ? path.resolve(options.videoPath)
        : (latestPath ?? resolveContainedPath(projectDir, "renders/final.mp4"));
    const videoRelativePath = relativeVideoPath(projectDir, videoPath);
    const useRecordedGeometry = videoPath === latestPath;
    const expectedWidth = useRecordedGeometry ? latestFinalRender!.width : storyboard.width;
    const expectedHeight = useRecordedGeometry ? latestFinalRender!.height : storyboard.height;
    const expectedFps = storyboard.fps;
    const expectedFrames = totalStoryboardFrames(storyboard);
    const expectedDurationSec = expectedFrames / expectedFps;
    const highMotionRiskShotIds = storyboard.shots
      .filter((shot) => classifyShotMotionRisk(shot).level === "high")
      .map((shot) => shot.id);
    const requireAudio =
      options?.requireAudio ??
      (Boolean(storyboard.backgroundAudioAssetId) ||
        Boolean(storyboard.musicTracks?.length) ||
        Boolean(storyboard.sfxCues?.length) ||
        storyboard.shots.some((shot) => Boolean(shot.audioAssetId)));
    const maxBlackFrameRatio = options?.maxBlackFrameRatio ?? 0.35;
    const durationToleranceSec = options?.durationToleranceSec ?? 0.45;
    const strictDelivery = options?.strictDelivery === true;
    const qcId = shortId("qc");
    const outDir = resolveContainedPath(projectDir, `qc/${qcId}`);
    const checks: QcCheckResult[] = [];
    const addCheck = (
      id: string,
      name: string,
      passed: boolean,
      expected: string,
      actual: string,
      message: string,
      severity: QcCheckResult["severity"] = "blocking",
    ) => checks.push({ id, name, passed, expected, actual, message, severity });

    const fileExists = Boolean(options?.videoPath !== undefined || latestPath) && isFile(videoPath);
    const videoSha256 = fileExists ? sha256File(videoPath).sha256 : unavailableHash;
    addCheck(
      "file_exists",
      "Video file",
      fileExists,
      "Existing file",
      fileExists ? "Found" : "Missing",
      videoRelativePath,
    );
    let probe: MediaProbe = {
      durationSec: 0,
      width: 0,
      height: 0,
      fps: 0,
      videoCodec: "unknown",
      hasAudio: false,
      fileBytes: 0,
    };
    let probeError: string | undefined;
    if (fileExists) {
      try {
        probe = probeMedia(videoPath);
      } catch (error) {
        probeError = errorMessage(error);
      }
    } else {
      probeError = "The video file is missing";
    }
    addCheck(
      "video_codec",
      "Video codec",
      probe.videoCodec === "h264",
      "h264",
      probe.videoCodec,
      probeError ?? "MP4 delivery uses H.264 video",
    );
    addCheck(
      "color_space_bt709",
      "BT.709 delivery metadata",
      probe.pixFmt === "yuv420p" &&
        (probe.colorSpace === undefined || probe.colorSpace === "bt709") &&
        probe.colorRange !== "pc",
      "yuv420p, BT.709 if tagged, limited range if tagged",
      `pixFmt=${probe.pixFmt ?? "unknown"}, colorSpace=${probe.colorSpace ?? "untagged"}, colorRange=${probe.colorRange ?? "untagged"}`,
      probeError ?? "Checked the video stream pixel format, color space and range",
      "warning",
    );
    addCheck(
      "resolution_match",
      "Resolution",
      probe.width === expectedWidth && probe.height === expectedHeight,
      `${expectedWidth} × ${expectedHeight}`,
      `${probe.width} × ${probe.height}`,
      "Compare against the expected render dimensions",
    );
    const referencedAssetIds = this.workspace.listReferencedAssetIds(projectId);
    for (const { props } of storyboard.shots) {
      for (const [key, value] of Object.entries(props)) {
        if (typeof value === "string" && /[Aa]ssetId$/.test(key)) referencedAssetIds.add(value);
      }
    }
    const minVideoHeight = Math.round(expectedHeight * 0.9);
    const minImageHeight = Math.round(expectedHeight * 0.85);
    const upscaledItems: string[] = [];
    let inspectedCount = 0;
    for (const asset of project.assets) {
      if (!referencedAssetIds.has(asset.id) || (asset.kind !== "video" && asset.kind !== "image")) {
        continue;
      }
      try {
        const absPath = resolveContainedPath(projectDir, asset.relativePath);
        if (!isFile(absPath)) continue;
        let { width, height } = asset;
        if (width === undefined || height === undefined) {
          ({ width, height } = probeMedia(absPath));
        }
        const effectiveWidth = asset.nativeWidth ?? width;
        const effectiveHeight = asset.nativeHeight ?? height;
        if (!(effectiveHeight > 0)) continue;
        inspectedCount++;
        const minHeight = asset.kind === "video" ? minVideoHeight : minImageHeight;
        if (effectiveHeight < minHeight) {
          const upscaleNote =
            asset.upscaledFromResolution || (height !== undefined && height > effectiveHeight)
              ? ` [native before upscale to ${width}×${height}]`
              : "";
          upscaledItems.push(`${asset.id} (${effectiveWidth}×${effectiveHeight}${upscaleNote})`);
        } else if (asset.upscaledFromResolution) {
          upscaledItems.push(`${asset.id} (upscaled from ${asset.upscaledFromResolution})`);
        }
      } catch {
        // Continue QC when a source cannot be resolved or probed.
      }
    }
    if (inspectedCount > 0) {
      addCheck(
        "source_resolution_fidelity",
        "Source resolution fidelity",
        upscaledItems.length === 0,
        `Video ≥ ${minVideoHeight}p, image ≥ ${minImageHeight}p for ${expectedWidth}×${expectedHeight}`,
        upscaledItems.length > 0
          ? `${upscaledItems.length} upscaled: ${upscaledItems.join(", ")}`
          : `All ${inspectedCount} visual assets meet native resolution floor`,
        `Regenerate final clips at ${expectedHeight}p or upscale plates via asset_manage(upscale_image) before strict delivery`,
        strictDelivery ? "blocking" : "warning",
      );
    }
    addCheck(
      "fps_match",
      "Frame rate",
      Math.abs(probe.fps - expectedFps) < 0.01,
      `${expectedFps} fps`,
      `${probe.fps} fps`,
      "Compare against the storyboard frame rate",
    );
    addCheck(
      "duration_match",
      "Duration",
      probe.durationSec > 0 &&
        Math.abs(probe.durationSec - expectedDurationSec) <= durationToleranceSec,
      `${expectedDurationSec.toFixed(3)}s ± ${durationToleranceSec}s`,
      `${probe.durationSec.toFixed(3)}s`,
      "Compare against the sum of storyboard shot durations",
    );
    if (probe.nbFrames !== undefined && probe.nbFrames > 0) {
      const frameDifference = Math.abs(probe.nbFrames - expectedFrames);
      const frameTolerance = strictDelivery
        ? 0
        : Math.max(2, Math.round(expectedFps * durationToleranceSec));
      addCheck(
        "frame_count_match",
        "Frame count",
        strictDelivery ? frameDifference === 0 : frameDifference <= 1,
        strictDelivery ? `${expectedFrames} exact frames` : `${expectedFrames} ± 1 frames`,
        `${probe.nbFrames} frames`,
        strictDelivery
          ? "Strict delivery requires exact round(duration × fps) frame count"
          : `Differences above ${frameTolerance} frames block delivery`,
        strictDelivery || frameDifference > frameTolerance ? "blocking" : "warning",
      );
    }
    if (fileExists && !probeError && probe.fps > 0 && probe.durationSec > 0) {
      const estimatedFrames = probe.durationSec * probe.fps;
      const vfrDetected =
        probe.nbFrames !== undefined &&
        probe.nbFrames > 0 &&
        Math.abs(probe.nbFrames - estimatedFrames) > Math.max(2, probe.fps * 0.15);
      addCheck(
        "vfr_check",
        "Constant frame rate",
        !vfrDetected,
        "CFR matching avg_frame_rate",
        vfrDetected
          ? `Drift detected (nbFrames=${probe.nbFrames} vs dur×fps=${estimatedFrames.toFixed(1)})`
          : `CFR (${probe.fps} fps)`,
        "Verify frame count stays locked to duration × fps (no VFR drift)",
        strictDelivery ? "blocking" : "warning",
      );
    }
    if (requireAudio) {
      addCheck(
        "audio_present",
        "Audio stream",
        probe.hasAudio,
        "Present",
        probe.hasAudio ? "Present" : "Missing",
        "Audio is required for this verification",
      );
    }
    if (noBgmConstraint) {
      const musicTrackCount = storyboard.musicTracks?.length ?? 0;
      addCheck(
        "no_bgm_constraint",
        "No background music",
        !storyboard.backgroundAudioAssetId && musicTrackCount === 0,
        "No background audio asset or music tracks",
        `backgroundAudioAssetId=${storyboard.backgroundAudioAssetId ?? "none"}, musicTracks=${musicTrackCount}`,
        "Checked the storyboard for declared background music",
      );
    }

    let blackFrameRatio = 0;
    let blackError = probeError;
    if (!blackError) {
      try {
        if (probe.durationSec <= 0) throw new Error("Video duration is unavailable");
        blackFrameRatio = detectBlackFrames(videoPath, probe.durationSec);
      } catch (error) {
        blackError = errorMessage(error);
      }
    }
    addCheck(
      "black_frames",
      "Black frames",
      !blackError && blackFrameRatio <= maxBlackFrameRatio,
      `≤ ${maxBlackFrameRatio * 100}%`,
      blackError ? "Unavailable" : `${(blackFrameRatio * 100).toFixed(2)}%`,
      blackError ?? "Measured using FFmpeg blackdetect",
    );

    if (!probeError && probe.durationSec >= 1.5) {
      const firstShot = storyboard.shots[0];
      const lightingKey =
        (firstShot as Record<string, unknown> | undefined)?.lightingKey ??
        (storyboard.openingPlan as Record<string, unknown> | undefined)?.lightingKey;
      const lowKey = lightingKey === "low_key" || lightingKey === "chiaroscuro";
      const blackRatioLimit = lowKey ? 0.7 : 0.25;
      const options = {
        cropLetterbox:
          storyboard.lyricStylePreset === "cinema_letterbox" ||
          firstShot?.impactProfile?.letterbox === true ||
          firstShot?.impactProfile?.atmospherePreset === "cinema_letterbox",
        minimalMotionActing:
          storyboard.productionTrack === "diffusion_cinema" &&
          firstShot?.diffusionStaging?.minimalMotionActing === true,
      };
      const stillRunLimit = options.minimalMotionActing ? 2.6 : 1.5;
      const expected = `≤${blackRatioLimit * 100}% black pixels in the first second, <90% in any sampled first-second frame and <${stillRunLimit}s still run`;
      const lightingNote = lowKey ? ` Low-key mode (${lightingKey}).` : "";
      try {
        const opening = measureOpeningHookActivity(
          videoPath,
          probe.durationSec,
          probe.fps || expectedFps,
          options,
        );
        const { passed, note } = evaluateOpeningHookCheck({
          ...opening,
          blackRatioLimit,
          stillRunLimit,
          lowKey,
          productionTrack: storyboard.productionTrack,
        });
        addCheck(
          "opening_hook_activity",
          "Opening hook activity",
          passed,
          expected,
          `${(opening.opening1sBlackRatio * 100).toFixed(1)}% black, ${(opening.maxOpeningFrameBlackRatio * 100).toFixed(1)}% max frame black, mean RGB delta ${opening.opening3sMeanDelta.toFixed(2)}, ${opening.maxStillRunSec.toFixed(1)}s max still run`,
          `Sampled ${opening.sampledFrames} opening frames at 2 fps.${lightingNote}${note}`,
          "warning",
        );
      } catch (error) {
        addCheck(
          "opening_hook_activity",
          "Opening hook activity",
          false,
          expected,
          "Unavailable",
          `${errorMessage(error)}${lightingNote}`,
          "warning",
        );
      }
    }

    const alignment = evaluateBeatCutAlignment(storyboard);
    if (alignment) {
      addCheck(
        "beat_cut_alignment",
        "Beat cut alignment",
        alignment.passed,
        "Median cut error ≤55 ms",
        `Median ${alignment.medianErrorMs.toFixed(1)} ms, max ${alignment.maxErrorMs.toFixed(1)} ms, ${alignment.within55msPct.toFixed(1)}% within 55 ms`,
        `Measured ${alignment.cutCount} internal shot starts against storyboard beat frames`,
        "warning",
      );
    }

    if (storyboard.shots.length >= 5) {
      const pacingVariety = evaluatePacingDurationVariety(storyboard);
      addCheck(
        "pacing_duration_variety",
        "Pacing duration variety",
        pacingVariety.passed,
        "CV ≥ 20%, max/min ≥ 1.75x, longest ±15% narrow run < 6 shots",
        pacingVariety.summary,
        pacingVariety.passed
          ? "Shot durations exhibit intentional rhythmic contrast"
          : "Shots are overly uniform/short; vary segment durations (0.8-2.2s bursts vs 4.5-9.5s multi-phase holds)",
        "warning",
      );
    }

    const codeVitality = evaluateCodeAnimationVitality(projectDir, storyboard, project.assets);
    if (codeVitality) {
      const explicitCodeMotion = storyboard.productionTrack === "code_motion";
      addCheck(
        "code_animation_vitality",
        "Code animation vitality",
        codeVitality.passed,
        explicitCodeMotion
          ? "0% 2.5D/plate-slideshow shots in code_motion project"
          : "≤ 30% plate-slideshow shots in code project",
        codeVitality.summary,
        codeVitality.passed
          ? "Code shots use genuine procedural animation craft"
          : `2.5D/static-image slideshow detected on shots [${codeVitality.flaggedShotIds.join(", ")}]; author pure procedural rendering via shared world modules + LayeredDepthCanvas / ProceduralCamera2D / GenerativeWorldShader / ProceduralCanvasStage / MorphingVectorStage / Procedural3DStage / EditorialKineticStage`,
        explicitCodeMotion ? "blocking" : "warning",
      );
    }

    const craftDensity = evaluateProceduralCraftDensity(projectDir, storyboard);
    if (craftDensity) {
      addCheck(
        "procedural_craft_density",
        "Procedural craft density",
        craftDensity.passed,
        "> 50% custom shots use shared world modules or multi-layer Canvas/WebGL/3D/SVG craft",
        craftDensity.summary,
        craftDensity.passed
          ? "Custom code shots demonstrate substantive procedural visual craft"
          : `Sparse non-procedural stub(s) detected on shots [${craftDensity.sparseShotIds.join(", ")}]; avoid bare gradient/text cards`,
        storyboard.storyBlueprint ? "blocking" : "warning",
      );
    }

    if (!probeError && probe.durationSec > 0) {
      try {
        const spikeFps = probe.fps || expectedFps;
        const temporal = analyzeTemporalMetricsSync(
          videoPath,
          probe.durationSec,
          spikeFps,
          undefined,
          { includeFrameDiffs: true },
        );
        const timeline = computeShotTimeline(storyboard);
        const classifyWindow = createTemporalWindowClassifier(storyboard, spikeFps, timeline);
        const intraShot = temporal.frameDiffs?.length
          ? measureIntraShotFlicker(
              temporal.frameDiffs,
              timeline.slice(1).map(({ startFrame }) => startFrame),
              spikeFps,
              classifyWindow,
            )
          : undefined;
        const flickerAlert = intraShot?.flickerAlert ?? temporal.flickerAlert;
        const intraShotStats = intraShot
          ? `, intraShotFlickerScore=${Number(intraShot.flickerScore.toFixed(3))}`
          : "";
        const maskedDiffs = intraShot?.maskedCount
          ? ` Masked ${intraShot.maskedCount} frame diff(s) in planned cut, transition, beat-impact or flash windows.`
          : "";
        addCheck(
          "temporal_flicker",
          "Temporal flicker",
          !flickerAlert,
          "Intra-shot flicker score < 6 and no strobe",
          `flickerScore=${temporal.flickerScore}, meanDiff=${temporal.meanFrameDiff}${intraShotStats}`,
          `${flickerAlert ? "Detected abnormal intra-shot luminance flicker or strobe" : "Measured using FFmpeg tblend+signalstats"}.${maskedDiffs}`,
          "warning",
        );
        // The temporal analyzer reports timestamps rounded to milliseconds.
        const { unexpected, masked, maskedBeatImpacts, maskedIntentionalFlashes } =
          classifyTemporalSpikes(
            temporal.diffSpikeTimestamps.map((time) => Math.round(time * spikeFps) / spikeFps),
            classifyWindow,
          );
        const diffusionPulldown = storyboard.productionTrack === "diffusion_cinema";
        const jitterTriggered = unexpected.length > (diffusionPulldown ? 8 : 1);
        const spikeTimes = `, unexpectedSpikes=${unexpected.length} [${unexpected.map((time) => time.toFixed(3)).join(", ")}]s, maskedCutSpikes=${masked.length} [${masked.map((time) => time.toFixed(3)).join(", ")}]s`;
        const beatImpactStats =
          maskedBeatImpacts.length > 0 ? `, maskedBeatImpacts=${maskedBeatImpacts.length}` : "";
        const flashStats =
          maskedIntentionalFlashes.length > 0
            ? `, maskedIntentionalFlashes=${maskedIntentionalFlashes.length}`
            : "";
        const beatImpactMessage =
          maskedBeatImpacts.length > 0
            ? ` Masked ${maskedBeatImpacts.length} beat-impact spike(s).`
            : "";
        const flashMessage =
          maskedIntentionalFlashes.length > 0
            ? ` Masked ${maskedIntentionalFlashes.length} intentional flash/freeze spike(s).`
            : "";
        const jitterMessage = jitterTriggered
          ? "Detected possible frame-jump jitter or Z-fighting spikes"
          : "Measured using FFmpeg scdet+tblend";
        addCheck(
          "temporal_jitter",
          "Temporal jitter",
          !jitterTriggered,
          diffusionPulldown
            ? "≤ 8 unexpected intra-shot spikes (diffusion pulldown tolerance)"
            : "fewer than 2 unexpected intra-shot spikes",
          `maxDiff=${temporal.maxFrameDiff}, spikes=${temporal.diffSpikeCount}, sceneChanges=${temporal.sceneChangeCount}${spikeTimes}${beatImpactStats}${flashStats}`,
          `${jitterMessage}. Found ${unexpected.length} unexpected intra-shot spike(s) and masked ${masked.length} cut/transition spike(s).${beatImpactMessage}${flashMessage}`,
          "warning",
        );
        addCheck(
          "temporal_freeze",
          "Temporal freeze",
          temporal.frozenRatio < 0.8 || probe.durationSec < 1,
          "< 80% frozen frames",
          `${(temporal.frozenRatio * 100).toFixed(1)}% (${temporal.freezeEvents} event(s))`,
          temporal.freezeEvents > 0
            ? "Detected static/frozen interval(s) using FFmpeg freezedetect"
            : "Measured using FFmpeg freezedetect",
          "warning",
        );
      } catch (error) {
        addCheck(
          "temporal_flicker",
          "Temporal flicker",
          false,
          "Intra-shot flicker score < 6 and no strobe",
          "Unavailable",
          errorMessage(error),
          "warning",
        );
      }
    }

    let silentRatio: number | undefined;
    let loudnessLufs: number | undefined;
    let truePeakDbtp: number | undefined;
    if (probe.hasAudio) {
      try {
        silentRatio = detectSilenceRatio(videoPath, probe.durationSec);
        addCheck(
          "silence_ratio",
          "Audio silence",
          silentRatio <= 0.95,
          "≤ 95%",
          `${(silentRatio * 100).toFixed(2)}%`,
          "Measured using FFmpeg silencedetect",
          "warning",
        );
      } catch (error) {
        addCheck(
          "silence_ratio",
          "Audio silence",
          false,
          "≤ 95%",
          "Unavailable",
          errorMessage(error),
          "warning",
        );
      }

      let loudnessError: string | undefined;
      try {
        const loudness = measureAudioLoudness(videoPath);
        loudnessLufs = loudness?.integratedLufs;
        truePeakDbtp = loudness?.truePeakDbtp;
        if (!loudness) loudnessError = "FFmpeg reported no integrated loudness above -70 LUFS";
      } catch (error) {
        loudnessError = errorMessage(error);
      }
      checks.push({
        id: "audio_loudness_ebur128",
        name: "Audio loudness (EBU R128)",
        ...evaluateLoudnessCheck({
          loudnessLufs,
          truePeakDbtp,
          strictDelivery,
          audioMasteringMode: storyboard.audioMasteringMode,
          loudnessError,
        }),
      });
    }

    const contactSheetRelativePath = `qc/${qcId}/contact-sheet.png`;
    let contactSheetSha256 = unavailableHash;
    let keyframeRelativePaths: string[] = [];
    let tripleReviewSheets: TripleReviewSheets | undefined;
    let crossShotStyleDrift: CrossShotStyleDrift | undefined;
    if (!probeError && probe.durationSec > 0 && storyboard.shots.length >= 3) {
      try {
        crossShotStyleDrift = measureCrossShotStyleDrift(videoPath, storyboard, probe.durationSec);
        if (crossShotStyleDrift) {
          addCheck(
            "cross_shot_style_drift",
            "Cross-shot style drift",
            crossShotStyleDrift.passed,
            "0 outlier shots (drift score < 2.8)",
            crossShotStyleDrift.passed
              ? `Max drift ${crossShotStyleDrift.maxDriftScore.toFixed(2)} across ${crossShotStyleDrift.sampledShotIds.length} shots`
              : `Outliers: ${crossShotStyleDrift.outlierShotIds.join(", ")} (max drift ${crossShotStyleDrift.maxDriftScore.toFixed(2)})`,
            crossShotStyleDrift.passed
              ? "Saturation, contrast, and edge density remain cohesive across shots"
              : "Detected visual style cliff across shots; inspect continuity-sheet.png",
            "warning",
          );
        }
      } catch (error) {
        addCheck(
          "cross_shot_style_drift",
          "Cross-shot style drift",
          false,
          "0 outlier shots (drift score < 2.8)",
          "Unavailable",
          errorMessage(error),
          "warning",
        );
      }
    }
    if (!probeError && probe.width > 0 && probe.durationSec > 0) {
      try {
        const fps = Math.max(1, probe.fps || expectedFps);
        const tailSec = Math.max(
          0,
          Math.min(
            probe.durationSec - 1 / fps,
            probe.durationSec - Math.min(0.15, Math.max(0.05, probe.durationSec * 0.08)),
          ),
        );
        const perShot = options?.sampleMode === "per_shot";
        const allTimestamps = perShot
          ? computePerShotSampleTimestamps(storyboard, probe.durationSec)
          : computeEvenSampleTimestamps(probe.durationSec, fps, 5);
        const sampledIndices =
          allTimestamps.length > 18
            ? selectStratifiedShotIndices(storyboard, allTimestamps.length)
            : undefined;
        const sampledTimestamps =
          sampledIndices?.map((index) => allTimestamps[index]!) ?? allTimestamps;
        const lastSec = sampledTimestamps.at(-1);
        const coversTail = lastSec !== undefined && Math.abs(lastSec - tailSec) <= 0.15;
        let sheetTimestamps = sampledTimestamps;
        if (!perShot && coversTail) {
          // Redistribute the five even samples to keep six tiles when the last covers the tail.
          sheetTimestamps = [
            ...computeEvenSampleTimestamps(tailSec || probe.durationSec, fps, 5),
            tailSec,
          ];
        } else if (!sampledTimestamps.includes(tailSec)) {
          sheetTimestamps = [...sampledTimestamps, tailSec].sort((a, b) => a - b);
        }
        const evidence = extractKeyframesAtTimestamps(videoPath, outDir, sheetTimestamps, {
          maxCols: sampledIndices ? 6 : 3,
        });
        if (sampledIndices) {
          fs.writeFileSync(
            path.join(outDir, "per-shot-sampling.json"),
            `${JSON.stringify(
              {
                totalShots: allTimestamps.length,
                sampledShotIndices: sampledIndices,
                sampledTimestampsSec: sampledTimestamps,
              },
              null,
              2,
            )}\n`,
            "utf8",
          );
        }
        contactSheetSha256 = sha256File(evidence.contactSheetPath).sha256;
        keyframeRelativePaths = evidence.keyframePaths.map((filename) =>
          relativeVideoPath(projectDir, filename),
        );
        if (options?.includeTripleSheets) {
          tripleReviewSheets = extractTripleReviewSheets(
            videoPath,
            outDir,
            storyboard,
            probe.durationSec,
            projectDir,
          );
        }
      } catch (error) {
        addCheck(
          "contact_sheet",
          "Contact sheet",
          false,
          "Generated",
          "Unavailable",
          errorMessage(error),
        );
      }
    }
    const state = checks.every((check) => check.passed || check.severity === "warning")
      ? "passed"
      : "failed";
    const report: QcReport = {
      qcId,
      projectId,
      projectRevision: project.revision,
      contentHash,
      videoRelativePath,
      videoSha256,
      expectedWidth,
      expectedHeight,
      expectedFps,
      expectedFrames,
      expectedDurationSec,
      requireAudio,
      probe,
      blackFrameRatio,
      silentRatio,
      loudnessLufs,
      truePeakDbtp,
      contactSheetRelativePath,
      contactSheetSha256,
      keyframeRelativePaths,
      tailHoldKeyframeRelativePath: keyframeRelativePaths.at(-1),
      ...(tripleReviewSheets ? { tripleReviewSheets } : {}),
      ...(crossShotStyleDrift ? { crossShotStyleDrift } : {}),
      highMotionRiskShotIds,
      checks,
      state,
      unverifiedItems: [
        ...unverifiedItems,
        ...(noBgmConstraint
          ? [
              "Native diffusion audio requires listening or classifier confirmation because static silence checks cannot prove the absence of melody in AI-generated audio.",
            ]
          : []),
      ],
      createdAt: new Date().toISOString(),
    };
    if (
      this.workspace.computeLiveContentHash(projectId) !== contentHash ||
      (fileExists && (!isFile(videoPath) || sha256File(videoPath).sha256 !== videoSha256))
    ) {
      throw new Error(`Project ${projectId} or its video changed during QC`);
    }

    const isExternalVideo = options?.videoPath !== undefined && videoPath !== latestPath;
    fs.mkdirSync(outDir, { recursive: true });
    const json = `${JSON.stringify(QcReportSchema.parse(report), null, 2)}\n`;
    fs.writeFileSync(path.join(outDir, "qc.json"), json);
    if (!isExternalVideo) {
      const latestTemp = path.join(path.dirname(outDir), `${qcId}.latest.tmp`);
      fs.writeFileSync(latestTemp, json);
      try {
        fs.renameSync(latestTemp, path.join(path.dirname(outDir), "latest.json"));
      } finally {
        fs.rmSync(latestTemp, { force: true });
      }
      const current = this.workspace.loadProject(projectId);
      this.workspace.saveProject(
        { ...current, latestQcId: qcId, status: state === "passed" ? "qc_passed" : "qc_failed" },
        false,
      );
    }
    return report;
  }

  showQc(projectId: string): QcShowResult {
    const { projectDir } = this.workspace.getProjectPaths(projectId);
    const latest = resolveContainedPath(projectDir, "qc/latest.json");
    const report = QcReportSchema.parse(JSON.parse(fs.readFileSync(latest, "utf8")));
    let staleReason: string | undefined;
    try {
      if (report.projectId !== projectId) {
        staleReason = `QC belongs to project ${report.projectId}`;
      } else if (this.workspace.computeLiveContentHash(projectId) !== report.contentHash) {
        staleReason = "Project content changed since QC";
      } else {
        const video = path.isAbsolute(report.videoRelativePath)
          ? report.videoRelativePath
          : resolveContainedPath(projectDir, report.videoRelativePath);
        const sheet = resolveContainedPath(projectDir, report.contactSheetRelativePath);
        for (const [name, filename, sha256] of [
          ["Video", video, report.videoSha256],
          ["Contact sheet", sheet, report.contactSheetSha256],
        ] as const) {
          if (!isFile(filename)) {
            staleReason = `${name} is missing: ${filename}`;
            break;
          }
          if (sha256File(filename).sha256 !== sha256) {
            staleReason = `${name} SHA256 changed: ${filename}`;
            break;
          }
        }
      }
    } catch (error) {
      staleReason = `QC evidence could not be verified: ${errorMessage(error)}`;
    }
    return {
      recordedState: report.state,
      effectiveState: staleReason ? "stale" : report.state,
      validForCurrentProject: !staleReason,
      staleReason,
      report,
    };
  }
}
