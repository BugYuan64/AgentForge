import fs from "node:fs";
import path from "node:path";
import { platformShortId, sha256FileStream } from "../../../../platform/core/hash.js";
import { atomicWritePlatformFile } from "../../../../platform/core/paths.js";
import {
  defaultToolDriverRegistry,
  type ToolDriverSlotConfig,
} from "../../../../platform/plugins/toolDriver.js";
import {
  classifyGodotFailure,
  godotToolDriver,
  verifyPngFileHeader,
} from "../drivers/godotDriver.js";
import { isFile, readGameWorkspace, resolveGamePath } from "../gameWorkspace.js";

export interface GameCaptureActionStep {
  action: string;
  holdFrames?: number;
  waitAfterFrames?: number;
}

export interface GameCapturePlan {
  debugCollisions?: boolean;
  actions?: GameCaptureActionStep[];
  timeline?: Array<{
    press?: string[];
    release?: string[];
    holdFrames?: number;
    waitAfterFrames?: number;
    callMethod?: { nodePath?: string; method: string; args?: unknown[] };
  }>;
  mouseClick?: { x: number; y: number; buttonIndex?: number; waitAfterFrames?: number };
  callMethod?: { nodePath?: string; method: string; args?: unknown[] };
}

export interface CaptureGameSceneOptions {
  projectRoot: string;
  stateDir: string;
  jobId?: string;
  scene?: string;
  label?: string;
  waitFrames?: number;
  capturePlan?: GameCapturePlan;
  timeoutMs?: number;
  signal?: AbortSignal;
  godotSlot?: ToolDriverSlotConfig;
  godotCommand?: string;
  repoRoot?: string;
  hasDisplaySession?: boolean;
  headlessOnly?: boolean;
}

export interface GameCaptureOutcome {
  verdict: "passed" | "failed" | "unavailable";
  summary: string;
  jobId: string;
  captureDir: string;
  capturePath?: string;
  captureSha256?: string;
  width?: number;
  height?: number;
  errorCode?: string;
  metrics: Record<string, unknown>;
}

export interface GameCaptureSheetOutcome {
  verdict: "passed" | "failed" | "unavailable";
  summary: string;
  jobId: string;
  captureDir: string;
  captures: Array<{
    label: string;
    scene: string;
    capturePath?: string;
    sha256?: string;
    width?: number;
    height?: number;
    verdict: "passed" | "failed" | "unavailable";
    summary: string;
  }>;
  capturePaths: string[];
  captureSha256Map: Record<string, string>;
  contactSheetPath?: string;
  contactSheetSha256?: string;
  hasHitboxOverlay: boolean;
  manifestPath: string;
  metrics: Record<string, unknown>;
}

function sanitizeLabel(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^_+|_+$/g, "") || "scene";
}

export function hasImplicitDisplaySignal(): boolean {
  if (process.env.VIDEOCREATOR_HEADLESS_ONLY) return false;
  if (process.platform === "win32" || process.platform === "darwin") {
    return !process.env.CI;
  }
  return Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);
}

export async function captureGameScene(
  options: CaptureGameSceneOptions,
): Promise<GameCaptureOutcome> {
  const jobId = options.jobId ?? platformShortId("cap");
  const captureDir = path.join(path.resolve(options.stateDir), "captures", jobId);
  fs.mkdirSync(captureDir, { recursive: true });

  if (options.headlessOnly || options.hasDisplaySession === false) {
    return {
      verdict: "unavailable",
      summary: "Graphical capture unavailable due to a missing graphics display session.",
      jobId,
      captureDir,
      errorCode: "GRAPHICS_UNAVAILABLE",
      metrics: { captureDir, graphicalSessionAvailable: false },
    };
  }
  if (options.hasDisplaySession !== true && !hasImplicitDisplaySignal()) {
    return {
      verdict: "unavailable",
      summary: "Graphical capture unavailable due to a missing graphics display session.",
      jobId,
      captureDir,
      errorCode: "GRAPHICS_UNAVAILABLE",
      metrics: { captureDir, graphicalSessionAvailable: false },
    };
  }

  const workspace = readGameWorkspace(options.projectRoot);
  const sceneInput = options.scene ?? workspace?.mainScene ?? "scenes/main.tscn";
  const scenePath = resolveGamePath(options.projectRoot, sceneInput.replace(/^res:\/\//, ""));
  if (!isFile(scenePath)) {
    return {
      verdict: "failed",
      summary: `Capture scene '${sceneInput}' does not exist.`,
      jobId,
      captureDir,
      errorCode: "SCENE_MISSING",
      metrics: { captureDir, scene: sceneInput },
    };
  }

  const sceneResource = `res://${path.relative(options.projectRoot, scenePath).split(path.sep).join("/")}`;
  const label = sanitizeLabel(options.label ?? path.parse(scenePath).name);
  const outputPath = path.join(captureDir, `${label}.png`);

  try {
    const plan = options.capturePlan;
    let planJsonPath: string | undefined;
    if (
      plan &&
      (plan.debugCollisions ||
        plan.actions?.length ||
        plan.timeline?.length ||
        plan.mouseClick ||
        plan.callMethod)
    ) {
      planJsonPath = path.join(captureDir, `${label}.capture-plan.json`);
      atomicWritePlatformFile(captureDir, planJsonPath, `${JSON.stringify(plan, null, 2)}\n`);
    }
    const invokeReq = {
      action: "visual_capture",
      cwd: options.projectRoot,
      repoRoot: options.repoRoot,
      timeoutMs: options.timeoutMs ?? 45_000,
      signal: options.signal,
      args: {
        projectDir: options.projectRoot,
        sceneResource,
        outputPath,
        waitFrames: options.waitFrames ?? 2,
        ...(planJsonPath ? { planJsonPath } : {}),
        ...(options.godotCommand
          ? { godotCommand: options.godotCommand, bypassDisabledCheck: true }
          : {}),
      },
    };
    const invokeRes = options.godotCommand
      ? await godotToolDriver.invoke!(options.godotSlot, invokeReq)
      : await defaultToolDriverRegistry.invoke("godot", options.godotSlot, invokeReq);
    if (!invokeRes.ok) {
      const classified = classifyGodotFailure({
        message: invokeRes.error,
        stdout: invokeRes.stdout,
        stderr: invokeRes.stderr,
        exitCode: invokeRes.exitCode,
        aborted: invokeRes.data?.aborted === true,
        timedOut: invokeRes.data?.timedOut === true,
      });
      const verdict =
        classified.code === "GRAPHICS_UNAVAILABLE" || classified.code === "BINARY_MISSING"
          ? "unavailable"
          : "failed";
      return {
        verdict,
        summary: classified.message,
        jobId,
        captureDir,
        errorCode: classified.code,
        metrics: {
          captureDir,
          scene: sceneResource,
          errorCode: classified.code,
          exitCode: invokeRes.exitCode,
          errors: invokeRes.data?.errors ?? [],
        },
      };
    }

    const producedPath = invokeRes.outputPaths?.[0] ?? outputPath;
    if (!isFile(producedPath)) {
      return {
        verdict: "failed",
        summary: "No graphical capture PNG was produced.",
        jobId,
        captureDir,
        errorCode: "CAPTURE_MISSING",
        metrics: { captureDir, scene: sceneResource },
      };
    }
    const png = verifyPngFileHeader(producedPath);
    if (!png.ok) {
      return {
        verdict: "failed",
        summary: png.error ?? "Capture has an invalid PNG header.",
        jobId,
        captureDir,
        errorCode: "CAPTURE_INVALID",
        metrics: { captureDir, scene: sceneResource },
      };
    }
    const { sha256 } = sha256FileStream(producedPath);
    return {
      verdict: "passed",
      summary: `Verified graphical capture PNG (${png.width} x ${png.height})`,
      jobId,
      captureDir,
      capturePath: producedPath,
      captureSha256: sha256,
      width: png.width,
      height: png.height,
      metrics: {
        width: png.width,
        height: png.height,
        capturePath: producedPath,
        captureSha256: sha256,
        captureDir,
        scene: sceneResource,
      },
    };
  } catch (error) {
    const classified = classifyGodotFailure({
      message: error instanceof Error ? error.message : String(error),
    });
    if (classified.code === "DISABLED") throw error;
    return {
      verdict: classified.code === "GRAPHICS_UNAVAILABLE" ? "unavailable" : "failed",
      summary: classified.message,
      jobId,
      captureDir,
      errorCode: classified.code,
      metrics: { captureDir, scene: sceneResource, errorCode: classified.code },
    };
  }
}

export async function captureGameSheet(
  options: Omit<CaptureGameSceneOptions, "scene" | "label" | "capturePlan"> & {
    states?: Array<GameCapturePlan & { label: string; scene?: string; waitFrames?: number }>;
    includeHitboxOverlay?: boolean;
    ffmpegSlot?: ToolDriverSlotConfig;
  },
): Promise<GameCaptureSheetOutcome> {
  const jobId = options.jobId ?? platformShortId("sheet");
  const captureDir = path.join(path.resolve(options.stateDir), "captures", jobId);
  fs.mkdirSync(captureDir, { recursive: true });
  const workspace = readGameWorkspace(options.projectRoot);
  const defaultScene = workspace?.mainScene ?? "scenes/main.tscn";
  const states =
    options.states && options.states.length > 0
      ? [...options.states]
      : [{ label: "boot", scene: defaultScene }];
  if (options.includeHitboxOverlay && !states.some((state) => state.debugCollisions === true)) {
    const base = states[states.length - 1]!;
    states.push({ ...base, label: `${base.label}_hitbox`, debugCollisions: true });
  }

  const captures: GameCaptureSheetOutcome["captures"] = [];
  const capturePaths: string[] = [];
  const captureLabels: string[] = [];
  const captureSha256Map: Record<string, string> = {};
  const usedFileLabels = new Set(["contact-sheet"]);
  let hasHitboxOverlay = false;

  for (const state of states) {
    const { label, scene, waitFrames, ...capturePlan } = state;
    const baseLabel = sanitizeLabel(label);
    let fileLabel = baseLabel;
    for (let suffix = 2; usedFileLabels.has(fileLabel.toLowerCase()); suffix += 1) {
      fileLabel = `${baseLabel}_${suffix}`;
    }
    usedFileLabels.add(fileLabel.toLowerCase());
    const res = await captureGameScene({
      ...options,
      jobId,
      scene: scene ?? defaultScene,
      label: fileLabel,
      waitFrames: waitFrames ?? options.waitFrames ?? 2,
      capturePlan,
    });
    captures.push({
      label,
      scene: scene ?? defaultScene,
      capturePath: res.capturePath,
      sha256: res.captureSha256,
      width: res.width,
      height: res.height,
      verdict: res.verdict,
      summary: res.summary,
    });
    if (res.verdict === "passed" && res.capturePath && res.captureSha256) {
      capturePaths.push(res.capturePath);
      captureLabels.push(label);
      captureSha256Map[path.basename(res.capturePath)] = res.captureSha256;
      hasHitboxOverlay ||= capturePlan.debugCollisions === true;
    }
    if (res.verdict === "unavailable" && captures.length === 1) {
      break;
    }
  }

  let contactSheetPath: string | undefined;
  let contactSheetSha256: string | undefined;
  // Best-effort contact sheet stitching via registered ffmpeg ToolDriverPlugin (no cross-domain import).
  if (capturePaths.length >= 2 && defaultToolDriverRegistry.has("ffmpeg")) {
    const candidateSheet = path.join(captureDir, "contact-sheet.png");
    const { cols } = rowsCols(capturePaths.length);
    const viewportSize = workspace?.viewportSize;
    const [tileWidth, tileHeight] =
      viewportSize && viewportSize[1] > viewportSize[0] ? [360, 640] : [640, 360];
    const tileFilter = `scale=${tileWidth}:${tileHeight}:force_original_aspect_ratio=decrease,pad=${tileWidth}:${tileHeight}:(ow-iw)/2:(oh-ih)/2:color=0x111111,setsar=1`;
    const inputArgs = capturePaths.flatMap((p) => ["-i", p]);
    const layout = capturePaths
      .map((_, i) => `${(i % cols) * tileWidth}_${Math.floor(i / cols) * tileHeight}`)
      .join("|");
    const stackInputs = capturePaths.map((_, i) => `[v${i}]`).join("");
    for (const withLabels of [true, false]) {
      if (options.signal?.aborted) break;
      const tiles = captureLabels.map((label, i) => {
        const safeLabel = label
          .replace(/[^a-zA-Z0-9 ._-]+/g, "_")
          .trim()
          .slice(0, 64);
        const drawtext =
          withLabels && safeLabel
            ? `,drawtext=text='${safeLabel}':expansion=none:x=12:y=h-th-12:fontsize=18:fontcolor=white:box=1:boxcolor=black@0.7:boxborderw=5`
            : "";
        return `[${i}:v]${tileFilter}${drawtext}[v${i}]`;
      });
      const filter = `${tiles.join(";")};${stackInputs}xstack=inputs=${capturePaths.length}:layout=${layout}:fill=0x111111[out]`;
      const stitch = await defaultToolDriverRegistry
        .invoke("ffmpeg", options.ffmpegSlot, {
          action: "exec",
          cwd: captureDir,
          repoRoot: options.repoRoot,
          timeoutMs: 30_000,
          signal: options.signal,
          args: {
            cliArgs: [
              "-y",
              ...inputArgs,
              "-filter_complex",
              filter,
              "-map",
              "[out]",
              "-frames:v",
              "1",
              "-update",
              "1",
              candidateSheet,
            ],
          },
        })
        .catch(() => undefined);
      if (!stitch?.ok || !isFile(candidateSheet) || !verifyPngFileHeader(candidateSheet).ok)
        continue;
      contactSheetPath = candidateSheet;
      contactSheetSha256 = sha256FileStream(candidateSheet).sha256;
      captureSha256Map[path.basename(candidateSheet)] = contactSheetSha256;
      break;
    }
  }

  const anyUnavailable = captures.some((c) => c.verdict === "unavailable");
  const anyFailed = captures.some((c) => c.verdict === "failed");
  const verdict: GameCaptureSheetOutcome["verdict"] = anyFailed
    ? "failed"
    : anyUnavailable || capturePaths.length === 0
      ? "unavailable"
      : "passed";

  const manifestPath = path.join(captureDir, "capture-manifest.json");
  atomicWritePlatformFile(
    captureDir,
    manifestPath,
    `${JSON.stringify(
      {
        schemaVersion: 1,
        jobId,
        verdict,
        captures,
        contactSheetPath,
        contactSheetSha256,
        hasHitboxOverlay,
        captureSha256Map,
        createdAt: new Date().toISOString(),
      },
      null,
      2,
    )}\n`,
  );

  return {
    verdict,
    summary:
      verdict === "passed"
        ? `Captured ${capturePaths.length} game state PNG(s)${contactSheetPath ? " with contact sheet" : ""}.`
        : verdict === "unavailable"
          ? (captures.find((c) => c.verdict === "unavailable")?.summary ??
            "Graphical capture unavailable.")
          : (captures.find((c) => c.verdict === "failed")?.summary ?? "Graphical capture failed."),
    jobId,
    captureDir,
    captures,
    capturePaths,
    captureSha256Map,
    contactSheetPath,
    contactSheetSha256,
    hasHitboxOverlay,
    manifestPath,
    metrics: {
      captureCount: capturePaths.length,
      capturePath: contactSheetPath ?? capturePaths[0],
      capturePaths,
      contactSheetPath,
      hasHitboxOverlay,
      manifestPath,
      captureSha256Map,
      ...rowsCols(capturePaths.length),
    },
  };
}

function rowsCols(count: number): { cols: number; rows: number } {
  const cols = Math.min(3, Math.max(1, count));
  return { cols, rows: Math.max(1, Math.ceil(count / cols)) };
}
