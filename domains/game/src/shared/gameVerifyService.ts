import fs from "node:fs";
import path from "node:path";
import {
  getActiveToolConfig,
  isToolDisabled,
  ResourceDisabledError,
} from "../../../../platform/config/runtimeContext.js";
import type { CheckResult } from "../../../../platform/contracts/index.js";
import { platformShortId, sha256FileStream } from "../../../../platform/core/hash.js";
import { atomicWritePlatformFile } from "../../../../platform/core/paths.js";
import { runFfmpegSync } from "../../../../platform/drivers/ffmpegDriver.js";
import {
  defaultToolDriverRegistry,
  type ToolDriverSlotConfig,
} from "../../../../platform/plugins/toolDriver.js";
import {
  classifyGodotFailure,
  extractGodotErrorLines,
  godotToolDriver,
  probeGodotBinary,
  probeGodotGraphicsSession,
  probeGodotTemplatesDir,
  verifyPngFileHeader,
} from "../drivers/godotDriver.js";
import { isFile, readGameWorkspace, resolveGamePath } from "../gameWorkspace.js";
import {
  captureGameScene,
  captureGameSheet,
  type GameCaptureOutcome,
  type GameCapturePlan,
  type GameCaptureSheetOutcome,
  hasImplicitDisplaySignal,
} from "./gameCapture.js";
import {
  computeGameJobCacheKey,
  computeGameWorkspaceContentHash,
  type GameArtifactDigest,
  GameJobLedger,
  type GameJobRecord,
  resolveGameStateDir,
} from "./gameJobLedger.js";

export interface GodotRuntimeProbeOptions {
  godotCommand?: string;
  exportTemplatesDir?: string;
  hasDisplaySession?: boolean;
  probeGraphicalContext?: (godotPath: string) => { available: boolean; detail: string };
}

// Shared with export and job cancellation so every running job has one controller registry.
export const activeJobControllers = new Map<string, AbortController>();

const graphicsProbeCache = new Map<
  string,
  { available: boolean; detail: string; checkedAt: number }
>();
const GRAPHICS_PROBE_TTL_MS = 60_000;

export function assertGameEnabled(bypassDisabledCheck = false): void {
  if (!bypassDisabledCheck && isToolDisabled("godot")) {
    throw new ResourceDisabledError("gameTools", "godot");
  }
}

export function buildGodotSlot(
  options?: GodotRuntimeProbeOptions,
): ToolDriverSlotConfig | undefined {
  const active = getActiveToolConfig("godot");
  const command = options?.godotCommand ?? active?.command;
  const enabled = options?.godotCommand ? true : !isToolDisabled("godot");
  if (!active && !command && enabled) return undefined;
  return {
    id: "godot",
    enabled,
    ...(command ? { command } : {}),
    ...(active?.args ? { args: active.args } : {}),
  };
}

export function probeGodotViaDriver(options: GodotRuntimeProbeOptions = {}) {
  const godotDisabled = !options.godotCommand && isToolDisabled("godot");
  if (godotDisabled) {
    return {
      godot: {
        toolId: "godot",
        available: false,
        required: false,
        detail: "Resource 'godot' is disabled in plugin registry (enabled: false)",
      },
      exportTemplates: {
        toolId: "godot-export-templates",
        available: false,
        required: false,
        detail: "Disabled because parent engine 'godot' is disabled in plugin registry",
      },
      versionMatch: false,
      hasGraphicalSession: false,
      graphicsDetail: "Disabled because parent engine 'godot' is disabled in plugin registry",
    };
  }

  const godotBinary = probeGodotBinary({
    configuredCommand: options.godotCommand,
    bypassDisabledCheck: Boolean(options.godotCommand),
  });
  const godotProbe = {
    toolId: "godot",
    available: godotBinary.available,
    required: false,
    ...(godotBinary.resolvedPath ? { resolvedPath: godotBinary.resolvedPath } : {}),
    ...(godotBinary.version ? { version: godotBinary.version } : {}),
    detail: godotBinary.detail,
  };

  const templatesBinary = probeGodotTemplatesDir({
    templatesDir: options.exportTemplatesDir,
    expectedGodotVersion: godotBinary.version,
    bypassParentDisabledCheck: Boolean(options.godotCommand),
  });
  const exportTemplates = {
    toolId: "godot-export-templates",
    available: templatesBinary.available,
    required: false,
    ...(templatesBinary.resolvedPath ? { resolvedPath: templatesBinary.resolvedPath } : {}),
    ...(templatesBinary.versionMatch && godotBinary.version
      ? { version: godotBinary.version }
      : {}),
    detail: templatesBinary.detail,
  };

  let hasGraphicalSession = false;
  let graphicsDetail = "No display session available";
  if (options.hasDisplaySession === false) {
    graphicsDetail = "No display session available";
  } else if (!godotBinary.available || !godotBinary.resolvedPath) {
    graphicsDetail = `Cannot verify a graphics context: ${godotBinary.detail}`;
  } else {
    const cached = graphicsProbeCache.get(godotBinary.resolvedPath);
    if (options.probeGraphicalContext) {
      try {
        const custom = options.probeGraphicalContext(godotBinary.resolvedPath);
        hasGraphicalSession = custom.available;
        graphicsDetail = custom.detail;
      } catch (err) {
        graphicsDetail = `Godot graphics probe failed: ${err instanceof Error ? err.message : String(err)}`;
      }
    } else if (cached && Date.now() - cached.checkedAt < GRAPHICS_PROBE_TTL_MS) {
      hasGraphicalSession = cached.available;
      graphicsDetail = cached.detail;
    } else if (options.hasDisplaySession || hasImplicitDisplaySignal()) {
      graphicsDetail =
        "Display signal detected; call async probe_graphics_session to verify live GPU startup.";
    }
  }

  return {
    godot: godotProbe,
    exportTemplates,
    versionMatch: templatesBinary.versionMatch,
    hasGraphicalSession,
    graphicsDetail,
  };
}

export async function probeGodotGraphicsAsync(
  options: GodotRuntimeProbeOptions = {},
): Promise<{ available: boolean; detail: string }> {
  if (options.hasDisplaySession === false) {
    return { available: false, detail: "No display session available" };
  }
  const godotBinary = probeGodotBinary({
    configuredCommand: options.godotCommand,
    bypassDisabledCheck: Boolean(options.godotCommand),
  });
  if (!godotBinary.available || !godotBinary.resolvedPath) {
    return { available: false, detail: `Cannot verify a graphics context: ${godotBinary.detail}` };
  }
  let result: { available: boolean; detail: string };
  try {
    result = options.probeGraphicalContext
      ? options.probeGraphicalContext(godotBinary.resolvedPath)
      : await probeGodotGraphicsSession(godotBinary.resolvedPath);
  } catch (error) {
    result = {
      available: false,
      detail: `Godot graphics probe failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  graphicsProbeCache.set(godotBinary.resolvedPath, { ...result, checkedAt: Date.now() });
  return result;
}

export function digestFileArtifact(filePath: string, kind: string): GameArtifactDigest {
  const { sha256, size } = sha256FileStream(filePath);
  return { relativePath: path.resolve(filePath), sha256, bytes: size, kind };
}

export function getLatestCurrentHeadlessOutcome(
  projectRoot: string,
): { passed: boolean; jobId: string; status: string } | undefined {
  const ledger = new GameJobLedger(resolveGameStateDir(projectRoot));
  const contentHash = computeGameWorkspaceContentHash(projectRoot);
  const job = ledger
    .list()
    .filter(
      (entry) =>
        (entry.kind === "headless_check" || entry.kind === "playtest_verify") &&
        entry.contentHash.toLowerCase() === contentHash &&
        entry.status !== "queued" &&
        entry.status !== "running",
    )
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  return job && { passed: job.status === "completed", jobId: job.jobId, status: job.status };
}

export async function runGameHeadlessCheck(input: {
  projectRoot: string;
  repoRoot?: string;
  testScript?: string;
  sceneOverride?: string;
  customArgs?: string[];
  quitAfter?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  probeOptions?: GodotRuntimeProbeOptions;
  useCache?: boolean;
}): Promise<{
  outcome: Pick<CheckResult, "verdict" | "summary" | "metrics">;
  job: GameJobRecord;
  cached: boolean;
}> {
  assertGameEnabled(Boolean(input.probeOptions?.godotCommand));
  const stateDir = resolveGameStateDir(input.projectRoot);
  const ledger = new GameJobLedger(stateDir);
  ledger.reconcileStaleRunningJobs();
  const workspace = readGameWorkspace(input.projectRoot);
  const workspaceRevision = workspace?.revision ?? 1;
  const contentHash = computeGameWorkspaceContentHash(input.projectRoot);

  let scriptHash: string | undefined;
  let scriptPath: string | undefined;
  if (input.testScript) {
    scriptPath = resolveGamePath(input.projectRoot, input.testScript.replace(/^res:\/\//, ""));
    if (!isFile(scriptPath)) {
      throw new Error(`Godot test script '${input.testScript}' does not exist.`);
    }
    scriptHash = sha256FileStream(scriptPath).sha256;
  }

  const effectiveScene = input.sceneOverride ?? workspace?.mainScene;
  const quitAfter = input.quitAfter ?? (scriptPath ? 0 : 1);
  const mode = JSON.stringify({ quitAfter, customArgs: input.customArgs });
  const probe = probeGodotViaDriver(input.probeOptions);
  if (!probe.godot.available || !probe.godot.resolvedPath) {
    const jobId = platformShortId("gjob");
    const now = new Date().toISOString();
    const cacheKey = computeGameJobCacheKey({
      kind: "headless_check",
      workspaceRevision,
      contentHash,
      engineId: "godot4",
      scene: effectiveScene,
      testScriptHash: scriptHash,
      headlessOnly: true,
      mode,
    });
    const job = ledger.upsert({
      jobId,
      kind: "headless_check",
      status: "unavailable",
      cacheKey,
      workspaceRevision,
      contentHash,
      engineId: "godot4",
      scene: effectiveScene,
      testScript: input.testScript,
      artifacts: [],
      errorCode: "BINARY_MISSING",
      error: probe.godot.detail,
      summary: probe.godot.detail,
      createdAt: now,
      updatedAt: now,
    });
    return {
      outcome: { verdict: "unavailable", summary: probe.godot.detail, metrics: { jobId } },
      job,
      cached: false,
    };
  }

  const cacheKey = computeGameJobCacheKey({
    kind: "headless_check",
    workspaceRevision,
    contentHash,
    engineId: "godot4",
    engineVersion: probe.godot.version,
    scene: effectiveScene,
    testScriptHash: scriptHash,
    headlessOnly: true,
    mode,
  });
  if (input.useCache) {
    const cached = ledger.findCachedCompleted(cacheKey);
    if (cached) {
      return {
        outcome: {
          verdict: "passed",
          summary: cached.summary ?? "Reused cached headless verification.",
          metrics: { jobId: cached.jobId, cached: true },
        },
        job: cached,
        cached: true,
      };
    }
  }

  const jobId = platformShortId("gjob");
  const now = new Date().toISOString();
  const controller = new AbortController();
  activeJobControllers.set(jobId, controller);
  const combinedSignal = input.signal
    ? AbortSignal.any([input.signal, controller.signal])
    : controller.signal;

  ledger.upsert({
    jobId,
    kind: "headless_check",
    status: "running",
    cacheKey,
    workspaceRevision,
    contentHash,
    engineId: "godot4",
    engineVersion: probe.godot.version,
    scene: effectiveScene,
    testScript: input.testScript,
    artifacts: [],
    summary: "Running Godot headless check",
    createdAt: now,
    updatedAt: now,
  });

  try {
    const slot = buildGodotSlot(input.probeOptions);
    const bypass = Boolean(input.probeOptions?.godotCommand);
    const invokeDirect = (action: string, args: Record<string, unknown>) =>
      bypass
        ? godotToolDriver.invoke!(slot, {
            action,
            cwd: input.projectRoot,
            repoRoot: input.repoRoot,
            timeoutMs: input.timeoutMs ?? 60_000,
            signal: combinedSignal,
            args: {
              ...args,
              bypassDisabledCheck: true,
              godotCommand: input.probeOptions?.godotCommand,
            },
          })
        : defaultToolDriverRegistry.invoke("godot", slot, {
            action,
            cwd: input.projectRoot,
            repoRoot: input.repoRoot,
            timeoutMs: input.timeoutMs ?? 60_000,
            signal: combinedSignal,
            args,
          });

    const importRes = await invokeDirect("import_scan", { projectDir: input.projectRoot });
    let finalRes = importRes;
    if (importRes.ok) {
      let args: string[];
      if (input.customArgs && input.customArgs.length > 0) {
        const separator = input.customArgs.indexOf("--");
        const flags = separator < 0 ? input.customArgs : input.customArgs.slice(0, separator);
        if (flags.some((a) => ["--version", "--help", "-h", "-?"].includes(a))) {
          throw new Error("Godot checker arguments must run a project check.");
        }
        args = input.customArgs.filter((a) => a !== "--headless");
      } else if (scriptPath) {
        args = ["--script", scriptPath];
      } else {
        args = [];
      }
      finalRes = await invokeDirect("run_headless", {
        projectDir: input.projectRoot,
        args,
        quitAfter,
      });
    }

    const errors = extractGodotErrorLines(`${finalRes.stdout ?? ""}\n${finalRes.stderr ?? ""}`);
    const classified = finalRes.ok
      ? undefined
      : classifyGodotFailure({
          message: finalRes.error,
          stdout: finalRes.stdout,
          stderr: finalRes.stderr,
          exitCode: finalRes.exitCode,
          aborted: finalRes.data?.aborted === true,
          timedOut: finalRes.data?.timedOut === true,
        });
    const status = finalRes.ok
      ? "completed"
      : classified?.code === "CANCELLED"
        ? "cancelled"
        : "failed";
    const summary = finalRes.ok
      ? "Godot headless import and check completed successfully"
      : (classified?.message ?? finalRes.error ?? "Godot headless check failed");
    const updated = ledger.updateStatus(jobId, {
      status,
      ...(classified ? { errorCode: classified.code, error: classified.message } : {}),
      summary,
    });
    return {
      outcome: {
        verdict: status === "completed" ? "passed" : "failed",
        summary,
        metrics: {
          jobId,
          exitCode: finalRes.exitCode,
          errors,
          ...(classified ? { errorCode: classified.code } : {}),
          skippedBecauseCancelled: updated.skippedBecauseCancelled,
        },
      },
      job: updated.job,
      cached: false,
    };
  } catch (err) {
    const classified = classifyGodotFailure({
      message: err instanceof Error ? err.message : String(err),
      aborted: combinedSignal.aborted,
    });
    const updated = ledger.updateStatus(jobId, {
      status: classified.code === "CANCELLED" ? "cancelled" : "failed",
      errorCode: classified.code,
      error: classified.message,
      summary: classified.message,
    });
    return {
      outcome: {
        verdict: "failed",
        summary: classified.message,
        metrics: { jobId, errorCode: classified.code },
      },
      job: updated.job,
      cached: false,
    };
  } finally {
    activeJobControllers.delete(jobId);
  }
}

export async function runGameVisualCapture(input: {
  projectRoot: string;
  repoRoot?: string;
  scene?: string;
  label?: string;
  waitFrames?: number;
  captureOptions?: GameCapturePlan;
  includeHitboxOverlay?: boolean;
  headlessOnly?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  probeOptions?: GodotRuntimeProbeOptions;
}): Promise<{ capture: GameCaptureOutcome; job: GameJobRecord }> {
  assertGameEnabled(Boolean(input.probeOptions?.godotCommand));
  const stateDir = resolveGameStateDir(input.projectRoot);
  const ledger = new GameJobLedger(stateDir);
  const workspace = readGameWorkspace(input.projectRoot);
  const workspaceRevision = workspace?.revision ?? 1;
  const contentHash = computeGameWorkspaceContentHash(input.projectRoot);
  const jobId = platformShortId("gcap");
  const now = new Date().toISOString();
  const cacheKey = computeGameJobCacheKey({
    kind: "visual_capture",
    workspaceRevision,
    contentHash,
    engineId: "godot4",
    scene: input.scene ?? workspace?.mainScene,
    headlessOnly: input.headlessOnly,
  });

  const controller = new AbortController();
  activeJobControllers.set(jobId, controller);
  const signal = input.signal
    ? AbortSignal.any([input.signal, controller.signal])
    : controller.signal;

  ledger.upsert({
    jobId,
    kind: "visual_capture",
    status: "running",
    cacheKey,
    workspaceRevision,
    contentHash,
    engineId: "godot4",
    scene: input.scene ?? workspace?.mainScene,
    artifacts: [],
    summary: "Running Godot visual capture",
    createdAt: now,
    updatedAt: now,
  });

  try {
    const capturePlan = input.includeHitboxOverlay
      ? { ...input.captureOptions, debugCollisions: true }
      : input.captureOptions;
    const capture = await captureGameScene({
      projectRoot: input.projectRoot,
      stateDir,
      jobId,
      scene: input.scene,
      label: input.label,
      waitFrames: input.waitFrames,
      capturePlan,
      timeoutMs: input.timeoutMs,
      signal,
      godotSlot: buildGodotSlot(input.probeOptions),
      godotCommand: input.probeOptions?.godotCommand,
      repoRoot: input.repoRoot,
      hasDisplaySession: input.probeOptions?.hasDisplaySession,
      headlessOnly: input.headlessOnly,
    });
    const artifacts: GameArtifactDigest[] =
      capture.verdict === "passed" && capture.capturePath
        ? [digestFileArtifact(capture.capturePath, "image")]
        : [];
    if (capture.verdict === "passed" && capturePlan?.debugCollisions === true) {
      atomicWritePlatformFile(
        stateDir,
        path.join(capture.captureDir, "capture-manifest.json"),
        '{"hasHitboxOverlay":true}\n',
      );
    }
    const status =
      capture.verdict === "passed"
        ? "completed"
        : capture.verdict === "unavailable"
          ? "unavailable"
          : capture.errorCode === "CANCELLED"
            ? "cancelled"
            : "failed";
    const { job } = ledger.updateStatus(jobId, {
      status,
      artifacts,
      errorCode: capture.errorCode,
      error: status === "completed" ? undefined : capture.summary,
      summary: capture.summary,
    });
    return { capture, job };
  } finally {
    activeJobControllers.delete(jobId);
  }
}

export async function runGameCaptureSheet(input: {
  projectRoot: string;
  repoRoot?: string;
  states?: Parameters<typeof captureGameSheet>[0]["states"];
  scene?: string;
  label?: string;
  waitFrames?: number;
  captureOptions?: GameCapturePlan;
  includeHitboxOverlay?: boolean;
  headlessOnly?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  probeOptions?: GodotRuntimeProbeOptions;
}): Promise<{ sheet: GameCaptureSheetOutcome; job: GameJobRecord }> {
  assertGameEnabled(Boolean(input.probeOptions?.godotCommand));
  const stateDir = resolveGameStateDir(input.projectRoot);
  const ledger = new GameJobLedger(stateDir);
  const workspace = readGameWorkspace(input.projectRoot);
  const workspaceRevision = workspace?.revision ?? 1;
  const contentHash = computeGameWorkspaceContentHash(input.projectRoot);
  const jobId = platformShortId("gsheet");
  const now = new Date().toISOString();
  const states = (input.states?.length ? input.states : [{ label: input.label ?? "boot" }]).map(
    (state) => ({ ...input.captureOptions, scene: input.scene, ...state }),
  );
  const cacheKey = computeGameJobCacheKey({
    kind: "capture_sheet",
    workspaceRevision,
    contentHash,
    engineId: "godot4",
    mode: JSON.stringify({
      states,
      waitFrames: input.waitFrames,
      includeHitboxOverlay: input.includeHitboxOverlay,
    }),
    headlessOnly: input.headlessOnly,
  });

  const controller = new AbortController();
  activeJobControllers.set(jobId, controller);
  const signal = input.signal
    ? AbortSignal.any([input.signal, controller.signal])
    : controller.signal;

  ledger.upsert({
    jobId,
    kind: "capture_sheet",
    status: "running",
    cacheKey,
    workspaceRevision,
    contentHash,
    engineId: "godot4",
    artifacts: [],
    summary: "Running Godot multi-state capture sheet",
    createdAt: now,
    updatedAt: now,
  });

  try {
    const sheet = await captureGameSheet({
      projectRoot: input.projectRoot,
      stateDir,
      jobId,
      states,
      waitFrames: input.waitFrames,
      includeHitboxOverlay: input.includeHitboxOverlay,
      timeoutMs: input.timeoutMs,
      signal,
      godotSlot: buildGodotSlot(input.probeOptions),
      godotCommand: input.probeOptions?.godotCommand,
      repoRoot: input.repoRoot,
      hasDisplaySession: input.probeOptions?.hasDisplaySession,
      headlessOnly: input.headlessOnly,
    });
    const artifacts: GameArtifactDigest[] = sheet.capturePaths.map((p) =>
      digestFileArtifact(p, "image"),
    );
    if (sheet.contactSheetPath && isFile(sheet.contactSheetPath)) {
      artifacts.push(digestFileArtifact(sheet.contactSheetPath, "image"));
    }
    const status =
      sheet.verdict === "passed"
        ? "completed"
        : sheet.verdict === "unavailable"
          ? "unavailable"
          : "failed";
    const { job } = ledger.updateStatus(jobId, {
      status,
      artifacts,
      error: status === "completed" ? undefined : sheet.summary,
      summary: sheet.summary,
    });
    return { sheet, job };
  } finally {
    activeJobControllers.delete(jobId);
  }
}

function extractGameMotionStrip(
  outputPaths: string[],
  outputPath: string,
  frameCount: number,
): string | undefined {
  const first = outputPaths[0];
  if (!first) return undefined;
  const tiles = 6;
  const pngSequence = path.extname(first).toLowerCase() === ".png";
  const lastFrame = (pngSequence ? outputPaths.length : frameCount) - 1;
  const indices = Array.from({ length: tiles }, (_, index) =>
    Math.round((lastFrame * index) / (tiles - 1)),
  );
  const scale = "scale=240:240:force_original_aspect_ratio=decrease,setsar=1";
  const inputs = pngSequence
    ? indices.flatMap((index) => ["-i", outputPaths[index]!])
    : ["-i", first];
  const filter = pngSequence
    ? [
        "-filter_complex",
        indices.map((_, index) => `[${index}:v]${scale}[t${index}]`).join(";") +
          `;${indices.map((_, index) => `[t${index}]`).join("")}hstack=inputs=${tiles}`,
      ]
    : [
        "-vf",
        `select='${indices.map((index) => `eq(n,${index})`).join("+")}',${scale},tpad=stop_mode=clone:stop=5,tile=6x1`,
      ];
  try {
    const result = runFfmpegSync(
      [
        "-v",
        "error",
        ...inputs,
        ...filter,
        "-frames:v",
        "1",
        "-c:v",
        "png",
        "-f",
        "image2pipe",
        "-",
      ],
      { timeoutMs: 15_000 },
    );
    if (result.status !== 0 || !Buffer.isBuffer(result.stdout) || result.stdout.length === 0)
      return undefined;
    const dir = path.dirname(outputPath);
    const stripPath = path.join(dir, "motion-strip.png");
    atomicWritePlatformFile(dir, stripPath, result.stdout);
    return verifyPngFileHeader(stripPath).ok ? stripPath : undefined;
  } catch {
    // FFmpeg and the motion strip are optional for movie capture.
    return undefined;
  }
}

export async function runGameMovieCapture(input: {
  projectRoot: string;
  repoRoot?: string;
  scene?: string;
  label?: string;
  fps?: number;
  frames?: number;
  format?: "avi" | "png" | "mp4";
  transcodeMp4?: boolean;
  extractMotionStrip?: boolean;
  captureOptions?: GameCapturePlan;
  headlessOnly?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  probeOptions?: GodotRuntimeProbeOptions;
}): Promise<{
  capture: {
    verdict: "passed" | "failed" | "unavailable";
    summary: string;
    outputPaths: string[];
    motionStripPath?: string;
  };
  job: GameJobRecord;
}> {
  const { projectRoot, repoRoot, probeOptions } = input;
  const godotCommand = probeOptions?.godotCommand;
  assertGameEnabled(Boolean(godotCommand));
  const stateDir = resolveGameStateDir(projectRoot);
  const ledger = new GameJobLedger(stateDir);
  const workspace = readGameWorkspace(projectRoot);
  const scene = input.scene ?? workspace?.mainScene;
  const scenePath = scene?.replace(/^res:\/\//, "");
  if (scenePath) resolveGamePath(projectRoot, scenePath);
  const jobId = platformShortId("gmovie");
  const name = input.label?.replace(/[^a-zA-Z0-9_-]+/g, "_").slice(0, 100) || "gameplay";
  const outputPath = path.join(stateDir, "movies", jobId, `${name}.${input.format ?? "avi"}`);
  const now = new Date().toISOString();
  const workspaceRevision = workspace?.revision ?? 1;
  const contentHash = computeGameWorkspaceContentHash(projectRoot);
  // Movie recording is tracked under the existing capture kind for ledger compatibility.
  const kind = "visual_capture";
  ledger.upsert({
    jobId,
    kind,
    status: "running",
    cacheKey: computeGameJobCacheKey({
      kind,
      workspaceRevision,
      contentHash,
      engineId: "godot4",
      scene,
      headlessOnly: input.headlessOnly,
      mode: JSON.stringify({
        action: "record_movie",
        fps: input.fps,
        frames: input.frames,
        format: input.format,
        transcodeMp4: input.transcodeMp4,
        extractMotionStrip: input.extractMotionStrip,
        captureOptions: input.captureOptions,
      }),
    }),
    workspaceRevision,
    contentHash,
    engineId: "godot4",
    scene,
    targetPath: outputPath,
    artifacts: [],
    summary: "Recording Godot gameplay movie.",
    createdAt: now,
    updatedAt: now,
  });

  const controller = new AbortController();
  activeJobControllers.set(jobId, controller);
  const signal = input.signal
    ? AbortSignal.any([input.signal, controller.signal])
    : controller.signal;
  const failure = (summary: string, errorCode: string) => {
    const verdict =
      errorCode === "GRAPHICS_UNAVAILABLE" || errorCode === "BINARY_MISSING"
        ? ("unavailable" as const)
        : ("failed" as const);
    const { job } = ledger.updateStatus(jobId, {
      status: errorCode === "CANCELLED" ? "cancelled" : verdict,
      errorCode,
      error: summary,
      summary,
    });
    return { capture: { verdict, summary, outputPaths: [] }, job };
  };
  try {
    signal.throwIfAborted();
    if (
      input.headlessOnly ||
      probeOptions?.hasDisplaySession === false ||
      (probeOptions?.hasDisplaySession !== true && !hasImplicitDisplaySignal())
    ) {
      return failure(
        "Movie recording requires a graphical display session.",
        "GRAPHICS_UNAVAILABLE",
      );
    }
    const slot = buildGodotSlot(probeOptions);
    const request = {
      action: "record_movie",
      cwd: projectRoot,
      repoRoot,
      timeoutMs: input.timeoutMs ?? 120_000,
      signal,
      args: {
        projectDir: projectRoot,
        outputPath,
        sceneResource: scenePath ? `res://${scenePath.replaceAll("\\", "/")}` : undefined,
        fps: input.fps,
        frames: input.frames,
        transcodeMp4: input.transcodeMp4,
        capturePlan: input.captureOptions,
        ...(godotCommand ? { bypassDisabledCheck: true, godotCommand } : {}),
      },
    };
    const result = godotCommand
      ? await godotToolDriver.invoke!(slot, request)
      : await defaultToolDriverRegistry.invoke("godot", slot, request);
    signal.throwIfAborted();
    if (!result.ok) {
      const error = classifyGodotFailure({
        message: result.error,
        stdout: result.stdout,
        stderr: result.stderr,
        exitCode: result.exitCode,
        aborted: result.data?.aborted === true,
        timedOut: result.data?.timedOut === true,
      });
      return failure(error.message, error.code);
    }
    const outputPaths = result.outputPaths ?? [];
    const verification = await godotToolDriver.verifyArtifact!({
      repoRoot,
      artifactPaths: outputPaths,
    });
    signal.throwIfAborted();
    if (!verification.ok)
      return failure(verification.blockingIssues.join("; "), "MOVIE_ARTIFACT_INVALID");
    const frames = result.data?.frames;
    const motionStripPath = input.extractMotionStrip
      ? extractGameMotionStrip(outputPaths, outputPath, typeof frames === "number" ? frames : 90)
      : undefined;
    signal.throwIfAborted();
    const summary = `Verified ${outputPaths.length} Godot movie output file(s).`;
    const { job } = ledger.updateStatus(jobId, {
      status: "completed",
      targetPath: outputPaths[0],
      artifacts: [
        ...outputPaths.map((file) => digestFileArtifact(file, "godot_movie")),
        ...(motionStripPath ? [digestFileArtifact(motionStripPath, "image")] : []),
      ],
      summary,
    });
    return {
      capture: {
        verdict: "passed",
        summary,
        outputPaths,
        ...(motionStripPath ? { motionStripPath } : {}),
      },
      job,
    };
  } catch (error) {
    const classified = classifyGodotFailure({
      message: error instanceof Error ? error.message : String(error),
      aborted: signal.aborted,
    });
    return failure(classified.message, classified.code);
  } finally {
    activeJobControllers.delete(jobId);
  }
}

export async function runGameBatchCheck(input: {
  projectRoot: string;
  repoRoot?: string;
  testScripts?: string[];
  scenes?: string[];
  retryFailedOnly?: boolean;
  quitAfter?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  probeOptions?: GodotRuntimeProbeOptions;
}): Promise<{
  total: number;
  passed: number;
  failed: number;
  unavailable: number;
  skippedCached: number;
  results: Array<{
    target: string;
    verdict: "passed" | "failed" | "unavailable";
    cached: boolean;
    jobId: string;
    summary: string;
  }>;
  job: GameJobRecord;
}> {
  assertGameEnabled(Boolean(input.probeOptions?.godotCommand));
  const stateDir = resolveGameStateDir(input.projectRoot);
  const ledger = new GameJobLedger(stateDir);
  const workspace = readGameWorkspace(input.projectRoot);
  const workspaceRevision = workspace?.revision ?? 1;
  const contentHash = computeGameWorkspaceContentHash(input.projectRoot);
  const targets: Array<{ kind: "script" | "scene"; value: string }> = [
    ...(input.testScripts ?? []).map((value) => ({ kind: "script" as const, value })),
    ...(input.scenes ?? []).map((value) => ({ kind: "scene" as const, value })),
  ];
  if (targets.length === 0) {
    targets.push({ kind: "scene", value: workspace?.mainScene ?? "scenes/main.tscn" });
  }

  const results: Array<{
    target: string;
    verdict: "passed" | "failed" | "unavailable";
    cached: boolean;
    jobId: string;
    summary: string;
  }> = [];
  let passed = 0;
  let failed = 0;
  let unavailable = 0;
  let skippedCached = 0;

  const batchJobId = platformShortId("gbatch");
  const now = new Date().toISOString();
  const batchCacheKey = computeGameJobCacheKey({
    kind: "batch_check",
    workspaceRevision,
    contentHash,
    engineId: "godot4",
    mode: JSON.stringify({ targets, retryFailedOnly: input.retryFailedOnly === true }),
  });
  ledger.upsert({
    jobId: batchJobId,
    kind: "batch_check",
    status: "running",
    cacheKey: batchCacheKey,
    workspaceRevision,
    contentHash,
    engineId: "godot4",
    artifacts: [],
    summary: `Running batch check across ${targets.length} target(s)`,
    createdAt: now,
    updatedAt: now,
  });

  const summaryDir = path.join(stateDir, "batches", batchJobId);
  const writeCheckpoint = (status: GameJobRecord["status"]) => {
    const summary = {
      batchJobId,
      status,
      total: targets.length,
      passed,
      failed,
      unavailable,
      skippedCached,
      results,
    };
    atomicWritePlatformFile(
      stateDir,
      path.join(summaryDir, "batch-summary.json"),
      `${JSON.stringify(summary, null, 2)}\n`,
    );
    const lines = [
      "# Godot batch check",
      "",
      `Batch ${batchJobId} — ${status}`,
      `${results.length}/${targets.length} checked · ${passed} passed · ${failed} failed · ${unavailable} unavailable · ${skippedCached} cached`,
      "",
      ...results.map(
        ({ target, verdict, cached, summary }) =>
          `- ${target} — ${verdict}${cached ? " (cached)" : ""}. ${summary}`,
      ),
      "",
    ];
    atomicWritePlatformFile(stateDir, path.join(summaryDir, "batch-summary.md"), lines.join("\n"));
  };

  try {
    writeCheckpoint("running");
    for (const target of targets) {
      const check = await runGameHeadlessCheck({
        projectRoot: input.projectRoot,
        repoRoot: input.repoRoot,
        ...(target.kind === "script"
          ? { testScript: target.value }
          : {
              sceneOverride: target.value,
              customArgs: ["--quit-after", String(input.quitAfter ?? 1), target.value],
            }),
        quitAfter: input.quitAfter,
        timeoutMs: input.timeoutMs,
        signal: input.signal,
        probeOptions: input.probeOptions,
        useCache: input.retryFailedOnly === true,
      });
      const verdict = check.outcome.verdict;
      if (verdict === "passed") passed += 1;
      else if (verdict === "unavailable") unavailable += 1;
      else failed += 1;
      if (check.cached) skippedCached += 1;
      results.push({
        target: target.value,
        verdict: verdict === "passed" || verdict === "unavailable" ? verdict : "failed",
        cached: check.cached,
        jobId: check.job.jobId,
        summary: check.outcome.summary,
      });
      if (input.signal?.aborted || ledger.get(batchJobId)?.status === "cancelled") break;
      writeCheckpoint("running");
    }

    const batchStatus = input.signal?.aborted
      ? "cancelled"
      : failed > 0
        ? "failed"
        : unavailable > 0 && passed === 0
          ? "unavailable"
          : "completed";
    const { job } = ledger.updateStatus(batchJobId, {
      status: batchStatus,
      summary: `Batch check: ${passed} passed, ${failed} failed, ${unavailable} unavailable (${skippedCached} cached).`,
    });
    writeCheckpoint(job.status);
    return { total: targets.length, passed, failed, unavailable, skippedCached, results, job };
  } catch (error) {
    const summary = error instanceof Error ? error.message : String(error);
    const { job } = ledger.updateStatus(batchJobId, {
      status: input.signal?.aborted ? "cancelled" : "failed",
      error: summary,
      summary,
    });
    writeCheckpoint(job.status);
    throw error;
  }
}

export function findLatestPersistedCaptures(projectRoot: string): {
  capturePaths: string[];
  captureSha256Map: Record<string, string>;
  hasHitboxOverlay: boolean;
  motionStripPath?: string;
  telemetryPath?: string;
} {
  const stateDir = resolveGameStateDir(projectRoot);
  const ledger = new GameJobLedger(stateDir);
  const latest = ledger
    .list({ status: "completed" })
    .find(
      (job) =>
        job.kind === "capture_sheet" ||
        job.kind === "playtest_verify" ||
        (job.kind === "visual_capture" &&
          !job.artifacts.some((artifact) => artifact.kind === "godot_movie")),
    );
  if (!latest) return { capturePaths: [], captureSha256Map: {}, hasHitboxOverlay: false };
  const capturePaths: string[] = [];
  const captureSha256Map: Record<string, string> = {};
  let motionStripPath: string | undefined;
  let telemetryPath: string | undefined;
  for (const art of latest.artifacts) {
    const absPath = path.isAbsolute(art.relativePath)
      ? art.relativePath
      : resolveGamePath(stateDir, art.relativePath);
    if (!isFile(absPath)) continue;
    const sha = sha256FileStream(absPath).sha256;
    if (sha.toLowerCase() !== art.sha256.toLowerCase()) continue;
    const baseName = path.basename(absPath).toLowerCase();
    if (art.kind === "playtest_telemetry" || baseName === "playtest-telemetry.json") {
      telemetryPath = absPath;
      continue;
    }
    if (art.kind !== "image" && !/\.png$/i.test(art.relativePath)) continue;
    if (baseName === "motion-strip.png") motionStripPath = absPath;
    capturePaths.push(absPath);
    captureSha256Map[path.basename(absPath)] = sha;
  }
  const candidateDir =
    capturePaths[0] !== undefined
      ? path.dirname(capturePaths[0])
      : path.join(stateDir, "captures", latest.jobId);
  if (!motionStripPath) {
    const stripCandidate = path.join(candidateDir, "motion-strip.png");
    if (isFile(stripCandidate)) {
      motionStripPath = stripCandidate;
      if (!capturePaths.includes(stripCandidate)) {
        capturePaths.push(stripCandidate);
        captureSha256Map[path.basename(stripCandidate)] = sha256FileStream(stripCandidate).sha256;
      }
    }
  }
  if (!telemetryPath) {
    const telemetryCandidate = path.join(candidateDir, "playtest-telemetry.json");
    if (isFile(telemetryCandidate)) telemetryPath = telemetryCandidate;
  }
  let hasHitboxOverlay = capturePaths.some((capturePath) =>
    /hitbox/i.test(path.basename(capturePath)),
  );
  if (!hasHitboxOverlay && capturePaths.length > 0) {
    const manifestPath = path.join(candidateDir, "capture-manifest.json");
    try {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      hasHitboxOverlay = manifest?.hasHitboxOverlay === true;
    } catch (error) {
      if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT")
        throw error;
    }
  }
  return {
    capturePaths,
    captureSha256Map,
    hasHitboxOverlay,
    ...(motionStripPath ? { motionStripPath } : {}),
    ...(telemetryPath ? { telemetryPath } : {}),
  };
}
