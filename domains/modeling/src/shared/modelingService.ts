import fs from "node:fs";
import path from "node:path";
import {
  getActiveToolConfig,
  ResourceDisabledError,
} from "../../../../platform/config/runtimeContext.js";
import {
  type NormalizedVisualReviewerChecksResult,
  normalizeVisualReviewerChecksDetailed,
  type PlatformFindingResolution,
  PlatformModelingScorecardSchema,
  type PlatformOpenFinding,
  PlatformVisualEvidenceBundleSchema,
  type PlatformVisualReviewReport,
  PlatformVisualReviewReportSchema,
  type RoleProvenanceEntry,
  RoleProvenanceEntrySchema,
  type VisualEvidenceImage,
} from "../../../../platform/contracts/index.js";
import { platformShortId, sha256CanonicalJson } from "../../../../platform/core/hash.js";
import {
  atomicWritePlatformFile,
  resolveContainedPlatformPath,
} from "../../../../platform/core/paths.js";
import { runFfmpeg, runFfprobeSync } from "../../../../platform/drivers/ffmpegDriver.js";
import { defaultRoleExecutorRegistry } from "../../../../platform/executors/builtin/index.js";
import {
  defaultToolDriverRegistry,
  type ToolDriverSlotConfig,
  type ToolInvokeResult,
} from "../../../../platform/plugins/toolDriver.js";
import {
  defaultResourcePluginRegistry,
  loadUnifiedResourceRegistry,
  RESOURCE_CATEGORY_TAGS,
} from "../../../../platform/resources/index.js";
import {
  defaultBrainGatePort,
  defaultVisualReviewerRolePort,
} from "../../../../platform/roles/index.js";
import { SingleInstanceSlotLock } from "../../../../platform/roles/shared/singleInstanceLock.js";
import { loadPlatformRoleSlotConfig } from "../../../../platform/roles/shared/slotConfig.js";
import { verifyBlenderScript } from "../blenderVerify.js";
import { blenderToolDriver } from "../drivers/blenderDriver.js";
import { scultaToolDriver } from "../drivers/scultaDriver.js";
import { buildModelingCatalogInventory, resolveActiveBlenderRigsDir } from "../modelingPresets.js";
import { evaluateModelingApprovalPolicy } from "../roleProfiles.js";
import type { ScultaMcpAction } from "../scultaClient.js";
import { inspectGlbFile } from "./glbInspect.js";
import { computeModelingCacheKey, ModelingJobLedger } from "./jobLedger.js";
import { writeDerivedModelingAsset } from "./meshEdit.js";
import { ensureModelingIdeationRulesRegistered } from "./modelingAdvisories.js";
import type { ModelingFrameMetrics } from "./previewInspect.js";
import { extractVisualReviewerChecksDetailed, loadCompiledModelingSpec } from "./promptBridge.js";
import { MODELING_QC_LATEST_REL, type ModelingQcReport } from "./qc.js";

export const MODELING_REVIEW_HISTORY_REL = "qc/reviews/history.json" as const;
export const MODELING_ROLE_PROVENANCE_REL = "modeling/role-provenance.jsonl" as const;
const OPEN_FINDING_MAX_MESSAGE_CHARS = 1800;
const modelingReviewLock = new SingleInstanceSlotLock();

export type ModelingReviewEntry = Pick<
  PlatformVisualReviewReport,
  "reviewId" | "round" | "verdict" | "summary" | "createdAt"
> & { report: PlatformVisualReviewReport; openFindings?: PlatformOpenFinding[] };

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

export function buildDirectorCatalogContextFile(repoRoot: string, options?: { query?: string }) {
  const inventory = buildModelingCatalogInventory(repoRoot, {
    query: options?.query,
    maxPerCategory: 30,
  });
  return { kind: "inline" as const, content: JSON.stringify(inventory) };
}

export function persistRefinedModelingSpec(
  projectDir: string,
  payload: Record<string, unknown>,
  metadata: {
    projectId: string;
    directorRunId?: string;
    bundleId?: string;
    selectedProposalId?: string;
  },
) {
  const refinedSpecPath = resolveContainedPlatformPath(projectDir, "prompts/refined-spec.json");
  const spec = { ...payload };
  delete spec._meta;
  const refinedSpecHash = sha256CanonicalJson(spec);
  const { projectId, directorRunId, bundleId, selectedProposalId } = metadata;
  const revisionMeta = { projectId, directorRunId, bundleId, selectedProposalId, refinedSpecHash };
  const revHash = sha256CanonicalJson(revisionMeta);
  const revisionPath = resolveContainedPlatformPath(
    projectDir,
    `prompts/revisions/refined-spec-${revHash}.json`,
  );
  if (!fs.existsSync(revisionPath)) {
    fs.mkdirSync(path.dirname(revisionPath), { recursive: true });
    const temporaryRevision = `${revisionPath}.${platformShortId("tmp")}`;
    const revision = { ...spec, _meta: { ...revisionMeta, savedAt: new Date().toISOString() } };
    fs.writeFileSync(temporaryRevision, `${JSON.stringify(revision, null, 2)}\n`, { flag: "wx" });
    try {
      // Publish the complete revision without overwriting a concurrent writer's revision.
      fs.linkSync(temporaryRevision, revisionPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    } finally {
      fs.unlinkSync(temporaryRevision);
    }
  }
  atomicWritePlatformFile(projectDir, refinedSpecPath, fs.readFileSync(revisionPath));
  return { refinedSpecPath, revisionPath, refinedSpecHash };
}

function truncateFindingMessage(raw: string): string {
  return raw
    .trim()
    .slice(0, OPEN_FINDING_MAX_MESSAGE_CHARS)
    .replace(/[\uD800-\uDBFF]$/u, "");
}

export function extractOpenFindingsFromReviewHistory(
  history: ModelingReviewEntry[],
  callerIssues?: string[],
): PlatformOpenFinding[] {
  const findings = new Map<string, PlatformOpenFinding>();
  const closed = new Set<string>();
  for (const { round, report, openFindings } of history) {
    for (const finding of openFindings ?? []) {
      if (closed.has(finding.findingId)) continue;
      findings.set(finding.findingId, {
        ...finding,
        message: truncateFindingMessage(finding.message) || "Visual review finding",
      });
    }
    (report.issues ?? []).forEach((issue, index) => {
      if (issue.severity !== "blocking") return;
      if (/^Unresolved prior-round open findings block approval:/i.test(issue.message.trim())) {
        return;
      }
      const slug = issue.message
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "_")
        .slice(0, 40)
        .replace(/_$/, "");
      const findingId = `r${round}_issue_${index + 1}_${slug || "blocking"}`;
      if (closed.has(findingId)) return;
      findings.set(findingId, {
        findingId,
        targetId: issue.targetId,
        severity: "blocking",
        category: issue.category,
        message: truncateFindingMessage(issue.message) || "Visual review finding",
        round,
        source: "issue",
      });
    });
    (report.styleFidelityFindings ?? []).forEach((finding, index) => {
      const status = /^\s*(?:\[(partial|fail)\]|(partial|fail)\b)/i.exec(finding);
      if (!status) return;
      const findingId = `r${round}_finding_${index + 1}`;
      if (closed.has(findingId)) return;
      findings.set(findingId, {
        findingId,
        targetId: report.projectId,
        severity: (status[1] ?? status[2])?.toLowerCase() === "fail" ? "blocking" : "partial",
        category: "style_fidelity",
        message: truncateFindingMessage(finding),
        round,
        source: "finding",
      });
    });
    for (const resolution of report.findingResolutions ?? []) {
      if (resolution.status === "still_open") continue;
      closed.add(resolution.findingId);
      findings.delete(resolution.findingId);
    }
  }
  const open = [...findings.values()]
    .sort((left, right) => {
      const priority = { blocking: 0, partial: 1, suggestion: 2 };
      return (
        Number(left.source === "caller") - Number(right.source === "caller") ||
        priority[left.severity] - priority[right.severity] ||
        right.round - left.round
      );
    })
    .slice(0, 32);
  const seen = new Set(
    [...findings.values()].map((finding) => finding.message.trim().toLowerCase()),
  );
  const latest = history.at(-1);
  for (const issue of callerIssues ?? []) {
    if (open.length >= 32) break;
    const message = truncateFindingMessage(issue);
    const key = message.toLowerCase();
    const findingId = `caller_${sha256CanonicalJson(key).slice(0, 16)}`;
    if (!message || seen.has(key) || closed.has(findingId)) continue;
    seen.add(key);
    open.push({
      findingId,
      targetId: latest?.report.projectId ?? "modeling",
      severity: "blocking",
      category: "style_fidelity",
      message,
      round: (latest?.round ?? 0) + 1,
      source: "caller",
    });
  }
  return open;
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
  action: "convert" | "turntable" | "render_scene" | "render_sequence",
  run: () => Promise<T>,
  getOutputPaths: (result: T) => string[],
): Promise<T> {
  const { projectDir, projectId, signal, ...inputs } = options;
  if (!projectDir) return run();

  const ledger = new ModelingJobLedger(projectDir);
  const job = ledger.createJob({
    track:
      action === "render_scene" || action === "render_sequence"
        ? "3d_scene_env"
        : "hero_prop_asset",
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
  glbImageFormat?: "AUTO" | "JPEG" | "WEBP";
  glbImageQuality?: number;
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
          glbImageFormat: options.glbImageFormat,
          glbImageQuality: options.glbImageQuality,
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
          params: {
            center: options.center === true,
            draco: options.draco === true,
            ...(options.glbImageFormat ? { glbImageFormat: options.glbImageFormat } : {}),
            ...(options.glbImageQuality !== undefined
              ? { glbImageQuality: options.glbImageQuality }
              : {}),
          },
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
  exportParityPath?: string;
  glbImageFormat?: "AUTO" | "JPEG" | "WEBP";
  glbImageQuality?: number;
  resume?: boolean;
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
          exportParityPath: options.exportParityPath,
          glbImageFormat: options.glbImageFormat,
          glbImageQuality: options.glbImageQuality,
          resume: options.resume,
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
      const exportedParity =
        typeof res.data?.exportedParity === "string" ? res.data.exportedParity : undefined;
      const skippedFiles = Array.isArray(res.data?.skippedFiles)
        ? (res.data.skippedFiles as string[])
        : undefined;
      const minZ = typeof res.data?.minZ === "number" ? res.data.minZ : undefined;
      const perfWarnings = Array.isArray(res.data?.perfWarnings)
        ? (res.data.perfWarnings as string[])
        : undefined;
      const savedBlend = typeof res.data?.savedBlend === "string" ? res.data.savedBlend : undefined;
      const renderedFrames =
        dataFrames.length > 0 || skippedFiles !== undefined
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
        ...(exportedParity ? { exportedParity } : {}),
        ...(savedBlend ? { savedBlend } : {}),
        ...(minZ !== undefined ? { minZ } : {}),
        ...(perfWarnings ? { perfWarnings } : {}),
        ...(skippedFiles ? { skippedFiles } : {}),
        verify: preCheck,
      };
    },
    (result) =>
      [
        ...result.renderedFrames,
        ...(result.skippedFiles ?? []),
        ...(result.clayFrames ?? []),
        ...(result.exportedGlb ? [result.exportedGlb] : []),
        ...(result.exportedParity ? [result.exportedParity] : []),
        ...(result.savedBlend ? [result.savedBlend] : []),
      ].filter(isNonemptyFile),
  );
}

export async function renderSequenceViaDriver(options: {
  repoRoot: string;
  projectDir?: string;
  projectId?: string;
  scriptPath?: string;
  blendPath?: string;
  computeTarget?: string;
  outDir: string;
  frameStart?: number;
  frameEnd?: number;
  step?: number;
  width?: number;
  height?: number;
  samples?: number;
  engine?: "EEVEE" | "CYCLES";
  device?: "auto" | "gpu" | "cpu";
  adaptiveThreshold?: number;
  maxBounces?: number;
  persistentData?: boolean;
  resume?: boolean;
  hdriPath?: string;
  transparent?: boolean;
  bloom?: boolean;
  encodeMp4Path?: string;
  fps?: number;
  crf?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<{
  ok: boolean;
  outDir: string;
  computeTarget?: string;
  remoteMetadata?: Record<string, unknown>;
  renderedFrames: string[];
  skippedFrames: string[];
  frameStart?: number;
  frameEnd?: number;
  minZ?: number;
  perfWarnings?: string[];
  encodedMp4Path?: string;
  videoProbe?: {
    width?: number;
    height?: number;
    fps?: number;
    nbFrames?: number;
    duration?: number;
    codecName?: string;
    pixFmt?: string;
  };
  stdout?: string;
  stderr?: string;
  error?: string;
}> {
  const target = options.computeTarget?.trim() || "local";
  return trackBlenderJob(
    { ...options, computeTarget: target === "local" ? undefined : target },
    "render_sequence",
    async () => {
      const blendPath = options.blendPath?.trim();
      if (target !== "local") {
        if (!blendPath) {
          throw new Error(
            `Remote computeTarget '${target}' requires a packed blendPath for cross-platform rendering.`,
          );
        }
        const { unified } = loadUnifiedResourceRegistry(options.repoRoot, {
          hydrateContext: false,
        });
        const entry = unified.resources.find((resource) => resource.id === target);
        if (!entry) {
          throw new Error(
            `Unknown computeTarget '${target}'. Use "local" or a configured category:compute_backend resource.`,
          );
        }
        const enabledState = defaultResourcePluginRegistry.evaluateTagEnabledState(
          entry,
          unified.resources,
          [RESOURCE_CATEGORY_TAGS.compute_backend, "domain:modeling", "capability:blender_render"],
        );
        if (!enabledState.enabled) {
          throw new ResourceDisabledError("computeBackends", entry.id, enabledState.reason);
        }
        const tags = defaultResourcePluginRegistry.resolveEffectiveTags(entry);
        if (!tags.includes(RESOURCE_CATEGORY_TAGS.compute_backend)) {
          throw new Error(`Resource '${target}' is not a category:compute_backend resource.`);
        }

        const outDir = path.resolve(options.outDir);
        const outputPath = options.encodeMp4Path ? path.resolve(options.encodeMp4Path) : undefined;
        const remoteRes = await defaultResourcePluginRegistry.invokeEntry(
          entry,
          unified.resources,
          {
            action: "run_blender_render",
            repoRoot: options.repoRoot,
            timeoutMs: options.timeoutMs ?? 3_600_000,
            signal: options.signal,
            args: {
              blendPath: path.resolve(blendPath),
              outDir,
              encodeMp4Path: outputPath,
              outputPath,
              frameStart: options.frameStart,
              frameEnd: options.frameEnd,
              step: options.step,
              width: options.width,
              height: options.height,
              samples: options.samples,
              engine: options.engine,
              device: options.device,
              fps: options.fps,
              crf: options.crf,
              resume: options.resume,
            },
          },
        );
        const data = remoteRes.data;
        const renderedFrames = Array.isArray(data?.renderedFiles)
          ? data.renderedFiles.filter((file) => typeof file === "string")
          : [];
        const skippedFrames = Array.isArray(data?.skippedFiles)
          ? data.skippedFiles.filter((file) => typeof file === "string")
          : [];
        const encodedMp4Path = [
          typeof data?.encodedMp4Path === "string" ? data.encodedMp4Path : undefined,
          ...(remoteRes.outputPaths?.filter(
            (file) => path.extname(file).toLowerCase() === ".mp4",
          ) ?? []),
          remoteRes.ok ? outputPath : undefined,
        ].find((file) => file && isNonemptyFile(file));

        return {
          ok: remoteRes.ok,
          outDir,
          computeTarget: target,
          renderedFrames,
          skippedFrames,
          encodedMp4Path,
          videoProbe: encodedMp4Path ? probeSequenceVideo(encodedMp4Path) : undefined,
          remoteMetadata: data,
          stdout: remoteRes.stdout,
          stderr: remoteRes.stderr,
          error: remoteRes.error,
        };
      }

      const scriptPath = blendPath ? undefined : options.scriptPath?.trim();
      if (!blendPath && !scriptPath) {
        throw new Error("Blender render_sequence requires a scriptPath or blendPath.");
      }
      if (scriptPath) {
        const preCheck = verifyBlenderScript({ scriptPath, repoRoot: options.repoRoot });
        if (!preCheck.ok) {
          throw new Error(
            `Blender sequence script failed pre-render verification: ${preCheck.blockingIssues.join("; ")}`,
          );
        }
      }

      const outDir = path.resolve(options.outDir);
      const res = await blenderToolDriver.invoke!(slotConfigFor("blender-3d"), {
        action: "render_sequence",
        repoRoot: options.repoRoot,
        timeoutMs: options.timeoutMs ?? 3_600_000,
        signal: options.signal,
        args: {
          ...(blendPath
            ? { blendPath: path.resolve(blendPath) }
            : { scriptPath: path.resolve(scriptPath!) }),
          outDir,
          frameStart: options.frameStart,
          frameEnd: options.frameEnd,
          step: options.step,
          width: options.width,
          height: options.height,
          samples: options.samples,
          engine: options.engine,
          device: options.device,
          adaptiveThreshold: options.adaptiveThreshold,
          maxBounces: options.maxBounces,
          persistentData: options.persistentData,
          resume: options.resume,
          hdriPath: options.hdriPath,
          transparent: options.transparent,
          bloom: options.bloom,
          rigsDir: resolveActiveBlenderRigsDir(options.repoRoot),
        },
      });
      const data = res.data;
      const renderedFrames = Array.isArray(data?.renderedFiles)
        ? (data.renderedFiles as string[])
        : [];
      const skippedFrames = Array.isArray(data?.skippedFiles)
        ? (data.skippedFiles as string[])
        : [];
      const frameStart = typeof data?.frameStart === "number" ? data.frameStart : undefined;
      const frameEnd = typeof data?.frameEnd === "number" ? data.frameEnd : undefined;
      let encodedMp4Path: string | undefined;
      let videoProbe: ReturnType<typeof probeSequenceVideo> | undefined;

      if (options.encodeMp4Path && renderedFrames.length + skippedFrames.length > 0) {
        const absMp4 = path.resolve(options.encodeMp4Path);
        fs.mkdirSync(path.dirname(absMp4), { recursive: true });
        const startNum = frameStart ?? 1;
        const step = options.step ?? 1;
        const count = renderedFrames.length + skippedFrames.length;
        const frameName = (number: number) => {
          const sign = number < 0 ? "-" : "";
          return `frame-${sign}${String(Math.abs(number)).padStart(4 - sign.length, "0")}.png`;
        };
        // FFmpeg's numbered input needs contiguous frames and stops at the first gap.
        const stagingDir =
          step > 1 || fs.existsSync(path.join(outDir, frameName(startNum + count)))
            ? fs.mkdtempSync(path.join(outDir, ".encode-"))
            : undefined;
        try {
          if (stagingDir) {
            for (let index = 0; index < count; index += 1) {
              const source = path.join(outDir, frameName(startNum + index * step));
              fs.linkSync(source, path.join(stagingDir, frameName(startNum + index)));
            }
          }
          await runFfmpeg(
            [
              "-y",
              "-framerate",
              String(options.fps ?? 30),
              "-start_number",
              String(startNum),
              "-i",
              path.join(stagingDir ?? outDir, "frame-%04d.png"),
              "-c:v",
              "libx264",
              "-preset",
              "medium",
              "-crf",
              String(options.crf ?? 16),
              "-pix_fmt",
              "yuv420p",
              "-movflags",
              "+faststart",
              absMp4,
            ],
            { signal: options.signal },
          );
        } finally {
          if (stagingDir) fs.rmSync(stagingDir, { recursive: true, force: true });
        }
        videoProbe = probeSequenceVideo(absMp4);
        if (videoProbe.nbFrames !== undefined && videoProbe.nbFrames !== count) {
          throw new Error(`Encoded video has ${videoProbe.nbFrames} frames. Expected ${count}.`);
        }
        encodedMp4Path = absMp4;
      }

      return {
        ok: res.ok,
        outDir,
        renderedFrames,
        skippedFrames,
        frameStart,
        frameEnd,
        minZ: typeof data?.minZ === "number" ? data.minZ : undefined,
        perfWarnings: Array.isArray(data?.perfWarnings)
          ? (data.perfWarnings as string[])
          : undefined,
        encodedMp4Path,
        videoProbe,
        stdout: res.stdout,
        stderr: res.stderr,
        error: res.error,
      };
    },
    (result) => [
      ...result.renderedFrames,
      ...result.skippedFrames,
      ...(result.encodedMp4Path ? [result.encodedMp4Path] : []),
    ],
  );
}

function probeSequenceVideo(videoPath: string) {
  const probe = runFfprobeSync([
    "-v",
    "error",
    "-select_streams",
    "v:0",
    "-show_entries",
    "stream=width,height,r_frame_rate,nb_frames,duration,codec_name,pix_fmt",
    "-show_entries",
    "format=duration",
    "-of",
    "json",
    videoPath,
  ]);
  if (probe.error) throw probe.error;
  if (probe.status !== 0) throw new Error(probe.stderr?.trim() || "ffprobe exited unsuccessfully.");
  const metadata = JSON.parse(probe.stdout) as {
    streams?: Record<string, unknown>[];
    format?: { duration?: unknown };
  };
  const stream = metadata.streams?.[0];
  if (!stream) throw new Error("ffprobe found no encoded video stream.");

  const parseNumber = (value: unknown): number | undefined => {
    if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return undefined;
    const number = Number(value);
    return Number.isFinite(number) ? number : undefined;
  };
  const [numerator, denominator = "1"] =
    typeof stream.r_frame_rate === "string" ? stream.r_frame_rate.split("/") : [];
  const fps = Number(numerator) / Number(denominator);
  return {
    width: parseNumber(stream.width),
    height: parseNumber(stream.height),
    fps: Number.isFinite(fps) && fps > 0 ? fps : undefined,
    nbFrames: parseNumber(stream.nb_frames),
    duration: parseNumber(stream.duration) ?? parseNumber(metadata.format?.duration),
    codecName: typeof stream.codec_name === "string" ? stream.codec_name : undefined,
    pixFmt: typeof stream.pix_fmt === "string" ? stream.pix_fmt : undefined,
  };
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
  runId?: string;
  dryRun?: boolean;
  signal?: AbortSignal;
  onSpawn?: (pid: number | undefined) => void;
  onActivity?: () => void;
}

function loadLatestModelingQc(projectDir?: string): Partial<ModelingQcReport> | undefined {
  if (!projectDir) return undefined;
  try {
    return readModelingProjectJson<Partial<ModelingQcReport>>(projectDir, MODELING_QC_LATEST_REL);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return undefined;
  }
}

function modelingReviewPolicyContext(
  compiled: ReturnType<typeof loadCompiledModelingSpec>,
  openFindings: PlatformOpenFinding[],
  referenceImagePaths: string[] | undefined,
  qc: Partial<ModelingQcReport> | undefined,
  overrides?: { qcPassed?: boolean; hudCleanGalleryPassed?: boolean },
): Parameters<typeof evaluateModelingApprovalPolicy>[1] {
  const hudCheck = qc?.checks?.find((check) => check.id === "html_clean_gallery_hud");
  const auditedHudPass = hudCheck?.details?.cleanGalleryPassed;
  const hudCleanGalleryPassed =
    hudCheck?.verdict === "failed"
      ? false
      : typeof auditedHudPass === "boolean"
        ? auditedHudPass
        : hudCheck?.verdict === "passed"
          ? true
          : undefined;
  const verifiedReferenceImagePaths = (referenceImagePaths ?? [])
    .map((file) => path.resolve(file))
    .filter((file) => isNonemptyFile(file));
  return {
    purposeMode: compiled?.spec?.purposeMode,
    targetDelivery: compiled?.spec?.targetDelivery,
    hudMode: compiled?.spec?.htmlShowcaseSpec?.hudMode,
    hasVerifiedReferenceImages: verifiedReferenceImagePaths.length > 0,
    ...(verifiedReferenceImagePaths.length > 0 ? { verifiedReferenceImagePaths } : {}),
    openFindings,
    hudCleanGalleryPassed: hudCleanGalleryPassed ?? overrides?.hudCleanGalleryPassed,
    qcPassed:
      qc?.state === "failed"
        ? false
        : (overrides?.qcPassed ?? (qc?.state ? qc.state === "passed" : undefined)),
  };
}

function modelingReviewMachineChecksSummary(
  qc: Partial<ModelingQcReport> | undefined,
  renderLogs: string | undefined,
): string | undefined {
  const frames = qc?.checks?.find((check) => check.id === "rendered_frames_qc")?.details?.frames;
  const advisories = Array.isArray(frames)
    ? (frames as ModelingFrameMetrics[]).flatMap((frame) => {
        const hints = frame?.visualSignals?.advisoryHints;
        if (!Array.isArray(hints)) return [];
        return hints
          .filter((hint) => typeof hint === "string")
          .map((hint) =>
            [typeof frame.path === "string" ? path.basename(frame.path) : undefined, hint]
              .filter(Boolean)
              .join(": "),
          );
      })
    : [];
  const advisorySummary =
    advisories.length > 0
      ? ["Preview advisories (non-blocking)", ...new Set(advisories)].join("\n").slice(0, 2400)
      : "";
  return (
    [renderLogs?.slice(0, Math.max(0, 2399 - advisorySummary.length)), advisorySummary]
      .filter(Boolean)
      .join("\n")
      .replace(/[\uD800-\uDBFF]$/u, "") || undefined
  );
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
  try {
    const qc = loadLatestModelingQc(options.projectDir);
    if (options.qcPassed === true && qc?.state && qc.state !== "passed") {
      throw new Error("Cannot override failed persisted modeling QC with caller qcPassed=true.");
    }
    const compiled = loadCompiledModelingSpec(options.compiledSpecPath ?? options.projectDir);
    const extractedChecks = extractVisualReviewerChecksDetailed(
      compiled,
      options.styleFidelityChecks,
    );
    const history = options.projectDir ? loadModelingReviewHistory(options.projectDir) : [];
    const effectiveRound = options.round ?? history.length + 1;
    const openFindings = extractOpenFindingsFromReviewHistory(history, options.previousIssues);
    const previousIssues = new Set([
      ...(options.previousIssues ?? []),
      ...openFindings
        .filter((finding) => finding.severity === "blocking")
        .map((finding) => finding.message),
    ]);
    const evidenceInput = {
      domain: "modeling",
      projectId: options.projectId,
      evidenceImages: options.framePaths.map((p) => ({
        path: p,
        kind: options.frameKinds?.[p] ?? "turnaround",
      })),
      referenceImagePaths: options.referenceImagePaths,
      round: effectiveRound,
      previousIssues: [...previousIssues].slice(0, 24),
      machineChecksSummary: options.renderLogs,
      qcPassed: options.qcPassed,
      styleFidelityChecks: extractedChecks.checks,
      ...(options.evidenceOverrides ?? {}),
    };
    const inputChecks = evidenceInput.styleFidelityChecks;
    let normalizedChecks: NormalizedVisualReviewerChecksResult | undefined;
    if (inputChecks === extractedChecks.checks) {
      normalizedChecks = extractedChecks;
    } else if (
      Array.isArray(inputChecks) &&
      inputChecks.every((check) => typeof check === "string")
    ) {
      normalizedChecks = normalizeVisualReviewerChecksDetailed(inputChecks);
    }
    const evidence = PlatformVisualEvidenceBundleSchema.parse({
      ...evidenceInput,
      styleFidelityChecks: normalizedChecks?.checks ?? inputChecks,
      openFindings,
      machineChecksSummary: modelingReviewMachineChecksSummary(
        qc,
        typeof evidenceInput.machineChecksSummary === "string"
          ? evidenceInput.machineChecksSummary
          : options.renderLogs,
      ),
      previousIssues: Array.isArray(evidenceInput.previousIssues)
        ? evidenceInput.previousIssues.map((issue: unknown) =>
            typeof issue === "string"
              ? issue.slice(0, 1800).replace(/[\uD800-\uDBFF]$/u, "")
              : issue,
          )
        : evidenceInput.previousIssues,
    });
    const policyCtx = modelingReviewPolicyContext(
      compiled,
      openFindings,
      evidence.referenceImagePaths,
      qc,
      evidence,
    );
    evidence.qcPassed = policyCtx.qcPassed;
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
            ...policyCtx,
            styleFidelityChecks: evidence.styleFidelityChecks,
            ...(normalizedChecks &&
            (normalizedChecks.droppedCount > 0 || normalizedChecks.truncatedCount > 0)
              ? {
                  styleFidelityChecksMeta: {
                    count: normalizedChecks.checks.length,
                    droppedCount: normalizedChecks.droppedCount,
                    truncatedCount: normalizedChecks.truncatedCount,
                  },
                }
              : {}),
            previousIssues: evidence.previousIssues,
          },
          null,
          2,
        )}\n`,
      },
    };
    if (compiled) {
      reviewContextFiles["compiled-modeling-spec.json"] = {
        kind: "copy",
        sourcePath: compiled.path,
      };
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
      signal: options.signal,
      onSpawn: options.onSpawn,
      onActivity: options.onActivity,
    });
    if (result.mode !== "executed") return result;
    if (!result.report) {
      if (options.projectDir) {
        recordModelingRoleProvenance(
          options.projectDir,
          defaultBrainGatePort.evaluateRoleDispatchGate({
            role: "visual_reviewer",
            roleInstance: result.roleInstance ?? "modeling_lookdev_critic",
            action: "inspect_glb(visual_review)",
            roleEnabled: true,
            readyExecutorIds: result.selectedExecutorId ? [result.selectedExecutorId] : [],
            usedPlatformRole: true,
            outcome: "failed",
            executorId: result.selectedExecutorId,
            model: result.effectiveModel,
            runId: options.runId ?? path.basename(result.isolatedWorkDir),
          }).provenance,
        );
      }
      return result;
    }
    if (options.projectDir) {
      const reviews = loadModelingReviewHistory(options.projectDir);
      const latestFindings = extractOpenFindingsFromReviewHistory(reviews, options.previousIssues);
      const report = evaluateModelingApprovalPolicy(result.report, {
        ...policyCtx,
        openFindings: latestFindings,
      });
      const { reviewId, round, verdict, summary, createdAt } = report;
      const entry = {
        reviewId,
        round,
        verdict,
        summary,
        createdAt,
        report,
        openFindings: latestFindings,
      };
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
        outcome: "succeeded",
        executorId: result.selectedExecutorId,
        model: result.effectiveModel,
        runId: path.basename(result.isolatedWorkDir),
      }).provenance;
      recordModelingRoleProvenance(options.projectDir, roleProvenance);
      return { ...result, report, roleProvenance };
    }
    return { ...result, report: evaluateModelingApprovalPolicy(result.report, policyCtx) };
  } catch (error) {
    if (options.projectDir && options.dryRun !== true) {
      try {
        const message = error instanceof Error ? error.message : String(error);
        recordModelingRoleProvenance(
          options.projectDir,
          defaultBrainGatePort.evaluateRoleDispatchGate({
            role: "visual_reviewer",
            roleInstance: "modeling_lookdev_critic",
            action: "inspect_glb(visual_review)",
            roleEnabled: true,
            readyExecutorIds: options.executorId ? [options.executorId] : [],
            usedPlatformRole: true,
            outcome: /abort|cancel/i.test(message)
              ? "cancelled"
              : /timed out/i.test(message)
                ? "timed_out"
                : "failed",
            executorId: options.executorId,
            model: options.model,
            runId: options.runId ?? /vreview_[a-f0-9]+/.exec(message)?.[0],
          }).provenance,
        );
      } catch {
        // Preserve the review error if recording its provenance also fails.
      }
    }
    throw error;
  }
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
  compiledSpecPath?: string;
  referenceImagePaths?: string[];
  findingResolutions?: PlatformFindingResolution[];
  domainAssessment?: Record<string, unknown>;
  hudCleanGalleryPassed?: boolean;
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
  const history = loadModelingReviewHistory(root);
  const compiled = loadCompiledModelingSpec(options.compiledSpecPath ?? root);
  const qc = loadLatestModelingQc(root);
  const openFindings = extractOpenFindingsFromReviewHistory(history);
  const policyCtx = modelingReviewPolicyContext(
    compiled,
    openFindings,
    options.referenceImagePaths,
    qc,
    options,
  );
  const round = options.round ?? history.length + 1;
  const now = new Date().toISOString();
  const submitted = PlatformVisualReviewReportSchema.parse({
    reviewId: platformShortId("review"),
    domain: "modeling",
    projectId: options.projectId,
    round,
    reviewerExecutor: options.reviewerExecutor?.trim() || "external-brain-fallback",
    multimodalVerified: existingEvidence.length > 0,
    verdict: options.verdict,
    summary: options.fallbackReason
      ? `${options.summary.trim()} [fallback: ${options.fallbackReason.trim()}]`.slice(0, 800)
      : options.summary.trim().slice(0, 800),
    modelingScorecard: PlatformModelingScorecardSchema.parse(options.modelingScorecard),
    styleFidelityFindings: options.styleFidelityFindings ?? [],
    issues: options.issues ?? [],
    findingResolutions: options.findingResolutions,
    domainAssessment: options.domainAssessment,
    affectedTargetIds: options.affectedTargetIds ?? [],
    evidenceImagePaths: existingEvidence,
    createdAt: now,
  });
  const report = evaluateModelingApprovalPolicy(submitted, policyCtx);

  const entry = {
    reviewId: report.reviewId,
    round: report.round,
    verdict: report.verdict,
    summary: report.summary,
    createdAt: report.createdAt,
    report,
    openFindings,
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
