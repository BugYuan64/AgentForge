import path from "node:path";
import { runFfmpegSync } from "../../../../../platform/drivers/ffmpegDriver.js";
import {
  type AudioMasteringMode,
  computeShotTimeline,
  type QcCheckResult,
  type Storyboard,
} from "../../shared/contracts/index.js";

/** @internal Shared FFmpeg invocation for QC filters and frame extraction. */
export function runFfmpeg(args: string[], options: { log?: boolean; cwd?: string } = {}): string {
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
