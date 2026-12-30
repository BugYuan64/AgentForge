import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { platformShortId } from "../../../../platform/core/hash.js";
import {
  atomicWritePlatformFile,
  resolveContainedPlatformPath,
} from "../../../../platform/core/paths.js";
import { runFfmpegSync } from "../../../../platform/drivers/ffmpegDriver.js";
import { verifyPngFileHeader } from "../drivers/godotDriver.js";
import { validateGodotWorkspace } from "../gameWorkspace.js";
import { computeGameWorkspaceContentHash } from "./gameJobLedger.js";
import { validateCrossFileGameReferences } from "./gdscriptSandbox.js";

export const GAME_QC_LATEST_REL = "qc/latest.json";

export const GameQcCheckSchema = z.object({
  id: z.string(),
  verdict: z.enum(["passed", "failed", "warning"]),
  blocking: z.boolean(),
  summary: z.string(),
  details: z.record(z.string(), z.unknown()).optional(),
});
export type GameQcCheck = z.infer<typeof GameQcCheckSchema>;

export const GameFrameAnalysisSchema = z.object({
  path: z.string(),
  decoded: z.boolean(),
  skippedReason: z.string().optional(),
  width: z.number().optional(),
  height: z.number().optional(),
  meanLuma: z.number().optional(),
  lumaStdDev: z.number().optional(),
  isNearBlack: z.boolean().optional(),
  isNearWhite: z.boolean().optional(),
  defaultGodotGreyRatio: z.number().optional(),
  isDefaultGodotGrey: z.boolean().optional(),
  borderEdgeDensity: z.number().optional(),
});
export type GameFrameAnalysis = z.infer<typeof GameFrameAnalysisSchema>;

const FrozenPairSchema = z.object({ a: z.string(), b: z.string(), meanRgbDelta: z.number() });
type FrozenPair = z.infer<typeof FrozenPairSchema>;

export const GameQcReportSchema = z.object({
  schemaVersion: z.literal(1),
  qcId: z.string(),
  projectId: z.string(),
  contentHash: z.string(),
  state: z.enum(["passed", "failed"]),
  checks: z.array(GameQcCheckSchema),
  frameAnalyses: z.array(GameFrameAnalysisSchema),
  frozenPairs: z.array(FrozenPairSchema),
  unverifiedItems: z.array(z.string()),
  createdAt: z.string(),
});
export type GameQcReport = z.infer<typeof GameQcReportSchema>;

const SAMPLE_SIZE = 64;
const SAMPLE_PIXELS = SAMPLE_SIZE * SAMPLE_SIZE;
const RGB_SAMPLE_BYTES = SAMPLE_PIXELS * 3;

function decodeGameCaptureFrame(pngPath: string): Buffer | undefined {
  try {
    // The driver returns binary stdout when encoding is omitted.
    const result = runFfmpegSync([
      "-v",
      "error",
      "-i",
      pngPath,
      "-vf",
      "scale=64:64:flags=area",
      "-frames:v",
      "1",
      "-f",
      "rawvideo",
      "-pix_fmt",
      "rgb24",
      "-",
    ]);
    if (
      !result.error &&
      result.status === 0 &&
      Buffer.isBuffer(result.stdout) &&
      result.stdout.length === RGB_SAMPLE_BYTES
    ) {
      return result.stdout;
    }
  } catch {
    // A disabled or unavailable FFmpeg driver leaves pixel health unverified.
  }
  return undefined;
}

export function analyzeGameCaptureFrame(pngPath: string): GameFrameAnalysis & { rgb64?: Buffer } {
  const skipped = { path: pngPath, decoded: false };
  let dimensions: Pick<GameFrameAnalysis, "width" | "height">;
  try {
    const { ok, error, width, height } = verifyPngFileHeader(pngPath);
    if (!ok) return { ...skipped, skippedReason: error };
    dimensions = { width, height };
    if (fs.statSync(pngPath).size < 64) {
      return { ...skipped, ...dimensions, skippedReason: "header_only_stub" };
    }
  } catch (error) {
    return { ...skipped, skippedReason: error instanceof Error ? error.message : String(error) };
  }

  const rgb64 = decodeGameCaptureFrame(pngPath);
  if (!rgb64) return { ...skipped, skippedReason: "ffmpeg_decode_unavailable" };

  const luma = new Float64Array(SAMPLE_PIXELS);
  let lumaSum = 0;
  let greyPixels = 0;
  for (let pixel = 0; pixel < SAMPLE_PIXELS; pixel++) {
    const offset = pixel * 3;
    const r = rgb64[offset]!;
    const g = rgb64[offset + 1]!;
    const b = rgb64[offset + 2]!;
    const value = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    luma[pixel] = value;
    lumaSum += value;
    if (Math.abs(r - 77) <= 8 && Math.abs(g - 77) <= 8 && Math.abs(b - 77) <= 8) greyPixels++;
  }

  const meanLuma = lumaSum / SAMPLE_PIXELS;
  let squaredDeviation = 0;
  let borderPixels = 0;
  let borderEdgePixels = 0;
  for (let pixel = 0; pixel < SAMPLE_PIXELS; pixel++) {
    const value = luma[pixel]!;
    squaredDeviation += (value - meanLuma) ** 2;
    const x = pixel % SAMPLE_SIZE;
    const y = Math.floor(pixel / SAMPLE_SIZE);
    if (x >= 2 && x < SAMPLE_SIZE - 2 && y >= 2 && y < SAMPLE_SIZE - 2) continue;

    borderPixels++;
    if (
      (x > 0 && Math.abs(value - luma[pixel - 1]!) > 24) ||
      (x < SAMPLE_SIZE - 1 && Math.abs(value - luma[pixel + 1]!) > 24) ||
      (y > 0 && Math.abs(value - luma[pixel - SAMPLE_SIZE]!) > 24) ||
      (y < SAMPLE_SIZE - 1 && Math.abs(value - luma[pixel + SAMPLE_SIZE]!) > 24)
    ) {
      borderEdgePixels++;
    }
  }

  const lumaStdDev = Math.sqrt(squaredDeviation / SAMPLE_PIXELS);
  const defaultGodotGreyRatio = greyPixels / SAMPLE_PIXELS;
  return {
    path: pngPath,
    decoded: true,
    ...dimensions,
    meanLuma,
    lumaStdDev,
    isNearBlack: meanLuma < 8 && lumaStdDev < 4,
    isNearWhite: meanLuma > 248 && lumaStdDev < 4,
    defaultGodotGreyRatio,
    isDefaultGodotGrey: defaultGodotGreyRatio > 0.92 && lumaStdDev < 6,
    borderEdgeDensity: borderEdgePixels / borderPixels,
    rgb64,
  };
}

export function detectFrozenCaptureStates(
  frames: Array<{ label: string; path: string; rgb64?: Buffer }>,
): { frozenPairs: FrozenPair[]; alert: boolean } {
  const frozenPairs: FrozenPair[] = [];
  let previous: { label: string; path: string; rgb64: Buffer } | undefined;
  for (const { label, path, rgb64 } of frames) {
    if (rgb64?.length !== RGB_SAMPLE_BYTES) continue;
    if (previous && previous.label !== label) {
      let totalDelta = 0;
      for (let byte = 0; byte < RGB_SAMPLE_BYTES; byte++) {
        totalDelta += Math.abs(previous.rgb64[byte]! - rgb64[byte]!);
      }
      const meanRgbDelta = totalDelta / RGB_SAMPLE_BYTES;
      if (meanRgbDelta < 1) frozenPairs.push({ a: previous.path, b: path, meanRgbDelta });
    }
    previous = { label, path, rgb64 };
  }
  return { frozenPairs, alert: frozenPairs.length > 0 };
}

function resolveQcStateDir(projectRoot: string, stateDir?: string): string {
  return stateDir ? path.resolve(stateDir) : resolveContainedPlatformPath(projectRoot, ".vc-game");
}

export function runGameQc(input: {
  projectId: string;
  projectRoot: string;
  stateDir?: string;
  capturePaths?: string[];
  strictInputMap?: boolean;
  failOnFrozen?: boolean;
}): GameQcReport {
  const { projectRoot } = input;
  const contentHash = computeGameWorkspaceContentHash(projectRoot);
  const lint = validateGodotWorkspace(projectRoot);
  const issues = validateCrossFileGameReferences(projectRoot, {
    strictInputMap: input.strictInputMap,
  });
  const hasSourceErrors = issues.some(({ severity }) => severity === "error");
  const checks: GameQcCheck[] = [
    {
      id: "workspace_lint",
      verdict: lint.verdict === "passed" ? "passed" : "failed",
      blocking: true,
      summary: lint.summary,
      details: lint.metrics,
    },
    {
      id: "cross_file_refs",
      verdict: hasSourceErrors ? "failed" : issues.length ? "warning" : "passed",
      blocking: hasSourceErrors,
      summary: issues.length
        ? `${issues.length} cross-file reference issue(s) found.`
        : "Cross-file game references passed.",
      details: { issues },
    },
  ];

  const unverifiedItems: string[] = [];
  const frameAnalyses: GameFrameAnalysis[] = [];
  const motionFrames: Array<{ label: string; path: string; rgb64: Buffer }> = [];
  for (const capturePath of input.capturePaths ?? []) {
    if (path.extname(capturePath).toLowerCase() !== ".png") continue;
    const { rgb64, ...analysis } = analyzeGameCaptureFrame(capturePath);
    frameAnalyses.push(analysis);
    if (rgb64 && path.basename(capturePath).toLowerCase() !== "contact-sheet.png") {
      motionFrames.push({ label: path.parse(capturePath).name, path: capturePath, rgb64 });
    }
  }

  const unhealthyPaths = frameAnalyses
    .filter((frame) => frame.isNearBlack || frame.isNearWhite || frame.isDefaultGodotGrey)
    .map((frame) => frame.path);
  const incompleteCoverage = !frameAnalyses.length || frameAnalyses.some((frame) => !frame.decoded);
  if (incompleteCoverage) unverifiedItems.push("capture_pixel_health");
  checks.push({
    id: "capture_pixel_health",
    verdict: unhealthyPaths.length ? "failed" : incompleteCoverage ? "warning" : "passed",
    blocking: unhealthyPaths.length > 0,
    summary: unhealthyPaths.length
      ? "Capture pixels show a near-black, near-white, or default Godot grey frame."
      : incompleteCoverage
        ? "Pixel health could not be verified for every capture."
        : "Capture pixel health passed.",
    details: { unhealthyPaths },
  });

  const hasComparableStates = motionFrames.some((frame) => frame.label !== motionFrames[0]?.label);
  const { frozenPairs, alert } = detectFrozenCaptureStates(motionFrames);
  const failOnFrozen = alert && Boolean(input.failOnFrozen);
  if (!hasComparableStates) unverifiedItems.push("multi_state_motion_delta");
  checks.push({
    id: "multi_state_motion_delta",
    verdict: failOnFrozen ? "failed" : alert || !hasComparableStates ? "warning" : "passed",
    blocking: failOnFrozen,
    summary: alert
      ? "Consecutive capture states have nearly identical pixels."
      : hasComparableStates
        ? "Consecutive capture states differ."
        : "Motion comparison requires decoded captures with distinct state labels.",
  });

  const report: GameQcReport = {
    schemaVersion: 1,
    qcId: platformShortId("qc"),
    projectId: input.projectId,
    contentHash,
    state: checks.some((check) => check.blocking && check.verdict === "failed")
      ? "failed"
      : "passed",
    checks,
    frameAnalyses,
    frozenPairs,
    unverifiedItems,
    createdAt: new Date().toISOString(),
  };
  const stateDir = resolveQcStateDir(projectRoot, input.stateDir);
  const archivePath = resolveContainedPlatformPath(stateDir, `qc/${report.qcId}.json`);
  const latestPath = resolveContainedPlatformPath(stateDir, GAME_QC_LATEST_REL);
  const content = `${JSON.stringify(report, null, 2)}\n`;
  atomicWritePlatformFile(stateDir, archivePath, content);
  atomicWritePlatformFile(stateDir, latestPath, content);
  return report;
}

export function showGameQc(
  projectRoot: string,
  stateDir?: string,
): (GameQcReport & { effectiveState: "passed" | "failed" | "stale" }) | undefined {
  const latestPath = resolveContainedPlatformPath(
    resolveQcStateDir(projectRoot, stateDir),
    GAME_QC_LATEST_REL,
  );
  let content: string;
  try {
    content = fs.readFileSync(latestPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const report = GameQcReportSchema.parse(JSON.parse(content));
  return {
    ...report,
    effectiveState:
      report.contentHash === computeGameWorkspaceContentHash(projectRoot) ? report.state : "stale",
  };
}
