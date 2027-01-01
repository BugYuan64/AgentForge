import fs from "node:fs";
import path from "node:path";
import { runFfmpegSync } from "../../../../../platform/drivers/ffmpegDriver.js";
import {
  type CrossShotStyleDrift,
  computeShotTimeline,
  type Storyboard,
  type TripleReviewSheets,
  totalStoryboardFrames,
} from "../../shared/contracts/index.js";
import { runFfmpeg } from "./qcAudioAndHook.js";

/** @internal */
export function computeEvenSampleTimestamps(
  durationSec: number,
  fps: number,
  count: number,
): number[] {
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

  const timeline = computeShotTimeline(storyboard);
  const progressionShots = timeline.flatMap(({ shot, startFrame, overlapWithPrev }, index) => {
    if ((shot.internalPhases?.length ?? 0) < 2 && (shot.revealChoreography?.layers.length ?? 0) < 3)
      return [];

    const endFrame = startFrame + shot.durationInFrames;
    const soloStartFrame = startFrame + overlapWithPrev;
    const soloEndFrame = endFrame - (timeline[index + 1]?.overlapWithPrev ?? 0);
    // A fully overlapped shot is visible only during its transitions.
    const hasSoloFrames = soloEndFrame > soloStartFrame;
    const visibleStartFrame = hasSoloFrames ? soloStartFrame : startFrame;
    const visibleEndFrame = hasSoloFrames ? soloEndFrame : endFrame;
    if (visibleStartFrame / fps > maxSafeSec) return [];
    return [{ shot, visibleStartFrame, visibleEndFrame }];
  });
  const intraShotProgressionStrips = progressionShots
    .slice(0, 8)
    .map(({ shot, visibleStartFrame, visibleEndFrame }) => {
      const spanFrames = visibleEndFrame - visibleStartFrame;
      const times = [0, 0.15, 0.35, 0.55, 0.75, 0.95].map((fraction) =>
        Math.min(maxSafeSec, (visibleStartFrame + Math.floor(spanFrames * fraction)) / fps),
      );
      const safeId = shot.id.replace(/[^a-zA-Z0-9_-]/g, "_");
      const stripAbs = extractSheetAtTimestamps(
        videoPath,
        outDir,
        `intra-shot-${safeId}.png`,
        times,
        6,
        1,
        `_intra_${safeId}`,
      );
      return { shotId: shot.id, relativePath: rel(stripAbs) };
    });

  return {
    openingStripRelativePath: rel(openingAbs),
    continuitySheetRelativePath: rel(continuityAbs),
    dropClimaxStripRelativePath: rel(climaxAbs),
    ...(intraShotProgressionStrips.length > 0 ? { intraShotProgressionStrips } : {}),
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

/** @internal */
export function selectStratifiedShotIndices(storyboard: Storyboard, count: number): number[] {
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

/** @internal */
export function relativeVideoPath(projectDir: string, filename: string): string {
  const relative = path.relative(projectDir, filename);
  const outside =
    relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
  return (outside || !relative ? filename : relative).replaceAll("\\", "/");
}
