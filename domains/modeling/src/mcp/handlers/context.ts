import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { loadRootPluginRegistry } from "../../../../../platform/config/registryKernel.js";
import { isToolDisabled } from "../../../../../platform/config/runtimeContext.js";
import {
  CreationProjectSchema,
  PlanTaskRecordSchema,
} from "../../../../../platform/contracts/index.js";
import { platformShortId, sha256FileStream } from "../../../../../platform/core/hash.js";
import { resolveContainedPlatformPath } from "../../../../../platform/core/paths.js";
import {
  type ProjectRootRegistry,
  resolveDomainOutputRoot,
} from "../../../../../platform/core/projectRoots.js";
import type { PlatformStore } from "../../../../../platform/core/store.js";
import {
  buildResourceCardsFromConfig,
  type ResourceCardProbeSummary,
} from "../../../../../platform/resources/resourceCard.js";
import {
  buildRoleExecutionRoster,
  loadPlatformRoleSlotConfig,
} from "../../../../../platform/roles/index.js";
import type { PersistedWorkerJobManager } from "../../../../../platform/roles/shared/asyncJobs.js";
import type { ModelingDomainAdapter } from "../../modelingAdapter.js";
import {
  listModelingPresets,
  type ModelingPresetSource,
  matchesModelingPresetQuery,
} from "../../modelingPresets.js";

export interface ModelingServerOptions {
  repoRoot: string;
  dataRoot?: string;
  configPath?: string;
}

export interface ModelingToolOutcome {
  data: unknown;
  inlineImages?: Array<{ path: string; mimeType?: string }>;
}

export interface AsyncRoleResult extends ModelingToolOutcome {
  ok: boolean;
  error?: string;
  outputFilePath?: string;
  logPath?: string;
}

export type AsyncRoleHooks = {
  updatePid: (pid: number | undefined) => void;
  touchActivity: () => void;
};

export type ModelingToolHandler = (args: Record<string, unknown>) => Promise<ModelingToolOutcome>;

export type ModelingResourceCardContext = {
  config: ReturnType<typeof loadRootPluginRegistry>["config"];
  probesByKey: Map<string, ResourceCardProbeSummary>;
};

export type ModelingRolesSummary = {
  director: ReturnType<typeof summarizeRoleSlot>;
  visual_reviewer: ReturnType<typeof summarizeRoleSlot>;
  workers: {
    blender_scene_coder: ReturnType<typeof summarizeRoleSlot>;
    modeling_sculta_coder: ReturnType<typeof summarizeRoleSlot>;
    modeling_html_showcase_coder: ReturnType<typeof summarizeRoleSlot>;
  };
};

function summarizeRoleSlot(
  options: { repoRoot: string; configPath: string },
  role: Parameters<typeof loadPlatformRoleSlotConfig>[0]["role"],
  roleEnabled: boolean,
  rosterLastUsed?: ReturnType<typeof buildRoleExecutionRoster>["director"]["lastUsed"],
) {
  const slot = loadPlatformRoleSlotConfig({ ...options, role });
  return {
    enabled: roleEnabled && slot.enabled,
    primary: slot.primary,
    fallback: slot.fallback,
    multimodalSupported: slot.multimodalSupported,
    effectiveModel: slot.effectiveModel,
    effectiveEffort: slot.effectiveEffort,
    lastUsed: slot.lastUsed ?? rosterLastUsed,
    selectionSource: slot.selectionSource,
  };
}

export interface ModelingHandlerContext {
  repoRoot: string;
  dataRoot: string;
  defaultFallbackConfigPath: string;
  explicitCustomConfigPath: string | undefined;
  configPath: string;
  rootConfigPath: string;
  workerConfigPath: string;
  skillsRoots: string[];
  store: PlatformStore;
  asyncJobManager: PersistedWorkerJobManager;
  projectRoots: ProjectRootRegistry;
  adapter: ModelingDomainAdapter;
  loadModelingRegistry: () => unknown;
  loadModelingResourceCardContext: (
    probe?: ReturnType<ModelingDomainAdapter["probe"]>,
  ) => ModelingResourceCardContext | undefined;
  loadModelingResourceCards: (
    probe?: ReturnType<ModelingDomainAdapter["probe"]>,
  ) => ReturnType<typeof buildResourceCardsFromConfig>;
  resolveModelingConfigSource: (
    sourceMode?: string,
    hasLocalOverride?: boolean,
  ) => "explicit_config" | "local_override" | "base";
  loadModelingRolesSummary: () => ModelingRolesSummary;
  runRoleAction: (
    args: Record<string, unknown>,
    role: string,
    run: (signal?: AbortSignal, jobId?: string, hooks?: AsyncRoleHooks) => Promise<AsyncRoleResult>,
    defaultExecutorId?: string,
  ) => Promise<ModelingToolOutcome>;
  resolveEffectiveProjectId: (args: Record<string, unknown>, projectDir?: string) => string;
  resolveProjectDir: (
    toolName: string,
    args: Record<string, unknown>,
  ) => { projectDir: string; projectId: string };
  resolveOptionalProjectDir: (args: Record<string, unknown>) => string | undefined;
  resolveModelingOutputDir: (
    toolName: string,
    args: Record<string, unknown>,
    subDir: "outputs" | "renders" | "handoffs" | "prompts",
  ) => string;
}

export function firstNonEmptyString(...values: unknown[]): string | undefined {
  for (const value of values) {
    const trimmed = typeof value === "string" ? value.trim() : undefined;
    if (trimmed) return trimmed;
  }
  return undefined;
}

export function deriveOutcome(ok: boolean, error?: string): "succeeded" | "failed" | "timed_out" {
  if (ok) return "succeeded";
  return error && /timed out/i.test(error) ? "timed_out" : "failed";
}

export function readOptionBag(args: Record<string, unknown>, key: string): Record<string, unknown> {
  const value = args[key];
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function stringOption(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function numberOption(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function booleanOption(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

export function glbImageFormatOption(value: unknown): "AUTO" | "JPEG" | "WEBP" | undefined {
  return value === "AUTO" || value === "JPEG" || value === "WEBP" ? value : undefined;
}

export function batchError(
  results: ReadonlyArray<{ ok: boolean; error?: string }>,
): string | undefined {
  const failed = results.filter((result) => !result.ok);
  if (!failed.length) return undefined;
  return failed.map((result) => result.error ?? "Worker task failed.").join(" | ");
}

export const MODELING_SOURCES: ModelingPresetSource[] = [
  "models",
  "materials",
  "hdri",
  "blender-rigs",
];

export function listModelingCatalog(
  repoRoot: string,
  source?: ModelingPresetSource,
  query?: string,
): Array<{
  source: ModelingPresetSource;
  id: string;
  name?: string;
  packId?: string;
  relativePath: string;
  dimensionsMm?: [number, number] | [number, number, number];
  meshCount?: number;
  triangles?: number;
  screenMeshName?: string;
  screenAspectRatio?: number;
  screenCapture?: { width: number; height: number };
  scultaPath?: string;
  origin?: string;
  license?: string;
  summary?: string;
  whyGood?: string;
  useCases?: string[];
  tagsZh?: string[];
  domains?: string[];
}> {
  const sources = source ? [source] : MODELING_SOURCES;
  const out: ReturnType<typeof listModelingCatalog> = [];
  for (const src of sources) {
    for (const item of listModelingPresets(repoRoot, src)) {
      if (query && !matchesModelingPresetQuery(item, query)) continue;
      out.push({
        source: src,
        id: item.id,
        name: item.name,
        ...(item.packId ? { packId: item.packId } : {}),
        relativePath: item.relativePath,
        ...(item.dimensionsMm ? { dimensionsMm: item.dimensionsMm } : {}),
        ...(item.meshCount !== undefined ? { meshCount: item.meshCount } : {}),
        ...(item.triangles !== undefined ? { triangles: item.triangles } : {}),
        ...(item.screenMeshName ? { screenMeshName: item.screenMeshName } : {}),
        ...(item.screenAspectRatio !== undefined
          ? { screenAspectRatio: item.screenAspectRatio }
          : {}),
        ...(item.screenCapture ? { screenCapture: item.screenCapture } : {}),
        ...(item.scultaPath ? { scultaPath: item.scultaPath } : {}),
        ...(item.origin ? { origin: item.origin } : {}),
        ...(item.license ? { license: item.license } : {}),
        ...(item.summary ? { summary: item.summary } : {}),
        ...(item.whyGood ? { whyGood: item.whyGood } : {}),
        ...(item.useCases ? { useCases: item.useCases } : {}),
        ...(item.tagsZh ? { tagsZh: item.tagsZh } : {}),
        ...(item.domains ? { domains: item.domains } : {}),
      });
    }
  }
  return out;
}

export function makeTempTaskContext(
  repoRoot: string,
  adapter: ModelingDomainAdapter,
  capability: string,
  parameters: Record<string, unknown>,
  outputKind: string,
  inputFiles: Record<string, string> = {},
) {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "af-modeling-"));
  const inputsDir = path.join(workDir, "inputs");
  const stagingDir = path.join(workDir, "staging");
  fs.mkdirSync(inputsDir, { recursive: true });
  fs.mkdirSync(stagingDir, { recursive: true });
  const inputArtifacts: Record<
    string,
    {
      artifactId: string;
      kind: string;
      filename: string;
      sha256: string;
      stagedInputPath: string;
      metadata: Record<string, unknown>;
    }
  > = {};
  for (const [alias, src] of Object.entries(inputFiles)) {
    const absSrc = path.resolve(src);
    const filename = path.basename(absSrc);
    const staged = path.join(inputsDir, filename);
    fs.copyFileSync(absSrc, staged);
    const { sha256 } = sha256FileStream(staged);
    inputArtifacts[alias] = {
      artifactId: platformShortId("art"),
      kind: filename.toLowerCase().endsWith(".glb") ? "model_3d" : "image",
      filename,
      sha256,
      stagedInputPath: staged,
      metadata: {},
    };
  }
  const now = new Date().toISOString();
  const project = CreationProjectSchema.parse({
    id: "modeling-direct",
    name: "Modeling Direct",
    goal: "Direct modeling tool invocation",
    workspaceKinds: ["modeling"],
    createdAt: now,
    updatedAt: now,
  });
  const task = PlanTaskRecordSchema.parse({
    id: platformShortId("task"),
    planId: "plan-direct",
    projectId: project.id,
    planRevision: 1,
    title: capability,
    objective: capability,
    workspaceKind: "modeling",
    capability,
    parameters,
    outputSpec: { kind: outputKind },
    status: "running",
    attemptCount: 1,
    createdAt: now,
    updatedAt: now,
  });
  return {
    workDir,
    stagingDir,
    context: {
      repoRoot,
      dataRoot: workDir,
      project,
      task,
      attempt: {
        attemptId: platformShortId("att"),
        projectId: project.id,
        planId: "plan-direct",
        planRevision: 1,
        taskId: task.id,
        attemptNumber: 1,
        ownerId: "modeling-mcp",
        executorId: adapter.id,
        status: "running" as const,
        summary: "",
        inputHashes: {},
        outputArtifactIds: [],
        checkIds: [],
        stagingDir,
        selectionReasons: [],
        startedAt: now,
      },
      workDir,
      inputsDir,
      stagingDir,
      inputArtifacts,
      signal: new AbortController().signal,
    },
  };
}

export function createModelingHandlerContext(deps: {
  repoRoot: string;
  dataRoot: string;
  defaultFallbackConfigPath: string;
  explicitCustomConfigPath: string | undefined;
  configPath: string;
  rootConfigPath: string;
  workerConfigPath: string;
  skillsRoots: string[];
  store: PlatformStore;
  asyncJobManager: PersistedWorkerJobManager;
  projectRoots: ProjectRootRegistry;
  adapter: ModelingDomainAdapter;
  loadModelingRegistry: () => unknown;
}): ModelingHandlerContext {
  const {
    repoRoot,
    dataRoot,
    defaultFallbackConfigPath,
    explicitCustomConfigPath,
    configPath,
    rootConfigPath,
    workerConfigPath,
    skillsRoots,
    store,
    asyncJobManager,
    projectRoots,
    adapter,
    loadModelingRegistry,
  } = deps;

  function loadModelingResourceCardContext(
    probe?: ReturnType<typeof adapter.probe>,
  ): ModelingResourceCardContext | undefined {
    if (!fs.existsSync(rootConfigPath)) return undefined;
    const { config } = loadRootPluginRegistry(repoRoot, {
      hydrateContext: !probe && !explicitCustomConfigPath,
    });
    if (!probe && explicitCustomConfigPath) loadModelingRegistry();
    const probesByKey = new Map<string, ResourceCardProbeSummary>(
      (probe ?? adapter.probe()).tools.map((tool) => [
        tool.toolId,
        {
          available: tool.available,
          status: tool.available ? "ready" : isToolDisabled(tool.toolId) ? "disabled" : "blocked",
          resolvedPath: tool.resolvedPath?.slice(0, 500),
          detail: tool.detail.slice(0, 400),
        },
      ]),
    );
    return { config, probesByKey };
  }

  function loadModelingResourceCards(probe?: ReturnType<typeof adapter.probe>) {
    const context = loadModelingResourceCardContext(probe);
    if (!context) return [];
    return buildResourceCardsFromConfig(context.config, {
      domain: "modeling",
      includeExecutors: false,
      probesByKey: context.probesByKey,
    });
  }

  function resolveEffectiveProjectId(args: Record<string, unknown>, projectDir?: string): string {
    const explicitId = firstNonEmptyString(args.projectId);
    if (explicitId) return explicitId;
    if (projectDir !== undefined) {
      try {
        const statePath = resolveContainedPlatformPath(projectDir, "modeling/state.json");
        const state = JSON.parse(fs.readFileSync(statePath, "utf8").replace(/^\uFEFF/, ""));
        const stateId = firstNonEmptyString(state?.projectId);
        if (stateId) return stateId;
      } catch {
        // Infer the project ID from the directory if state is unavailable.
      }
      const basename = path.basename(path.resolve(projectDir));
      if (basename && basename !== "." && basename !== "..") return basename;
    }
    return "modeling-default";
  }

  const resolveProjectDir = (
    toolName: string,
    args: Record<string, unknown>,
  ): { projectDir: string; projectId: string } => {
    const resolved = resolveDomainOutputRoot({
      dataRoot,
      repoRoot,
      toolName,
      projectDir: typeof args.projectDir === "string" ? args.projectDir : undefined,
      registeredProjectDir: projectRoots.get(resolveEffectiveProjectId(args)),
    });
    const projectDir = resolved.projectDir ?? resolved.rootDir;
    const projectId = resolveEffectiveProjectId(args, resolved.projectDir);
    if (resolved.projectDir && projectId) {
      projectRoots.set(projectId, resolved.projectDir);
    }
    return { projectDir, projectId };
  };

  const resolveOptionalProjectDir = (args: Record<string, unknown>): string | undefined => {
    const projectId =
      typeof args.projectId === "string" && args.projectId.trim() ? args.projectId.trim() : "";
    if (typeof args.projectDir === "string" && args.projectDir.trim()) {
      return resolveProjectDir("modeling", args).projectDir;
    }
    return projectId ? projectRoots.get(projectId) : undefined;
  };

  const resolveModelingOutputDir = (
    toolName: string,
    args: Record<string, unknown>,
    subDir: "outputs" | "renders" | "handoffs" | "prompts",
  ): string => {
    const projectId =
      typeof args.projectId === "string" && args.projectId.trim() ? args.projectId.trim() : "";
    const resolved = resolveDomainOutputRoot({
      dataRoot,
      repoRoot,
      toolName,
      projectDir: typeof args.projectDir === "string" ? args.projectDir : undefined,
      outputDir: typeof args.outputDir === "string" ? args.outputDir : undefined,
      registeredProjectDir: projectId ? projectRoots.get(projectId) : undefined,
      subDir,
    });
    if (projectId && resolved.projectDir) {
      projectRoots.set(projectId, resolved.projectDir);
    }
    fs.mkdirSync(resolved.rootDir, { recursive: true });
    return resolved.rootDir;
  };

  function launchAsyncRoleJob({
    projectId,
    role,
    executorId,
    batchId,
    run,
  }: {
    projectId: string;
    role: string;
    executorId: string;
    batchId?: string;
    run: (signal: AbortSignal, jobId: string, hooks: AsyncRoleHooks) => Promise<AsyncRoleResult>;
  }): ModelingToolOutcome {
    const job = asyncJobManager.createJob({
      projectId,
      domain: "modeling",
      role,
      executorId,
      ...(batchId ? { batchId } : {}),
    });
    const started = asyncJobManager.startJob(job, async (signal, updatePid, touchActivity) => {
      // Defer tool setup as well as dispatch so the acknowledgement can be sent first.
      await yieldToEventLoop(undefined, { signal });
      try {
        const { ok, data, error, outputFilePath, logPath } = await run(signal, job.jobId, {
          updatePid,
          touchActivity,
        });
        return {
          status: deriveOutcome(ok, error),
          outputMeta: { result: data },
          error,
          outputFilePath,
          logPath,
        };
      } catch (cause) {
        const error = cause instanceof Error ? cause.message : String(cause);
        return { status: deriveOutcome(false, error), error };
      }
    });
    return {
      data: {
        async: true,
        jobId: started.jobId,
        status: started.status,
        role,
        projectId,
        pollAction: "modeling_project(action='role_job_status')",
        waitAction: "modeling_project(action='role_job_wait')",
      },
    };
  }

  async function runRoleAction(
    args: Record<string, unknown>,
    role: string,
    run: (signal?: AbortSignal, jobId?: string, hooks?: AsyncRoleHooks) => Promise<AsyncRoleResult>,
    defaultExecutorId = "auto",
  ): Promise<ModelingToolOutcome> {
    if (args.async === true && args.dryRun !== true) {
      const optProjectDir = resolveOptionalProjectDir(args);
      return launchAsyncRoleJob({
        projectId: resolveEffectiveProjectId(args, optProjectDir),
        role,
        executorId: stringOption(args.executorId)?.trim() || defaultExecutorId,
        batchId: stringOption(args.batchId),
        run,
      });
    }
    const { data, inlineImages } = await run();
    return inlineImages === undefined ? { data } : { data, inlineImages };
  }

  function resolveModelingConfigSource(
    _sourceMode?: string,
    hasLocalOverride?: boolean,
  ): "explicit_config" | "local_override" | "base" {
    if (explicitCustomConfigPath) return "explicit_config";
    if (hasLocalOverride) return "local_override";
    return "base";
  }

  function loadModelingRolesSummary(): ModelingRolesSummary {
    const slotOptions = { repoRoot, configPath: workerConfigPath };
    const roster = buildRoleExecutionRoster(slotOptions);
    return {
      director: summarizeRoleSlot(
        slotOptions,
        "director",
        roster.director.enabled,
        roster.director.lastUsed,
      ),
      visual_reviewer: summarizeRoleSlot(
        slotOptions,
        "visual_reviewer",
        roster.visualReviewer.enabled,
        roster.visualReviewer.lastUsed,
      ),
      workers: {
        blender_scene_coder: summarizeRoleSlot(
          slotOptions,
          "blender_scene_coder",
          roster.workers.enabled,
        ),
        modeling_sculta_coder: summarizeRoleSlot(
          slotOptions,
          "modeling_sculta_coder",
          roster.workers.enabled,
        ),
        modeling_html_showcase_coder: summarizeRoleSlot(
          slotOptions,
          "modeling_html_showcase_coder",
          roster.workers.enabled,
        ),
      },
    };
  }

  return {
    repoRoot,
    dataRoot,
    defaultFallbackConfigPath,
    explicitCustomConfigPath,
    configPath,
    rootConfigPath,
    workerConfigPath,
    skillsRoots,
    store,
    asyncJobManager,
    projectRoots,
    adapter,
    loadModelingRegistry,
    loadModelingResourceCardContext,
    loadModelingResourceCards,
    resolveModelingConfigSource,
    loadModelingRolesSummary,
    runRoleAction,
    resolveEffectiveProjectId,
    resolveProjectDir,
    resolveOptionalProjectDir,
    resolveModelingOutputDir,
  };
}
