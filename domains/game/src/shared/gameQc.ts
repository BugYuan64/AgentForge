import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { platformShortId } from "../../../../platform/core/hash.js";
import {
  atomicWritePlatformFile,
  PlatformPathError,
  resolveContainedPlatformPath,
} from "../../../../platform/core/paths.js";
import { runFfmpegSync } from "../../../../platform/drivers/ffmpegDriver.js";
import { verifyPngFileHeader } from "../drivers/godotDriver.js";
import {
  auditWebH5PlatformCompat,
  type WebH5PublishTarget,
} from "../engines/webH5/webH5Sandbox.js";
import {
  readWebH5Workspace,
  validateWebH5Workspace,
  type WebH5Workspace,
} from "../engines/webH5/webH5Workspace.js";
import {
  fileHeader,
  isFile,
  listGameSourceFiles,
  readGameWorkspace,
  resolveGamePath,
  validateGodotWorkspace,
} from "../gameWorkspace.js";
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
const WEB_H5_QC_SOURCE_EXTENSIONS = [
  ".html",
  ".htm",
  ".js",
  ".mjs",
  ".cjs",
  ".ts",
  ".mts",
  ".css",
  ".svg",
];
const audioExtensions = [".wav", ".ogg", ".mp3"];
const playtestStartupTimingSchema = z.object({
  startupTiming: z.record(z.string(), z.object({ firstAnimationFrameMs: z.number() })),
});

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

function checkForbiddenCopy(
  projectRoot: string,
  supplied: string[],
  isWebH5: boolean,
): GameQcCheck | undefined {
  const manifestPath = resolveGamePath(projectRoot, "prompts/game-design-manifest.json");
  let manifest: { forbiddenLiteralCopy?: unknown; engineId?: unknown } | undefined;
  if (isFile(manifestPath)) {
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  const configured = Array.isArray(manifest?.forbiddenLiteralCopy)
    ? manifest.forbiddenLiteralCopy.filter((value): value is string => typeof value === "string")
    : [];
  const literals = [...new Set([...supplied, ...configured])].filter((value) => value.length > 0);
  if (!literals.length) return undefined;
  const webProject =
    isWebH5 ||
    (typeof manifest?.engineId === "string" &&
      /^(?:web|html|javascript|phaser)/i.test(manifest.engineId)) ||
    !isFile(resolveGamePath(projectRoot, "project.godot"));
  const matches: Array<{ relativePath: string; literals: string[] }> = [];
  for (const relativePath of listGameSourceFiles(
    projectRoot,
    webProject ? WEB_H5_QC_SOURCE_EXTENSIONS : [".tscn", ".gd"],
  )) {
    const source = fs.readFileSync(resolveGamePath(projectRoot, relativePath), "utf8");
    const found = literals.filter((literal) => source.includes(literal));
    if (found.length) matches.push({ relativePath, literals: found });
  }
  return {
    id: "forbidden_literal_copy",
    verdict: matches.length ? "failed" : "passed",
    blocking: true,
    summary: matches.length
      ? `${matches.length} game source file(s) contain forbidden literal copy.`
      : "No forbidden literal copy found in game source.",
    details: { matches },
  };
}

function hasValidAudioHeader(filename: string, extension: string): boolean {
  const header = fileHeader(filename, 12);
  const startsWith = (magic: string) =>
    header.subarray(0, magic.length).toString("latin1") === magic;
  switch (extension) {
    case ".wav":
      return (
        header.length === 12 &&
        (startsWith("RIFF") || startsWith("RF64")) &&
        header.toString("latin1", 8) === "WAVE"
      );
    case ".ogg":
      return header.length >= 5 && startsWith("OggS") && header[4] === 0;
    case ".mp3":
      return (
        (header.length >= 10 && startsWith("ID3")) ||
        (header.length >= 4 &&
          header[0] === 0xff &&
          (header[1]! & 0xe0) === 0xe0 &&
          (header[1]! & 0x06) !== 0)
      );
    default:
      return false;
  }
}

function checkRegisteredAudioAssets(
  projectRoot: string,
  registeredAssets: readonly { relativePath: string }[],
): GameQcCheck | undefined {
  const assets = registeredAssets
    .map(({ relativePath }) => ({
      relativePath,
      extension: path.extname(relativePath).toLowerCase(),
    }))
    .filter(({ extension }) => audioExtensions.includes(extension));
  if (!assets.length) return undefined;
  const unhealthyPaths = assets
    .filter(({ relativePath, extension }) => {
      const filename = resolveGamePath(projectRoot, relativePath);
      return !isFile(filename) || !hasValidAudioHeader(filename, extension);
    })
    .map(({ relativePath }) => relativePath);
  return {
    id: "audio_asset_health",
    verdict: unhealthyPaths.length ? "failed" : "passed",
    blocking: true,
    summary: unhealthyPaths.length
      ? "One or more registered audio assets are missing or have invalid headers."
      : "Registered audio asset headers passed.",
    details: { unhealthyPaths },
  };
}

function checkUnregisteredAudioFiles(
  projectRoot: string,
  registeredAssets: readonly { relativePath: string }[],
): GameQcCheck | undefined {
  const assetsRoot = path.join(projectRoot, "assets");
  const audioRoot = path.join(assetsRoot, "audio");
  // lstat and Dirent checks skip links instead of walking into their targets.
  if (
    !fs.lstatSync(assetsRoot, { throwIfNoEntry: false })?.isDirectory() ||
    !fs.lstatSync(audioRoot, { throwIfNoEntry: false })?.isDirectory()
  )
    return undefined;

  const registeredPaths = new Set(
    registeredAssets.map(({ relativePath }) =>
      path.posix.normalize(relativePath.replaceAll("\\", "/")).toLowerCase(),
    ),
  );
  const extensions = [...audioExtensions, ".m4a"];
  const unregisteredPaths: string[] = [];
  const scan = (directory: string, relativeDirectory: string, depth: number) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const relativePath = `${relativeDirectory}/${entry.name}`;
      if (entry.isDirectory() && depth < 3) {
        scan(path.join(directory, entry.name), relativePath, depth + 1);
      } else if (
        entry.isFile() &&
        extensions.includes(path.extname(entry.name).toLowerCase()) &&
        !registeredPaths.has(relativePath.toLowerCase())
      ) {
        unregisteredPaths.push(relativePath);
      }
    }
  };
  scan(audioRoot, "assets/audio", 0);
  if (!unregisteredPaths.length) return undefined;
  return {
    id: "audio_unregistered_files",
    verdict: "warning",
    blocking: false,
    summary: "Audio files under assets/audio are missing from the workspace asset registry.",
    details: { unregisteredPaths: unregisteredPaths.sort() },
  };
}

function checkWebH5PlatformCompat(
  projectRoot: string,
  workspace: WebH5Workspace,
  publishTargets: readonly WebH5PublishTarget[],
): GameQcCheck {
  const sources = Array.from(
    listGameSourceFiles(projectRoot, WEB_H5_QC_SOURCE_EXTENSIONS),
    (relativePath) => ({
      relativePath,
      content: fs.readFileSync(resolveGamePath(projectRoot, relativePath), "utf8"),
    }),
  );
  const { blockingIssues, warnings } = auditWebH5PlatformCompat(sources, {
    publishTargets,
    assetPaths: workspace.assets.map(({ relativePath }) => relativePath),
  });
  return {
    id: "web_h5_platform_compat",
    blocking: blockingIssues.length > 0,
    verdict: blockingIssues.length ? "failed" : warnings.length ? "warning" : "passed",
    summary:
      blockingIssues.length || warnings.length
        ? "Found Web/H5 compatibility issues for the configured publish targets."
        : "Web/H5 compatibility audit passed for the configured publish targets.",
    details: { publishTargets, blockingIssues, warnings },
  };
}

function checkWebH5BundleBudget(
  projectRoot: string,
  workspace: WebH5Workspace,
  bundleBudgetKb: number,
): GameQcCheck {
  const paths = [
    workspace.entryHtml,
    workspace.entryScript,
    ...workspace.scripts,
    ...workspace.scenes,
    ...workspace.assets.map(({ relativePath }) => relativePath),
  ];
  const filenames = new Set<string>();
  let totalBytes = 0;
  for (const relativePath of paths) {
    try {
      const filename = resolveGamePath(projectRoot, relativePath);
      if (filenames.has(filename)) continue;
      filenames.add(filename);
      const stat = fs.statSync(filename, { throwIfNoEntry: false });
      if (stat?.isFile()) totalBytes += stat.size;
    } catch (error) {
      // Workspace lint reports invalid paths independently of the size estimate.
      if (
        !(error instanceof PlatformPathError) &&
        (error as NodeJS.ErrnoException).code !== "ENOTDIR"
      )
        throw error;
    }
  }
  const overBudget = totalBytes > bundleBudgetKb * 1024;
  return {
    id: "web_h5_bundle_budget",
    verdict: overBudget ? "warning" : "passed",
    blocking: false,
    summary: overBudget
      ? "Workspace files exceed the bundle budget estimate. Export measures emitted bytes."
      : "Workspace files are within the bundle budget estimate.",
    details: { totalBytes, bundleBudgetKb },
  };
}

function checkWebH5StartupTiming(
  firstCapturePath: string | undefined,
  maxFirstFrameMs: number,
): GameQcCheck | undefined {
  if (!firstCapturePath) return undefined;
  const telemetryPath = path.join(path.dirname(firstCapturePath), "playtest-telemetry.json");
  let telemetry: unknown;
  try {
    if (!fs.lstatSync(telemetryPath, { throwIfNoEntry: false })?.isFile()) return undefined;
    telemetry = JSON.parse(fs.readFileSync(telemetryPath, "utf8"));
  } catch (error) {
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === "ENOENT")
      return undefined;
    throw error;
  }
  const timing = playtestStartupTimingSchema.safeParse(telemetry);
  if (!timing.success) return undefined;
  const slowViewports = Object.entries(timing.data.startupTiming)
    .filter(([, { firstAnimationFrameMs }]) => firstAnimationFrameMs > maxFirstFrameMs)
    .map(([viewport, { firstAnimationFrameMs }]) => ({ viewport, firstAnimationFrameMs }));
  return {
    id: "web_h5_startup_timing",
    verdict: slowViewports.length ? "warning" : "passed",
    blocking: false,
    summary: slowViewports.length
      ? "First animation frame exceeded the startup threshold in one or more viewports."
      : "First animation frame met the startup threshold in every measured viewport.",
    details: { maxFirstFrameMs, slowViewports },
  };
}

export function runGameQc(input: {
  projectId: string;
  projectRoot: string;
  stateDir?: string;
  capturePaths?: string[];
  strictInputMap?: boolean;
  failOnFrozen?: boolean;
  forbiddenCopy?: string[];
  publishTargets?: WebH5PublishTarget[];
  maxFirstFrameMs?: number;
}): GameQcReport {
  const { projectRoot } = input;
  const contentHash = computeGameWorkspaceContentHash(projectRoot);
  const webWs = readWebH5Workspace(projectRoot);
  const isWebH5 = Boolean(webWs);
  const lint = isWebH5 ? validateWebH5Workspace(projectRoot) : validateGodotWorkspace(projectRoot);
  const issues = isWebH5
    ? []
    : validateCrossFileGameReferences(projectRoot, {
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
    ...(isWebH5
      ? []
      : [
          {
            id: "cross_file_refs",
            verdict: (hasSourceErrors
              ? "failed"
              : issues.length
                ? "warning"
                : "passed") as GameQcCheck["verdict"],
            blocking: hasSourceErrors,
            summary: issues.length
              ? `${issues.length} cross-file reference issue(s) found.`
              : "Cross-file game references passed.",
            details: { issues },
          },
        ]),
  ];
  const mergedForbiddenCopy = [
    ...(input.forbiddenCopy ?? []),
    ...(webWs?.forbiddenLiteralCopy ?? []),
  ];
  const forbiddenCopyCheck = checkForbiddenCopy(projectRoot, mergedForbiddenCopy, isWebH5);
  if (forbiddenCopyCheck) checks.push(forbiddenCopyCheck);
  const registeredAssets = webWs?.assets ?? readGameWorkspace(projectRoot)?.assets ?? [];
  const audioCheck = checkRegisteredAudioAssets(projectRoot, registeredAssets);
  if (audioCheck) checks.push(audioCheck);
  const unregisteredAudioCheck = checkUnregisteredAudioFiles(projectRoot, registeredAssets);
  if (unregisteredAudioCheck) checks.push(unregisteredAudioCheck);

  if (webWs) {
    const publishTargets =
      input.publishTargets ??
      (webWs as { publishTargets?: WebH5PublishTarget[] }).publishTargets ??
      [];
    if (publishTargets.length)
      checks.push(checkWebH5PlatformCompat(projectRoot, webWs, publishTargets));
    if (webWs.bundleBudgetKb !== undefined) {
      checks.push(checkWebH5BundleBudget(projectRoot, webWs, webWs.bundleBudgetKb));
    }
    const startupCheck = checkWebH5StartupTiming(
      input.capturePaths?.[0],
      input.maxFirstFrameMs ?? 1500,
    );
    if (startupCheck) checks.push(startupCheck);
  }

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
  const denseBorders = frameAnalyses.filter(
    (frame) => frame.decoded && (frame.borderEdgeDensity ?? 0) > 0.65,
  );
  if (denseBorders.length) {
    checks.push({
      id: "capture_border_crop",
      verdict: "warning",
      blocking: false,
      summary: "High border edge density suggests possible cropping in one or more capture frames.",
      details: { framePaths: denseBorders.map((frame) => frame.path) },
    });
  }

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
