import fs from "node:fs";
import path from "node:path";
import { type ClipTemporalMetrics, computeTemporalFlicker } from "../../shared/clipVerify.js";
import { computeShotTimeline, type Shot, type Storyboard } from "../../shared/contracts/index.js";
import { resolveContainedPath } from "../../shared/paths.js";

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
  const passed =
    totalCustomShots < 5
      ? sparseShotIds.length === 0
      : sparseShotIds.length * 5 <= totalCustomShots;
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

/** @internal */
export function createTemporalWindowClassifier(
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

/** @internal */
export function classifyTemporalSpikes(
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

/** @internal */
export function measureIntraShotFlicker(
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
