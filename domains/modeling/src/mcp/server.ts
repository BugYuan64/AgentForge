import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { resolvePlatformDataRoot } from "../../../../platform/config/dataRoot.js";
import {
  DomainPluginRegistryFileSchema,
  saveDomainPluginConfig,
} from "../../../../platform/config/registryCore.js";
import {
  loadDomainSliceRegistry,
  loadExplicitDomainConfig,
  loadRootPluginRegistry,
  resolveRootPluginConfigPath,
  saveDomainSliceRegistry,
} from "../../../../platform/config/registryKernel.js";
import {
  isSkillDisabled,
  isToolDisabled,
  ResourceDisabledError,
} from "../../../../platform/config/runtimeContext.js";
import {
  CreationProjectSchema,
  CreativeProposalBundleSchema,
  DirectorModeSchema,
  MetaPromptBriefSchema,
  ModelingHandoffMetadataSchema,
  ModelingHtmlHudModeSchema,
  ModelingPromptSpecSchema,
  ModelingPurposeModeSchema,
  PlanTaskRecordSchema,
  PlatformFindingResolutionSchema,
  PlatformSlotRoleSchema,
  ProjectBibleSchema,
  type RoleContextFileValue,
  WorkerAllocationSlotSchema,
} from "../../../../platform/contracts/index.js";
import { exportHandoffBundle, importHandoffBundle } from "../../../../platform/core/handoff.js";
import {
  platformShortId,
  sha256CanonicalJson,
  sha256FileStream,
} from "../../../../platform/core/hash.js";
import {
  atomicWritePlatformFile,
  resolveContainedPlatformPath,
} from "../../../../platform/core/paths.js";
import {
  ProjectRootRegistry,
  resolveDomainOutputRoot,
} from "../../../../platform/core/projectRoots.js";
import { PlatformStore } from "../../../../platform/core/store.js";
import {
  bindDomainToolsToMcpServer,
  type DomainToolSpec,
  describeZodToolSchema,
} from "../../../../platform/mcp/domainCliRunner.js";
import { compilePromptSpec } from "../../../../platform/prompt/compiler.js";
import {
  buildMetaPromptExpansionContract,
  evaluateMetaPromptEnrichment,
} from "../../../../platform/prompt/methodology.js";
import {
  buildResourceCardsFromConfig,
  describeResourceFromConfig,
  type ResourceCardProbeSummary,
} from "../../../../platform/resources/resourceCard.js";
import {
  buildRoleExecutionRoster,
  createFailedRunVerifier,
  defaultBrainGatePort,
  defaultDirectorRolePort,
  listRoleModelCatalog,
  loadPlatformRoleSlotConfig,
  switchRoleModel,
} from "../../../../platform/roles/index.js";
import { PersistedWorkerJobManager } from "../../../../platform/roles/shared/asyncJobs.js";
import {
  discoverDomainSkills,
  groupSkillsByTier,
  readDomainSkill,
} from "../../../../platform/skills/loader.js";
import { matchDomainStyleSkills } from "../../../../platform/skills/resolver.js";
import "../../../../resources/src/index.js";
import "../resourceSubscription.js";
import "../roleProfiles.js";
import {
  dispatchBlenderSceneWorker,
  dispatchBlenderSceneWorkers,
  smokeVerifyBlenderScene,
} from "../blenderWorker.js";
import { scultaToolDriver } from "../drivers/scultaDriver.js";
import {
  dispatchHtmlShowcaseWorkerBatch,
  HtmlShowcaseWorkerTaskInputSchema,
} from "../htmlShowcaseWorker.js";
import { allocateRevisionedOutputPath, runModelingBatch } from "../modeling-code/batch.js";
import { ModelingDomainAdapter } from "../modelingAdapter.js";
import {
  findModelingPreset,
  listModelingPresets,
  type ModelingPresetSource,
  matchesModelingPresetQuery,
  resolveModelingPresetFile,
} from "../modelingPresets.js";
import { embedMaterialBuffer } from "../modelMaterial.js";
import { dispatchScultaWorkerBatch, ScultaWorkerTaskInputSchema } from "../scultaWorker.js";
import { cleanupModelingProjectBuild, clearModelingCache } from "../shared/cleanup.js";
import { inspectGlbFile, validateSvgBlueprint } from "../shared/glbInspect.js";
import { buildHtmlShowcase, verifyHtmlShowcaseWebgl } from "../shared/htmlShowcase.js";
import {
  computeModelingCacheKey,
  ModelingDraftVerdictSchema,
  ModelingJobLedger,
  ModelingJobStageSchema,
  ModelingJobStatusSchema,
  ModelingJobTrackSchema,
} from "../shared/jobLedger.js";
import { writeDerivedModelingAsset } from "../shared/meshEdit.js";
import {
  ensureModelingIdeationRulesRegistered,
  evaluateModelingAdvisories,
} from "../shared/modelingAdvisories.js";
import {
  bootstrapModelingDomain,
  buildDirectorCatalogContextFile,
  convertModelViaDriver,
  dispatchModelingVisualReview,
  initModelingProject,
  inspectBlenderModelInfoViaDriver,
  invokeScultaViaDriver,
  loadModelingReviewHistory,
  loadModelingRoleProvenance,
  persistRefinedModelingSpec,
  recordModelingRoleProvenance,
  renderSceneViaDriver,
  renderSequenceViaDriver,
  renderTurntableViaDriver,
  resolveReadyModelingRoleExecutors,
  submitModelingReview,
  updateModelingProjectState,
  verifyBlenderScriptViaDriver,
} from "../shared/modelingService.js";
import {
  composeModelingPreviewStrip,
  verifyModelingPreviewReceipt,
} from "../shared/previewInspect.js";
import { adaptRefinedModelingSpecToPromptInput } from "../shared/promptBridge.js";
import { ModelingQcReportSchema, runModelingQc, showModelingQc } from "../shared/qc.js";
import { buildModelingReport, showModelingReport } from "../shared/report.js";

const MAX_ROLE_JOB_WAIT_MS = 120_000;

const MODELING_REVIEW_KNOWN_KEYS = new Set([
  "verdict",
  "summary",
  "modelingScorecard",
  "evidenceImagePaths",
  "framePaths",
  "issues",
  "styleFidelityFindings",
  "affectedTargetIds",
  "round",
  "reviewerExecutor",
  "fallbackReason",
  "bypassReason",
  "bypassRoleReason",
  "selfReviewReason",
  "failedRunId",
  "compiledSpecPath",
  "referenceImagePaths",
  "findingResolutions",
  "domainAssessment",
  "hudCleanGalleryPassed",
]);

function firstNonEmptyString(...values: unknown[]): string | undefined {
  for (const value of values) {
    const trimmed = typeof value === "string" ? value.trim() : undefined;
    if (trimmed) return trimmed;
  }
  return undefined;
}

export interface ModelingToolHelpEntry {
  description: string;
  actions?: string[];
  keyParameters: string[];
}

export interface ModelingServerOptions {
  repoRoot: string;
  dataRoot?: string;
  configPath?: string;
}

export interface ModelingToolOutcome {
  data: unknown;
  inlineImages?: Array<{ path: string; mimeType?: string }>;
}

interface AsyncRoleResult extends ModelingToolOutcome {
  ok: boolean;
  error?: string;
  outputFilePath?: string;
  logPath?: string;
}

type AsyncRoleHooks = {
  updatePid: (pid: number | undefined) => void;
  touchActivity: () => void;
};

function deriveOutcome(ok: boolean, error?: string): "succeeded" | "failed" | "timed_out" {
  if (ok) return "succeeded";
  return error && /timed out/i.test(error) ? "timed_out" : "failed";
}

function readOptionBag(args: Record<string, unknown>, key: string): Record<string, unknown> {
  const value = args[key];
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function stringOption(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function numberOption(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function booleanOption(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function glbImageFormatOption(value: unknown): "AUTO" | "JPEG" | "WEBP" | undefined {
  return value === "AUTO" || value === "JPEG" || value === "WEBP" ? value : undefined;
}

function batchError(results: ReadonlyArray<{ ok: boolean; error?: string }>): string | undefined {
  const failed = results.filter((result) => !result.ok);
  if (!failed.length) return undefined;
  return failed.map((result) => result.error ?? "Worker task failed.").join(" | ");
}

const MODELING_SOURCES: ModelingPresetSource[] = ["models", "materials", "hdri", "blender-rigs"];

function listModelingCatalog(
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

function makeTempTaskContext(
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

const scultaBatchOptions = z.object({
  tasks: z.array(ScultaWorkerTaskInputSchema).min(1),
  allocationSet: z.array(WorkerAllocationSlotSchema).min(1).max(16).optional(),
  maxConcurrency: z.number().int().positive().optional(),
  styleSkills: z.array(z.string().min(1)).optional(),
  dryRun: z.boolean().optional(),
  stageOnDryRun: z.boolean().optional(),
  projectDir: z.string().optional(),
  outputDir: z.string().optional(),
});

export function createModelingHandlers(options: ModelingServerOptions) {
  const repoRoot = path.resolve(options.repoRoot);
  const dataRoot = resolvePlatformDataRoot({
    repoRoot,
    domain: "modeling",
    cliDataRoot: options.dataRoot,
  });
  const defaultFallbackConfigPath = path.resolve(
    repoRoot,
    "domains/modeling/modeling.plugins.json",
  );
  const explicitCustomConfigPath =
    options.configPath && path.resolve(options.configPath) !== defaultFallbackConfigPath
      ? path.resolve(options.configPath)
      : undefined;
  const configPath = explicitCustomConfigPath ?? defaultFallbackConfigPath;
  const rootConfigPath = resolveRootPluginConfigPath(repoRoot);
  const workerConfigPath = (() => {
    if (explicitCustomConfigPath) return explicitCustomConfigPath;
    return fs.existsSync(rootConfigPath) ? rootConfigPath : defaultFallbackConfigPath;
  })();
  const loadModelingRegistry = () => {
    if (explicitCustomConfigPath) {
      return loadExplicitDomainConfig({
        repoRoot,
        domain: "modeling",
        configPath: explicitCustomConfigPath,
        fallbackDomainConfigPath: defaultFallbackConfigPath,
      });
    }
    return loadDomainSliceRegistry({
      repoRoot,
      domain: "modeling",
      fallbackDomainConfigPath: defaultFallbackConfigPath,
    });
  };
  // Plan A: hydrate PlatformConfigContext and register modeling drivers/ideation rules on boot.
  try {
    loadModelingRegistry();
  } catch {
    // Allow isolated temp-dir tests without any registry file to still start cleanly.
  }
  bootstrapModelingDomain();
  const skillsRoots = [
    path.join(repoRoot, "host/skills"),
    path.join(repoRoot, "domains/modeling/skills/domain"),
    path.join(repoRoot, "domains/modeling/skills/styles"),
  ];
  fs.mkdirSync(dataRoot, { recursive: true });
  const store = new PlatformStore(dataRoot);
  const asyncJobManager = new PersistedWorkerJobManager(dataRoot);
  const projectRoots = new ProjectRootRegistry(dataRoot);
  const adapter = new ModelingDomainAdapter({ repoRoot, dataRoot });

  function loadModelingResourceCardContext(probe?: ReturnType<typeof adapter.probe>) {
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

  function resolveModelingConfigSource(
    _sourceMode?: string,
    hasLocalOverride?: boolean,
  ): "explicit_config" | "local_override" | "base" {
    if (explicitCustomConfigPath) return "explicit_config";
    if (hasLocalOverride) return "local_override";
    return "base";
  }

  function loadModelingRolesSummary() {
    const options = { repoRoot, configPath: workerConfigPath };
    const roster = buildRoleExecutionRoster(options);
    const summarize = (
      role: Parameters<typeof loadPlatformRoleSlotConfig>[0]["role"],
      roleEnabled = roster.workers.enabled,
      rosterLastUsed?: typeof roster.director.lastUsed,
    ) => {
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
    };
    return {
      director: summarize("director", roster.director.enabled, roster.director.lastUsed),
      visual_reviewer: summarize(
        "visual_reviewer",
        roster.visualReviewer.enabled,
        roster.visualReviewer.lastUsed,
      ),
      workers: {
        blender_scene_coder: summarize("blender_scene_coder"),
        modeling_sculta_coder: summarize("modeling_sculta_coder"),
        modeling_html_showcase_coder: summarize("modeling_html_showcase_coder"),
      },
    };
  }

  const handlers: Record<string, (args: Record<string, unknown>) => Promise<ModelingToolOutcome>> =
    {
      modeling_env: async (args) => {
        const action = String(args.action ?? "info");
        if (action === "info") {
          let activeConfigPath = configPath;
          let sourceMode: string | undefined;
          let localOverridePath: string | undefined;
          let hasLocalOverride: boolean | undefined;
          try {
            const loaded = loadModelingRegistry() as {
              configPath: string;
              sourceMode?: string;
              localOverridePath?: string;
              hasLocalOverride?: boolean;
            };
            activeConfigPath = loaded.configPath;
            sourceMode = loaded.sourceMode ?? "explicit_config";
            localOverridePath = loaded.localOverridePath;
            hasLocalOverride = loaded.hasLocalOverride;
          } catch {
            // Preserve fallback configPath in isolated temp environments without any registry file.
          }
          let rolesSummary: ReturnType<typeof loadModelingRolesSummary> | undefined;
          try {
            rolesSummary = loadModelingRolesSummary();
          } catch {
            // Role metadata is optional when the registry is unavailable.
          }
          const probe = adapter.probe();
          return {
            data: {
              domain: "modeling",
              server: "agentforge-modeling",
              repoRoot,
              dataRoot,
              configPath: activeConfigPath,
              fallbackConfigPath: defaultFallbackConfigPath,
              configSource: resolveModelingConfigSource(sourceMode, hasLocalOverride),
              ...(sourceMode ? { sourceMode } : {}),
              ...(localOverridePath ? { localOverridePath } : {}),
              ...(hasLocalOverride !== undefined ? { hasLocalOverride } : {}),
              ...(rolesSummary ? { rolesSummary } : {}),
              probe,
              resourceCards: loadModelingResourceCards(probe),
            },
          };
        }
        if (action === "describe_resource") {
          const resourceId = typeof args.resourceId === "string" ? args.resourceId.trim() : "";
          if (!resourceId) throw new Error("'resourceId' is required for describe_resource");
          const context = loadModelingResourceCardContext();
          const card =
            context && describeResourceFromConfig(context.config, resourceId, context.probesByKey);
          if (!card) throw new Error(`Unknown resource '${resourceId}'`);
          return { data: card };
        }
        if (action === "registry") {
          return { data: loadModelingRegistry() };
        }
        if (action === "preflight") {
          const registry = loadModelingRegistry();
          return {
            data: {
              probe: adapter.probe(),
              registry,
            },
          };
        }
        if (action === "list_models") {
          let sourceMode: string | undefined;
          let localOverridePath: string | undefined;
          let hasLocalOverride: boolean | undefined;
          try {
            ({ sourceMode, localOverridePath, hasLocalOverride } = loadModelingRegistry() as {
              sourceMode?: string;
              localOverridePath?: string;
              hasLocalOverride?: boolean;
            });
          } catch {
            // Catalog lookup can proceed without override metadata.
          }
          const catalog = await listRoleModelCatalog({
            repoRoot,
            configPath: explicitCustomConfigPath,
            probeContext: {
              probeMode: args.probeMode === "live" ? "live" : "fast",
              probeAgyCatalog: args.probeMode === "live",
            },
          });
          return {
            data: {
              ...catalog,
              configSource: resolveModelingConfigSource(sourceMode, hasLocalOverride),
              ...(hasLocalOverride !== undefined ? { hasLocalOverride } : {}),
              ...(localOverridePath ? { localOverridePath } : {}),
            },
          };
        }
        if (action === "switch_model") {
          const allocationSet = Array.isArray(args.allocationSet)
            ? z.array(WorkerAllocationSlotSchema).parse(args.allocationSet)
            : undefined;
          const effectiveScope =
            args.scope === "executor" ||
            args.scope === "role_candidate" ||
            args.scope === "role_last_used" ||
            args.scope === "worker_allocation_set"
              ? args.scope
              : allocationSet
                ? "worker_allocation_set"
                : args.role
                  ? "role_candidate"
                  : "executor";
          return {
            data: await switchRoleModel({
              repoRoot,
              configPath: explicitCustomConfigPath,
              target:
                args.target === "base" || args.target === "local" || args.target === "auto"
                  ? args.target
                  : undefined,
              request: {
                scope: effectiveScope,
                role: typeof args.role === "string" ? (args.role as any) : undefined,
                candidateId: typeof args.candidateId === "string" ? args.candidateId : undefined,
                executorId: typeof args.executorId === "string" ? args.executorId : undefined,
                ...(effectiveScope === "worker_allocation_set"
                  ? { allocationSet }
                  : { model: String(args.model ?? "") }),
                effort: typeof args.effort === "string" ? (args.effort as any) : undefined,
                setAsLastUsed:
                  typeof args.setAsLastUsed === "boolean" ? args.setAsLastUsed : undefined,
                note: typeof args.note === "string" ? args.note : undefined,
              },
              probeContext: { probeMode: "live", probeAgyCatalog: true, forceRefresh: true },
            }),
          };
        }
        if (action === "configure") {
          const nextConfig = DomainPluginRegistryFileSchema.parse(args.config);
          const saved = explicitCustomConfigPath
            ? saveDomainPluginConfig({
                configPath: explicitCustomConfigPath,
                nextConfig,
                target: args.target === "base" ? "base" : "local",
                approveEnable:
                  args.approveEnable === true || args.userApprovedEnableToggle === true,
                reason:
                  typeof args.reason === "string"
                    ? args.reason
                    : typeof args.approvalNote === "string"
                      ? args.approvalNote
                      : undefined,
                auditDir: dataRoot,
              })
            : saveDomainSliceRegistry({
                repoRoot,
                domain: "modeling",
                nextConfig,
                fallbackDomainConfigPath: defaultFallbackConfigPath,
                target: args.target === "base" ? "base" : "local",
                approveEnable: args.approveEnable === true,
                userApprovedEnableToggle: args.userApprovedEnableToggle === true,
                approvalNote: typeof args.approvalNote === "string" ? args.approvalNote : undefined,
                reason: typeof args.reason === "string" ? args.reason : undefined,
                auditDir: dataRoot,
              });
          return { data: saved };
        }
        throw new Error(`Unknown modeling_env action '${action}'`);
      },

      modeling_catalog: async (args) => {
        const action = String(args.action ?? "search");
        if (action === "search") {
          const source =
            typeof args.source === "string" ? (args.source as ModelingPresetSource) : undefined;
          const query = typeof args.query === "string" ? args.query : undefined;
          const items = listModelingCatalog(repoRoot, source, query);
          return { data: { count: items.length, items } };
        }
        if (action === "list_skills") {
          const all = discoverDomainSkills(skillsRoots).filter((s) => !isSkillDisabled(s.id));
          const grouped = groupSkillsByTier(all);
          const tier = typeof args.tier === "string" ? args.tier : undefined;
          const skills = tier ? all.filter((s) => s.tier === tier) : all;
          const styleMatch =
            typeof args.matchBrief === "string" && args.matchBrief.trim()
              ? matchDomainStyleSkills({
                  repoRoot,
                  domain: "modeling",
                  taskText: args.matchBrief,
                  skillSearchRoots: ["domains/modeling/skills/styles"],
                })
              : undefined;
          return {
            data: {
              skills,
              skillGroups: {
                role: grouped.role.map((s) => s.id),
                domain: grouped.domain.map((s) => s.id),
                style: grouped.style.map((s) => s.id),
                platform: grouped.platform.map((s) => s.id),
              },
              ...(styleMatch ? { styleMatch } : {}),
            },
          };
        }
        if (action === "read_skill") {
          const skillId = String(args.skillId ?? "");
          if (isSkillDisabled(skillId)) {
            throw new ResourceDisabledError("skills", skillId);
          }
          const subPath = typeof args.subPath === "string" ? args.subPath : undefined;
          return { data: readDomainSkill(skillsRoots, skillId, subPath) };
        }
        throw new Error(`Unknown modeling_catalog action '${action}'`);
      },

      modeling_ideation: async (args) => {
        const action = String(args.action ?? "list");
        if (action === "save") {
          const bundle = CreativeProposalBundleSchema.parse({
            ...(args.bundle as Record<string, unknown>),
            domain: "modeling",
          });
          const directorState = resolveReadyModelingRoleExecutors(
            repoRoot,
            "director",
            workerConfigPath,
          );
          const rawBundle =
            args.bundle && typeof args.bundle === "object" && !Array.isArray(args.bundle)
              ? (args.bundle as Record<string, unknown>)
              : {};
          const directorRunId =
            typeof args.directorRunId === "string" && args.directorRunId.trim()
              ? args.directorRunId.trim()
              : typeof rawBundle.directorRunId === "string" && rawBundle.directorRunId.trim()
                ? rawBundle.directorRunId.trim()
                : undefined;
          const failedRunId =
            typeof args.failedRunId === "string" && args.failedRunId.trim()
              ? args.failedRunId.trim()
              : typeof rawBundle.failedRunId === "string" && rawBundle.failedRunId.trim()
                ? rawBundle.failedRunId.trim()
                : undefined;
          const bypassReason =
            typeof args.bypassRoleReason === "string" && args.bypassRoleReason.trim()
              ? args.bypassRoleReason.trim()
              : typeof rawBundle.bypassRoleReason === "string" && rawBundle.bypassRoleReason.trim()
                ? rawBundle.bypassRoleReason.trim()
                : undefined;
          const optProjectDir = resolveOptionalProjectDir(args);
          const effectiveProjectId = resolveEffectiveProjectId(args, optProjectDir);
          const gateRes = defaultBrainGatePort.evaluateRoleDispatchGate({
            projectId: effectiveProjectId,
            role: "director",
            roleInstance: "modeling_lead",
            action: "modeling_ideation(save)",
            roleEnabled: directorState.enabled,
            readyExecutorIds: directorState.readyExecutorIds,
            usedPlatformRole: Boolean(directorRunId),
            runId: directorRunId,
            failedRunId,
            bypassReason,
            verifyFailedRunId: createFailedRunVerifier({
              domain: "modeling",
              projectId: effectiveProjectId,
              jobManager: asyncJobManager,
              loadProvenance: () =>
                optProjectDir ? loadModelingRoleProvenance(optProjectDir) : [],
            }),
          });
          const record = store.saveProposalBundle({
            id: typeof args.bundleId === "string" ? args.bundleId : undefined,
            projectId: effectiveProjectId,
            title: typeof args.title === "string" ? args.title : undefined,
            bundle,
            directorRunId,
            roleProvenance: gateRes.provenance,
          });
          if (optProjectDir) {
            recordModelingRoleProvenance(optProjectDir, gateRes.provenance);
          }
          const roleExecutionRoster = buildRoleExecutionRoster({
            repoRoot,
            configPath: explicitCustomConfigPath,
          });
          const gate = defaultBrainGatePort.evaluateProposalGate({
            bundleId: record.id,
            availableOptionIds: bundle.proposals.map((p) => p.id),
          });
          return {
            data: {
              ...record,
              roleProvenance: gateRes.provenance,
              ...(gateRes.advisory ? { roleDispatchAdvisory: gateRes.advisory } : {}),
              roleExecutionRoster,
              proposalGate: {
                status: gate.status,
                requiresUserConfirmation: gate.status === "awaiting_user_selection",
                bundleId: record.id,
                optionIds: bundle.proposals.map((p) => p.id),
                message: gate.message,
              },
            },
          };
        }
        if (action === "get") {
          const found = store.getProposalBundle(String(args.bundleId ?? ""));
          if (!found) throw new Error(`Proposal bundle '${String(args.bundleId)}' not found`);
          return { data: found };
        }
        if (action === "list") {
          return {
            data: {
              bundles: store.listProposalBundles({
                projectId: typeof args.projectId === "string" ? args.projectId : undefined,
                domain: "modeling",
              }),
            },
          };
        }
        if (action === "select") {
          const selected = store.selectProposalOption(
            String(args.bundleId ?? ""),
            String(args.selectedProposalId ?? ""),
            { notes: typeof args.notes === "string" ? args.notes : undefined },
          );
          const optProjectDir = resolveOptionalProjectDir(args);
          if (optProjectDir) {
            updateModelingProjectState(optProjectDir, {
              projectId: selected.projectId,
              selectedProposalBundleId: selected.id,
              selectedProposalId: selected.selectedProposalId,
            });
          }
          const gate = defaultBrainGatePort.evaluateProposalGate({
            bundleId: selected.id,
            selectedOptionId: selected.selectedProposalId,
            availableOptionIds: selected.bundle.proposals.map((p) => p.id),
          });
          return {
            data: {
              ...selected,
              proposalGate: {
                status: gate.status,
                requiresUserConfirmation: false,
                bundleId: selected.id,
                selectedProposalId: selected.selectedProposalId,
                message: gate.message,
              },
            },
          };
        }
        if (action === "dispatch_director") {
          return runRoleAction(args, "director", async (signal, jobId, hooks) => {
            signal?.throwIfAborted();
            ensureModelingIdeationRulesRegistered();
            const directorMode = DirectorModeSchema.parse(args.directorMode ?? "ideation");
            const optDirProjectDir = resolveOptionalProjectDir(args);
            const projectId = resolveEffectiveProjectId(args, optDirProjectDir);
            const contextFiles: Record<string, RoleContextFileValue> = {
              "catalog-inventory.json": buildDirectorCatalogContextFile(repoRoot, {
                query: stringOption(args.catalogQuery),
              }),
            };
            if (directorMode === "refine") {
              let bundleId = stringOption(args.bundleId);
              if (!bundleId && optDirProjectDir) {
                const statePath = resolveContainedPlatformPath(
                  optDirProjectDir,
                  "modeling/state.json",
                );
                if (fs.statSync(statePath, { throwIfNoEntry: false })?.isFile()) {
                  const state = JSON.parse(
                    fs.readFileSync(statePath, "utf8").replace(/^\uFEFF/, ""),
                  );
                  bundleId = stringOption(state?.selectedProposalBundleId);
                }
              }
              if (bundleId) {
                const proposalStore = signal ? new PlatformStore(dataRoot) : store;
                try {
                  const selected = proposalStore.getProposalBundle(bundleId);
                  if (selected) {
                    contextFiles["selected-proposal.json"] = {
                      kind: "inline",
                      content: JSON.stringify(selected),
                    };
                  }
                } finally {
                  if (signal) proposalStore.close();
                }
              }
            }
            try {
              const directorResult = await defaultDirectorRolePort.dispatch({
                repoRoot,
                dataRoot,
                configPath: workerConfigPath,
                projectId,
                domain: "modeling",
                mode: directorMode,
                contextFiles,
                brief: String(args.brief ?? args.notes ?? ""),
                entryMode:
                  args.entryMode === "ideation_then_refine" || args.entryMode === "direct_refine"
                    ? args.entryMode
                    : undefined,
                userStyleNotes:
                  typeof args.userStyleNotes === "string" ? args.userStyleNotes : undefined,
                attachments: Array.isArray(args.attachments)
                  ? args.attachments.filter((p): p is string => typeof p === "string")
                  : undefined,
                executorId: typeof args.executorId === "string" ? args.executorId : undefined,
                model: typeof args.model === "string" ? args.model : undefined,
                effort: typeof args.effort === "string" ? args.effort : undefined,
                skills: Array.isArray(args.skills)
                  ? args.skills.filter((s): s is string => typeof s === "string")
                  : undefined,
                styleSkills: Array.isArray(args.styleSkills)
                  ? args.styleSkills.filter((s): s is string => typeof s === "string")
                  : undefined,
                autoMatchStyles:
                  typeof args.autoMatchStyles === "boolean" ? args.autoMatchStyles : undefined,
                skillSearchRoots: [
                  "host/skills",
                  "domains/modeling/skills/domain",
                  "domains/modeling/skills/styles",
                ],
                dryRun: args.dryRun === true,
                signal,
                onSpawn: hooks?.updatePid,
                onActivity: hooks?.touchActivity,
              });
              signal?.throwIfAborted();
              const directorRunId =
                directorResult.mode === "executed"
                  ? path.basename(directorResult.isolatedWorkDir)
                  : undefined;
              const roleProvenance =
                directorResult.mode === "executed"
                  ? defaultBrainGatePort.evaluateRoleDispatchGate({
                      role: "director",
                      roleInstance: directorResult.roleInstance ?? "modeling_lead",
                      action: `modeling_ideation(dispatch_director:${directorMode})`,
                      roleEnabled: true,
                      readyExecutorIds: directorResult.selectedExecutorId
                        ? [directorResult.selectedExecutorId]
                        : [],
                      usedPlatformRole: true,
                      executorId: directorResult.selectedExecutorId,
                      model: directorResult.effectiveModel,
                      runId: directorRunId,
                    }).provenance
                  : undefined;
              if (roleProvenance && optDirProjectDir) {
                recordModelingRoleProvenance(optDirProjectDir, roleProvenance);
              }
              const persisted =
                directorMode === "refine" && directorResult.mode === "executed" && optDirProjectDir
                  ? persistRefinedModelingSpec(
                      optDirProjectDir,
                      directorResult.rawRefinedPayload ??
                        ((directorResult.refinedSpec ?? {}) as Record<string, unknown>),
                      {
                        projectId,
                        directorRunId,
                        bundleId: stringOption(args.bundleId),
                        selectedProposalId: stringOption(args.selectedProposalId),
                      },
                    )
                  : undefined;
              let savedBundle: ReturnType<typeof store.saveProposalBundle> | undefined;
              if (
                directorMode === "ideation" &&
                directorResult.mode === "executed" &&
                directorResult.proposals
              ) {
                // A one-shot CLI closes its handler store after printing the job acknowledgement.
                const proposalStore = signal ? new PlatformStore(dataRoot) : store;
                try {
                  savedBundle = proposalStore.saveProposalBundle({
                    id: typeof args.bundleId === "string" ? args.bundleId : undefined,
                    projectId,
                    title: typeof args.title === "string" ? args.title : undefined,
                    bundle: directorResult.proposals,
                    directorRunId,
                    roleProvenance,
                  });
                } finally {
                  if (signal) proposalStore.close();
                }
              }
              const gate =
                directorMode === "ideation"
                  ? defaultBrainGatePort.evaluateProposalGate({
                      bundleId: savedBundle?.id,
                      availableOptionIds: directorResult.proposals?.proposals.map((p) => p.id),
                    })
                  : undefined;
              return {
                ok: true,
                outputFilePath: directorResult.outputFilePath,
                logPath: directorResult.streamLogPaths?.at(-1),
                data: {
                  ...directorResult,
                  ...(persisted
                    ? {
                        refinedSpecPath: persisted.refinedSpecPath,
                        refinedSpecRevisionPath: persisted.revisionPath,
                        refinedSpecHash: persisted.refinedSpecHash,
                      }
                    : {}),
                  ...(roleProvenance ? { roleProvenance } : {}),
                  ...(savedBundle ? { bundleId: savedBundle.id, savedBundle } : {}),
                  ...(gate
                    ? {
                        proposalGate: {
                          status: gate.status,
                          requiresUserConfirmation: gate.status === "awaiting_user_selection",
                          ...(savedBundle ? { bundleId: savedBundle.id } : {}),
                          ...(directorResult.proposals
                            ? { optionIds: directorResult.proposals.proposals.map((p) => p.id) }
                            : {}),
                          message: gate.message,
                        },
                      }
                    : {}),
                },
              };
            } catch (error) {
              if (optDirProjectDir && args.dryRun !== true) {
                try {
                  const msg = error instanceof Error ? error.message : String(error);
                  const executorId =
                    typeof args.executorId === "string" ? args.executorId : undefined;
                  const gate = defaultBrainGatePort.evaluateRoleDispatchGate({
                    role: "director",
                    roleInstance: "modeling_lead",
                    action: `modeling_ideation(dispatch_director:${directorMode})`,
                    roleEnabled: true,
                    readyExecutorIds: executorId ? [executorId] : [],
                    usedPlatformRole: true,
                    outcome: /abort|cancel/i.test(msg)
                      ? "cancelled"
                      : /timed out/i.test(msg)
                        ? "timed_out"
                        : "failed",
                    executorId,
                    model: typeof args.model === "string" ? args.model : undefined,
                    runId: jobId ?? /director_[a-f0-9]+/.exec(msg)?.[0],
                  });
                  recordModelingRoleProvenance(optDirProjectDir, gate.provenance);
                } catch {
                  // Keep the original dispatch error if recording provenance fails.
                }
              }
              throw error;
            }
          });
        }
        throw new Error(`Unknown modeling_ideation action '${action}'`);
      },

      modeling_prompt: async (args) => {
        const action = String(args.action ?? "evaluate");
        if (action === "expand_contract") {
          const brief = MetaPromptBriefSchema.parse({
            ...(args.brief as Record<string, unknown>),
            targetDomain: "modeling",
          });
          return { data: buildMetaPromptExpansionContract(brief) };
        }
        if (action === "list") {
          return {
            data: {
              specs: store.listPromptSpecs({
                projectId: typeof args.projectId === "string" ? args.projectId : undefined,
                domain: "modeling",
              }),
            },
          };
        }
        if (action === "get") {
          const found = store.getPromptSpec(String(args.specId ?? ""));
          if (!found) throw new Error(`Prompt spec '${String(args.specId)}' not found`);
          return { data: found };
        }
        const refinedPath = stringOption(args.refinedSpecPath)?.trim();
        const refinedSpecPath = refinedPath ? path.resolve(refinedPath) : undefined;
        if (refinedSpecPath && args.spec !== undefined) {
          throw new Error("Pass either 'refinedSpecPath' or 'spec', not both.");
        }
        const rawBytes = refinedSpecPath ? fs.readFileSync(refinedSpecPath) : undefined;
        const rawRefinedJson = rawBytes
          ? z
              .record(z.string(), z.unknown())
              .parse(JSON.parse(rawBytes.toString("utf8").replace(/^\uFEFF/, "")))
          : undefined;
        const refinedSpecHash = rawRefinedJson
          ? (() => {
              const withoutMeta = { ...rawRefinedJson };
              delete withoutMeta._meta;
              return sha256CanonicalJson(withoutMeta);
            })()
          : undefined;
        const adapted = rawRefinedJson
          ? adaptRefinedModelingSpecToPromptInput(rawRefinedJson)
          : undefined;
        const spec =
          adapted?.spec ??
          ModelingPromptSpecSchema.parse({
            ...(args.spec as Record<string, unknown>),
            domain: "modeling",
          });
        const effectiveBible = args.bible ? ProjectBibleSchema.parse(args.bible) : adapted?.bible;

        const persistCompiledSpec = (
          compiled: ReturnType<typeof compilePromptSpec>,
          projectId: string,
          projectDir: string | undefined,
          specId?: string,
        ) => {
          const safeProjId =
            projectId.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^\.+/, "") || "modeling-default";
          const outRoot = projectDir
            ? resolveModelingOutputDir("modeling_prompt", { ...args, projectId }, "prompts")
            : resolveContainedPlatformPath(path.join(dataRoot, "prompts"), safeProjId);
          const payload = {
            compiledAt: compiled.createdAt,
            domain: "modeling",
            projectId,
            specId,
            refinedSpecPath,
            refinedSpecHash,
            bible: effectiveBible,
            spec,
            positivePrompt: compiled.positivePrompt,
            negativePrompt: compiled.negativePrompt,
            executionTokens: compiled.executionTokens,
            structuredPayload: compiled.structuredPayload,
            referenceBindings: compiled.referenceBindings,
            lintIssues: compiled.lintIssues,
            adaptationsApplied: compiled.adaptationsApplied,
          };
          const compiledSpecHash = sha256CanonicalJson(payload);
          const persistedSpecPath = resolveContainedPlatformPath(outRoot, "compiled-spec.json");
          const compiledSpecRevisionPath = resolveContainedPlatformPath(
            outRoot,
            `revisions/compiled-spec-${compiledSpecHash.slice(0, 12)}.json`,
          );
          const content = `${JSON.stringify({ ...payload, compiledSpecHash }, null, 2)}\n`;
          const temporaryRevision = `${compiledSpecRevisionPath}.${platformShortId("tmp")}`;
          fs.mkdirSync(path.dirname(compiledSpecRevisionPath), { recursive: true });
          try {
            fs.writeFileSync(temporaryRevision, content, { flag: "wx" });
            // Publish the revision before updating the current pointer, without replacing an existing revision.
            try {
              fs.linkSync(temporaryRevision, compiledSpecRevisionPath);
            } catch (error) {
              if (
                (error as NodeJS.ErrnoException).code !== "EEXIST" ||
                JSON.parse(fs.readFileSync(compiledSpecRevisionPath, "utf8")).compiledSpecHash !==
                  compiledSpecHash
              ) {
                throw error;
              }
            }
          } finally {
            fs.rmSync(temporaryRevision, { force: true });
          }
          atomicWritePlatformFile(outRoot, persistedSpecPath, content);
          return {
            persistedSpecPath,
            compiledSpecRevisionPath,
            compiledSpecHash,
            ...(adapted ? { refinedSpecHash, unmappedKeys: adapted.unmappedKeys } : {}),
          };
        };

        if (action === "evaluate") {
          const audit = evaluateMetaPromptEnrichment(spec, effectiveBible);
          return {
            data: {
              ...audit,
              modelingAdvisories: evaluateModelingAdvisories(spec),
            },
          };
        }
        if (action === "compile") {
          const optProjectDir = resolveOptionalProjectDir(args);
          const projectId = resolveEffectiveProjectId(args, optProjectDir);
          const compiled = compilePromptSpec(spec, { bible: effectiveBible });
          return {
            data: {
              ...compiled,
              ...persistCompiledSpec(compiled, projectId, optProjectDir),
              compiledSpecNote:
                "persistedSpecPath contains the full spec + compiledSpecHash envelope; do not overwrite persistedSpecPath with this tool response.",
            },
          };
        }
        if (action === "save") {
          const optProjectDir = resolveOptionalProjectDir(args);
          const projectId = resolveEffectiveProjectId(args, optProjectDir);
          const compiled = compilePromptSpec(spec, { bible: effectiveBible });
          const audit = evaluateMetaPromptEnrichment(spec, effectiveBible);
          const modelingAdvisories = evaluateModelingAdvisories(spec);
          const saved = store.savePromptSpec({
            id: typeof args.specId === "string" ? args.specId : platformShortId("spec"),
            projectId,
            title: String(args.title ?? "Modeling Spec"),
            bible: effectiveBible,
            spec,
            compiled,
          });
          return {
            data: {
              record: saved,
              audit,
              modelingAdvisories,
              ...persistCompiledSpec(compiled, projectId, optProjectDir, saved.id),
              compiledSpecNote:
                "persistedSpecPath contains the full spec + compiledSpecHash envelope; do not overwrite persistedSpecPath with this tool response.",
            },
          };
        }
        throw new Error(`Unknown modeling_prompt action '${action}'`);
      },

      generate_glb: async (args) => {
        const outputDir = resolveModelingOutputDir("generate_glb", args, "outputs");
        const filename =
          typeof args.outputFilename === "string"
            ? args.outputFilename
            : `${platformShortId("model")}.glb`;
        const temp = makeTempTaskContext(
          repoRoot,
          adapter,
          "modeling.generate_glb",
          { ...args, outputFilename: filename },
          "model_3d",
        );
        try {
          const res = await adapter.executeTask(temp.context);
          const stagedPath = path.join(
            temp.stagingDir,
            res.submission.outputs[0]!.stagedRelativePath,
          );
          const finalPath = resolveContainedPlatformPath(outputDir, filename);
          atomicWritePlatformFile(outputDir, finalPath, fs.readFileSync(stagedPath));
          const stagedInspection = res.submission.outputs[0]?.metadata?.inspection;
          const inspection =
            stagedInspection && typeof stagedInspection === "object"
              ? stagedInspection
              : inspectGlbFile(finalPath);
          const { sha256, size } = sha256FileStream(finalPath);
          const optGlbProjectDir = resolveOptionalProjectDir(args);
          let roleGateRes:
            | ReturnType<typeof defaultBrainGatePort.evaluateRoleDispatchGate>
            | undefined;
          if (
            optGlbProjectDir &&
            (typeof args.bpyScript === "string" || typeof args.scultaScript === "string")
          ) {
            const workerSlot =
              typeof args.scultaScript === "string"
                ? "modeling_sculta_coder"
                : "blender_scene_coder";
            const workerState = resolveReadyModelingRoleExecutors(
              repoRoot,
              workerSlot,
              workerConfigPath,
            );
            roleGateRes = defaultBrainGatePort.evaluateRoleDispatchGate({
              projectId: resolveEffectiveProjectId(args, optGlbProjectDir),
              role: "worker",
              roleInstance: workerSlot,
              action: "generate_glb(direct_script)",
              roleEnabled: workerState.enabled,
              readyExecutorIds: workerState.readyExecutorIds,
              usedPlatformRole: false,
              failedRunId: typeof args.failedRunId === "string" ? args.failedRunId : undefined,
              bypassReason:
                typeof args.bypassRoleReason === "string" ? args.bypassRoleReason : undefined,
              verifyFailedRunId: createFailedRunVerifier({
                domain: "modeling",
                projectId: resolveEffectiveProjectId(args, optGlbProjectDir),
                jobManager: asyncJobManager,
                loadProvenance: () => loadModelingRoleProvenance(optGlbProjectDir),
              }),
            });
            recordModelingRoleProvenance(optGlbProjectDir, roleGateRes.provenance);
          }
          return {
            data: {
              outputPath: finalPath,
              filename,
              sha256,
              size,
              inspection,
              logs: res.logs,
              ...(roleGateRes
                ? {
                    roleProvenance: roleGateRes.provenance,
                    ...(roleGateRes.advisory ? { roleDispatchAdvisory: roleGateRes.advisory } : {}),
                  }
                : {}),
            },
          };
        } finally {
          fs.rmSync(temp.workDir, { recursive: true, force: true });
        }
      },

      sculta_session: async (args) => {
        const action = String(args.action ?? "list_tools");
        if (action === "author_batch") {
          return runRoleAction(args, "modeling_sculta_coder", async (signal) => {
            const batch = scultaBatchOptions.parse(args);
            const outputDir = batch.dryRun
              ? undefined
              : resolveModelingOutputDir("sculta_session(author_batch)", args, "outputs");
            const data = await dispatchScultaWorkerBatch({
              repoRoot,
              dataRoot,
              configPath: workerConfigPath,
              tasks: batch.tasks,
              allocationOverride: batch.allocationSet,
              maxConcurrency: batch.maxConcurrency,
              styleSkills: batch.styleSkills,
              dryRun: batch.dryRun,
              stageOnDryRun: batch.stageOnDryRun,
              outputDir,
              signal,
            });
            signal?.throwIfAborted();
            const optScultaProjectDir = resolveOptionalProjectDir(args);
            if (optScultaProjectDir && batch.dryRun !== true) {
              for (const item of data.results) {
                recordModelingRoleProvenance(
                  optScultaProjectDir,
                  defaultBrainGatePort.evaluateRoleDispatchGate({
                    role: "worker",
                    roleInstance: "modeling_sculta_coder",
                    action: "sculta_session(author_batch)",
                    roleEnabled: true,
                    readyExecutorIds: item.executorId ? [item.executorId] : [],
                    usedPlatformRole: true,
                    outcome: deriveOutcome(item.ok, item.error),
                    executorId: item.executorId,
                    model: item.model,
                    runId: path.basename(item.workerDir),
                  }).provenance,
                );
              }
            }
            return { ok: data.ok, data, error: batchError(data.results) };
          });
        }
        if (action === "list_tools") {
          const res = await invokeScultaViaDriver({
            repoRoot,
            configPath: workerConfigPath,
            action: "list_tools",
          });
          return { data: { tools: res.data?.tools ?? [] } };
        }
        if (action === "eval" || action === "inspect" || action === "export" || action === "tx") {
          const res = await invokeScultaViaDriver({
            repoRoot,
            configPath: workerConfigPath,
            action,
            arguments: (args.arguments as Record<string, unknown>) ?? {},
          });
          return { data: res.data?.result ?? res };
        }
        throw new Error(`Unknown sculta_session action '${action}'`);
      },

      apply_material: async (args) => {
        const materialId = String(args.materialId ?? "");
        const material = findModelingPreset(repoRoot, "materials", materialId);
        let sourcePath: string;
        let defaultBodyName: string | undefined;
        if (typeof args.inputGlbPath === "string") {
          sourcePath = path.resolve(args.inputGlbPath);
        } else if (typeof args.presetModelId === "string") {
          const model = findModelingPreset(repoRoot, "models", args.presetModelId);
          defaultBodyName = model.bodyMaterialName;
          sourcePath = resolveModelingPresetFile(repoRoot, "models", model);
        } else {
          throw new Error("apply_material requires either inputGlbPath or presetModelId");
        }
        const embedded = embedMaterialBuffer(fs.readFileSync(sourcePath), repoRoot, material, {
          bodyMaterialName:
            typeof args.bodyMaterialName === "string" ? args.bodyMaterialName : defaultBodyName,
          label: path.basename(sourcePath),
        });
        const rawFilename =
          typeof args.outputFilename === "string" && args.outputFilename.trim()
            ? args.outputFilename.trim()
            : `${path.basename(sourcePath, ".glb")}-${materialId}.glb`;
        const explicitProjectDir = resolveOptionalProjectDir(args);
        const hasExplicitOutputDir =
          typeof args.outputDir === "string" && args.outputDir.trim().length > 0;
        if (explicitProjectDir && !hasExplicitOutputDir && args.preserveSource !== false) {
          const lineage = writeDerivedModelingAsset({
            projectDir: explicitProjectDir,
            filename: rawFilename,
            bytes: embedded,
            operation: "apply_material",
            params: {
              materialId,
              bodyMaterialName:
                typeof args.bodyMaterialName === "string" ? args.bodyMaterialName : defaultBodyName,
            },
            sourcePath,
          });
          const inspection = inspectGlbFile(lineage.outputPath);
          return {
            data: {
              outputPath: lineage.outputPath,
              materialId,
              sha256: lineage.outputSha256,
              size: lineage.bytes,
              inspection,
              lineage,
            },
          };
        }
        const outputDir = resolveModelingOutputDir("apply_material", args, "outputs");
        const finalPath = resolveContainedPlatformPath(outputDir, rawFilename);
        atomicWritePlatformFile(outputDir, finalPath, embedded);
        const inspection = inspectGlbFile(finalPath);
        const { sha256, size } = sha256FileStream(finalPath);
        return {
          data: { outputPath: finalPath, materialId, sha256, size, inspection },
        };
      },

      inspect_glb: async (args) => {
        const action = typeof args.action === "string" ? args.action : undefined;
        if (action === "visual_review") {
          return runRoleAction(args, "visual_reviewer", async (signal, jobId, hooks) => {
            signal?.throwIfAborted();
            const optProjectDir = resolveOptionalProjectDir(args);
            const rawFramePaths = Array.isArray(args.framePaths)
              ? args.framePaths.filter((p): p is string => typeof p === "string")
              : [];
            const rawReferenceImagePaths = Array.isArray(args.referenceImagePaths)
              ? args.referenceImagePaths.filter((p): p is string => typeof p === "string")
              : undefined;
            const result = await dispatchModelingVisualReview({
              repoRoot,
              dataRoot,
              configPath: workerConfigPath,
              projectId: resolveEffectiveProjectId(args, optProjectDir),
              projectDir: optProjectDir,
              runId: jobId,
              compiledSpecPath:
                typeof args.compiledSpecPath === "string" ? args.compiledSpecPath : undefined,
              framePaths: rawFramePaths,
              referenceImagePaths: rawReferenceImagePaths,
              round: typeof args.round === "number" ? args.round : undefined,
              previousIssues: Array.isArray(args.previousIssues)
                ? args.previousIssues.filter((s): s is string => typeof s === "string")
                : undefined,
              skills: Array.isArray(args.skills)
                ? args.skills.filter((s): s is string => typeof s === "string")
                : undefined,
              styleSkills: Array.isArray(args.styleSkills)
                ? args.styleSkills.filter((s): s is string => typeof s === "string")
                : undefined,
              autoMatchStyles:
                typeof args.autoMatchStyles === "boolean" ? args.autoMatchStyles : undefined,
              frameKinds:
                args.frameKinds &&
                typeof args.frameKinds === "object" &&
                !Array.isArray(args.frameKinds)
                  ? (args.frameKinds as Record<
                      string,
                      | "still"
                      | "turnaround"
                      | "closeup"
                      | "clay_vs_render"
                      | "webgl_preview"
                      | "contact_sheet"
                      | "other"
                    >)
                  : undefined,
              renderLogs: typeof args.renderLogs === "string" ? args.renderLogs : undefined,
              qcPassed: typeof args.qcPassed === "boolean" ? args.qcPassed : undefined,
              requireQcPass: args.requireQcPass !== false,
              brief: typeof args.brief === "string" ? args.brief : undefined,
              styleFidelityChecks: Array.isArray(args.styleFidelityChecks)
                ? args.styleFidelityChecks.filter((s): s is string => typeof s === "string")
                : undefined,
              evidenceOverrides:
                (args.evidence as Record<string, unknown> | undefined) ?? undefined,
              executorId: typeof args.executorId === "string" ? args.executorId : undefined,
              model: typeof args.model === "string" ? args.model : undefined,
              effort: typeof args.effort === "string" ? args.effort : undefined,
              dryRun: args.dryRun === true,
              signal,
              onSpawn: hooks?.updatePid,
              onActivity: hooks?.touchActivity,
            });
            return {
              ok: result.mode === "dry_run" || Boolean(result.report),
              data: result,
              logPath: result.streamLogPaths?.at(-1),
            };
          });
        }
        if (action === "submit_review") {
          const { projectDir, projectId } = resolveProjectDir("inspect_glb(submit_review)", args);
          const rev =
            args.review && typeof args.review === "object" && !Array.isArray(args.review)
              ? (args.review as Record<string, unknown>)
              : {};
          const rawVerdict = String(rev.verdict ?? args.verdict ?? "revise");
          if (
            rawVerdict !== "approve" &&
            rawVerdict !== "revise" &&
            rawVerdict !== "needs_brain_visual_review"
          ) {
            throw new Error(
              `Invalid review verdict '${rawVerdict}'. Expected approve, revise, or needs_brain_visual_review.`,
            );
          }
          const rawScorecard = rev.modelingScorecard ?? args.modelingScorecard;
          const scorecard =
            rawScorecard && typeof rawScorecard === "object" && !Array.isArray(rawScorecard)
              ? (rawScorecard as Record<string, number>)
              : {};
          const rawEvidenceSrc =
            rev.evidenceImagePaths ?? args.evidenceImagePaths ?? rev.framePaths ?? args.framePaths;
          const rawEvidence = Array.isArray(rawEvidenceSrc)
            ? rawEvidenceSrc.filter((p): p is string => typeof p === "string")
            : [];
          const rawIssues = rev.issues ?? args.issues;
          const rawStyleFindings = rev.styleFidelityFindings ?? args.styleFidelityFindings;
          const rawAffected = rev.affectedTargetIds ?? args.affectedTargetIds;
          const rawRound = rev.round ?? args.round;
          const rawExec = rev.reviewerExecutor ?? args.reviewerExecutor;
          const rawFallback = rev.fallbackReason ?? args.fallbackReason;
          const rawBypass = firstNonEmptyString(
            rev.bypassReason,
            rev.bypassRoleReason,
            rev.selfReviewReason,
            rev.fallbackReason,
            args.bypassReason,
            args.bypassRoleReason,
            args.selfReviewReason,
            args.fallbackReason,
          );
          const rawFailedRun = firstNonEmptyString(rev.failedRunId, args.failedRunId);
          const rawRefImages = z
            .array(z.string())
            .optional()
            .parse(rev.referenceImagePaths ?? args.referenceImagePaths);
          const ignoredFields = Object.keys(rev).filter(
            (key) => !MODELING_REVIEW_KNOWN_KEYS.has(key),
          );
          const warnings: string[] = [];
          if (ignoredFields.length > 0) {
            warnings.push(`Ignored these review fields: ${ignoredFields.join(", ")}.`);
            if (ignoredFields.includes("evidenceBasis")) {
              warnings.push(
                'The evidenceBasis field is computed from referenceImagePaths. Pass referenceImagePaths to get referenceBasis="staged_ref_images".',
              );
            }
            if (ignoredFields.includes("reviewerSource")) {
              warnings.push("For reviewerSource, identify the reviewer with reviewerExecutor.");
            }
            if (ignoredFields.includes("purposeMode") || ignoredFields.includes("targetDelivery")) {
              warnings.push(
                "purposeMode and targetDelivery are derived from compiledSpecPath and domainAssessment.",
              );
            }
          }
          const submitted = submitModelingReview({
            projectDir,
            projectId,
            verdict: rawVerdict,
            summary: String(
              rev.summary ?? args.summary ?? "External Brain visual review submission",
            ),
            modelingScorecard: scorecard,
            evidenceImagePaths: rawEvidence,
            issues: Array.isArray(rawIssues) ? (rawIssues as any) : undefined,
            styleFidelityFindings: Array.isArray(rawStyleFindings)
              ? rawStyleFindings.filter((s): s is string => typeof s === "string")
              : undefined,
            affectedTargetIds: Array.isArray(rawAffected)
              ? rawAffected.filter((s): s is string => typeof s === "string")
              : undefined,
            round: typeof rawRound === "number" ? rawRound : undefined,
            reviewerExecutor: typeof rawExec === "string" ? rawExec : undefined,
            fallbackReason: typeof rawFallback === "string" ? rawFallback : undefined,
            compiledSpecPath: stringOption(rev.compiledSpecPath ?? args.compiledSpecPath),
            referenceImagePaths: rawRefImages,
            findingResolutions: z
              .array(PlatformFindingResolutionSchema)
              .optional()
              .parse(rev.findingResolutions ?? args.findingResolutions),
            domainAssessment: z
              .record(z.string(), z.unknown())
              .optional()
              .parse(rev.domainAssessment ?? args.domainAssessment),
            hudCleanGalleryPassed: booleanOption(
              rev.hudCleanGalleryPassed ?? args.hudCleanGalleryPassed,
            ),
          });
          const reviewerState = resolveReadyModelingRoleExecutors(
            repoRoot,
            "visual_reviewer",
            workerConfigPath,
          );
          const reviewGate = defaultBrainGatePort.evaluateRoleDispatchGate({
            projectId,
            role: "visual_reviewer",
            roleInstance: "modeling_lookdev_critic",
            action: "inspect_glb(submit_review)",
            roleEnabled: reviewerState.enabled,
            readyExecutorIds: reviewerState.readyExecutorIds,
            usedPlatformRole: false,
            failedRunId: rawFailedRun,
            bypassReason: rawBypass,
            verifyFailedRunId: createFailedRunVerifier({
              domain: "modeling",
              projectId,
              jobManager: asyncJobManager,
              loadProvenance: () => loadModelingRoleProvenance(projectDir),
            }),
          });
          recordModelingRoleProvenance(projectDir, reviewGate.provenance);
          return {
            data: {
              ...submitted,
              roleProvenance: reviewGate.provenance,
              ...(ignoredFields.length > 0 ? { ignoredFields, warnings } : {}),
              ...(reviewGate.advisory ? { roleDispatchAdvisory: reviewGate.advisory } : {}),
            },
          };
        }
        if (action === "verify_html_webgl") {
          const opts = readOptionBag(args, "htmlOptions");
          const htmlPath = path.resolve(String(args.htmlPath ?? opts.htmlPath ?? ""));
          const outDir = resolveModelingOutputDir(
            "inspect_glb(verify_html_webgl)",
            args,
            "renders",
          );
          const rawDelays = opts.sampleDelaysMs ?? args.sampleDelaysMs;
          const rawWidth = opts.width ?? args.width;
          const rawHeight = opts.height ?? args.height;
          const rawMinDelta = opts.minMotionDelta ?? args.minMotionDelta;
          const rawTimeout = opts.timeoutMs ?? args.timeoutMs;
          const verified = await verifyHtmlShowcaseWebgl({
            repoRoot,
            projectDir: resolveOptionalProjectDir(args),
            htmlPath,
            outputDir: path.join(outDir, platformShortId("webgl")),
            width: typeof rawWidth === "number" ? rawWidth : undefined,
            height: typeof rawHeight === "number" ? rawHeight : undefined,
            sampleDelaysMs: Array.isArray(rawDelays)
              ? rawDelays.filter((n): n is number => typeof n === "number")
              : undefined,
            requireMotionDelta: (opts.requireMotionDelta ?? args.requireMotionDelta) === true,
            minMotionDelta: typeof rawMinDelta === "number" ? rawMinDelta : undefined,
            timeoutMs: typeof rawTimeout === "number" ? rawTimeout : undefined,
            presetIds: z
              .array(z.string())
              .optional()
              .parse(opts.presetIds ?? args.presetIds),
            requireOffline: booleanOption(opts.requireOffline ?? args.requireOffline),
            expectedPresets: z
              .array(z.string())
              .optional()
              .parse(opts.expectedPresets ?? args.expectedPresets),
            requireParityStrict: booleanOption(
              opts.requireParityStrict ?? args.requireParityStrict,
            ),
            expectedHudMode: ModelingHtmlHudModeSchema.optional().parse(
              opts.expectedHudMode ?? args.expectedHudMode,
            ),
            cyclesComparisonPairs: z
              .array(z.object({ cyclesImagePath: z.string(), presetId: z.string() }))
              .optional()
              .parse(opts.cyclesComparisonPairs ?? args.cyclesComparisonPairs),
            cyclesComparePairs: z
              .array(z.object({ cyclesImagePath: z.string(), presetId: z.string() }))
              .optional()
              .parse(opts.cyclesComparePairs ?? args.cyclesComparePairs),
            paritySheetPath: stringOption(opts.paritySheetPath ?? args.paritySheetPath),
          });
          const inlineImages = [verified.screenshotPaths[0], verified.paritySheetPath]
            .filter((imagePath): imagePath is string => Boolean(imagePath))
            .map((imagePath) => ({ path: imagePath, mimeType: "image/png" }));
          return {
            data: verified,
            inlineImages:
              args.returnImage !== false && inlineImages.length ? inlineImages : undefined,
          };
        }
        if (action === "info") {
          const inputPath = path.resolve(String(args.glbPath ?? args.inputGlbPath ?? ""));
          return {
            data: await inspectBlenderModelInfoViaDriver({ repoRoot, inputPath }),
          };
        }
        if (action === "sculta_verify") {
          const targetPath = path.resolve(
            String(args.blueprintSvgPath ?? args.glbPath ?? args.scriptPath ?? ""),
          );
          const verify = scultaToolDriver.verifyArtifact?.({
            repoRoot,
            filePath: targetPath,
          });
          return { data: verify };
        }
        if (action === "preview_sheet") {
          const framePaths = Array.isArray(args.framePaths)
            ? args.framePaths.filter((p): p is string => typeof p === "string")
            : [];
          const outDir = resolveModelingOutputDir("inspect_glb(preview_sheet)", args, "renders");
          const stripOut = resolveContainedPlatformPath(
            outDir,
            typeof args.outputFilename === "string" && args.outputFilename.trim()
              ? args.outputFilename.trim()
              : "preview-strip.png",
          );
          const report = composeModelingPreviewStrip({
            framePaths,
            outputStripPath: stripOut,
            projectDir: resolveOptionalProjectDir(args),
            sourcePath: typeof args.glbPath === "string" ? args.glbPath : undefined,
            contentHash: typeof args.contentHash === "string" ? args.contentHash : undefined,
          });
          return {
            data: report,
            inlineImages:
              args.returnImage !== false && report.stripPath
                ? [{ path: report.stripPath, mimeType: "image/png" }]
                : undefined,
          };
        }
        if (action === "verify_preview_receipt") {
          const { projectDir } = resolveProjectDir("inspect_glb(verify_preview_receipt)", args);
          return {
            data: verifyModelingPreviewReceipt(
              projectDir,
              typeof args.contentHash === "string" ? args.contentHash : undefined,
            ),
          };
        }
        if (action === "qc") {
          const projectDir = resolveOptionalProjectDir(args);
          const projectId = resolveEffectiveProjectId(args, projectDir);
          const qcOpts = readOptionBag(args, "qcOptions");
          const report = runModelingQc({
            projectDir,
            projectId,
            compiledSpecPath:
              stringOption(qcOpts.compiledSpecPath) ??
              stringOption(args.compiledSpecPath) ??
              projectDir,
            purposeMode: ModelingPurposeModeSchema.optional().parse(
              qcOpts.purposeMode ?? args.purposeMode,
            ),
            lightingProvenance: ModelingQcReportSchema.shape.lightingProvenance.parse(
              qcOpts.lightingProvenance ?? args.lightingProvenance,
            ),
            htmlHudAudit: z
              .object({
                expectedMode: z.string().optional(),
                overlayAreaRatio: z.number().optional(),
                overlapsHeroCenter: z.boolean().optional(),
                telemetryTextMatches: z.array(z.string()).optional(),
                cleanGalleryPassed: z.boolean().optional(),
              })
              .optional()
              .parse(qcOpts.htmlHudAudit ?? args.htmlHudAudit),
            contentHash: typeof args.contentHash === "string" ? args.contentHash : undefined,
            glbPath: typeof args.glbPath === "string" ? args.glbPath : undefined,
            blueprintSvgPath:
              typeof args.blueprintSvgPath === "string" ? args.blueprintSvgPath : undefined,
            framePaths: Array.isArray(args.framePaths)
              ? args.framePaths.filter((p): p is string => typeof p === "string")
              : undefined,
            polycountBudget:
              typeof args.polycountBudget === "number" ? args.polycountBudget : undefined,
            maxTextureDimensionBudget:
              typeof args.maxTextureDimensionBudget === "number"
                ? args.maxTextureDimensionBudget
                : undefined,
            requireUv: typeof args.requireUv === "boolean" ? args.requireUv : undefined,
            requireTextures:
              typeof args.requireTextures === "boolean" ? args.requireTextures : undefined,
            requireBlueprintSvg: args.requireBlueprintSvg === true,
            composeContactSheet: args.composeContactSheet !== false,
            videoPath: stringOption(qcOpts.videoPath ?? args.videoPath),
            expectedDurationSec: numberOption(
              qcOpts.expectedDurationSec ?? args.expectedDurationSec,
            ),
            expectedFps: numberOption(qcOpts.expectedFps ?? args.expectedFps),
            durationToleranceSec: numberOption(
              qcOpts.durationToleranceSec ?? args.durationToleranceSec,
            ),
            expectedGroundZ: numberOption(qcOpts.expectedGroundZ ?? args.expectedGroundZ),
            groundTolerance: numberOption(qcOpts.groundTolerance ?? args.groundTolerance),
          });
          if (projectDir) {
            updateModelingProjectState(projectDir, {
              projectId,
              latestQcId: report.qcId,
              latestQcState: report.state,
            });
          }
          return {
            data: report,
            inlineImages:
              args.returnImage !== false && report.contactSheetPath
                ? [{ path: report.contactSheetPath, mimeType: "image/png" }]
                : undefined,
          };
        }
        if (action === "show_qc") {
          const { projectDir } = resolveProjectDir("inspect_glb(show_qc)", args);
          return {
            data: showModelingQc(
              projectDir,
              typeof args.contentHash === "string" ? args.contentHash : undefined,
            ),
          };
        }
        if (
          action === "verify_blender_script" ||
          (!action && (typeof args.scriptPath === "string" || typeof args.scriptCode === "string"))
        ) {
          if (args.smokeRender === true && typeof args.scriptPath === "string") {
            const smokeOutDir = resolveModelingOutputDir("inspect_glb(smoke)", args, "renders");
            const smoke = await smokeVerifyBlenderScene({
              repoRoot,
              scriptPath: path.resolve(args.scriptPath),
              smokeOutDir: path.join(smokeOutDir, platformShortId("smoke")),
              frames: Array.isArray(args.frames)
                ? args.frames.filter((n): n is number => typeof n === "number")
                : undefined,
              width: typeof args.width === "number" ? args.width : 640,
              height: typeof args.height === "number" ? args.height : 360,
              samples: typeof args.samples === "number" ? args.samples : 8,
              engine: args.engine === "CYCLES" || args.engine === "EEVEE" ? args.engine : undefined,
              device:
                args.device === "auto" || args.device === "gpu" || args.device === "cpu"
                  ? args.device
                  : "auto",
              runSmokeRender: true,
            });
            return {
              data: smoke,
              inlineImages:
                args.returnImage !== false && smoke.renderedFrames[0]
                  ? [{ path: smoke.renderedFrames[0], mimeType: "image/png" }]
                  : undefined,
            };
          }
          const report = verifyBlenderScriptViaDriver({
            scriptPath: typeof args.scriptPath === "string" ? args.scriptPath : undefined,
            scriptCode: typeof args.scriptCode === "string" ? args.scriptCode : undefined,
            framePaths: Array.isArray(args.framePaths)
              ? args.framePaths.filter((p): p is string => typeof p === "string")
              : undefined,
            renderLogs: typeof args.renderLogs === "string" ? args.renderLogs : undefined,
            repoRoot,
          });
          return { data: report };
        }
        const glbPath = path.resolve(String(args.glbPath ?? ""));
        const report = inspectGlbFile(glbPath, {
          polycountBudget:
            typeof args.polycountBudget === "number" ? args.polycountBudget : undefined,
          maxTextureDimensionBudget:
            typeof args.maxTextureDimensionBudget === "number"
              ? args.maxTextureDimensionBudget
              : undefined,
          requireUv: args.requireUv === true,
        });
        return { data: { glbPath, report } };
      },

      render_studio_still: async (args) => {
        const action = String(args.action ?? "still");
        if (action === "author_scene") {
          return runRoleAction(args, "blender_scene_coder", async (signal) => {
            const outDir = resolveModelingOutputDir(
              "render_studio_still(author_scene)",
              args,
              "outputs",
            );
            const rawSceneId = typeof args.sceneId === "string" ? args.sceneId : "scene_01";
            const sceneId =
              rawSceneId.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^\.+/, "") || "scene_01";
            const explicitCompiledSpec =
              typeof args.compiledSpecPath === "string"
                ? args.compiledSpecPath
                : resolveOptionalProjectDir(args);
            const result = await dispatchBlenderSceneWorker({
              repoRoot,
              dataRoot,
              configPath: workerConfigPath,
              sceneId,
              brief: String(args.brief ?? args.taskBrief ?? ""),
              outputScriptPath: resolveContainedPlatformPath(outDir, `${sceneId}.py`),
              common3dPath: typeof args.common3dPath === "string" ? args.common3dPath : undefined,
              storyboardSnapshotPath:
                typeof args.storyboardSnapshotPath === "string"
                  ? args.storyboardSnapshotPath
                  : undefined,
              compiledSpecPath: explicitCompiledSpec,
              skills: Array.isArray(args.skills)
                ? args.skills.filter((s): s is string => typeof s === "string")
                : undefined,
              styleSkills: Array.isArray(args.styleSkills)
                ? args.styleSkills.filter((s): s is string => typeof s === "string")
                : undefined,
              autoMatchStyles:
                typeof args.autoMatchStyles === "boolean" ? args.autoMatchStyles : undefined,
              attachments: Array.isArray(args.attachments)
                ? args.attachments.filter((s): s is string => typeof s === "string")
                : undefined,
              executorId: typeof args.executorId === "string" ? args.executorId : undefined,
              model: typeof args.model === "string" ? args.model : undefined,
              effort: typeof args.effort === "string" ? (args.effort as any) : undefined,
              smokeRender: args.smokeRender !== false,
              smokeFrames: Array.isArray(args.frames)
                ? args.frames.filter((n): n is number => typeof n === "number")
                : undefined,
              dryRun: args.dryRun === true,
              signal,
            });
            signal?.throwIfAborted();
            const optProjectDir = resolveOptionalProjectDir(args);
            if (optProjectDir && args.dryRun !== true) {
              const ledger = new ModelingJobLedger(optProjectDir);
              const job = ledger.createJob({
                track: "3d_scene_env",
                providerId: `worker:${result.selectedExecutorId ?? "blender_scene_coder"}`,
                stage: "draft",
                status: "running",
                sceneId,
                cacheKey: computeModelingCacheKey({
                  action: "author_scene",
                  sceneId,
                  brief: String(args.brief ?? args.taskBrief ?? ""),
                }),
                metadata: {
                  action: "author_scene",
                  projectId: typeof args.projectId === "string" ? args.projectId : undefined,
                  workerId: result.workerId,
                  executorId: result.selectedExecutorId,
                },
              });
              ledger.updateJob(job.jobId, {
                status: result.ok ? "completed" : "failed",
                outputPaths:
                  result.deliveredFiles ?? (result.scriptPath ? [result.scriptPath] : []),
                ...(result.error ? { error: result.error } : {}),
              });
              recordModelingRoleProvenance(
                optProjectDir,
                defaultBrainGatePort.evaluateRoleDispatchGate({
                  role: "worker",
                  roleInstance: "blender_scene_coder",
                  action: "render_studio_still(author_scene)",
                  roleEnabled: true,
                  readyExecutorIds: result.selectedExecutorId ? [result.selectedExecutorId] : [],
                  usedPlatformRole: true,
                  outcome: deriveOutcome(result.ok, result.error),
                  executorId: result.selectedExecutorId,
                  runId: path.basename(result.isolatedWorkDir),
                }).provenance,
              );
            }
            return {
              ok: result.ok,
              error: result.error,
              outputFilePath: result.scriptPath,
              logPath: result.streamLogPaths?.at(-1),
              data: result,
              inlineImages:
                args.returnImage !== false && result.smoke?.renderedFrames?.[0]
                  ? [{ path: result.smoke.renderedFrames[0], mimeType: "image/png" }]
                  : undefined,
            };
          });
        }
        if (action === "author_batch") {
          return runRoleAction(args, "blender_scene_coder", async (signal, _jobId, hooks) => {
            const outDir = resolveModelingOutputDir(
              "render_studio_still(author_batch)",
              args,
              "outputs",
            );
            const rawTasks = Array.isArray(args.tasks)
              ? (args.tasks as Record<string, unknown>[])
              : [];
            const explicitCompiledSpec =
              typeof args.compiledSpecPath === "string"
                ? args.compiledSpecPath
                : resolveOptionalProjectDir(args);
            const moduleIds = new Set<string>();
            const tasks = rawTasks.map((t, idx) => {
              const moduleId = stringOption(t.moduleId)?.trim() || undefined;
              if (moduleId) {
                if (moduleIds.has(moduleId)) {
                  throw new Error(`Duplicate moduleId '${moduleId}' in author_batch tasks`);
                }
                moduleIds.add(moduleId);
              }
              const rawSceneId = typeof t.sceneId === "string" ? t.sceneId : `scene_${idx + 1}`;
              const sceneId =
                rawSceneId.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^\.+/, "") ||
                `scene_${idx + 1}`;
              return {
                sceneId,
                moduleId,
                attachments: Array.isArray(t.attachments)
                  ? t.attachments.filter((s): s is string => typeof s === "string")
                  : undefined,
                brief: String(t.brief ?? t.taskBrief ?? ""),
                outputScriptPath: allocateRevisionedOutputPath(outDir, sceneId, ".py"),
                common3dPath:
                  typeof t.common3dPath === "string"
                    ? t.common3dPath
                    : typeof args.common3dPath === "string"
                      ? args.common3dPath
                      : undefined,
                storyboardSnapshotPath:
                  typeof t.storyboardSnapshotPath === "string"
                    ? t.storyboardSnapshotPath
                    : typeof args.storyboardSnapshotPath === "string"
                      ? args.storyboardSnapshotPath
                      : undefined,
                compiledSpecPath:
                  typeof t.compiledSpecPath === "string"
                    ? t.compiledSpecPath
                    : explicitCompiledSpec,
                skills: Array.isArray(t.skills)
                  ? t.skills.filter((s): s is string => typeof s === "string")
                  : undefined,
                styleSkills: Array.isArray(t.styleSkills)
                  ? t.styleSkills.filter((s): s is string => typeof s === "string")
                  : Array.isArray(args.styleSkills)
                    ? args.styleSkills.filter((s): s is string => typeof s === "string")
                    : undefined,
                autoMatchStyles:
                  typeof t.autoMatchStyles === "boolean"
                    ? t.autoMatchStyles
                    : typeof args.autoMatchStyles === "boolean"
                      ? args.autoMatchStyles
                      : undefined,
                smokeFrames: Array.isArray(t.frames)
                  ? t.frames.filter((n): n is number => typeof n === "number")
                  : undefined,
              };
            });
            const allocationSet = Array.isArray(args.allocationSet)
              ? z.array(WorkerAllocationSlotSchema).parse(args.allocationSet)
              : undefined;
            const batch = await dispatchBlenderSceneWorkers({
              repoRoot,
              dataRoot,
              configPath: workerConfigPath,
              tasks,
              attachments: Array.isArray(args.attachments)
                ? args.attachments.filter((s): s is string => typeof s === "string")
                : undefined,
              allocationSet,
              compiledSpecPath: explicitCompiledSpec,
              executorId: typeof args.executorId === "string" ? args.executorId : undefined,
              model: typeof args.model === "string" ? args.model : undefined,
              effort: typeof args.effort === "string" ? (args.effort as any) : undefined,
              maxConcurrency:
                typeof args.maxConcurrency === "number" ? args.maxConcurrency : undefined,
              smokeRender: args.smokeRender !== false,
              dryRun: args.dryRun === true,
              signal,
              onSpawn: hooks?.updatePid,
              onActivity: hooks?.touchActivity,
            });
            signal?.throwIfAborted();
            const optBatchProjectDir = resolveOptionalProjectDir(args);
            if (optBatchProjectDir && args.dryRun !== true) {
              const ledger = new ModelingJobLedger(optBatchProjectDir);
              for (const item of batch.results) {
                const job = ledger.createJob({
                  track: "3d_scene_env",
                  providerId: `worker:${item.selectedExecutorId ?? "blender_scene_coder"}`,
                  stage: "draft",
                  status: "running",
                  sceneId: item.sceneId,
                  cacheKey: computeModelingCacheKey({
                    action: "author_batch",
                    runId: batch.runId,
                    sceneId: item.sceneId,
                  }),
                  metadata: {
                    action: "author_batch",
                    runId: batch.runId,
                    workerId: item.workerId,
                    executorId: item.selectedExecutorId,
                  },
                });
                ledger.updateJob(job.jobId, {
                  status: item.ok ? "completed" : "failed",
                  outputPaths: item.deliveredFiles ?? (item.scriptPath ? [item.scriptPath] : []),
                  ...(item.error ? { error: item.error } : {}),
                });
                recordModelingRoleProvenance(
                  optBatchProjectDir,
                  defaultBrainGatePort.evaluateRoleDispatchGate({
                    role: "worker",
                    roleInstance: "blender_scene_coder",
                    action: "render_studio_still(author_batch)",
                    roleEnabled: true,
                    readyExecutorIds: item.selectedExecutorId ? [item.selectedExecutorId] : [],
                    usedPlatformRole: true,
                    outcome: deriveOutcome(item.ok, item.error),
                    executorId: item.selectedExecutorId,
                    runId: path.basename(item.isolatedWorkDir),
                  }).provenance,
                );
              }
            }
            const firstSmokeFrame = batch.results.find((r) => r.smoke?.renderedFrames?.[0])?.smoke
              ?.renderedFrames?.[0];
            return {
              ok: batch.failed === 0,
              error: batchError(batch.results),
              data: batch,
              inlineImages:
                args.returnImage !== false && firstSmokeFrame
                  ? [{ path: firstSmokeFrame, mimeType: "image/png" }]
                  : undefined,
            };
          });
        }
        if (action === "author_html_showcase") {
          return runRoleAction(args, "modeling_html_showcase_coder", async (signal) => {
            const outDir = resolveModelingOutputDir(
              "render_studio_still(author_html_showcase)",
              args,
              "outputs",
            );
            const scOpts = readOptionBag(args, "showcaseOptions");
            const resolvedGlb = scOpts.glbPath ?? args.glbPath ?? args.inputGlbPath;
            const rawTasks = Array.isArray(args.tasks)
              ? args.tasks
              : [
                  {
                    id: typeof args.sceneId === "string" ? args.sceneId : "showcase_01",
                    objective: String(args.brief ?? args.taskBrief ?? ""),
                    glbPath: stringOption(resolvedGlb),
                    parityManifestPath: stringOption(
                      scOpts.parityManifestPath ?? args.parityManifestPath,
                    ),
                    hdriPath: stringOption(scOpts.hdriPath ?? args.hdriPath),
                    ...(typeof args.compiledSpecPath === "string"
                      ? { compiledSpecPath: args.compiledSpecPath }
                      : resolveOptionalProjectDir(args)
                        ? { compiledSpecPath: resolveOptionalProjectDir(args) }
                        : {}),
                    ...(Array.isArray(args.attachments)
                      ? {
                          attachments: args.attachments.filter(
                            (s): s is string => typeof s === "string",
                          ),
                        }
                      : {}),
                  },
                ];
            const tasks = z.array(HtmlShowcaseWorkerTaskInputSchema).min(1).parse(rawTasks);
            const allocationOverride = Array.isArray(args.allocationSet)
              ? z.array(WorkerAllocationSlotSchema).parse(args.allocationSet)
              : undefined;
            const batch = await dispatchHtmlShowcaseWorkerBatch({
              repoRoot,
              dataRoot,
              tasks,
              outputDir: path.join(outDir, "showcase"),
              configPath: workerConfigPath,
              allocationOverride,
              maxConcurrency:
                typeof args.maxConcurrency === "number" ? args.maxConcurrency : undefined,
              styleSkills: Array.isArray(args.styleSkills)
                ? args.styleSkills.filter((s): s is string => typeof s === "string")
                : undefined,
              dryRun: args.dryRun === true,
              signal,
              stageOnDryRun: (scOpts.stageOnDryRun ?? args.stageOnDryRun) === true,
            });
            signal?.throwIfAborted();
            const optShowcaseProjectDir = resolveOptionalProjectDir(args);
            if (optShowcaseProjectDir && args.dryRun !== true) {
              const ledger = new ModelingJobLedger(optShowcaseProjectDir);
              for (const item of batch.results) {
                const job = ledger.createJob({
                  track: "3d_scene_env",
                  providerId: `worker:${item.executorId}`,
                  stage: "draft",
                  status: "running",
                  sceneId: item.taskId,
                  cacheKey: computeModelingCacheKey({
                    action: "author_html_showcase",
                    taskId: item.taskId,
                    outputDir: path.join(outDir, "showcase"),
                  }),
                  metadata: {
                    action: "author_html_showcase",
                    executorId: item.executorId,
                    entryScriptPath: item.entryScriptPath,
                  },
                });
                ledger.updateJob(job.jobId, {
                  status: item.ok ? "completed" : "failed",
                  outputPaths:
                    item.deliveredFiles ?? (item.entryScriptPath ? [item.entryScriptPath] : []),
                  ...(item.error ? { error: item.error } : {}),
                });
                recordModelingRoleProvenance(
                  optShowcaseProjectDir,
                  defaultBrainGatePort.evaluateRoleDispatchGate({
                    role: "worker",
                    roleInstance: "modeling_html_showcase_coder",
                    action: "render_studio_still(author_html_showcase)",
                    roleEnabled: true,
                    readyExecutorIds: item.executorId ? [item.executorId] : [],
                    usedPlatformRole: true,
                    outcome: deriveOutcome(item.ok, item.error),
                    executorId: item.executorId,
                    model: item.model,
                    runId: path.basename(item.workerDir),
                  }).provenance,
                );
              }
            }
            return { ok: batch.ok, data: batch, error: batchError(batch.results) };
          });
        }
        if (action === "build_html_showcase") {
          const outDir = resolveModelingOutputDir(
            "render_studio_still(build_html_showcase)",
            args,
            "outputs",
          );
          const scOpts = readOptionBag(args, "showcaseOptions");
          const projectDir = resolveOptionalProjectDir(args);
          const failedRunId = stringOption(scOpts.failedRunId ?? args.failedRunId)?.trim();
          const bypassReason = stringOption(
            scOpts.bypassRoleReason ?? args.bypassRoleReason,
          )?.trim();
          const outFilename =
            typeof args.outputFilename === "string" && args.outputFilename.trim()
              ? args.outputFilename.trim()
              : "showcase.html";
          const outputHtmlPath = resolveContainedPlatformPath(outDir, outFilename);
          const resolvedEntry = scOpts.entryScriptPath ?? args.entryScriptPath ?? args.scriptPath;
          const resolvedGlb = scOpts.glbPath ?? args.glbPath ?? args.inputGlbPath;
          const resolvedTitle = scOpts.title ?? args.title;
          const resolvedTemplate = scOpts.htmlTemplatePath ?? args.htmlTemplatePath;
          const built = await buildHtmlShowcase({
            repoRoot,
            projectDir,
            projectId: typeof args.projectId === "string" ? args.projectId : undefined,
            entryScriptPath: path.resolve(String(resolvedEntry ?? "")),
            outputHtmlPath,
            glbPath: typeof resolvedGlb === "string" ? resolvedGlb : undefined,
            hdriPath: stringOption(scOpts.hdriPath ?? args.hdriPath),
            lightmapPath: stringOption(scOpts.lightmapPath ?? args.lightmapPath),
            hudMode: ModelingHtmlHudModeSchema.optional().parse(scOpts.hudMode ?? args.hudMode),
            parityManifestPath: stringOption(scOpts.parityManifestPath ?? args.parityManifestPath),
            cyclesVideoPath: stringOption(scOpts.cyclesVideoPath ?? args.cyclesVideoPath),
            cyclesStills: z
              .array(z.object({ label: z.string(), path: z.string() }))
              .optional()
              .parse(scOpts.cyclesStills ?? args.cyclesStills),
            maxInlineVideoBytes: numberOption(
              scOpts.maxInlineVideoBytes ?? args.maxInlineVideoBytes,
            ),
            title: typeof resolvedTitle === "string" ? resolvedTitle : undefined,
            htmlTemplatePath: typeof resolvedTemplate === "string" ? resolvedTemplate : undefined,
            minify: (scOpts.minify ?? args.minify) === true,
          });
          if (projectDir && (failedRunId || bypassReason)) {
            const roleInstance = "modeling_html_showcase_coder";
            const workerState = resolveReadyModelingRoleExecutors(
              repoRoot,
              roleInstance,
              workerConfigPath,
            );
            recordModelingRoleProvenance(
              projectDir,
              defaultBrainGatePort.evaluateRoleDispatchGate({
                projectId: resolveEffectiveProjectId(args, projectDir),
                role: "worker",
                roleInstance,
                action: "render_studio_still(build_html_showcase)",
                roleEnabled: workerState.enabled,
                readyExecutorIds: workerState.readyExecutorIds,
                usedPlatformRole: false,
                failedRunId,
                bypassReason,
                verifyFailedRunId: createFailedRunVerifier({
                  domain: "modeling",
                  projectId: resolveEffectiveProjectId(args, projectDir),
                  jobManager: asyncJobManager,
                  loadProvenance: () => loadModelingRoleProvenance(projectDir),
                }),
              }).provenance,
            );
          }
          return { data: built };
        }
        if (action === "render_scene") {
          return runRoleAction(
            args,
            "render_scene",
            async (signal) => {
              const outDir = resolveModelingOutputDir(
                "render_studio_still(render_scene)",
                args,
                "renders",
              );
              const rOpts = readOptionBag(args, "renderOptions");
              const rawCameras = rOpts.cameras ?? args.cameras;
              const rawClayPass = rOpts.clayPass ?? args.clayPass;
              const rawExportGlb = rOpts.exportGlbPath ?? args.exportGlbPath;
              const rawSaveBlend = rOpts.saveBlendPath ?? args.saveBlendPath;
              const hdriId = typeof args.hdriId === "string" ? args.hdriId : undefined;
              const hdriPath = hdriId
                ? resolveModelingPresetFile(
                    repoRoot,
                    "hdri",
                    findModelingPreset(repoRoot, "hdri", hdriId),
                  )
                : undefined;
              const rendered = await renderSceneViaDriver({
                repoRoot,
                projectDir: resolveOptionalProjectDir(args),
                projectId: typeof args.projectId === "string" ? args.projectId : undefined,
                scriptPath: path.resolve(String(args.scriptPath ?? "")),
                outDir,
                frames: Array.isArray(args.frames)
                  ? args.frames.filter((n): n is number => typeof n === "number")
                  : undefined,
                width: typeof args.width === "number" ? args.width : 1920,
                height: typeof args.height === "number" ? args.height : 1080,
                samples: typeof args.samples === "number" ? args.samples : undefined,
                engine:
                  args.engine === "CYCLES" || args.engine === "EEVEE" ? args.engine : undefined,
                device:
                  args.device === "auto" || args.device === "gpu" || args.device === "cpu"
                    ? args.device
                    : "auto",
                hdriPath,
                transparent: args.transparent === true,
                bloom: args.bloom === true,
                cameras:
                  rawCameras === "all"
                    ? "all"
                    : Array.isArray(rawCameras)
                      ? rawCameras.filter((c): c is string => typeof c === "string")
                      : undefined,
                clayPass: rawClayPass === true,
                exportGlbPath:
                  typeof rawExportGlb === "string" && rawExportGlb.trim()
                    ? path.resolve(rawExportGlb)
                    : undefined,
                exportParityPath: stringOption(rOpts.exportParityPath ?? args.exportParityPath),
                glbImageFormat: glbImageFormatOption(rOpts.glbImageFormat ?? args.glbImageFormat),
                glbImageQuality: numberOption(rOpts.glbImageQuality ?? args.glbImageQuality),
                resume: booleanOption(rOpts.resume ?? args.resume),
                signal,
                saveBlendPath:
                  typeof rawSaveBlend === "string" && rawSaveBlend.trim()
                    ? path.resolve(rawSaveBlend)
                    : undefined,
              });
              return {
                ok: rendered.ok,
                error: rendered.error,
                outputFilePath: rendered.renderedFrames[0],
                data: rendered,
                inlineImages:
                  args.returnImage !== false && rendered.renderedFrames[0]
                    ? [{ path: rendered.renderedFrames[0], mimeType: "image/png" }]
                    : undefined,
              };
            },
            "blender-3d",
          );
        }
        if (action === "render_sequence") {
          return runRoleAction(
            args,
            "render_sequence",
            async (signal) => {
              const rOpts = readOptionBag(args, "renderOptions");
              const outDir = resolveModelingOutputDir(
                "render_studio_still(render_sequence)",
                args,
                "renders",
              );
              const engine = rOpts.engine ?? args.engine;
              const device = rOpts.device ?? args.device;
              const hdriId = stringOption(rOpts.hdriId ?? args.hdriId);
              const rendered = await renderSequenceViaDriver({
                repoRoot,
                projectDir: resolveOptionalProjectDir(args),
                projectId: stringOption(args.projectId),
                scriptPath: stringOption(rOpts.scriptPath ?? args.scriptPath),
                blendPath: stringOption(rOpts.blendPath ?? args.blendPath),
                outDir,
                frameStart: numberOption(rOpts.frameStart ?? args.frameStart),
                frameEnd: numberOption(rOpts.frameEnd ?? args.frameEnd),
                step: numberOption(rOpts.step ?? args.step),
                width: numberOption(rOpts.width ?? args.width),
                height: numberOption(rOpts.height ?? args.height),
                samples: numberOption(rOpts.samples ?? args.samples),
                engine: engine === "CYCLES" || engine === "EEVEE" ? engine : undefined,
                device:
                  device === "auto" || device === "gpu" || device === "cpu" ? device : undefined,
                adaptiveThreshold: numberOption(rOpts.adaptiveThreshold ?? args.adaptiveThreshold),
                maxBounces: numberOption(rOpts.maxBounces ?? args.maxBounces),
                persistentData: booleanOption(rOpts.persistentData ?? args.persistentData),
                resume: booleanOption(rOpts.resume ?? args.resume),
                hdriPath: hdriId
                  ? resolveModelingPresetFile(
                      repoRoot,
                      "hdri",
                      findModelingPreset(repoRoot, "hdri", hdriId),
                    )
                  : undefined,
                transparent: booleanOption(rOpts.transparent ?? args.transparent),
                bloom: booleanOption(rOpts.bloom ?? args.bloom),
                encodeMp4Path: stringOption(rOpts.encodeMp4Path ?? args.encodeMp4Path),
                fps: numberOption(rOpts.fps ?? args.fps),
                crf: numberOption(rOpts.crf ?? args.crf),
                timeoutMs: numberOption(rOpts.timeoutMs ?? args.timeoutMs),
                signal,
              });
              const previewFrame = rendered.renderedFrames[0] ?? rendered.skippedFrames[0];
              return {
                ok: rendered.ok,
                error: rendered.error,
                outputFilePath: rendered.encodedMp4Path ?? previewFrame,
                data: rendered,
                inlineImages:
                  args.returnImage !== false && previewFrame
                    ? [{ path: previewFrame, mimeType: "image/png" }]
                    : undefined,
              };
            },
            "blender-3d",
          );
        }
        if (action === "turntable") {
          const outDir = resolveModelingOutputDir(
            "render_studio_still(turntable)",
            args,
            "renders",
          );
          const hdriId = typeof args.hdriId === "string" ? args.hdriId : undefined;
          const hdriPath = hdriId
            ? resolveModelingPresetFile(
                repoRoot,
                "hdri",
                findModelingPreset(repoRoot, "hdri", hdriId),
              )
            : undefined;
          const inputPath =
            typeof args.inputGlbPath === "string"
              ? path.resolve(args.inputGlbPath)
              : typeof args.presetModelId === "string"
                ? resolveModelingPresetFile(
                    repoRoot,
                    "models",
                    findModelingPreset(repoRoot, "models", args.presetModelId),
                  )
                : "";
          if (!inputPath) {
            throw new Error("turntable requires inputGlbPath or presetModelId");
          }
          const ttDir = path.join(outDir, platformShortId("turntable"));
          const res = await renderTurntableViaDriver({
            repoRoot,
            projectDir: resolveOptionalProjectDir(args),
            projectId: typeof args.projectId === "string" ? args.projectId : undefined,
            inputPath,
            outDir: ttDir,
            frames: typeof args.turntableFrames === "number" ? args.turntableFrames : 12,
            width: typeof args.width === "number" ? args.width : 1280,
            height: typeof args.height === "number" ? args.height : 720,
            samples: typeof args.samples === "number" ? args.samples : 16,
            engine: args.engine === "CYCLES" || args.engine === "EEVEE" ? args.engine : "EEVEE",
            device:
              args.device === "auto" || args.device === "gpu" || args.device === "cpu"
                ? args.device
                : "auto",
            hdriPath,
            elevation: typeof args.elevation === "number" ? args.elevation : 20,
            transparent: args.transparent === true,
            bloom: args.bloom === true,
          });
          return {
            data: res,
            inlineImages:
              args.returnImage !== false && res.renderedFrames[0]
                ? [{ path: res.renderedFrames[0], mimeType: "image/png" }]
                : undefined,
          };
        }
        if (action === "convert") {
          const rOpts = readOptionBag(args, "renderOptions");
          const outDir = resolveModelingOutputDir("render_studio_still(convert)", args, "outputs");
          const inputPath = path.resolve(String(args.inputGlbPath ?? ""));
          const outFilename =
            typeof args.outputFilename === "string" && args.outputFilename.trim()
              ? args.outputFilename.trim()
              : `${path.basename(inputPath, path.extname(inputPath))}-converted.glb`;
          const outputPath = resolveContainedPlatformPath(outDir, outFilename);
          const converted = await convertModelViaDriver({
            repoRoot,
            inputPath,
            outputPath,
            projectDir: resolveOptionalProjectDir(args),
            center: args.center === true,
            draco: args.draco === true,
            glbImageFormat: glbImageFormatOption(rOpts.glbImageFormat ?? args.glbImageFormat),
            glbImageQuality: numberOption(rOpts.glbImageQuality ?? args.glbImageQuality),
          });
          return { data: converted };
        }
        if (action === "render_batch") {
          const outDir = resolveModelingOutputDir(
            "render_studio_still(render_batch)",
            args,
            "renders",
          );
          const rawTasks = Array.isArray(args.tasks)
            ? (args.tasks as Record<string, unknown>[])
            : [];
          const summary = await runModelingBatch({
            outputDir:
              typeof args.batchDir === "string" && args.batchDir.trim()
                ? path.resolve(args.batchDir)
                : outDir,
            rows: rawTasks.map((t, idx) => ({
              itemId:
                typeof t.sceneId === "string"
                  ? t.sceneId
                  : typeof t.itemId === "string"
                    ? t.itemId
                    : `item_${idx + 1}`,
              payload: t,
            })),
            sharedConfig: {
              engine: args.engine,
              width: args.width,
              height: args.height,
              samples: args.samples,
            },
            concurrency: typeof args.maxConcurrency === "number" ? args.maxConcurrency : 1,
            resumeFromBatchDir:
              typeof args.resumeFromBatchDir === "string" ? args.resumeFromBatchDir : undefined,
            retryFailedOnly: args.retryFailedOnly === true,
            executeRow: async (row) => {
              const p = row.payload;
              if (typeof p.scriptPath === "string") {
                const rowDir = path.join(outDir, row.itemId.replace(/[^A-Za-z0-9._-]+/g, "_"));
                const r = await renderSceneViaDriver({
                  repoRoot,
                  scriptPath: path.resolve(p.scriptPath),
                  outDir: rowDir,
                  width: typeof p.width === "number" ? p.width : (args.width as number | undefined),
                  height:
                    typeof p.height === "number" ? p.height : (args.height as number | undefined),
                  samples:
                    typeof p.samples === "number"
                      ? p.samples
                      : (args.samples as number | undefined),
                  engine:
                    p.engine === "CYCLES" || p.engine === "EEVEE"
                      ? p.engine
                      : args.engine === "CYCLES" || args.engine === "EEVEE"
                        ? args.engine
                        : undefined,
                });
                return {
                  status: r.ok && r.renderedFrames[0] ? "succeeded" : "render_failed",
                  outputPath: r.renderedFrames[0],
                  errors: r.ok ? [] : [r.error ?? "Scene render failed"],
                };
              }
              if (typeof p.inputGlbPath === "string") {
                const rowFilename = `${row.itemId.replace(/[^A-Za-z0-9._-]+/g, "_")}.png`;
                const temp = makeTempTaskContext(
                  repoRoot,
                  adapter,
                  "modeling.render_still",
                  { ...args, ...p, outputFilename: rowFilename },
                  "image",
                  { model: path.resolve(p.inputGlbPath) },
                );
                try {
                  const res = await adapter.executeTask(temp.context);
                  const stagedPath = path.join(
                    temp.stagingDir,
                    res.submission.outputs[0]!.stagedRelativePath,
                  );
                  const finalPath = resolveContainedPlatformPath(outDir, rowFilename);
                  atomicWritePlatformFile(outDir, finalPath, fs.readFileSync(stagedPath));
                  return { status: "succeeded", outputPath: finalPath };
                } finally {
                  fs.rmSync(temp.workDir, { recursive: true, force: true });
                }
              }
              return {
                status: "validation_failed",
                errors: ["render_batch row requires scriptPath or inputGlbPath"],
              };
            },
          });
          return { data: summary };
        }
        const outputDir = resolveModelingOutputDir("render_studio_still", args, "renders");
        const filename =
          typeof args.outputFilename === "string"
            ? args.outputFilename
            : `${platformShortId("still")}.png`;
        const inputFiles: Record<string, string> = {};
        if (typeof args.inputGlbPath === "string") {
          inputFiles.model = args.inputGlbPath;
        }
        const temp = makeTempTaskContext(
          repoRoot,
          adapter,
          "modeling.render_still",
          { ...args, outputFilename: filename },
          "image",
          inputFiles,
        );
        try {
          const res = await adapter.executeTask(temp.context);
          const stagedPath = path.join(
            temp.stagingDir,
            res.submission.outputs[0]!.stagedRelativePath,
          );
          const finalPath = path.join(outputDir, filename);
          fs.copyFileSync(stagedPath, finalPath);
          return {
            data: { outputPath: finalPath, filename, logs: res.logs },
            inlineImages:
              args.returnImage !== false ? [{ path: finalPath, mimeType: "image/png" }] : undefined,
          };
        } finally {
          fs.rmSync(temp.workDir, { recursive: true, force: true });
        }
      },

      handoff_bundle: async (args) => {
        const action = String(args.action ?? "export");
        if (action === "export") {
          const glbPath = path.resolve(String(args.glbPath ?? ""));
          const inspection = inspectGlbFile(glbPath);
          const blueprintSvgPath =
            typeof args.blueprintSvgPath === "string" && args.blueprintSvgPath.trim()
              ? path.resolve(args.blueprintSvgPath)
              : undefined;
          let blueprintRelPath: string | undefined;
          const extraChecks: Array<{
            checkerId: string;
            verdict: "passed" | "failed" | "unavailable";
            summary: string;
            metrics: Record<string, unknown>;
          }> = [];
          if (blueprintSvgPath) {
            const svgCheck = validateSvgBlueprint(blueprintSvgPath, { isPath: true });
            const safeSvgName = path
              .basename(blueprintSvgPath.replaceAll("\\", "/"))
              .trim()
              .replace(/[^A-Za-z0-9._-]+/g, "-")
              .replace(/^[^A-Za-z0-9]+/, "");
            blueprintRelPath = `assets/${safeSvgName}`;
            extraChecks.push({
              checkerId: "modeling.svg_blueprint_verify",
              verdict: svgCheck.ok ? "passed" : "failed",
              summary: svgCheck.ok
                ? `Valid SVG blueprint (${svgCheck.primitiveCount} primitives)`
                : svgCheck.errors.join("; "),
              metrics: { ...svgCheck },
            });
          }
          const modelMeta = ModelingHandoffMetadataSchema.parse({
            inspection,
            ...(args.units === "m" || args.units === "cm" || args.units === "mm"
              ? { units: args.units }
              : {}),
            ...(args.upAxis === "Y" || args.upAxis === "Z" ? { upAxis: args.upAxis } : {}),
            ...(inspection.bounds ? { bounds: inspection.bounds } : {}),
            ...(inspection.triangleCount !== undefined
              ? { polycount: inspection.triangleCount }
              : {}),
            ...(inspection.animationNames?.length ? { animations: inspection.animationNames } : {}),
            ...(Array.isArray(args.lodPaths)
              ? { lodPaths: args.lodPaths.filter((p): p is string => typeof p === "string") }
              : {}),
            ...(typeof args.collisionShape === "string"
              ? { collisionShape: args.collisionShape }
              : {}),
            ...(inspection.dracoCompressed !== undefined
              ? { dracoCompressed: inspection.dracoCompressed }
              : {}),
            ...(blueprintRelPath ? { blueprintRelPath } : {}),
            ...(typeof args.bodyMaterialName === "string"
              ? { bodyMaterialName: args.bodyMaterialName }
              : {}),
            ...(typeof args.materialId === "string" ? { materialId: args.materialId } : {}),
          });
          const assets = [
            {
              sourcePath: glbPath,
              kind: "model_3d" as const,
              metadata: modelMeta,
            },
            ...(typeof args.previewImagePath === "string"
              ? [{ sourcePath: path.resolve(args.previewImagePath), kind: "image" as const }]
              : []),
            ...(blueprintSvgPath
              ? [
                  {
                    sourcePath: blueprintSvgPath,
                    kind: "document" as const,
                    metadata: { role: "blueprint_svg" },
                  },
                ]
              : []),
          ];
          const optProjectDir = resolveOptionalProjectDir(args);
          const projectId = resolveEffectiveProjectId(args, optProjectDir);
          const exported = exportHandoffBundle({
            outputDir: resolveModelingOutputDir("handoff_bundle(export)", args, "handoffs"),
            bundleId: typeof args.bundleId === "string" ? args.bundleId : undefined,
            title: typeof args.title === "string" ? args.title : "3D Model Handoff",
            producer: {
              domain: "modeling",
              projectId,
            },
            assets,
            checks: [
              {
                checkerId: "modeling.glb_verify",
                verdict: inspection.valid ? "passed" : "failed",
                summary: inspection.valid
                  ? `Valid GLB 2.0 (${inspection.meshCount} mesh(es))`
                  : inspection.errors.join("; "),
                metrics: { ...inspection },
              },
              ...extraChecks,
            ],
          });
          return { data: exported };
        }
        if (action === "import") {
          const imported = importHandoffBundle(String(args.bundlePath ?? ""));
          return { data: imported };
        }
        throw new Error(`Unknown handoff_bundle action '${action}'`);
      },

      modeling_project: async (args) => {
        const action = String(args.action ?? "status");
        if (action === "role_job_list") {
          const jobs = asyncJobManager.listJobs({
            projectId: stringOption(args.projectId),
            batchId: stringOption(args.batchId),
            limit: 50,
          });
          return { data: { count: jobs.length, jobs } };
        }
        if (action === "role_job_status") {
          const jobId = String(args.jobId ?? "");
          if (!jobId) throw new Error("role_job_status requires jobId");
          const job = asyncJobManager.getJob(jobId);
          if (!job) throw new Error(`Unknown worker job ${jobId}`);
          return { data: job };
        }
        if (action === "role_job_wait") {
          const jobId = stringOption(args.jobId);
          const batchId = stringOption(args.batchId);
          if (!jobId && !batchId) throw new Error("role_job_wait requires jobId or batchId");
          const ids = jobId
            ? [jobId]
            : asyncJobManager.listJobs({ batchId }).map((job) => job.jobId);
          if (!ids.length) throw new Error(`Unknown worker job batch ${batchId}`);
          const requestedTimeoutMs = numberOption(args.timeoutMs) ?? 25_000;
          const effectiveTimeoutMs = Math.max(
            0,
            Math.min(requestedTimeoutMs, MAX_ROLE_JOB_WAIT_MS),
          );
          const waitRes = await asyncJobManager.waitForJobs(ids, effectiveTimeoutMs);
          return {
            data: {
              ...waitRes,
              effectiveTimeoutMs,
              ...(requestedTimeoutMs > MAX_ROLE_JOB_WAIT_MS
                ? { timeoutClamped: true, maxTimeoutMs: MAX_ROLE_JOB_WAIT_MS }
                : {}),
              ...(!waitRes.completed ? { suggestedNextPollMs: 5_000 } : {}),
            },
          };
        }
        if (action === "role_job_cancel") {
          return { data: asyncJobManager.cancelJob(String(args.jobId ?? "")) };
        }
        if (action === "clear_cache") {
          return {
            data: clearModelingCache(dataRoot, {
              workerRuns: args.workerRuns === true,
              tempRenders: args.tempRenders !== false,
              dryRun: args.dryRun !== false,
            }),
          };
        }
        const { projectDir, projectId } = resolveProjectDir(`modeling_project(${action})`, args);
        const ledger = new ModelingJobLedger(projectDir);
        if (action === "init") {
          return { data: initModelingProject(projectDir, projectId) };
        }
        if (action === "status") {
          if (args.reconcileStale === true) ledger.reconcileStaleRunningJobs();
          const statePath = path.join(projectDir, "modeling", "state.json");
          const state = fs.statSync(statePath, { throwIfNoEntry: false })?.isFile()
            ? JSON.parse(fs.readFileSync(statePath, "utf8"))
            : undefined;
          const jobs = ledger.listJobs();
          const counts = {
            total: jobs.length,
            queued: jobs.filter((j) => j.status === "queued").length,
            running: jobs.filter((j) => j.status === "running").length,
            completed: jobs.filter((j) => j.status === "completed").length,
            failed: jobs.filter((j) => j.status === "failed").length,
            cancelled: jobs.filter((j) => j.status === "cancelled").length,
            approvedDrafts: jobs.filter((j) => j.draftVerdict === "approved").length,
          };
          let latestQc: unknown;
          try {
            latestQc = showModelingQc(projectDir);
          } catch {
            latestQc = undefined;
          }
          let latestReport: unknown;
          try {
            latestReport = showModelingReport(projectDir);
          } catch {
            latestReport = undefined;
          }
          const provenanceEntries = loadModelingRoleProvenance(projectDir);
          return {
            data: {
              projectDir,
              projectId,
              state,
              jobCounts: counts,
              latestQc,
              latestReport,
              visualReviews: loadModelingReviewHistory(projectDir),
              ...(provenanceEntries.length > 0
                ? {
                    roleProvenance: defaultBrainGatePort.summarizeRoleProvenance(provenanceEntries),
                  }
                : {}),
              previewReceipt: verifyModelingPreviewReceipt(projectDir),
            },
          };
        }
        if (action === "job_list") {
          if (args.reconcileStale === true) ledger.reconcileStaleRunningJobs();
          const filter = {
            ...(typeof args.track === "string"
              ? { track: ModelingJobTrackSchema.parse(args.track) }
              : {}),
            ...(typeof args.stage === "string"
              ? { stage: ModelingJobStageSchema.parse(args.stage) }
              : {}),
            ...(typeof args.status === "string"
              ? { status: ModelingJobStatusSchema.parse(args.status) }
              : {}),
            ...(typeof args.sceneId === "string" ? { sceneId: args.sceneId } : {}),
          };
          const jobs = ledger.listJobs(Object.keys(filter).length > 0 ? filter : undefined);
          return { data: { count: jobs.length, jobs } };
        }
        if (action === "job_status") {
          const jobId = String(args.jobId ?? "");
          const job = ledger.getJob(jobId);
          if (!job) throw new Error(`Modeling job '${jobId}' not found.`);
          return { data: job };
        }
        if (action === "job_cancel") {
          const jobId = String(args.jobId ?? "");
          return {
            data: ledger.cancelJob(
              jobId,
              typeof args.reason === "string" ? args.reason : "Cancelled by caller",
            ),
          };
        }
        if (action === "approve_draft") {
          const jobId = String(args.jobId ?? "");
          const verdict = ModelingDraftVerdictSchema.parse(args.verdict ?? "approved");
          if (verdict === "pending") {
            throw new Error("approve_draft verdict must be 'approved' or 'rejected'");
          }
          return {
            data: ledger.approveDraft(jobId, {
              verdict,
              notes: typeof args.notes === "string" ? args.notes : undefined,
            }),
          };
        }
        if (action === "build_report") {
          const reportRes = buildModelingReport({
            projectDir,
            projectId,
            reportId: typeof args.reportId === "string" ? args.reportId : undefined,
            handoffBundlePaths: Array.isArray(args.handoffBundlePaths)
              ? args.handoffBundlePaths.filter((p): p is string => typeof p === "string")
              : undefined,
            extraArtifactPaths: Array.isArray(args.extraArtifactPaths)
              ? args.extraArtifactPaths.filter((p): p is string => typeof p === "string")
              : undefined,
            notes: typeof args.notes === "string" ? args.notes : undefined,
          });
          if (args.cleanupBuild === true) {
            const cleanup = cleanupModelingProjectBuild(projectDir, {
              blendBackups: args.blendBackups !== false,
              tempFiles: args.tempFiles !== false,
              smokeRenders: args.smokeRenders !== false,
              rejectedDrafts: args.rejectedDrafts === true,
              failedJobsArtifacts: args.failedJobsArtifacts === true,
              orphanDerivedAssets: args.orphanDerivedAssets === true,
              dryRun: args.dryRun === true,
            });
            return { data: { ...reportRes, cleanup } };
          }
          return { data: reportRes };
        }
        if (action === "show_report") {
          return {
            data: showModelingReport(
              projectDir,
              typeof args.reportId === "string" ? args.reportId : undefined,
            ),
          };
        }
        if (action === "cleanup") {
          return {
            data: cleanupModelingProjectBuild(projectDir, {
              blendBackups: args.blendBackups !== false,
              tempFiles: args.tempFiles !== false,
              smokeRenders: args.smokeRenders !== false,
              rejectedDrafts: args.rejectedDrafts === true,
              failedJobsArtifacts: args.failedJobsArtifacts === true,
              orphanDerivedAssets: args.orphanDerivedAssets === true,
              dryRun: args.dryRun !== false,
            }),
          };
        }
        throw new Error(`Unknown modeling_project action '${action}'`);
      },
    };

  return {
    repoRoot,
    dataRoot,
    configPath,
    store,
    adapter,
    asyncJobManager,
    handlers,
    loadModelingResourceCards,
    close: () => store.close(),
  };
}

const MODELING_TOOL_DEFINITIONS = [
  {
    name: "modeling_env",
    description: "Plugins, resource cards, and role models.",
    inputSchema: z.object({
      action: z
        .enum([
          "info",
          "registry",
          "preflight",
          "configure",
          "list_models",
          "switch_model",
          "describe_resource",
        ])
        .default("info"),
      resourceId: z.string().optional(),
      config: z.record(z.string(), z.unknown()).optional(),
      target: z.enum(["auto", "local", "base"]).optional(),
      approveEnable: z.boolean().optional(),
      userApprovedEnableToggle: z.boolean().optional(),
      approvalNote: z.string().optional(),
      reason: z.string().optional(),
      scope: z
        .enum(["role_candidate", "executor", "role_last_used", "worker_allocation_set"])
        .optional(),
      role: PlatformSlotRoleSchema.optional(),
      candidateId: z.string().optional(),
      executorId: z.string().optional(),
      model: z.string().optional(),
      effort: z.enum(["low", "medium", "high", "xhigh", "max", "ultra"]).optional(),
      setAsLastUsed: z.boolean().optional(),
      allocationSet: z.array(WorkerAllocationSlotSchema).min(1).max(16).optional(),
      note: z.string().optional(),
      probeMode: z.enum(["fast", "live"]).optional(),
    }),
  },
  {
    name: "modeling_catalog",
    description: "Find presets and skills.",
    inputSchema: z.object({
      action: z.enum(["search", "list_skills", "read_skill"]).default("search"),
      source: z.enum(["models", "materials", "hdri", "blender-rigs"]).optional(),
      query: z.string().optional(),
      skillId: z.string().optional(),
      subPath: z.string().optional(),
      tier: z.enum(["role", "domain", "style", "platform"]).optional(),
      matchBrief: z.string().optional(),
    }),
  },
  {
    name: "modeling_ideation",
    description: "3D proposals and Director.",
    inputSchema: z
      .object({
        action: z.enum(["save", "get", "list", "select", "dispatch_director"]).default("list"),
        projectId: z.string().optional(),
        projectDir: z.string().optional(),
        bundleId: z.string().optional(),
        title: z.string().optional(),
        bundle: z.record(z.string(), z.unknown()).optional(),
        selectedProposalId: z.string().optional(),
        notes: z.string().optional(),
        directorMode: DirectorModeSchema.optional(),
        brief: z.string().optional(),
        userStyleNotes: z.string().optional(),
        attachments: z.array(z.string()).optional(),
        entryMode: z.enum(["ideation_then_refine", "direct_refine"]).optional(),
        executorId: z.string().optional(),
        model: z.string().optional(),
        effort: z.string().optional(),
        skills: z.array(z.string()).optional(),
        styleSkills: z.array(z.string()).optional(),
        autoMatchStyles: z.boolean().optional(),
        dryRun: z.boolean().optional(),
        async: z.boolean().optional(),
      })
      .passthrough(),
  },
  {
    name: "modeling_prompt",
    description: "Manage prompt specs.",
    inputSchema: z.object({
      action: z
        .enum(["evaluate", "compile", "expand_contract", "save", "get", "list"])
        .default("evaluate"),
      projectId: z.string().optional(),
      projectDir: z.string().optional(),
      specId: z.string().optional(),
      title: z.string().optional(),
      refinedSpecPath: z.string().optional(),
      spec: z.record(z.string(), z.unknown()).optional(),
      brief: z.record(z.string(), z.unknown()).optional(),
      bible: z.record(z.string(), z.unknown()).optional(),
    }),
  },
  {
    name: "generate_glb",
    description: "Build GLB models.",
    inputSchema: z.object({
      presetModelId: z.string().optional(),
      materialId: z.string().optional(),
      bpyScript: z.string().optional(),
      scultaScript: z.string().optional(),
      providerId: z.string().optional(),
      name: z.string().optional(),
      size: z.array(z.number()).length(3).optional(),
      projectId: z.string().optional(),
      projectDir: z.string().optional(),
      outputDir: z.string().optional(),
      outputFilename: z.string().optional(),
    }),
  },
  {
    name: "sculta_session",
    description: "Run or author Sculta recipes.",
    inputSchema: z
      .object({
        action: z
          .enum(["list_tools", "eval", "inspect", "export", "tx", "author_batch"])
          .default("list_tools"),
        arguments: z.record(z.string(), z.unknown()).optional(),
        tasks: z.array(z.record(z.string(), z.unknown())).optional(),
        allocationSet: z.array(z.record(z.string(), z.unknown())).optional(),
        maxConcurrency: z.number().int().positive().optional(),
        styleSkills: z.array(z.string()).optional(),
        dryRun: z.boolean().optional(),
        async: z.boolean().optional(),
        stageOnDryRun: z.boolean().optional(),
        projectId: z.string().optional(),
        projectDir: z.string().optional(),
        outputDir: z.string().optional(),
      })
      .passthrough(),
  },
  {
    name: "apply_material",
    description: "Embed PBR maps in GLB.",
    inputSchema: z.object({
      inputGlbPath: z.string().optional(),
      screenImagePath: z.string().optional(),
      presetModelId: z.string().optional(),
      materialId: z.string().min(1),
      bodyMaterialName: z.string().optional(),
      preserveSource: z.boolean().optional(),
      projectId: z.string().optional(),
      projectDir: z.string().optional(),
      outputDir: z.string().optional(),
      outputFilename: z.string().optional(),
    }),
  },
  {
    name: "inspect_glb",
    description: "Inspect, verify, and review.",
    inputSchema: z
      .object({
        action: z
          .enum([
            "glb",
            "info",
            "mesh_budget",
            "sculta_verify",
            "verify_blender_script",
            "verify_html_webgl",
            "preview_sheet",
            "verify_preview_receipt",
            "qc",
            "show_qc",
            "visual_review",
            "submit_review",
          ])
          .optional(),
        glbPath: z.string().optional(),
        inputGlbPath: z.string().optional(),
        blueprintSvgPath: z.string().optional(),
        scriptPath: z.string().optional(),
        scriptCode: z.string().optional(),
        htmlPath: z.string().optional(),
        htmlOptions: z.record(z.string(), z.unknown()).optional(),
        qcOptions: z.record(z.string(), z.unknown()).optional(),
        review: z.record(z.string(), z.unknown()).optional(),
        framePaths: z.array(z.string()).optional(),
        referenceImagePaths: z.array(z.string()).optional(),
        frameKinds: z.record(z.string(), z.string()).optional(),
        round: z.number().int().positive().optional(),
        previousIssues: z.array(z.string()).optional(),
        skills: z.array(z.string()).optional(),
        styleSkills: z.array(z.string()).optional(),
        autoMatchStyles: z.boolean().optional(),
        renderLogs: z.string().optional(),
        contentHash: z.string().optional(),
        polycountBudget: z.number().int().positive().optional(),
        maxTextureDimensionBudget: z.number().int().positive().optional(),
        requireUv: z.boolean().optional(),
        requireTextures: z.boolean().optional(),
        requireBlueprintSvg: z.boolean().optional(),
        composeContactSheet: z.boolean().optional(),
        compiledSpecPath: z.string().optional(),
        requireQcPass: z.boolean().optional(),
        evidence: z.record(z.string(), z.unknown()).optional(),
        brief: z.string().optional(),
        styleFidelityChecks: z.array(z.string()).optional(),
        qcPassed: z.boolean().optional(),
        executorId: z.string().optional(),
        model: z.string().optional(),
        effort: z.string().optional(),
        dryRun: z.boolean().optional(),
        async: z.boolean().optional(),
        smokeRender: z.boolean().optional(),
        frames: z.array(z.number().int().positive()).optional(),
        width: z.number().int().positive().optional(),
        height: z.number().int().positive().optional(),
        samples: z.number().int().positive().optional(),
        engine: z.enum(["EEVEE", "CYCLES"]).optional(),
        device: z.enum(["auto", "gpu", "cpu"]).optional(),
        projectId: z.string().optional(),
        projectDir: z.string().optional(),
        outputDir: z.string().optional(),
        outputFilename: z.string().optional(),
        returnImage: z.boolean().optional(),
      })
      .passthrough(),
  },
  {
    name: "render_studio_still",
    description: "Author and render scenes.",
    inputSchema: z
      .object({
        action: z
          .enum([
            "still",
            "author_scene",
            "author_batch",
            "author_html_showcase",
            "build_html_showcase",
            "render_scene",
            "render_sequence",
            "turntable",
            "convert",
            "render_batch",
          ])
          .optional(),
        inputGlbPath: z.string().optional(),
        showcaseOptions: z.record(z.string(), z.unknown()).optional(),
        renderOptions: z.record(z.string(), z.unknown()).optional(),
        screenImagePath: z.string().optional(),
        presetModelId: z.string().optional(),
        scriptPath: z.string().optional(),
        sceneId: z.string().optional(),
        brief: z.string().optional(),
        taskBrief: z.string().optional(),
        common3dPath: z.string().optional(),
        storyboardSnapshotPath: z.string().optional(),
        compiledSpecPath: z.string().optional(),
        skills: z.array(z.string()).optional(),
        styleSkills: z.array(z.string()).optional(),
        autoMatchStyles: z.boolean().optional(),
        attachments: z.array(z.string()).optional(),
        tasks: z.array(z.record(z.string(), z.unknown())).optional(),
        allocationSet: z.array(WorkerAllocationSlotSchema).min(1).max(16).optional(),
        maxConcurrency: z.number().int().positive().optional(),
        batchDir: z.string().optional(),
        resumeFromBatchDir: z.string().optional(),
        retryFailedOnly: z.boolean().optional(),
        center: z.boolean().optional(),
        draco: z.boolean().optional(),
        turntableFrames: z.number().int().positive().optional(),
        executorId: z.string().optional(),
        model: z.string().optional(),
        effort: z.string().optional(),
        smokeRender: z.boolean().optional(),
        dryRun: z.boolean().optional(),
        async: z.boolean().optional(),
        frames: z.array(z.number().int().positive()).optional(),
        engine: z.enum(["EEVEE", "CYCLES"]).optional(),
        device: z.enum(["auto", "gpu", "cpu"]).optional(),
        bloom: z.boolean().optional(),
        hdriId: z.string().optional(),
        transparent: z.boolean().optional(),
        productStudio: z.boolean().optional(),
        placement: z.enum(["center", "right", "left", "lower"]).optional(),
        azimuth: z.number().optional(),
        elevation: z.number().optional(),
        width: z.number().int().positive().optional(),
        height: z.number().int().positive().optional(),
        samples: z.number().int().positive().optional(),
        projectId: z.string().optional(),
        projectDir: z.string().optional(),
        outputDir: z.string().optional(),
        outputFilename: z.string().optional(),
        returnImage: z.boolean().optional(),
      })
      .passthrough(),
  },
  {
    name: "handoff_bundle",
    description: "Exchange 3D handoff bundles.",
    inputSchema: z.object({
      action: z.enum(["export", "import"]).default("export"),
      glbPath: z.string().optional(),
      previewImagePath: z.string().optional(),
      blueprintSvgPath: z.string().optional(),
      units: z.enum(["m", "cm", "mm"]).optional(),
      upAxis: z.enum(["Y", "Z"]).optional(),
      materialId: z.string().optional(),
      collisionShape: z.enum(["none", "box", "sphere", "capsule", "convex", "trimesh"]).optional(),
      lodPaths: z.array(z.string()).optional(),
      bodyMaterialName: z.string().optional(),
      bundlePath: z.string().optional(),
      bundleId: z.string().optional(),
      projectId: z.string().optional(),
      projectDir: z.string().optional(),
      title: z.string().optional(),
      outputDir: z.string().optional(),
    }),
  },
  {
    name: "modeling_project",
    description: "Projects, jobs, reports, cleanup.",
    inputSchema: z.object({
      action: z
        .enum([
          "init",
          "status",
          "job_list",
          "job_status",
          "job_cancel",
          "role_job_list",
          "role_job_status",
          "role_job_wait",
          "role_job_cancel",
          "approve_draft",
          "build_report",
          "show_report",
          "cleanup",
          "clear_cache",
        ])
        .default("status"),
      projectId: z.string().optional(),
      projectDir: z.string().optional(),
      jobId: z.string().optional(),
      batchId: z.string().optional(),
      timeoutMs: z.number().int().positive().optional(),
      sceneId: z.string().optional(),
      track: ModelingJobTrackSchema.optional(),
      stage: ModelingJobStageSchema.optional(),
      status: ModelingJobStatusSchema.optional(),
      verdict: z.enum(["approved", "rejected"]).optional(),
      reason: z.string().optional(),
      notes: z.string().optional(),
      reconcileStale: z.boolean().optional(),
      reportId: z.string().optional(),
      handoffBundlePaths: z.array(z.string()).optional(),
      extraArtifactPaths: z.array(z.string()).optional(),
      cleanupBuild: z.boolean().optional(),
      blendBackups: z.boolean().optional(),
      tempFiles: z.boolean().optional(),
      smokeRenders: z.boolean().optional(),
      rejectedDrafts: z.boolean().optional(),
      failedJobsArtifacts: z.boolean().optional(),
      orphanDerivedAssets: z.boolean().optional(),
      workerRuns: z.boolean().optional(),
      tempRenders: z.boolean().optional(),
      dryRun: z.boolean().optional(),
    }),
  },
] satisfies Omit<DomainToolSpec, "handler">[];

export const MODELING_TOOL_HELP: Record<string, ModelingToolHelpEntry> = Object.fromEntries(
  MODELING_TOOL_DEFINITIONS.map((definition) => [
    definition.name,
    describeZodToolSchema(definition),
  ]),
);

export function createModelingToolSpecs(
  ctx: ReturnType<typeof createModelingHandlers>,
): DomainToolSpec[] {
  return MODELING_TOOL_DEFINITIONS.map((definition) => ({
    ...definition,
    handler: ctx.handlers[definition.name]!,
  }));
}

export function createModelingMcpServer(options: ModelingServerOptions) {
  const ctx = createModelingHandlers(options);
  const server = new McpServer(
    { name: "agentforge-modeling", version: "0.1.0" },
    {
      instructions:
        "Standalone 3D Modeling MCP (Blender Cycles/bpy, internalized Sculta MCP, PBR materials, GLB verify, 3D prompt enrichment, ideation, and handoff bundles). Style-neutral by default.",
    },
  );

  const toolSpecs = createModelingToolSpecs(ctx);
  bindDomainToolsToMcpServer(server, toolSpecs);

  server.registerResource(
    "modeling-resource-cards",
    "videocreator://resource-cards",
    { mimeType: "application/json" },
    (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: "application/json",
          text: JSON.stringify(
            { schemaVersion: 1, domain: "modeling", cards: ctx.loadModelingResourceCards() },
            null,
            2,
          ),
        },
      ],
    }),
  );
  server.registerResource(
    "modeling-skills",
    "videocreator://skills",
    { mimeType: "application/json" },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: "application/json",
          text: JSON.stringify(
            (await ctx.handlers.modeling_catalog!({ action: "list_skills" })).data,
            null,
            2,
          ),
        },
      ],
    }),
  );
  server.registerResource(
    "modeling-presets",
    "videocreator://modeling-presets",
    { mimeType: "application/json" },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: "application/json",
          text: JSON.stringify(
            (await ctx.handlers.modeling_catalog!({ action: "search" })).data,
            null,
            2,
          ),
        },
      ],
    }),
  );

  const originalClose = server.close.bind(server);
  server.close = async () => {
    try {
      await originalClose();
    } finally {
      ctx.close();
    }
  };

  return { server, ctx, toolSpecs };
}
