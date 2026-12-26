import fs from "node:fs";
import path from "node:path";
import { getActiveToolConfig } from "../../../../platform/config/runtimeContext.js";
import {
  PlatformModelingScorecardSchema,
  PlatformVisualEvidenceBundleSchema,
  type PlatformVisualReviewReport,
  PlatformVisualReviewReportSchema,
  type RoleProvenanceEntry,
  RoleProvenanceEntrySchema,
  type VisualEvidenceImage,
} from "../../../../platform/contracts/index.js";
import { platformShortId } from "../../../../platform/core/hash.js";
import {
  atomicWritePlatformFile,
  resolveContainedPlatformPath,
} from "../../../../platform/core/paths.js";
import { defaultRoleExecutorRegistry } from "../../../../platform/executors/builtin/index.js";
import {
  defaultToolDriverRegistry,
  type ToolDriverSlotConfig,
  type ToolInvokeResult,
} from "../../../../platform/plugins/toolDriver.js";
import {
  defaultBrainGatePort,
  defaultVisualReviewerRolePort,
} from "../../../../platform/roles/index.js";
import { SingleInstanceSlotLock } from "../../../../platform/roles/shared/singleInstanceLock.js";
import { loadPlatformRoleSlotConfig } from "../../../../platform/roles/shared/slotConfig.js";
import { verifyBlenderScript } from "../blenderVerify.js";
import { blenderToolDriver } from "../drivers/blenderDriver.js";
import { scultaToolDriver } from "../drivers/scultaDriver.js";
import { resolveActiveBlenderRigsDir } from "../modelingPresets.js";
import type { ScultaMcpAction } from "../scultaClient.js";
import { inspectGlbFile } from "./glbInspect.js";
import { computeModelingCacheKey, ModelingJobLedger } from "./jobLedger.js";
import { writeDerivedModelingAsset } from "./meshEdit.js";
import { ensureModelingIdeationRulesRegistered } from "./modelingAdvisories.js";
import { extractVisualReviewerChecks, loadCompiledModelingSpec } from "./promptBridge.js";

export const MODELING_REVIEW_HISTORY_REL = "qc/reviews/history.json" as const;
export const MODELING_ROLE_PROVENANCE_REL = "modeling/role-provenance.jsonl" as const;
const modelingReviewLock = new SingleInstanceSlotLock();

type ModelingReviewEntry = Pick<
  PlatformVisualReviewReport,
  "reviewId" | "round" | "verdict" | "summary" | "createdAt"
> & { report: PlatformVisualReviewReport };

function isNonemptyFile(filePath: string): boolean {
  const stat = fs.statSync(filePath, { throwIfNoEntry: false });
  return Boolean(stat?.isFile() && stat.size > 0);
}

function readModelingProjectJson<T>(projectDir: string, relativePath: string): T | undefined {
  const filePath = resolveContainedPlatformPath(projectDir, relativePath);
  return fs.statSync(filePath, { throwIfNoEntry: false })?.isFile()
    ? (JSON.parse(fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "")) as T)
    : undefined;
}

function writeModelingProjectJson(projectDir: string, relativePath: string, value: unknown): void {
  const filePath = resolveContainedPlatformPath(projectDir, relativePath);
  atomicWritePlatformFile(projectDir, filePath, `${JSON.stringify(value, null, 2)}\n`);
}

export function loadModelingReviewHistory(projectDir: string): ModelingReviewEntry[] {
  return (
    readModelingProjectJson<{ reviews: ModelingReviewEntry[] }>(
      projectDir,
      MODELING_REVIEW_HISTORY_REL,
    )?.reviews ?? []
  );
}

/**
 * Appends a validated RoleProvenanceEntry to `<projectDir>/modeling/role-provenance.jsonl`.
 */
export function recordModelingRoleProvenance(
  projectDir: string,
  entry: RoleProvenanceEntry,
): RoleProvenanceEntry {
  const parsed = RoleProvenanceEntrySchema.parse(entry);
  const root = path.resolve(projectDir);
  const target = resolveContainedPlatformPath(root, MODELING_ROLE_PROVENANCE_REL);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.appendFileSync(target, `${JSON.stringify(parsed)}\n`, "utf8");
  return parsed;
}

/**
 * Reads all persisted RoleProvenanceEntry lines from `<projectDir>/modeling/role-provenance.jsonl`.
 */
export function loadModelingRoleProvenance(projectDir: string): RoleProvenanceEntry[] {
  const root = path.resolve(projectDir);
  const target = resolveContainedPlatformPath(root, MODELING_ROLE_PROVENANCE_REL);
  if (!fs.statSync(target, { throwIfNoEntry: false })?.isFile()) return [];
  const entries: RoleProvenanceEntry[] = [];
  for (const rawLine of fs.readFileSync(target, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    try {
      const parsed = RoleProvenanceEntrySchema.safeParse(JSON.parse(line));
      if (parsed.success) entries.push(parsed.data);
    } catch {
      // Ignore malformed trailing line.
    }
  }
  return entries;
}

/**
 * Resolves whether a platform role (`director`, `visual_reviewer`, or modeling worker slot)
 * is enabled and has ready executable adapters, using the microkernel slot resolver cleanly.
 */
export function resolveReadyModelingRoleExecutors(
  repoRoot: string,
  role:
    | "director"
    | "visual_reviewer"
    | "blender_scene_coder"
    | "modeling_sculta_coder"
    | "modeling_html_showcase_coder",
  configPath?: string,
): { enabled: boolean; readyExecutorIds: string[] } {
  try {
    const slot = loadPlatformRoleSlotConfig({
      repoRoot,
      role,
      configPath,
    });
    const isSingle = role === "director" || role === "visual_reviewer";
    const enabled = isSingle ? slot.enabled : slot.workersEnabled && slot.enabled;
    if (!enabled) return { enabled: false, readyExecutorIds: [] };
    const ready = new Set<string>();
    for (const adapter of slot.adapters) {
      if (!adapter.effectiveEnabled) continue;
      if (adapter.kind === "deterministic_local") continue;
      if (adapter.kind === "builtin_api") {
        ready.add(adapter.executorId);
        continue;
      }
      const plugin = defaultRoleExecutorRegistry.get(adapter.kind);
      const binary = adapter.executorId === slot.primary ? slot.primaryBinary : undefined;
      if (!plugin?.resolveBinary || plugin.resolveBinary({ binary })) {
        ready.add(adapter.executorId);
      }
    }
    return { enabled: true, readyExecutorIds: [...ready] };
  } catch {
    return { enabled: false, readyExecutorIds: [] };
  }
}

export function updateModelingProjectState(projectDir: string, patch: Record<string, unknown>) {
  const stateRel = "modeling/state.json";
  const existing = readModelingProjectJson<Record<string, unknown>>(projectDir, stateRel);
  const updatedAt = new Date().toISOString();
  const state = {
    schemaVersion: 1,
    projectId: path.basename(path.resolve(projectDir)),
    createdAt: updatedAt,
    ...existing,
    ...patch,
    updatedAt,
  };
  writeModelingProjectJson(projectDir, stateRel, state);
  return state;
}

async function trackBlenderJob<
  T extends ToolInvokeResult,
  TOptions extends { projectDir?: string; projectId?: string; signal?: AbortSignal },
>(
  options: TOptions,
  action: "convert" | "turntable" | "render_scene",
  run: () => Promise<T>,
  getOutputPaths: (result: T) => string[],
): Promise<T> {
  const { projectDir, projectId, signal, ...inputs } = options;
  if (!projectDir) return run();

  const ledger = new ModelingJobLedger(projectDir);
  const job = ledger.createJob({
    track: action === "render_scene" ? "3d_scene_env" : "hero_prop_asset",
    providerId: "blender-3d",
    stage: "final",
    status: "running",
    cacheKey: computeModelingCacheKey({ action, ...inputs }),
    metadata: { action, projectId },
  });
  const statePatch = projectId ? { projectId } : {};
  const recordFailure = (error: string) => {
    const failed = ledger.updateJob(job.jobId, { status: "failed", error });
    if (failed.status === "failed") updateModelingProjectState(projectDir, statePatch);
  };

  let result: T;
  let outputPaths: string[];
  try {
    signal?.throwIfAborted();
    result = await run();
    outputPaths = result.ok ? getOutputPaths(result).map((output) => path.resolve(output)) : [];
  } catch (error) {
    recordFailure(error instanceof Error ? error.message : String(error));
    throw error;
  }
  if (!result.ok || outputPaths.length === 0) {
    recordFailure(result.error ?? `Blender ${action} did not produce usable output.`);
  } else {
    const completed = ledger.updateJob(job.jobId, { status: "completed", outputPaths });
    if (completed.status === "completed") {
      updateModelingProjectState(projectDir, { ...statePatch, latestOutputPaths: outputPaths });
    }
  }
  return result;
}

function slotConfigFor(toolId: string): ToolDriverSlotConfig {
  const cfg = getActiveToolConfig(toolId);
  return {
    id: toolId,
    enabled: cfg?.enabled,
    command: cfg?.command,
    args: cfg?.args,
  };
}

/** Ensures modeling driver registration and Phase-1 Director ideation rules are active. */
export function bootstrapModelingDomain(): void {
  ensureModelingIdeationRulesRegistered();
  if (!defaultToolDriverRegistry.has(blenderToolDriver.id)) {
    defaultToolDriverRegistry.register(blenderToolDriver);
  }
  if (!defaultToolDriverRegistry.has(scultaToolDriver.id)) {
    defaultToolDriverRegistry.register(scultaToolDriver);
  }
}

export async function invokeScultaViaDriver(options: {
  repoRoot: string;
  configPath?: string;
  action: "list_tools" | ScultaMcpAction;
  arguments?: Record<string, unknown>;
  signal?: AbortSignal;
}) {
  bootstrapModelingDomain();
  const driver = defaultToolDriverRegistry.get("sculta-mcp") ?? scultaToolDriver;
  return driver.invoke!(slotConfigFor("sculta-mcp"), {
    action: options.action,
    repoRoot: options.repoRoot,
    signal: options.signal,
    args: {
      configPath: options.configPath,
      arguments: options.arguments ?? {},
    },
  });
}

export function verifyBlenderScriptViaDriver(options: {
  repoRoot?: string;
  scriptPath?: string;
  scriptCode?: string;
  framePaths?: string[];
  renderLogs?: string;
  forceTsFallback?: boolean;
}): ReturnType<typeof verifyBlenderScript> {
  bootstrapModelingDomain();
  const driver = defaultToolDriverRegistry.get("blender-3d") ?? blenderToolDriver;
  const result = driver.verifyArtifact?.({
    repoRoot: options.repoRoot,
    filePath: options.scriptPath,
    sourceCode: options.scriptCode,
    artifactPaths: options.framePaths,
    logs: options.renderLogs,
    options: options.forceTsFallback ? { forceTsFallback: true } : undefined,
  });
  if (result && "raw" in result && result.raw) {
    return result.raw as ReturnType<typeof verifyBlenderScript>;
  }
  return verifyBlenderScript({
    repoRoot: options.repoRoot,
    scriptPath: options.scriptPath,
    scriptCode: options.scriptCode,
    framePaths: options.framePaths,
    renderLogs: options.renderLogs,
    forceTsFallback: options.forceTsFallback,
  });
}

export async function inspectBlenderModelInfoViaDriver(options: {
  repoRoot: string;
  inputPath: string;
  signal?: AbortSignal;
}) {
  bootstrapModelingDomain();
  const driver = defaultToolDriverRegistry.get("blender-3d") ?? blenderToolDriver;
  return driver.invoke!(slotConfigFor("blender-3d"), {
    action: "info",
    repoRoot: options.repoRoot,
    signal: options.signal,
    args: { inputPath: path.resolve(options.inputPath) },
  });
}

export async function convertModelViaDriver(options: {
  repoRoot: string;
  inputPath: string;
  outputPath: string;
  projectDir?: string;
  center?: boolean;
  draco?: boolean;
  signal?: AbortSignal;
}) {
  return trackBlenderJob(
    options,
    "convert",
    async () => {
      bootstrapModelingDomain();
      const driver = defaultToolDriverRegistry.get("blender-3d") ?? blenderToolDriver;
      const res = await driver.invoke!(slotConfigFor("blender-3d"), {
        action: "convert",
        repoRoot: options.repoRoot,
        signal: options.signal,
        args: {
          inputPath: path.resolve(options.inputPath),
          outputPath: path.resolve(options.outputPath),
          center: options.center,
          draco: options.draco,
        },
      });
      const outPath = path.resolve(options.outputPath);
      if (!fs.statSync(outPath, { throwIfNoEntry: false })?.isFile()) {
        throw new Error(`Blender convert did not produce output GLB at '${outPath}'.`);
      }
      const inspection = inspectGlbFile(outPath);
      if (!inspection.valid) {
        throw new Error(
          `Blender convert produced an invalid GLB at '${outPath}': ${inspection.errors.join("; ")}`,
        );
      }
      let lineage: ReturnType<typeof writeDerivedModelingAsset> | undefined;
      if (options.projectDir) {
        lineage = writeDerivedModelingAsset({
          projectDir: options.projectDir,
          filename: path.basename(outPath),
          bytes: fs.readFileSync(outPath),
          operation: options.draco ? "draco" : options.center ? "center" : "convert",
          params: { center: options.center === true, draco: options.draco === true },
          sourcePath: options.inputPath,
        });
      }
      return { ...res, outputPath: lineage?.outputPath ?? outPath, inspection, lineage };
    },
    (result) => [result.outputPath],
  );
}

export async function renderTurntableViaDriver(options: {
  repoRoot: string;
  projectDir?: string;
  projectId?: string;
  inputPath: string;
  outDir: string;
  frames?: number;
  width?: number;
  height?: number;
  samples?: number;
  engine?: "EEVEE" | "CYCLES";
  device?: "auto" | "gpu" | "cpu";
  hdriPath?: string;
  elevation?: number;
  transparent?: boolean;
  bloom?: boolean;
  signal?: AbortSignal;
}) {
  return trackBlenderJob(
    options,
    "turntable",
    async () => {
      bootstrapModelingDomain();
      const driver = defaultToolDriverRegistry.get("blender-3d") ?? blenderToolDriver;
      const resolvedOutDir = path.resolve(options.outDir);
      fs.mkdirSync(resolvedOutDir, { recursive: true });
      const beforeMtimes = new Map<string, number>();
      for (const entry of fs.readdirSync(resolvedOutDir)) {
        if (!/^frame-\d+\.png$/i.test(entry)) continue;
        const st = fs.statSync(path.join(resolvedOutDir, entry), { throwIfNoEntry: false });
        if (st?.isFile()) beforeMtimes.set(entry, st.mtimeMs);
      }
      const res = await driver.invoke!(slotConfigFor("blender-3d"), {
        action: "turntable",
        repoRoot: options.repoRoot,
        signal: options.signal,
        args: {
          inputPath: path.resolve(options.inputPath),
          outDir: resolvedOutDir,
          frames: options.frames ?? 12,
          width: options.width ?? 1280,
          height: options.height ?? 720,
          samples: options.samples ?? 16,
          engine: options.engine ?? "EEVEE",
          device: options.device ?? "auto",
          hdriPath: options.hdriPath,
          elevation: options.elevation ?? 20,
          transparent: options.transparent,
          bloom: options.bloom,
        },
      });
      const dataFrames = Array.isArray(res.data?.renderedFiles)
        ? (res.data.renderedFiles as string[]).filter(isNonemptyFile)
        : [];
      const renderedFrames =
        dataFrames.length > 0
          ? dataFrames
          : fs
              .readdirSync(resolvedOutDir)
              .filter((f) => {
                if (!/^frame-\d+\.png$/i.test(f)) return false;
                const st = fs.statSync(path.join(resolvedOutDir, f), { throwIfNoEntry: false });
                if (!st?.isFile() || st.size <= 0) return false;
                const prev = beforeMtimes.get(f);
                return prev === undefined || st.mtimeMs > prev;
              })
              .sort()
              .map((f) => path.join(resolvedOutDir, f));
      return { ...res, renderedFrames };
    },
    (result) => result.renderedFrames,
  );
}

export async function renderSceneViaDriver(options: {
  repoRoot: string;
  projectDir?: string;
  projectId?: string;
  scriptPath: string;
  outDir: string;
  frames?: number[];
  width?: number;
  height?: number;
  samples?: number;
  engine?: "EEVEE" | "CYCLES";
  device?: "auto" | "gpu" | "cpu";
  hdriPath?: string;
  transparent?: boolean;
  bloom?: boolean;
  cameras?: "all" | string[];
  clayPass?: boolean;
  exportGlbPath?: string;
  saveBlendPath?: string;
  signal?: AbortSignal;
}) {
  return trackBlenderJob(
    options,
    "render_scene",
    async () => {
      bootstrapModelingDomain();
      const scriptPath = path.resolve(options.scriptPath);
      const preCheck = verifyBlenderScript({ scriptPath, repoRoot: options.repoRoot });
      if (!preCheck.ok) {
        throw new Error(
          `Blender scene script failed pre-render verification: ${preCheck.blockingIssues.join("; ")}`,
        );
      }
      const driver = defaultToolDriverRegistry.get("blender-3d") ?? blenderToolDriver;
      const rigsDir = resolveActiveBlenderRigsDir(options.repoRoot);
      fs.mkdirSync(options.outDir, { recursive: true });
      const res = await driver.invoke!(slotConfigFor("blender-3d"), {
        action: "render_scene",
        repoRoot: options.repoRoot,
        signal: options.signal,
        args: {
          scriptPath,
          outDir: path.resolve(options.outDir),
          frames: options.frames,
          width: options.width,
          height: options.height,
          samples: options.samples,
          engine: options.engine,
          device: options.device ?? "auto",
          hdriPath: options.hdriPath,
          transparent: options.transparent,
          bloom: options.bloom,
          cameras: options.cameras,
          clayPass: options.clayPass,
          exportGlbPath: options.exportGlbPath,
          saveBlendPath: options.saveBlendPath,
          rigsDir,
        },
      });
      const dataFrames = Array.isArray(res.data?.renderedFiles)
        ? (res.data!.renderedFiles as string[])
        : [];
      const clayFrames = Array.isArray(res.data?.clayFiles)
        ? (res.data!.clayFiles as string[])
        : [];
      const exportedGlb =
        typeof res.data?.exportedGlb === "string" ? res.data.exportedGlb : undefined;
      const savedBlend = typeof res.data?.savedBlend === "string" ? res.data.savedBlend : undefined;
      const renderedFrames =
        dataFrames.length > 0
          ? dataFrames
          : fs
              .readdirSync(options.outDir)
              .filter((f) => /^frame-\d+\.png$/i.test(f))
              .sort()
              .map((f) => path.join(path.resolve(options.outDir), f));
      return {
        ...res,
        renderedFrames,
        ...(clayFrames.length > 0 ? { clayFrames } : {}),
        ...(exportedGlb ? { exportedGlb } : {}),
        ...(savedBlend ? { savedBlend } : {}),
        verify: preCheck,
      };
    },
    (result) =>
      [
        ...result.renderedFrames,
        ...(result.clayFrames ?? []),
        ...(result.exportedGlb ? [result.exportedGlb] : []),
        ...(result.savedBlend ? [result.savedBlend] : []),
      ].filter(isNonemptyFile),
  );
}

interface ModelingVisualReviewOptions {
  repoRoot: string;
  dataRoot: string;
  configPath?: string;
  projectId: string;
  projectDir?: string;
  compiledSpecPath?: string;
  framePaths: string[];
  referenceImagePaths?: string[];
  round?: number;
  previousIssues?: string[];
  skills?: string[];
  styleSkills?: string[];
  autoMatchStyles?: boolean;
  frameKinds?: Record<
    string,
    Extract<
      VisualEvidenceImage["kind"],
      | "still"
      | "turnaround"
      | "closeup"
      | "clay_vs_render"
      | "webgl_preview"
      | "contact_sheet"
      | "other"
    >
  >;
  renderLogs?: string;
  qcPassed?: boolean;
  requireQcPass?: boolean;
  brief?: string;
  styleFidelityChecks?: string[];
  evidenceOverrides?: Record<string, unknown>;
  executorId?: string;
  model?: string;
  effort?: string;
  dryRun?: boolean;
}

export async function dispatchModelingVisualReview(options: ModelingVisualReviewOptions) {
  if (!options.projectDir) return runModelingVisualReview(options);
  return modelingReviewLock.withExclusiveSlot(
    path.resolve(options.projectDir),
    "visual_reviewer",
    () => runModelingVisualReview(options),
  );
}

async function runModelingVisualReview(options: ModelingVisualReviewOptions) {
  bootstrapModelingDomain();
  let effectiveQcPassed = options.qcPassed;
  if (options.projectDir) {
    const qcPath = path.join(path.resolve(options.projectDir), "qc", "latest.json");
    if (fs.statSync(qcPath, { throwIfNoEntry: false })?.isFile()) {
      let persistedState: string | undefined;
      try {
        const parsed = JSON.parse(fs.readFileSync(qcPath, "utf8")) as { state?: string };
        persistedState = parsed.state;
      } catch {
        persistedState = undefined;
      }
      if (persistedState !== undefined) {
        if (options.qcPassed === true && persistedState !== "passed") {
          throw new Error(
            `Cannot override persisted modeling QC state '${persistedState}' with caller qcPassed=true.`,
          );
        }
        if (effectiveQcPassed === undefined) {
          effectiveQcPassed = persistedState === "passed";
        }
      }
    }
  }
  const compiled = loadCompiledModelingSpec(options.compiledSpecPath ?? options.projectDir);
  const styleFidelityChecks = extractVisualReviewerChecks(compiled, options.styleFidelityChecks);
  const history = options.projectDir ? loadModelingReviewHistory(options.projectDir) : [];
  const effectiveRound = options.round ?? history.length + 1;
  const previousReview = effectiveRound > 1 ? history.at(-1)?.report : undefined;
  const unresolvedIssues = (previousReview?.issues ?? [])
    .filter((issue) => issue.severity === "blocking")
    .map((issue) => issue.message.slice(0, 300));
  const previousIssues = new Set(options.previousIssues ?? []);
  // Match the evidence schema's count limit while preserving caller-supplied issues.
  for (const issue of unresolvedIssues) {
    if (previousIssues.size >= 24) break;
    previousIssues.add(issue);
  }
  const evidence = PlatformVisualEvidenceBundleSchema.parse({
    domain: "modeling",
    projectId: options.projectId,
    evidenceImages: options.framePaths.map((p) => ({
      path: p,
      kind: options.frameKinds?.[p] ?? "turnaround",
    })),
    referenceImagePaths: options.referenceImagePaths,
    round: effectiveRound,
    previousIssues: [...previousIssues],
    machineChecksSummary: options.renderLogs,
    qcPassed: effectiveQcPassed,
    styleFidelityChecks,
    ...(options.evidenceOverrides ?? {}),
  });
  const reviewContextFiles: Record<
    string,
    { kind: "inline"; content: string } | { kind: "copy"; sourcePath: string }
  > = {
    "modeling-review-context.json": {
      kind: "inline",
      content: `${JSON.stringify(
        {
          projectId: options.projectId,
          round: effectiveRound,
          qcPassed: effectiveQcPassed,
          styleFidelityChecks,
          previousIssues: [...previousIssues],
        },
        null,
        2,
      )}\n`,
    },
  };
  if (options.projectDir) {
    const compiledSpecPath = path.join(options.projectDir, "prompts", "compiled-spec.json");
    if (fs.existsSync(compiledSpecPath)) {
      reviewContextFiles["compiled-modeling-spec.json"] = {
        kind: "copy",
        sourcePath: compiledSpecPath,
      };
    }
  }
  const result = await defaultVisualReviewerRolePort.review({
    repoRoot: options.repoRoot,
    dataRoot: options.dataRoot,
    configPath: options.configPath,
    evidence,
    contextFiles: reviewContextFiles,
    brief: options.brief,
    skills: options.skills,
    styleSkills: options.styleSkills,
    autoMatchStyles: options.autoMatchStyles,
    skillSearchRoots: [
      "host/skills",
      "domains/modeling/skills/domain",
      "domains/modeling/skills/styles",
    ],
    executorId: options.executorId,
    model: options.model,
    effort: options.effort,
    dryRun: options.dryRun,
    requireQcPass: options.requireQcPass ?? true,
  });
  if (result.mode === "executed" && result.report && options.projectDir) {
    const { reviewId, round, verdict, summary, createdAt } = result.report;
    const entry = { reviewId, round, verdict, summary, createdAt, report: result.report };
    const reviews = loadModelingReviewHistory(options.projectDir);
    writeModelingProjectJson(options.projectDir, MODELING_REVIEW_HISTORY_REL, {
      schemaVersion: 1,
      reviews: [...reviews.filter((review) => review.reviewId !== reviewId), entry],
    });
    writeModelingProjectJson(options.projectDir, "qc/reviews/latest.json", entry);
    updateModelingProjectState(options.projectDir, {
      projectId: options.projectId,
      latestReviewId: reviewId,
      latestReviewRound: round,
      latestReviewVerdict: verdict,
    });
    const roleProvenance = defaultBrainGatePort.evaluateRoleDispatchGate({
      role: "visual_reviewer",
      roleInstance: result.roleInstance ?? "modeling_lookdev_critic",
      action: "inspect_glb(visual_review)",
      roleEnabled: true,
      readyExecutorIds: result.selectedExecutorId ? [result.selectedExecutorId] : [],
      usedPlatformRole: true,
      executorId: result.selectedExecutorId,
      model: result.effectiveModel,
      runId: path.basename(result.isolatedWorkDir),
    }).provenance;
    recordModelingRoleProvenance(options.projectDir, roleProvenance);
    return { ...result, roleProvenance };
  }
  return result;
}

/**
 * Records a structured visual review submitted explicitly by an External Brain
 * (strictly after disclosing external visual-reviewer fallback or user authorization),
 * enforcing the exact same 6-axis modelingScorecard floor (>= 6) and QC approval invariants.
 */
export function submitModelingReview(options: {
  projectDir: string;
  projectId: string;
  verdict: "approve" | "revise" | "needs_brain_visual_review";
  summary: string;
  modelingScorecard: Record<string, number>;
  evidenceImagePaths: string[];
  issues?: PlatformVisualReviewReport["issues"];
  styleFidelityFindings?: string[];
  affectedTargetIds?: string[];
  round?: number;
  reviewerExecutor?: string;
  fallbackReason?: string;
}): {
  reviewId: string;
  round: number;
  verdict: PlatformVisualReviewReport["verdict"];
  report: PlatformVisualReviewReport;
  historyPath: string;
} {
  const root = path.resolve(options.projectDir);
  const existingEvidence = options.evidenceImagePaths
    .map((p) => path.resolve(p))
    .filter((p) => isNonemptyFile(p));
  if (options.verdict === "approve" && existingEvidence.length === 0) {
    throw new Error(
      "Cannot submit visual review verdict='approve' without at least one existing rendered evidence image.",
    );
  }
  const qcPath = path.join(root, "qc", "latest.json");
  let persistedQcState: string | undefined;
  if (fs.statSync(qcPath, { throwIfNoEntry: false })?.isFile()) {
    try {
      const parsed = JSON.parse(fs.readFileSync(qcPath, "utf8")) as { state?: string };
      persistedQcState = parsed.state;
    } catch {
      persistedQcState = undefined;
    }
  }
  if (options.verdict === "approve" && persistedQcState === "failed") {
    throw new Error("Cannot submit verdict='approve' while persisted modeling QC state is failed.");
  }

  const scorecard = PlatformModelingScorecardSchema.parse(options.modelingScorecard);
  const failingAxes = Object.entries(scorecard)
    .filter(([, score]) => score < 6)
    .map(([axis]) => axis);
  const normalizedIssues = [...(options.issues ?? [])];
  let effectiveVerdict = options.verdict;
  if (
    effectiveVerdict === "approve" &&
    (failingAxes.length > 0 || normalizedIssues.some((i) => i.severity === "blocking"))
  ) {
    effectiveVerdict = "revise";
    if (failingAxes.length > 0) {
      normalizedIssues.push({
        targetId: options.projectId,
        severity: "blocking",
        category: "style_fidelity",
        message: `Scores below 6/10 include ${failingAxes.join(", ")}.`,
        suggestedFix: "Revise the visuals on each listed axis and submit updated render evidence.",
      });
    }
  }

  const history = loadModelingReviewHistory(root);
  const round = options.round ?? history.length + 1;
  const now = new Date().toISOString();
  const report = PlatformVisualReviewReportSchema.parse({
    reviewId: platformShortId("review"),
    domain: "modeling",
    projectId: options.projectId,
    round,
    reviewerExecutor: options.reviewerExecutor?.trim() || "external-brain-fallback",
    multimodalVerified: existingEvidence.length > 0,
    verdict: effectiveVerdict,
    summary: options.fallbackReason
      ? `${options.summary.trim()} [fallback: ${options.fallbackReason.trim()}]`.slice(0, 800)
      : options.summary.trim().slice(0, 800),
    modelingScorecard: scorecard,
    styleFidelityFindings: options.styleFidelityFindings ?? [],
    issues: normalizedIssues,
    affectedTargetIds: options.affectedTargetIds ?? [],
    evidenceImagePaths: existingEvidence,
    createdAt: now,
  });

  const entry = {
    reviewId: report.reviewId,
    round: report.round,
    verdict: report.verdict,
    summary: report.summary,
    createdAt: report.createdAt,
    report,
  };
  writeModelingProjectJson(root, MODELING_REVIEW_HISTORY_REL, {
    schemaVersion: 1,
    reviews: [...history.filter((r) => r.reviewId !== report.reviewId), entry],
  });
  writeModelingProjectJson(root, "qc/reviews/latest.json", entry);
  updateModelingProjectState(root, {
    projectId: options.projectId,
    latestReviewId: report.reviewId,
    latestReviewRound: report.round,
    latestReviewVerdict: report.verdict,
  });

  return {
    reviewId: report.reviewId,
    round: report.round,
    verdict: report.verdict,
    report,
    historyPath: resolveContainedPlatformPath(root, MODELING_REVIEW_HISTORY_REL),
  };
}

export function initModelingProject(projectDir: string, projectId: string) {
  const root = path.resolve(projectDir);
  for (const sub of [
    "modeling",
    "outputs",
    "renders",
    "renders/stills",
    "prompts",
    "qc",
    "reports",
    "handoffs",
    "assets/derived",
  ]) {
    fs.mkdirSync(path.join(root, sub), { recursive: true });
  }
  const ledger = new ModelingJobLedger(root);
  const statePath = path.join(root, "modeling", "state.json");
  if (!fs.existsSync(statePath)) {
    fs.writeFileSync(
      statePath,
      `${JSON.stringify(
        {
          schemaVersion: 1,
          projectId,
          createdAt: new Date().toISOString(),
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
  }
  return {
    projectDir: root,
    projectId,
    statePath,
    jobsPath: ledger.ledgerPath,
    jobs: ledger.listJobs(),
  };
}
