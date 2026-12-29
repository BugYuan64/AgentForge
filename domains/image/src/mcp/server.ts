import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { resolvePlatformDataRoot } from "../../../../platform/config/dataRoot.js";
import { DomainPluginRegistryFileSchema } from "../../../../platform/config/registryCore.js";
import {
  loadDomainSliceRegistry,
  saveDomainSliceRegistry,
} from "../../../../platform/config/registryKernel.js";
import {
  isSkillDisabled,
  isToolDisabled,
  ResourceDisabledError,
  ResourceFallbackExhaustedError,
} from "../../../../platform/config/runtimeContext.js";
import {
  HandoffCheckReceiptSchema,
  ImageHandoffMetadataSchema,
} from "../../../../platform/contracts/handoff.js";
import {
  AssetPackPluginSchema,
  allImageProviders,
  CompiledPromptPackageSchema,
  CreationModeSchema,
  CreativeProposalBundleSchema,
  type DiffusionProviderPlugin,
  DirectorModeSchema,
  EntityIdSchema,
  evaluateProposalBundleRichness,
  ImageGenerationStageSchema,
  ImagePromptSpecSchema,
  ImageQualitySchema,
  ImageResolutionTierSchema,
  MetaPromptBriefSchema,
  PlatformExecutorEffortSchema,
  PlatformImageScorecardSchema,
  PlatformSlotRoleSchema,
  PlatformVisualEvidenceBundleSchema,
  ProjectBibleSchema,
  PromptEntryModeSchema,
  RoleModelSwitchRequestSchema,
  RoleModelSwitchScopeSchema,
  ToolchainPluginSchema,
  WorkerAllocationSlotSchema,
} from "../../../../platform/contracts/index.js";
import { removeActiveJobLease, writeActiveJobLease } from "../../../../platform/core/activeJobs.js";
import { exportHandoffBundle, importHandoffBundle } from "../../../../platform/core/handoff.js";
import { platformShortId, sha256FileStream } from "../../../../platform/core/hash.js";
import { resolveContainedPlatformPath } from "../../../../platform/core/paths.js";
import { isPathInsideDir, resolveUserProjectDir } from "../../../../platform/core/projectRoots.js";
import {
  acquireSharedProviderSlot,
  classifyProviderNodeFailure,
  getSharedProviderInFlight,
  isSharedProviderDegraded,
  markSharedProviderDegraded,
  markSharedProviderHealthy,
  type ProviderPoolNode,
  ProviderPoolTracker,
  selectLeastUtilizedProvider,
} from "../../../../platform/core/providerPool.js";
import { PlatformStore } from "../../../../platform/core/store.js";
import "../../../../platform/drivers/chromiumDriver.js";
import "../../../../resources/src/index.js";
import { defaultRoleExecutorRegistry } from "../../../../platform/executors/builtin/index.js";
import { defaultWorkerCircuitBreaker } from "../../../../platform/executors/circuitBreaker.js";
import {
  bindDomainToolsToMcpServer,
  type DomainToolSpec,
} from "../../../../platform/mcp/domainCliRunner.js";
import { extractPlatformImageVisualTokens } from "../../../../platform/media-utils/imageMetrics.js";
import {
  defaultToolDriverRegistry,
  type ToolProbeReport,
} from "../../../../platform/plugins/toolDriver.js";
import { compilePromptSpec } from "../../../../platform/prompt/compiler.js";
import {
  buildMetaPromptExpansionContract,
  evaluateMetaPromptEnrichment,
} from "../../../../platform/prompt/methodology.js";
import {
  isUnifiedResourceRegistryOverride,
  pluginRegistryToUnifiedResources,
} from "../../../../platform/resources/migration.js";
import { defaultResourcePluginRegistry } from "../../../../platform/resources/registry.js";
import {
  buildCardInputFromAssetPack,
  buildCardInputFromExecutor,
  buildCardInputFromToolchain,
  buildCardInputFromUnifiedEntry,
  buildResourceCardDetail,
  buildResourceCardSummary,
  describeResourceFromConfig,
  type ResourceCardProbeSummary,
  type ResourceCardSummary,
} from "../../../../platform/resources/resourceCard.js";
import { loadUnifiedResourceRegistry } from "../../../../platform/resources/storage.js";
import {
  buildRoleExecutionRoster,
  createFailedRunVerifier,
  defaultBrainGatePort,
  defaultDirectorRolePort,
  defaultVisualReviewerRolePort,
  listRoleModelCatalog,
  switchRoleModel,
} from "../../../../platform/roles/index.js";
import {
  PersistedWorkerJobManager,
  summarizeAsyncRoleJob,
} from "../../../../platform/roles/shared/asyncJobs.js";
import { loadPlatformRoleSlotConfig } from "../../../../platform/roles/shared/slotConfig.js";
import {
  discoverDomainSkills,
  groupSkillsByTier,
  readDomainSkill,
} from "../../../../platform/skills/loader.js";
import { matchDomainStyleSkills } from "../../../../platform/skills/resolver.js";
import {
  parsePixelSize,
  resolveImageRequestResolution,
} from "../../../../resources/src/imageProviders/resolution.js";
import {
  compareImages,
  composeContactSheet,
  compositeOverlayImage,
  cropOrResizeImage,
  extractParallaxLayers,
  fitAspectImage,
  ImageCompositeOptionsSchema,
  ImageContactSheetOptionsSchema,
  ImageCropResizeOptionsSchema,
  ImageFitAspectOptionsSchema,
  ImageParallaxOptionsSchema,
  ImageRemoveBackgroundOptionsSchema,
  ImageTrimBorderOptionsSchema,
  ImageUpscaleOptionsSchema,
  removeBackgroundImage,
  renderHtmlToImage,
  trimBorderImage,
  upscaleImage,
} from "../imageEdit.js";
import {
  computeImageCacheKey,
  ImageDefaultsStore,
  ImageJobLedger,
  ImageJobStatusSchema,
} from "../imageJobLedger.js";
import { ImageQcOptionsSchema, runImageMachineQc } from "../imageQc.js";
import {
  extractTemplateSafeZones,
  ImageRenderTemplateOptionsSchema,
  listImageFonts,
  listImageTemplates,
  listStyleAnchors,
  renderImageTemplateAsset,
} from "../imageTemplates.js";
import {
  dispatchImageTemplateWorkerBatch,
  ImageTemplateWorkerTaskInputSchema,
} from "../imageWorkers.js";
import {
  ImageAppliedReferenceSchema,
  ImageApprovalStatusSchema,
  type ImageAssetRecord,
  ImageDroppedReferenceSchema,
  type ImageProjectState,
  type ImageQcReport,
  ImageSeriesPageSchema,
  ImageWorkspace,
  loadImageRoleProvenance,
  recordImageRoleProvenance,
} from "../imageWorkspace.js";
import {
  buildImageProviderCardInput,
  describeImageProviderCard,
  generateImageWithProvider,
  ImageFitModeSchema,
  type ImageReferenceInput,
  normalizeImageProviders,
  probeImageProviders,
} from "../providers/imageGen.js";
import "../resourceSubscription.js";
import "../roleProfiles.js";

export interface ImageServerOptions {
  repoRoot: string;
  dataRoot?: string;
  configPath?: string;
}

export interface ImageToolOutcome {
  data: unknown;
  inlineImages?: Array<{ path: string; mimeType?: string }>;
}

type ImageHandler = (
  args: Record<string, unknown>,
  signal?: AbortSignal,
) => Promise<ImageToolOutcome>;

const textList = z.array(z.string());
const textMap = z.record(z.string(), z.string());
const unknownMap = z.record(z.string(), z.unknown());
const reviewVerdict = z.enum(["approve", "revise", "needs_brain_visual_review"]);
const reviewScores = z.record(z.string(), z.number().min(0).max(10));
const nonempty = z.string().min(1);
const dimension = z.number().int().positive();
const generationResolutionArgs = {
  stage: ImageGenerationStageSchema.optional(),
  resolutionTier: ImageResolutionTierSchema.optional(),
  quality: ImageQualitySchema.optional(),
  sizeOverride: nonempty.optional(),
};
const imageToolPools = ["mediaTools", "browserCapture"] as const;

function resourceProbeSummary(probe: Omit<ToolProbeReport, "toolId">): ResourceCardProbeSummary {
  return {
    available: probe.available,
    status: probe.status,
    resolvedPath: probe.resolvedPath?.slice(0, 500),
    detail: probe.detail.slice(0, 400),
  };
}
const projectArgs = z.object({
  projectId: EntityIdSchema.optional(),
  projectDir: nonempty.optional(),
});
const roleDispatchArgs = z.object({
  candidateId: nonempty.optional(),
  executorId: nonempty.optional(),
  model: nonempty.optional(),
  effort: nonempty.optional(),
  timeoutSec: z.number().positive().optional(),
  skills: textList.optional(),
  styleSkills: textList.optional(),
  dryRun: z.boolean().optional(),
});

const structuredReferenceArg = z
  .object({
    assetId: EntityIdSchema.optional(),
    sourcePath: nonempty.optional(),
    role: z.string().min(1).max(64).default("style_reference"),
    label: z.string().max(120).optional(),
    gridCell: z.string().max(32).optional(),
    notes: z.string().max(300).optional(),
  })
  .refine((v) => Boolean(v.assetId) !== Boolean(v.sourcePath), "Pass assetId or sourcePath");

const batchGenerateItemArg = z.object({
  prompt: nonempty,
  promptSpecId: EntityIdSchema.optional(),
  compiledPromptContext: CompiledPromptPackageSchema.optional(),
  negativePrompt: z.string().optional(),
  providerId: nonempty.optional(),
  width: dimension.optional(),
  height: dimension.optional(),
  ...generationResolutionArgs,
  model: nonempty.optional(),
  seed: z.number().int().optional(),
  role: z.string().min(1).max(64).optional(),
  styleAnchorId: z.string().min(1).max(120).optional(),
  assetId: EntityIdSchema.optional(),
  referenceAssetIds: z.array(EntityIdSchema).max(8).optional(),
  referencePaths: z.array(nonempty).max(8).optional(),
  references: z.array(structuredReferenceArg).max(16).optional(),
  allowFallback: z.boolean().optional(),
  allowDropExcessRefs: z.boolean().optional(),
  fitMode: ImageFitModeSchema.optional(),
  seriesPage: z.number().int().positive().max(64).optional(),
  notes: z.string().optional(),
});

function reviewHasBlockingIssues(review: Record<string, unknown>): boolean {
  return (
    (Array.isArray(review.blockingIssues) && review.blockingIssues.length > 0) ||
    (Array.isArray(review.issues) && review.issues.some((issue) => issue?.severity === "blocking"))
  );
}

function isTransientImageError(error: unknown): boolean {
  const isTransient = (message: string) =>
    !/AbortError|CONTENT_FILTERED|EEXIST/i.test(message) &&
    /\b(?:429|50[234])\b|rate[_\s-]?limit|timeout|fetch failed|econnreset|etimedout/i.test(message);
  if (error instanceof ResourceFallbackExhaustedError) {
    return (
      error.attemptedEnabled.length > 0 &&
      error.attemptedEnabled.every(({ error }) => isTransient(error))
    );
  }
  if (!(error instanceof Error)) return isTransient(String(error));
  const cause = error.cause;
  const code = "code" in error ? String(error.code) : "";
  return isTransient(
    [error.name, code, error.message, cause instanceof Error ? cause.message : ""].join(" "),
  );
}

// Machine QC only needs the snapshot and path when called with persist: false.
class StagedImageQcWorkspace extends ImageWorkspace {
  constructor(
    workspace: ImageWorkspace,
    private readonly snapshot: ImageProjectState,
    private readonly stagedPath: string,
  ) {
    super(workspace.dataRoot, workspace.repoRoot);
  }

  override loadProject(): ImageProjectState {
    return this.snapshot;
  }

  override resolveAssetPath(): string {
    return this.stagedPath;
  }
}

const schemas = {
  image_env: z.object({
    projectId: EntityIdSchema.optional(),
    action: z
      .enum([
        "info",
        "describe_resource",
        "preflight",
        "registry",
        "configure",
        "list_models",
        "switch_model",
      ])
      .default("info"),
    resourceId: nonempty.optional(),
    detail: z.enum(["summary", "full"]).optional(),
    config: unknownMap.optional(),
    target: z.enum(["local", "base", "auto"]).optional(),
    approveEnable: z.boolean().optional(),
    userApprovedEnableToggle: z.boolean().optional(),
    approvalNote: z.string().optional(),
    reason: z.string().optional(),
    probeMode: z.enum(["live", "fast"]).optional(),
    scope: RoleModelSwitchScopeSchema.optional(),
    role: PlatformSlotRoleSchema.optional(),
    candidateId: nonempty.optional(),
    executorId: nonempty.optional(),
    model: nonempty.optional(),
    effort: PlatformExecutorEffortSchema.optional(),
    setAsLastUsed: z.boolean().optional(),
    allocationSet: z.array(WorkerAllocationSlotSchema).optional(),
    note: z.string().optional(),
  }),
  image_catalog: z.object({
    projectId: EntityIdSchema.optional(),
    action: z
      .enum([
        "list_skills",
        "read_skill",
        "list_providers",
        "provider_capabilities",
        "list_templates",
        "list_style_anchors",
        "list_fonts",
      ])
      .default("list_skills"),
    providerId: nonempty.optional(),
    skillId: nonempty.optional(),
    subPath: nonempty.optional(),
    tier: z.enum(["role", "domain", "style", "platform"]).optional(),
    matchBrief: z.string().min(1).max(2000).optional(),
    query: z.string().min(1).max(200).optional(),
    presetId: nonempty.optional(),
  }),
  image_ideation: projectArgs.merge(roleDispatchArgs).extend({
    action: z.enum(["save", "get", "list", "select", "dispatch_director"]).default("list"),
    bundle: unknownMap.optional(),
    bundleId: EntityIdSchema.optional(),
    title: nonempty.optional(),
    selectedProposalId: nonempty.optional(),
    notes: z.string().optional(),
    brief: nonempty.optional(),
    directorMode: DirectorModeSchema.optional(),
    entryMode: PromptEntryModeSchema.optional(),
    userStyleNotes: z.string().optional(),
    contextFiles: textMap.optional(),
    capabilitiesSnapshot: z.unknown(),
    attachments: textList.optional(),
    async: z.boolean().optional(),
    directorRunId: z.string().max(120).optional(),
    bypassReason: z.string().max(500).optional(),
    bypassRoleReason: z.string().max(500).optional(),
    failedRunId: z.string().max(120).optional(),
  }),
  image_prompt: projectArgs.extend({
    action: z
      .enum(["expand_contract", "evaluate", "compile_spec", "save", "get", "list"])
      .default("evaluate"),
    brief: unknownMap.optional(),
    spec: unknownMap.optional(),
    bible: unknownMap.optional(),
    specId: EntityIdSchema.optional(),
    title: nonempty.optional(),
    expectedRevision: z.number().int().nonnegative().optional(),
  }),
  image_project: projectArgs.extend({
    action: z
      .enum([
        "create",
        "get",
        "list",
        "status",
        "set_visual_bible",
        "series_upsert",
        "series_bind_page",
        "job_list",
        "job_status",
        "job_cancel",
        "role_job_list",
        "role_job_status",
        "role_job_wait",
        "role_job_cancel",
        "build_report",
        "show_report",
        "cleanup",
        "clear_cache",
      ])
      .default("list"),
    title: nonempty.optional(),
    name: nonempty.optional(),
    width: dimension.optional(),
    height: dimension.optional(),
    creationMode: CreationModeSchema.optional(),
    proposalBundleId: EntityIdSchema.optional(),
    proposalOptionId: z.string().min(1).max(80).optional(),
    promptSpecId: EntityIdSchema.optional(),
    visualBible: unknownMap.optional(),
    seriesId: EntityIdSchema.optional(),
    targetCount: z.number().int().min(1).max(64).optional(),
    aspectRatio: z
      .string()
      .regex(/^\d+:\d+$/)
      .optional(),
    overviewAssetId: EntityIdSchema.optional(),
    overviewConfirmed: z.boolean().optional(),
    canaryPages: z.array(z.number().int().positive().max(64)).max(16).optional(),
    pages: z.array(ImageSeriesPageSchema).max(64).optional(),
    pageIndex: z.number().int().positive().max(64).optional(),
    assetId: EntityIdSchema.optional(),
    role: z.string().max(120).optional(),
    exactCopy: z.array(z.string().max(400)).max(24).optional(),
    pageStatus: z.enum(["pending", "draft", "approved", "rejected"]).optional(),
    notes: z.string().max(1000).optional(),
    jobId: z.string().min(1).max(120).optional(),
    batchId: z.string().min(1).max(120).optional(),
    timeoutMs: z.number().int().positive().max(120_000).optional(),
    jobStatus: ImageJobStatusSchema.optional(),
    limit: z.number().int().min(1).max(200).optional(),
    reason: z.string().max(500).optional(),
    cleanupBuild: z.boolean().optional(),
    dryRun: z.boolean().optional(),
    expertRuns: z.boolean().optional(),
    tempDirs: z.boolean().optional(),
    rejectedDrafts: z.boolean().optional(),
  }),
  image_qc_and_handoff: projectArgs.merge(roleDispatchArgs).extend({
    action: z.enum([
      "inspect_tokens",
      "verify_qc",
      "visual_review",
      "submit_review",
      "approve_asset",
      "export_handoff",
      "import_handoff",
    ]),
    assetId: EntityIdSchema.optional(),
    assetIds: z.array(EntityIdSchema).min(1).max(64).optional(),
    imagePath: nonempty.optional(),
    evidence: unknownMap.optional(),
    brief: z.string().optional(),
    requireQcPass: z.boolean().optional(),
    ...ImageQcOptionsSchema.omit({ assetIds: true }).partial().shape,
    verdict: reviewVerdict.optional(),
    approvalStatus: ImageApprovalStatusSchema.optional(),
    summary: z.string().max(2000).optional(),
    scores: reviewScores.optional(),
    imageScorecard: reviewScores.optional(),
    blockingIssues: textList.optional(),
    warnings: textList.optional(),
    reviewer: z.string().max(120).optional(),
    bypassReason: z.string().max(500).optional(),
    failedRunId: z.string().max(120).optional(),
    async: z.boolean().optional(),
    bundleId: EntityIdSchema.optional(),
    bundlePath: nonempty.optional(),
    title: z.string().min(1).max(160).optional(),
    notes: z.string().max(1000).optional(),
    outputDir: nonempty.optional(),
    metadata: unknownMap.optional(),
    checks: z.array(HandoffCheckReceiptSchema).max(32).optional(),
    allowUnapproved: z.boolean().default(false),
    requirePassedChecks: z.boolean().optional(),
  }),
  image_edit: projectArgs.extend({
    action: z.enum([
      "crop",
      "upscale",
      "fit_aspect",
      "trim_border",
      "remove_background",
      "composite",
      "extract_parallax_layers",
      "contact_sheet",
      "compare",
    ]),
    returnImage: z.boolean().optional(),
    ...ImageCropResizeOptionsSchema.partial().shape,
    ...ImageUpscaleOptionsSchema.pick({ sharpen: true }).shape,
    ...ImageFitAspectOptionsSchema.pick({ mode: true, padColor: true, quality: true }).partial()
      .shape,
    ...ImageTrimBorderOptionsSchema.pick({ limit: true, round: true }).partial().shape,
    ...ImageRemoveBackgroundOptionsSchema.pick({
      method: true,
      keyColor: true,
      similarity: true,
      blend: true,
    }).partial().shape,
    ...ImageCompositeOptionsSchema.pick({
      overlayAssetId: true,
      x: true,
      y: true,
      overlayWidth: true,
      overlayHeight: true,
      opacity: true,
    }).partial().shape,
    ...ImageParallaxOptionsSchema.pick({ featherPx: true, outputPrefix: true }).shape,
    ...ImageContactSheetOptionsSchema.partial().shape,
    assetIdA: EntityIdSchema.optional(),
    assetIdB: EntityIdSchema.optional(),
  }),
  image_generate: projectArgs.extend({
    action: z
      .enum([
        "generate",
        "batch_generate",
        "import",
        "render_html",
        "render_template",
        "author_batch",
      ])
      .default("generate"),
    providerId: nonempty.optional(),
    prompt: nonempty.optional(),
    promptSpecId: batchGenerateItemArg.shape.promptSpecId,
    compiledPromptContext: batchGenerateItemArg.shape.compiledPromptContext,
    negativePrompt: z.string().optional(),
    width: dimension.optional(),
    height: dimension.optional(),
    ...generationResolutionArgs,
    model: nonempty.optional(),
    seed: z.number().int().optional(),
    role: z.string().min(1).max(64).optional(),
    styleAnchorId: z.string().min(1).max(120).optional(),
    assetId: EntityIdSchema.optional(),
    referenceAssetIds: z.array(EntityIdSchema).max(8).optional(),
    referencePaths: z.array(nonempty).max(8).optional(),
    references: z.array(structuredReferenceArg).max(16).optional(),
    allowFallback: z.boolean().optional(),
    allowDropExcessRefs: batchGenerateItemArg.shape.allowDropExcessRefs,
    fitMode: ImageFitModeSchema.optional(),
    useCache: z.boolean().optional(),
    persistDefaults: z.boolean().optional(),
    seriesPage: z.number().int().positive().max(64).optional(),
    jobId: z.string().min(1).max(120).optional(),
    appliedReferences: z.array(ImageAppliedReferenceSchema).max(16).optional(),
    droppedReferences: z.array(ImageDroppedReferenceSchema).max(16).optional(),
    sourcePath: nonempty.optional(),
    promptHash: z
      .string()
      .regex(/^[a-f0-9]{64}$/i)
      .optional(),
    notes: z.string().optional(),
    htmlContent: nonempty.optional(),
    url: z.string().url().optional(),
    waitMs: z.number().int().min(0).max(60_000).optional(),
    deviceScaleFactor: z.number().min(1).max(3).optional(),
    omitBackground: z.boolean().optional(),
    filename: z
      .string()
      .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,62}\.png$/i)
      .optional(),
    ...ImageRenderTemplateOptionsSchema.pick({
      presetId: true,
      props: true,
      imageAssetId: true,
      fontId: true,
    }).partial().shape,
    items: z.array(batchGenerateItemArg).min(1).max(32).optional(),
    buildContactSheet: z.boolean().optional(),
    tasks: z.array(ImageTemplateWorkerTaskInputSchema).min(1).max(32).optional(),
    maxConcurrency: z.number().int().min(1).max(32).optional(),
    maxRetries: z.number().int().min(0).max(3).default(1),
    autoVerifyQc: z.boolean().default(false),
    maxQualityRetries: z.number().int().min(0).max(2).default(0),
    allocationOverride: z.array(WorkerAllocationSlotSchema).optional(),
    dryRun: z.boolean().optional(),
    stageOnDryRun: z.boolean().optional(),
    async: z.boolean().optional(),
    workerRunId: z.string().max(120).optional(),
    bypassReason: z.string().max(500).optional(),
    bypassRoleReason: z.string().max(500).optional(),
    failedRunId: z.string().max(120).optional(),
    returnImage: z.boolean().optional(),
  }),
};

export function createImageHandlers(options: ImageServerOptions) {
  const repoRoot = path.resolve(options.repoRoot);
  const dataRoot = resolvePlatformDataRoot({
    repoRoot,
    domain: "image",
    cliDataRoot: options.dataRoot,
  });
  const configPath = path.resolve(
    options.configPath ?? path.join(repoRoot, "domains/image/image.plugins.json"),
  );
  const registryOptions = {
    repoRoot,
    domain: "image",
    fallbackDomainConfigPath: configPath,
  } as const;
  const loadRegistry = () => loadDomainSliceRegistry({ ...registryOptions, hydrateContext: true });
  loadRegistry();

  const skillSearchRoots = [
    "host/skills",
    "domains/image/skills/domain",
    "domains/image/skills/styles",
  ];
  const skillsRoots = [...skillSearchRoots].reverse().map((root) => path.join(repoRoot, root));
  const activeSkills = () =>
    discoverDomainSkills(skillsRoots).filter((skill) => !isSkillDisabled(skill.id));
  const roster = () => buildRoleExecutionRoster({ repoRoot });
  fs.mkdirSync(dataRoot, { recursive: true });
  const store = new PlatformStore(dataRoot);
  const workspace = new ImageWorkspace(dataRoot, repoRoot);
  const jobLedger = new ImageJobLedger();
  const roleJobManager = new PersistedWorkerJobManager(dataRoot);
  const defaultsStore = new ImageDefaultsStore(dataRoot);

  const resolveReadyImageRoleExecutors = (role: "director" | "workers" | "visual_reviewer") => {
    try {
      const slot = loadPlatformRoleSlotConfig({ repoRoot, role, configPath });
      if (!slot.enabled) return { enabled: false, readyExecutorIds: [] as string[] };
      const ready = new Set<string>();
      for (const adapter of slot.adapters) {
        if (!adapter.effectiveEnabled || adapter.kind === "deterministic_local") continue;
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
      return { enabled: false, readyExecutorIds: [] as string[] };
    }
  };

  const makeImageFailedRunVerifier = (projectId: string, projectDir?: string) =>
    createFailedRunVerifier({
      domain: "image",
      projectId,
      jobManager: roleJobManager,
      loadProvenance: () => (projectDir ? loadImageRoleProvenance(projectDir) : []),
    });

  const enqueueAsyncImageRoleJob = (
    role: string,
    projectId: string,
    executorId: string | undefined,
    runner: (jobSignal: AbortSignal, jobId: string) => Promise<unknown>,
  ): ImageToolOutcome => {
    const queued = roleJobManager.createJob({
      projectId,
      domain: "image",
      role,
      executorId: executorId ?? "auto",
    });
    const job = roleJobManager.startJob(queued, async (jobSignal) => {
      try {
        const result = await runner(jobSignal, queued.jobId);
        return { outputMeta: { result } };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (workspace.hasProject(projectId)) {
          recordImageRoleProvenance(
            workspace.getProjectPaths(projectId).projectDir,
            defaultBrainGatePort.evaluateRoleDispatchGate({
              projectId,
              role:
                role === "image_art_director"
                  ? "director"
                  : role === "image_critic"
                    ? "visual_reviewer"
                    : "worker",
              roleInstance: role,
              action: `image_async(${role})`,
              roleEnabled: true,
              readyExecutorIds: [],
              usedPlatformRole: true,
              outcome: "failed",
              runId: queued.jobId,
            }).provenance,
          );
        }
        return { status: "failed", error: message };
      }
    });
    return {
      data: {
        async: true,
        job: summarizeAsyncRoleJob(job),
        pollAction: "image_project(action='role_job_status')",
        waitAction: "image_project(action='role_job_wait')",
      },
    };
  };

  function loadProject(args: { projectId?: string; projectDir?: string }) {
    const project = workspace.loadProject(EntityIdSchema.parse(args.projectId));
    if (
      args.projectDir &&
      resolveUserProjectDir(args.projectDir, { repoRoot }) !== project.projectDir
    ) {
      throw new Error(`projectDir differs from the directory registered for ${project.projectId}`);
    }
    return project;
  }

  function imageSource(projectId: string | undefined, assetId?: string, imagePath?: string) {
    if (assetId && imagePath) throw new Error("Pass either assetId or imagePath");
    return assetId
      ? workspace.resolveAssetPath(EntityIdSchema.parse(projectId), assetId)
      : path.resolve(nonempty.parse(imagePath));
  }

  function assetOutcome(
    projectId: string,
    returnImage: boolean | undefined,
    asset: { assetId: string },
    extra?: Record<string, unknown>,
  ) {
    const assetPath = workspace.resolveAssetPath(projectId, asset.assetId);
    const payload = extra
      ? { ...asset, outputPath: assetPath, ...extra }
      : { ...asset, outputPath: assetPath };
    return withImages(payload, returnImage, returnImage === false ? [] : [assetPath]);
  }

  function withImages(
    data: unknown,
    returnImage: boolean | undefined,
    imagePaths: string[],
  ): ImageToolOutcome {
    if (returnImage === false || imagePaths.length === 0) return { data };
    const mimeFor = (filePath: string) => {
      const ext = path.extname(filePath).toLowerCase();
      if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
      if (ext === ".webp") return "image/webp";
      return "image/png";
    };
    return {
      data,
      inlineImages: imagePaths.map((filePath) => ({ path: filePath, mimeType: mimeFor(filePath) })),
    };
  }

  function configuredImageProviders(registry = loadRegistry()): DiffusionProviderPlugin[] {
    return normalizeImageProviders(registry.config.pools.imageProviders ?? []);
  }

  function imageProviderPoolMeta(registry: ReturnType<typeof loadRegistry>) {
    const caps = new Map<string, number>();
    const failoverGroups = new Map<string, string>();
    function addMeta(id: string, maxConcurrency: unknown, failoverGroup: unknown) {
      if (typeof maxConcurrency === "number" && Number.isInteger(maxConcurrency)) {
        caps.set(id, Math.max(1, Math.min(32, maxConcurrency)));
      }
      if (typeof failoverGroup === "string" && failoverGroup.trim()) {
        failoverGroups.set(id, failoverGroup.trim());
      }
    }
    for (const entry of registry.config.pools.imageProviders ?? []) {
      addMeta(entry.id, entry.maxConcurrency, entry.failoverGroup);
    }
    if (registry.sourceMode === "standalone_domain_fallback") {
      return { caps, failoverGroups };
    }

    const readConfig = (file: string) =>
      JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "")) as {
        schemaVersion?: number;
        mergeStrategy?: string;
        diffusionProviders?: Array<{
          id: string;
          maxConcurrency?: unknown;
          failoverGroup?: unknown;
        }>;
        imageProviders?: Array<{
          id: string;
          maxConcurrency?: unknown;
          failoverGroup?: unknown;
        }>;
      };
    const base = readConfig(registry.configPath);
    const local = registry.hasLocalOverride ? readConfig(registry.localOverridePath) : undefined;
    const unifiedOverride = isUnifiedResourceRegistryOverride(local);
    if (base.schemaVersion === 5 && (unifiedOverride || local?.mergeStrategy !== "replace")) {
      const { unified } = loadUnifiedResourceRegistry(repoRoot, {
        configPath: registry.configPath,
        hydrateContext: false,
      });
      for (const entry of unified.resources) {
        const config = entry.config.raw;
        const rawObj =
          config && typeof config === "object" && !Array.isArray(config)
            ? (config as Record<string, unknown>)
            : undefined;
        addMeta(
          entry.id,
          rawObj ? rawObj.maxConcurrency : entry.config.maxConcurrency,
          rawObj ? rawObj.failoverGroup : entry.config.failoverGroup,
        );
      }
      if (unifiedOverride) return { caps, failoverGroups };
    }
    for (const config of local?.mergeStrategy === "replace" ? [local] : [base, local]) {
      if (!config) continue;
      for (const entry of [
        ...(config.diffusionProviders ?? []),
        ...(config.imageProviders ?? []),
      ]) {
        if (entry?.id) addMeta(entry.id, entry.maxConcurrency, entry.failoverGroup);
      }
    }
    return { caps, failoverGroups };
  }

  function defaultImageProviderCap(
    provider: DiffusionProviderPlugin | undefined,
    caps: ReadonlyMap<string, number>,
  ): number {
    if (!provider) return 4;
    const configured = provider.maxConcurrency ?? caps.get(provider.id);
    if (configured !== undefined) return Math.max(1, Math.min(32, configured));
    return provider.kind === "agy_cli" ? 1 : 4;
  }

  function resolveImagePoolForPrimary(
    providers: readonly DiffusionProviderPlugin[],
    caps: ReadonlyMap<string, number>,
    failoverGroups: ReadonlyMap<string, string>,
    primary: DiffusionProviderPlugin | undefined,
    explicitProviderId: string | undefined,
  ): {
    nodes: ProviderPoolNode[];
    strictPrimaryId?: string;
    hasMultiNodePool: boolean;
  } {
    if (!primary) return { nodes: [], hasMultiNodePool: false };
    const groupId = primary.failoverGroup ?? failoverGroups.get(primary.id);
    const groupMembers = groupId
      ? providers.filter(
          (entry) =>
            entry.enabled &&
            !isToolDisabled(entry.id) &&
            (entry.failoverGroup ?? failoverGroups.get(entry.id)) === groupId,
        )
      : [];
    const members = groupMembers.length > 1 ? groupMembers : [primary];
    const nodes: ProviderPoolNode[] = members.map((entry) => ({
      id: entry.id,
      maxConcurrency: defaultImageProviderCap(entry, caps),
      isDefault: entry.isDefault,
      ...(groupId ? { failoverGroup: groupId } : {}),
    }));
    const hasMultiNodePool = nodes.length > 1;
    return {
      nodes,
      strictPrimaryId: hasMultiNodePool && explicitProviderId ? primary.id : undefined,
      hasMultiNodePool,
    };
  }

  function selectImageProvider(
    providers: DiffusionProviderPlugin[],
    requestedId?: string,
    storedProviderId?: string,
  ) {
    if (requestedId) return providers.find((provider) => provider.id === requestedId);
    const enabled = providers.filter(
      (provider) => provider.enabled && !isToolDisabled(provider.id),
    );
    return (
      enabled.find((provider) => provider.id === storedProviderId) ??
      enabled.find((provider) => provider.isDefault) ??
      enabled[0]
    );
  }

  function imageToolSlots(registry: ReturnType<typeof loadRegistry>) {
    return imageToolPools.flatMap((pool) =>
      (registry.config.pools[pool] ?? []).map((slot) => ({ pool, slot })),
    );
  }

  function imageToolCardInput(
    { pool, slot }: ReturnType<typeof imageToolSlots>[number],
    probe: ToolProbeReport,
  ) {
    const tool = ToolchainPluginSchema.parse({
      name: slot.id,
      category: pool === "browserCapture" ? "browser_runtime" : "media_processor",
      ...slot,
      enabled: slot.enabled && probe.status !== "disabled",
    });
    return {
      ...buildCardInputFromToolchain(pool, tool, resourceProbeSummary(probe)),
      compatProfile: probe.compat,
    };
  }

  function probeImageAssetPack(pack: z.infer<typeof AssetPackPluginSchema>) {
    const resolvedPath = path.resolve(repoRoot, pack.rootPath);
    const enabled = pack.enabled && !isToolDisabled(pack.id);
    const available =
      enabled && fs.statSync(resolvedPath, { throwIfNoEntry: false })?.isDirectory() === true;
    return buildCardInputFromAssetPack(
      { ...pack, enabled },
      {
        available,
        status: enabled ? (available ? "ready" : "blocked") : "disabled",
        ...(available ? { resolvedPath: resolvedPath.slice(0, 500) } : {}),
        detail: available
          ? "Asset pack directory is available."
          : enabled
            ? "Asset pack directory is missing."
            : "Asset pack is disabled.",
      },
    );
  }

  async function inspectImageResources() {
    const registry = loadRegistry();
    const providers = configuredImageProviders(registry);
    const providerProbes = probeImageProviders(providers);
    const toolSlots = imageToolSlots(registry);
    const subscriptions = registry.subscribedResources ?? [];
    const allEntries = subscriptions.map(({ entry }) => entry);
    const [toolProbes, resourcePoolProbes] = await Promise.all([
      Promise.all(
        toolSlots.map(({ slot }) => defaultToolDriverRegistry.probe(slot.id, slot, { repoRoot })),
      ),
      Promise.all(
        subscriptions.map(async ({ entry, effectiveTags, effectivelyEnabled }) => ({
          id: entry.id,
          adapterId: entry.adapterId,
          effectiveTags,
          effectivelyEnabled,
          probe: await defaultResourcePluginRegistry.probeEntry(entry, allEntries, { repoRoot }),
        })),
      ),
    ]);

    const cards = new Map<string, ResourceCardSummary>();
    const addCard = (input: Parameters<typeof buildResourceCardSummary>[0]) => {
      if (!cards.has(input.id)) cards.set(input.id, buildResourceCardSummary(input));
    };
    for (let index = 0; index < providers.length; index++) {
      addCard(buildImageProviderCardInput(providers[index]!, providerProbes[index]!));
    }
    for (let index = 0; index < toolSlots.length; index++) {
      addCard(imageToolCardInput(toolSlots[index]!, toolProbes[index]!));
    }
    for (const pack of registry.config.assetPacks) {
      addCard(probeImageAssetPack(AssetPackPluginSchema.parse(pack)));
    }
    subscriptions.forEach(({ entry, effectiveTags }, index) => {
      const { probe, effectivelyEnabled } = resourcePoolProbes[index]!;
      addCard(
        buildCardInputFromUnifiedEntry(
          { ...entry, enabled: effectivelyEnabled },
          effectiveTags,
          resourceProbeSummary(probe),
        ),
      );
    });

    return {
      sourceMode: registry.sourceMode,
      imageProviders: registry.config.pools.imageProviders ?? [],
      tools: toolSlots.map(({ slot }) => slot),
      providerProbes,
      toolProbes,
      subscribedResources: resourcePoolProbes,
      resourceCards: [...cards.values()],
    };
  }

  async function describeImageResource(resourceId: string) {
    const registry = loadRegistry();
    const root = registry.rootConfig;
    const provider = (root ? allImageProviders(root) : configuredImageProviders(registry)).find(
      (entry) => entry.id === resourceId,
    );
    if (provider) return describeImageProviderCard(provider, probeImageProviders([provider])[0]!);

    if (root) {
      const { resources, executors } = pluginRegistryToUnifiedResources(root);
      const entry = resources.find((candidate) => candidate.id === resourceId);
      if (entry) {
        const report = await defaultResourcePluginRegistry.probeEntry(entry, resources, {
          repoRoot,
        });
        const probe = resourceProbeSummary(report);
        const declaredCard = describeResourceFromConfig(
          root,
          resourceId,
          new Map([[resourceId, probe]]),
        );
        if (declaredCard) return declaredCard;
        const tags = defaultResourcePluginRegistry.resolveEffectiveTags(entry);
        return buildResourceCardDetail(buildCardInputFromUnifiedEntry(entry, tags, probe));
      }
      const executor = executors?.[resourceId];
      if (executor) {
        const adapter = defaultRoleExecutorRegistry.get(executor.kind);
        const report = executor.enabled
          ? await adapter?.probe?.({ ...executor, id: resourceId })
          : undefined;
        return buildResourceCardDetail(
          buildCardInputFromExecutor(
            resourceId,
            executor,
            report ? resourceProbeSummary(report) : undefined,
          ),
        );
      }
      const card = describeResourceFromConfig(root, resourceId);
      if (card) return card;
    } else {
      const tool = imageToolSlots(registry).find(({ slot }) => slot.id === resourceId);
      if (tool) {
        const probe = await defaultToolDriverRegistry.probe(resourceId, tool.slot, { repoRoot });
        return buildResourceCardDetail(imageToolCardInput(tool, probe));
      }
      const pack = registry.config.assetPacks.find((candidate) => candidate.id === resourceId);
      if (pack)
        return buildResourceCardDetail(probeImageAssetPack(AssetPackPluginSchema.parse(pack)));
    }
    throw new Error(`Unknown resource '${resourceId}'.`);
  }

  function imageProposal(id: string) {
    const found = store.getProposalBundle(id);
    if (found?.domain !== "image") throw new Error(`Image proposal bundle not found: ${id}`);
    return found;
  }

  function resolveStructuredReferences(
    projectId: string,
    input: {
      references?: Array<z.infer<typeof structuredReferenceArg>>;
      referenceAssetIds?: string[];
      referencePaths?: string[];
      role?: string;
    },
  ): ImageReferenceInput[] {
    const resolved: ImageReferenceInput[] = [];
    for (const ref of input.references ?? []) {
      const sourcePath = ref.assetId
        ? workspace.resolveAssetPath(projectId, ref.assetId)
        : path.resolve(ref.sourcePath!);
      resolved.push({
        sourcePath,
        role: ref.role,
        ...(ref.label ? { label: ref.label } : {}),
        ...(ref.gridCell ? { gridCell: ref.gridCell } : {}),
        ...(ref.notes ? { notes: ref.notes } : {}),
      });
    }
    for (const assetId of input.referenceAssetIds ?? []) {
      resolved.push({
        sourcePath: workspace.resolveAssetPath(projectId, assetId),
        role: input.role ?? "style_reference",
        label: assetId,
      });
    }
    for (const rawPath of input.referencePaths ?? []) {
      resolved.push({
        sourcePath: path.resolve(rawPath),
        role: input.role ?? "style_reference",
      });
    }
    return resolved;
  }

  function applyPromptContext(
    project: ImageProjectState,
    item: z.infer<typeof batchGenerateItemArg>,
    width: number,
    height: number,
  ) {
    const lintWarnings = new Set<string>();
    const pageIndex =
      item.seriesPage ?? project.assets.find((asset) => asset.assetId === item.assetId)?.seriesPage;
    const page = project.series?.pages.find(
      (entry) => entry.pageIndex === pageIndex || (item.assetId && entry.assetId === item.assetId),
    );
    const specId = item.promptSpecId ?? project.promptSpecId;
    const record = !item.compiledPromptContext && specId ? store.getPromptSpec(specId) : undefined;
    const spec = record?.spec.domain === "image" ? record.spec : undefined;
    if (specId && !item.compiledPromptContext && !spec) {
      lintWarnings.add(`Image prompt spec '${specId}' was unavailable.`);
    }
    const additions: string[] = [];
    const normalize = (text: string) => text.trim().replace(/\s+/g, " ").toLowerCase();
    const addCue = (label: string, value: unknown): boolean => {
      const cues = (Array.isArray(value) ? value : [value]).filter(
        (cue): cue is string => typeof cue === "string" && Boolean(cue.trim()),
      );
      let added = false;
      for (const cue of cues) {
        if (normalize([item.prompt, ...additions].join("\n")).includes(normalize(cue))) continue;
        additions.push(`${label}: ${cue.trim()}`);
        added = true;
      }
      return added;
    };

    let usedVisualBible = false;
    let usedSeriesExactCopy = false;
    if (!item.compiledPromptContext) {
      const bible = project.visualBible;
      for (const [label, cue] of [
        [
          "Visual style",
          bible?.styleDirection ?? bible?.style ?? bible?.lookAndCraft ?? bible?.worldMedium,
        ],
        ["Palette", bible?.palette ?? bible?.colorPalette],
      ] as const) {
        usedVisualBible = addCue(label, cue) || usedVisualBible;
      }
      if (spec) {
        addCue("Subject reference", spec.subjectTruth);
        addCue("Spec style", spec.styleDirection);
        addCue("Spec palette", record?.bible?.palette);
        addCue("Layout", spec.layoutIntent);
      }
      if (page?.notes) addCue("Series page notes", page.notes);
      const exactCopy = page?.exactCopy?.length
        ? page.exactCopy
        : spec?.textPolicy === "allow_exact_copy"
          ? spec.exactCopy
          : undefined;
      if (exactCopy?.some((copy) => copy.trim())) {
        const includesExactCopy = exactCopy.every((copy) => item.prompt.includes(copy));
        if (!includesExactCopy || !/exact|verbatim|原文|逐字/i.test(item.prompt)) {
          additions.push(`Render only this exact copy, verbatim: ${JSON.stringify(exactCopy)}.`);
          usedSeriesExactCopy = Boolean(page?.exactCopy?.length);
        }
      }
    }

    const prompt = additions.length
      ? `${item.prompt}\n\nProject context (use where consistent with the prompt above):\n${additions.join("\n")}`
      : item.prompt;
    const compiled = item.compiledPromptContext;
    for (const issue of compiled?.lintIssues ?? record?.latestCompiled?.lintIssues ?? []) {
      lintWarnings.add(issue.message);
    }
    const aspectHints = [spec?.aspectRatio, ...(prompt.match(/\b\d{1,4}\s*:\s*\d{1,4}\b/g) ?? [])];
    for (const hint of aspectHints) {
      if (!hint) continue;
      const [w = 0, h = 0] = hint.split(":").map(Number);
      if (w > 0 && h > 0 && Math.abs((width * h) / (height * w) - 1) > 0.02) {
        lintWarnings.add(
          `Prompt aspect ratio ${hint} conflicts with the requested ${width}x${height} output.`,
        );
      }
    }
    if (
      /\b(?:copy|reproduce|replicate|include)\s+(?:(?:the|all|reference|sample)\s+)*(?:watermarks?|logos?|sample text|reference text)\b/i.test(
        prompt,
      )
    ) {
      lintWarnings.add("The prompt may copy text, logos, or watermarks from a reference image.");
    }
    if (usedSeriesExactCopy && spec?.textPolicy === "no_text_in_image") {
      lintWarnings.add("Series exact copy conflicts with the prompt spec's no-text policy.");
    }
    return {
      prompt,
      negativePrompt: item.negativePrompt ?? compiled?.negativePrompt,
      appliedPromptContext: {
        usedVisualBible,
        usedPromptSpecId: compiled?.specId ?? (spec ? record?.id : null) ?? null,
        usedSeriesExactCopy,
        lintWarnings: [...lintWarnings],
      },
    };
  }

  async function executeSingleGenerateItem(
    projectId: string,
    item: z.infer<typeof batchGenerateItemArg> & {
      useCache?: boolean;
      persistDefaults?: boolean;
      maxRetries?: number;
      autoVerifyQc?: boolean;
      maxQualityRetries?: number;
    },
    signal?: AbortSignal,
  ) {
    signal?.throwIfAborted();
    const project = workspace.loadProject(projectId);
    const providers = configuredImageProviders();
    const savedDefaults = defaultsStore.read(projectId);
    const selectedMeta = selectImageProvider(providers, item.providerId, savedDefaults?.providerId);
    const effectiveProviderId = item.providerId ?? selectedMeta?.id;
    const effectiveStage = item.stage ?? "final";
    if (item.sizeOverride !== undefined && !parsePixelSize(item.sizeOverride)) {
      throw new Error("sizeOverride must be a pixel size in WIDTHxHEIGHT format.");
    }
    const explicitDimensions = item.width !== undefined && item.height !== undefined;
    const resolvedDims = resolveImageRequestResolution(
      selectedMeta ?? {
        id: effectiveProviderId ?? "external-brain-image-gen",
        kind: "external_brain_agent",
      },
      {
        width: item.width,
        height: item.height,
        fallbackWidth: project.width,
        fallbackHeight: project.height,
        aspectRatio: project.aspectRatio,
        stage: effectiveStage,
        sizeOverride: item.sizeOverride,
        resolutionTier: explicitDimensions && !item.sizeOverride ? undefined : item.resolutionTier,
        quality: item.quality,
      },
    );
    const { width, height } = resolvedDims;
    const { prompt, negativePrompt, appliedPromptContext } = applyPromptContext(
      project,
      item,
      width,
      height,
    );
    const resolvedResolution = {
      width,
      height,
      size: resolvedDims.size,
      stage: effectiveStage,
      tier: item.resolutionTier ?? resolvedDims.tier,
      quality: resolvedDims.quality,
      source: resolvedDims.source,
    };
    const fitMode = item.fitMode ?? savedDefaults?.fitMode ?? "preserve";
    const model =
      item.model ??
      (!item.providerId && savedDefaults?.providerId === effectiveProviderId
        ? savedDefaults?.model
        : undefined);
    const references = resolveStructuredReferences(projectId, {
      references: item.references,
      referenceAssetIds: item.referenceAssetIds,
      referencePaths: item.referencePaths,
      role: item.role,
    });

    const selectedDefaultModel = selectedMeta?.defaultModel;

    const baseCacheKey = computeImageCacheKey({
      prompt,
      negativePrompt,
      width,
      height,
      stage: effectiveStage,
      resolutionTier: resolvedResolution.tier,
      quality: resolvedDims.quality,
      seed: item.seed,
      providerId: selectedMeta?.id ?? effectiveProviderId ?? "default",
      model: model ?? selectedDefaultModel,
      fitMode,
      references,
    });
    const cacheKey =
      item.allowDropExcessRefs === undefined
        ? baseCacheKey
        : createHash("sha256")
            .update(`${baseCacheKey}:allowDropExcessRefs=${item.allowDropExcessRefs}`)
            .digest("hex");

    if (item.useCache !== false && selectedMeta?.enabled && !isToolDisabled(selectedMeta.id)) {
      const cachedJob = jobLedger.findCompletedByCacheKey(project.projectDir, projectId, cacheKey);
      const cachedAsset = cachedJob?.assetId
        ? project.assets.find((a) => a.assetId === cachedJob.assetId)
        : undefined;
      if (cachedJob && cachedAsset) {
        const persistedPath = workspace.resolveAssetPath(projectId, cachedAsset.assetId);
        const qcReport = item.autoVerifyQc
          ? runImageMachineQc(workspace, projectId, {
              assetIds: [cachedAsset.assetId],
              persist: false,
            })
          : undefined;
        if (
          qcReport?.passed !== false ||
          !item.maxQualityRetries ||
          item.assetId === cachedAsset.assetId
        ) {
          return {
            status: "completed" as const,
            cacheHit: true,
            cacheHitFromJobId: cachedJob.jobId,
            providerId: cachedJob.providerId,
            promptHash: cachedJob.promptHash,
            outputPath: persistedPath,
            asset: cachedAsset,
            job: cachedJob,
            appliedReferences: cachedJob.appliedReferences ?? [],
            droppedReferences: cachedJob.droppedReferences ?? [],
            fallbackTrail: [],
            resolvedResolution,
            appliedPromptContext,
            ...(qcReport ? { qcReport, qualityRetries: 0 } : {}),
          };
        }
      }
    }

    const promptHash = createHash("sha256")
      .update(
        JSON.stringify({
          prompt,
          negativePrompt: negativePrompt ?? "",
          width,
          height,
          seed: item.seed ?? null,
        }),
      )
      .digest("hex");

    const { derivedDir } = workspace.getProjectPaths(projectId);
    fs.mkdirSync(derivedDir, { recursive: true });
    const tempDir = fs.mkdtempSync(path.join(derivedDir, ".gen-"));
    let activeJobId: string | undefined;
    try {
      let transportRetries = 0;
      let qualityRetries = 0;
      const generatedAssetId =
        item.assetId ?? (item.autoVerifyQc ? platformShortId("asset") : undefined);
      async function generateCandidate() {
        for (;;) {
          signal?.throwIfAborted();
          const outputPath = path.join(
            tempDir,
            `generated-${qualityRetries}-${transportRetries}.png`,
          );
          const request = {
            projectId,
            prompt,
            negativePrompt,
            providerId: effectiveProviderId,
            width,
            height,
            stage: effectiveStage,
            resolutionTier: resolvedResolution.tier,
            quality: resolvedDims.quality,
            sizeOverride: item.sizeOverride ?? resolvedDims.size,
            model,
            seed: item.seed,
            role: item.role,
            styleAnchorId: item.styleAnchorId,
            assetId: item.assetId,
            references: references.length ? references : undefined,
            allowFallback: item.allowFallback ?? false,
            allowDropExcessRefs: item.allowDropExcessRefs,
            fitMode,
            outputPath,
          };
          try {
            return await generateImageWithProvider(providers, request, { signal });
          } catch (error) {
            signal?.throwIfAborted();
            if (transportRetries >= (item.maxRetries ?? 0) || !isTransientImageError(error)) {
              throw error;
            }
            transportRetries++;
            await delay(1000 * transportRetries, undefined, { signal });
          }
        }
      }

      let qcReport: ImageQcReport | undefined;
      let result = await generateCandidate();
      while (result.status === "completed" && item.autoVerifyQc && generatedAssetId) {
        signal?.throwIfAborted();
        const candidate: ImageAssetRecord = {
          assetId: generatedAssetId,
          relativePath: "assets/staged.png",
          ...sha256FileStream(result.outputPath),
          resolutionMismatch: result.resolutionMismatch,
          createdAt: new Date().toISOString(),
        };
        const qcWorkspace = new StagedImageQcWorkspace(
          workspace,
          { ...project, assets: [candidate] },
          result.outputPath,
        );
        qcReport = runImageMachineQc(qcWorkspace, projectId, {
          assetIds: [generatedAssetId],
          checkSeries: false,
          persist: false,
        });
        if (qcReport.passed || qualityRetries >= (item.maxQualityRetries ?? 0)) break;
        qualityRetries++;
        result = await generateCandidate();
      }
      signal?.throwIfAborted();

      if (result.status === "delegate_to_brain") {
        const delegatedJob = jobLedger.createJob(project.projectDir, {
          projectId,
          status: "delegated_pending",
          providerId: result.providerId,
          fallbackTrail: result.fallbackTrail.map((entry) => `${entry.providerId}:${entry.status}`),
          model: result.request.model,
          width,
          height,
          fitMode,
          seed: item.seed,
          role: item.role,
          seriesPage: item.seriesPage,
          promptHash: result.promptHash,
          cacheKey,
          appliedReferences: result.appliedReferences,
          droppedReferences: result.droppedReferences,
        });
        return {
          ...result,
          resolvedResolution,
          appliedPromptContext,
          ...(item.maxRetries !== undefined ? { transportRetries } : {}),
          job: delegatedJob,
          nextArgumentsTemplate: {
            ...result.nextArgumentsTemplate,
            jobId: delegatedJob.jobId,
            ...(item.seriesPage ? { seriesPage: item.seriesPage } : {}),
          },
        };
      }

      const runningJob = jobLedger.createJob(project.projectDir, {
        projectId,
        status: "running",
        providerId: result.providerId,
        fallbackTrail: result.fallbackTrail.map((entry) => `${entry.providerId}:${entry.status}`),
        model: result.model,
        width,
        height,
        fitMode,
        seed: result.seed,
        role: item.role,
        seriesPage: item.seriesPage,
        promptHash: result.promptHash,
        cacheKey,
        appliedReferences: result.appliedReferences,
        droppedReferences: result.droppedReferences,
      });
      activeJobId = runningJob.jobId;

      const asset = workspace.importImageAsset(projectId, {
        sourcePath: result.outputPath,
        assetId: generatedAssetId,
        role: item.role,
        providerId: result.providerId,
        promptHash: result.promptHash,
        seed: result.seed,
        styleAnchorId: item.styleAnchorId,
        notes: item.notes,
        jobId: runningJob.jobId,
        seriesPage: item.seriesPage,
        appliedReferences: result.appliedReferences,
        droppedReferences: result.droppedReferences,
        resolutionMismatch: result.resolutionMismatch,
      });

      const persistedPath = workspace.resolveAssetPath(projectId, asset.assetId);
      const completedJob = jobLedger.updateJob(project.projectDir, projectId, runningJob.jobId, {
        status: "completed",
        assetId: asset.assetId,
        outputPath: persistedPath,
        outputSha256: asset.sha256,
      });

      if (item.seriesPage && workspace.loadProject(projectId).series) {
        workspace.bindSeriesPage(projectId, {
          pageIndex: item.seriesPage,
          assetId: asset.assetId,
          status: "draft",
        });
      }

      if (item.persistDefaults !== false) {
        defaultsStore.write(
          {
            providerId: result.providerId,
            ...(item.model ? { model: item.model } : {}),
            width,
            height,
            fitMode,
          },
          { stage: effectiveStage, projectId },
        );
      }

      return {
        ...result,
        outputPath: persistedPath,
        cacheHit: false,
        resolvedResolution,
        appliedPromptContext,
        ...(item.maxRetries !== undefined ? { transportRetries } : {}),
        ...(qcReport ? { qcReport, qualityRetries } : {}),
        job: completedJob,
        asset,
      };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      if (activeJobId) {
        jobLedger.updateJob(project.projectDir, projectId, activeJobId, {
          status: "failed",
          error: detail.slice(0, 1100),
        });
      } else {
        jobLedger.createJob(project.projectDir, {
          projectId,
          status: "failed",
          providerId: effectiveProviderId ?? selectedMeta?.id ?? "unknown",
          fallbackTrail: [],
          model,
          width,
          height,
          fitMode,
          seed: item.seed,
          role: item.role,
          seriesPage: item.seriesPage,
          promptHash,
          cacheKey,
          error: detail.slice(0, 1100),
        });
      }
      throw error;
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }

  const handlers: Record<keyof typeof schemas, ImageHandler> = {
    image_env: async (raw) => {
      const args = schemas.image_env.parse(raw);
      switch (args.action) {
        case "info": {
          const { imageProviders, tools, ...summary } = await inspectImageResources();
          return {
            data: {
              domain: "image",
              ...summary,
              ...(args.detail === "summary" ? {} : { imageProviders, tools }),
              imageDefaults: defaultsStore.read(args.projectId),
              openCircuits: defaultWorkerCircuitBreaker.snapshot(),
              roleExecutionRoster: roster(),
            },
          };
        }
        case "describe_resource": {
          const resourceId = args.resourceId?.trim();
          if (!resourceId) throw new Error("describe_resource requires resourceId.");
          return { data: await describeImageResource(resourceId) };
        }
        case "preflight": {
          const { config, sourceMode } = loadRegistry();
          const providerProbes = probeImageProviders(config.pools.imageProviders ?? []);
          const tools = [
            ...(config.pools.mediaTools ?? []),
            ...(config.pools.browserCapture ?? []),
          ];
          const toolProbes = await Promise.all(
            tools.map(async (slot) => {
              if (!slot.enabled || isToolDisabled(slot.id)) {
                return {
                  toolId: slot.id,
                  available: false,
                  status: "disabled" as const,
                  detail: `Tool '${slot.id}' is disabled (enabled=false).`,
                };
              }
              return defaultToolDriverRegistry.probe(slot.id, slot, { repoRoot });
            }),
          );
          const readyProviders = providerProbes
            .filter((p) => p.status === "ready")
            .map((p) => p.providerId);
          const blockedProviders = providerProbes
            .filter((p) => p.status === "blocked")
            .map((p) => ({ providerId: p.providerId, detail: p.detail }));
          const disabledProviders = providerProbes
            .filter((p) => p.status === "disabled")
            .map((p) => p.providerId);
          const coreToolsOk = toolProbes
            .filter((t) => t.toolId === "ffmpeg" || t.toolId === "ffprobe")
            .every((t) => t.available);
          return {
            data: {
              domain: "image",
              sourceMode,
              ready: readyProviders.length > 0 && coreToolsOk,
              readyProviders,
              blockedProviders,
              disabledProviders,
              providerProbes,
              toolProbes,
              openCircuits: defaultWorkerCircuitBreaker.snapshot(),
              imageDefaults: defaultsStore.read(args.projectId),
              roleExecutionRoster: roster(),
            },
          };
        }
        case "registry":
          return { data: loadRegistry() };
        case "configure": {
          const nextConfig = DomainPluginRegistryFileSchema.parse(args.config);
          if (nextConfig.domain !== "image") throw new Error("Expected an image domain registry");
          return {
            data: saveDomainSliceRegistry({
              ...registryOptions,
              nextConfig,
              target: args.target === "base" ? "base" : "local",
              approveEnable: args.approveEnable,
              userApprovedEnableToggle: args.userApprovedEnableToggle,
              approvalNote: args.approvalNote,
              reason: args.reason,
              auditDir: dataRoot,
            }),
          };
        }
        case "list_models":
          return {
            data: await listRoleModelCatalog({
              repoRoot,
              probeContext: {
                probeMode: args.probeMode ?? "fast",
                probeAgyCatalog: args.probeMode === "live",
              },
            }),
          };
        case "switch_model": {
          const scope =
            args.scope ??
            (args.allocationSet
              ? "worker_allocation_set"
              : args.role
                ? "role_candidate"
                : "executor");
          return {
            data: await switchRoleModel({
              repoRoot,
              target: args.target,
              request: RoleModelSwitchRequestSchema.parse({ ...args, scope }),
              probeContext: { probeMode: "live", probeAgyCatalog: true, forceRefresh: true },
            }),
          };
        }
      }
    },
    image_catalog: async (raw) => {
      const args = schemas.image_catalog.parse(raw);
      const registry = loadRegistry();
      switch (args.action) {
        case "list_skills": {
          const all = activeSkills();
          const grouped = groupSkillsByTier(all);
          const skills = args.tier ? all.filter((s) => s.tier === args.tier) : all;
          const styleMatch = args.matchBrief
            ? matchDomainStyleSkills({
                repoRoot,
                domain: "image",
                taskText: args.matchBrief,
                skillSearchRoots,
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
        case "read_skill": {
          const skillId = nonempty.parse(args.skillId);
          const skill = discoverDomainSkills(skillsRoots).find(
            (entry) => entry.id === skillId || entry.name === skillId,
          );
          if (skill && isSkillDisabled(skill.id))
            throw new ResourceDisabledError("skills", skill.id);
          return { data: readDomainSkill(skillsRoots, skillId, args.subPath) };
        }
        case "list_providers":
          return { data: { providers: probeImageProviders(configuredImageProviders(registry)) } };
        case "provider_capabilities": {
          const provider = selectImageProvider(
            configuredImageProviders(registry),
            args.providerId,
            defaultsStore.read(args.projectId)?.providerId,
          );
          if (!provider) {
            throw new Error(
              args.providerId
                ? `Unknown image provider '${args.providerId}'.`
                : "No enabled image provider is configured.",
            );
          }
          const probe = probeImageProviders([provider])[0]!;
          return { data: describeImageProviderCard(provider, probe) };
        }
        case "list_templates": {
          const templates = listImageTemplates(repoRoot, args.query);
          const safeZones = args.presetId
            ? extractTemplateSafeZones(repoRoot, args.presetId)
            : undefined;
          return { data: { templates, ...(safeZones ? { safeZones } : {}) } };
        }
        case "list_style_anchors":
          return { data: { styleAnchors: listStyleAnchors(repoRoot, args.query) } };
        case "list_fonts":
          return { data: { fonts: listImageFonts(repoRoot, args.query) } };
      }
    },
    image_ideation: async (raw) => {
      const args = schemas.image_ideation.parse(raw);
      const projectId = args.projectId ?? "image-default";
      switch (args.action) {
        case "save": {
          const existing = args.bundleId && store.getProposalBundle(args.bundleId);
          if (existing && existing.domain !== "image")
            throw new Error("Proposal bundle belongs to another domain");
          const bundle = CreativeProposalBundleSchema.parse({ ...args.bundle, domain: "image" });
          const saved = store.saveProposalBundle({
            id: args.bundleId,
            projectId,
            title: args.title,
            bundle,
          });
          const mirroredPath = workspace.mirrorProposalBundle(projectId, saved.id, saved);
          const mirrorDir = workspace.hasProject(projectId)
            ? workspace.getProjectPaths(projectId).projectDir
            : undefined;
          const directorState = resolveReadyImageRoleExecutors("director");
          const directorRunId = args.directorRunId?.trim() || undefined;
          const saveRoleGate = defaultBrainGatePort.evaluateRoleDispatchGate({
            projectId,
            role: "director",
            roleInstance: "image_art_director",
            action: "image_ideation(save)",
            roleEnabled: directorState.enabled,
            readyExecutorIds: directorState.readyExecutorIds,
            usedPlatformRole: Boolean(directorRunId),
            runId: directorRunId,
            bypassReason: args.bypassReason?.trim() || args.bypassRoleReason?.trim(),
            failedRunId: args.failedRunId?.trim(),
            verifyFailedRunId: makeImageFailedRunVerifier(projectId, mirrorDir),
          });
          if (mirrorDir) recordImageRoleProvenance(mirrorDir, saveRoleGate.provenance);
          const gate = defaultBrainGatePort.evaluateProposalGate({
            bundleId: saved.id,
            availableOptionIds: bundle.proposals.map((p) => p.id),
          });
          return {
            data: {
              ...saved,
              ...(mirroredPath ? { mirroredPath } : {}),
              roleProvenance: saveRoleGate.provenance,
              ...(saveRoleGate.advisory ? { roleDispatchAdvisory: saveRoleGate.advisory } : {}),
              richnessAudit: evaluateProposalBundleRichness(bundle),
              roleExecutionRoster: roster(),
              proposalGate: {
                status: gate.status,
                requiresUserConfirmation: gate.status === "awaiting_user_selection",
                bundleId: saved.id,
                optionIds: bundle.proposals.map((p) => p.id),
                message: gate.message,
              },
            },
          };
        }
        case "get":
          return { data: imageProposal(EntityIdSchema.parse(args.bundleId)) };
        case "list":
          return {
            data: {
              bundles: store.listProposalBundles({ domain: "image", projectId: args.projectId }),
            },
          };
        case "select": {
          const bundle = imageProposal(EntityIdSchema.parse(args.bundleId));
          const chosen = nonempty.parse(args.selectedProposalId);
          const gate = defaultBrainGatePort.evaluateProposalGate({
            bundleId: bundle.id,
            selectedOptionId: chosen,
            availableOptionIds: bundle.bundle.proposals.map((p) => p.id),
          });
          const selected = store.selectProposalOption(bundle.id, chosen, {
            notes: args.notes,
          });
          const mirroredPath = workspace.mirrorProposalBundle(
            args.projectId ?? selected.projectId,
            selected.id,
            selected,
          );
          return {
            data: {
              ...selected,
              ...(mirroredPath ? { mirroredPath } : {}),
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
        case "dispatch_director": {
          if (args.async === true && !args.dryRun) {
            return enqueueAsyncImageRoleJob(
              "image_art_director",
              projectId,
              args.executorId,
              async () => (await handlers.image_ideation({ ...raw, async: false })).data,
            );
          }
          const runIdFallback = platformShortId("dir");
          let result: Awaited<ReturnType<typeof defaultDirectorRolePort.dispatch>>;
          try {
            result = await defaultDirectorRolePort.dispatch({
              ...roleDispatchArgs.parse(args),
              repoRoot,
              dataRoot,
              projectId,
              domain: "image",
              skillSearchRoots,
              mode: args.directorMode ?? "ideation",
              brief: nonempty.parse(args.brief ?? args.notes),
              entryMode: args.entryMode,
              userStyleNotes: args.userStyleNotes,
              contextFiles: args.contextFiles,
              capabilitiesSnapshot: args.capabilitiesSnapshot,
              attachments: args.attachments,
            });
          } catch (err) {
            if (workspace.hasProject(projectId) && !args.dryRun) {
              recordImageRoleProvenance(
                workspace.getProjectPaths(projectId).projectDir,
                defaultBrainGatePort.evaluateRoleDispatchGate({
                  projectId,
                  role: "director",
                  roleInstance: "image_art_director",
                  action: "image_ideation(dispatch_director)",
                  roleEnabled: true,
                  readyExecutorIds: [],
                  usedPlatformRole: true,
                  outcome: "failed",
                  runId: runIdFallback,
                }).provenance,
              );
            }
            throw Object.assign(err instanceof Error ? err : new Error(String(err)), {
              failedRunId: runIdFallback,
            });
          }
          const proposal =
            result.proposals &&
            store.saveProposalBundle({ projectId, title: args.title, bundle: result.proposals });
          const mirroredPath = proposal
            ? workspace.mirrorProposalBundle(projectId, proposal.id, proposal)
            : undefined;
          const mirrorDir = workspace.hasProject(projectId)
            ? workspace.getProjectPaths(projectId).projectDir
            : undefined;
          if (mirrorDir && !args.dryRun) {
            const gateRes = defaultBrainGatePort.evaluateRoleDispatchGate({
              projectId,
              role: "director",
              roleInstance: "image_art_director",
              action: "image_ideation(dispatch_director)",
              roleEnabled: true,
              readyExecutorIds: [],
              usedPlatformRole: true,
              outcome: "succeeded",
              executorId: result.selectedExecutorId,
              model: result.effectiveModel,
              runId: path.basename(result.isolatedWorkDir),
            });
            recordImageRoleProvenance(mirrorDir, gateRes.provenance);
          }
          const gate =
            (args.directorMode ?? "ideation") === "ideation"
              ? defaultBrainGatePort.evaluateProposalGate({
                  bundleId: proposal?.id,
                  availableOptionIds: result.proposals?.proposals.map((p) => p.id),
                })
              : undefined;
          return {
            data: {
              ...result,
              ...(proposal && { proposalBundleId: proposal.id }),
              ...(mirroredPath ? { mirroredPath } : {}),
              ...(gate && {
                proposalGate: {
                  status: gate.status,
                  requiresUserConfirmation: gate.status === "awaiting_user_selection",
                  ...(proposal && { bundleId: proposal.id }),
                  message: gate.message,
                },
              }),
            },
          };
        }
      }
    },
    image_prompt: async (raw) => {
      const args = schemas.image_prompt.parse(raw);
      switch (args.action) {
        case "expand_contract": {
          const brief = MetaPromptBriefSchema.parse({ ...args.brief, targetDomain: "image" });
          return { data: buildMetaPromptExpansionContract(brief) };
        }
        case "get": {
          const found = store.getPromptSpec(EntityIdSchema.parse(args.specId));
          if (found?.domain !== "image")
            throw new Error(`Image prompt spec not found: ${args.specId}`);
          return { data: found };
        }
        case "list":
          return {
            data: { specs: store.listPromptSpecs({ domain: "image", projectId: args.projectId }) },
          };
        default: {
          const spec = ImagePromptSpecSchema.parse({ ...args.spec, domain: "image" });
          const bible = args.bible && ProjectBibleSchema.parse(args.bible);
          if (args.action === "evaluate")
            return { data: evaluateMetaPromptEnrichment(spec, bible) };
          const compiled = compilePromptSpec(spec, { bible });
          if (args.action === "compile_spec") return { data: compiled };
          const existing = args.specId && store.getPromptSpec(args.specId);
          if (existing && existing.domain !== "image")
            throw new Error("Prompt spec belongs to another domain");
          const targetProjectId = args.projectId ?? "image-default";
          const record = store.savePromptSpec({
            id: args.specId ?? platformShortId("spec"),
            projectId: targetProjectId,
            title: args.title ?? "Image Spec",
            expectedRevision: args.expectedRevision,
            spec,
            bible,
            compiled,
          });
          const mirroredPath = workspace.mirrorPromptSpec(targetProjectId, record.id, {
            record,
            compiled,
          });
          return {
            data: {
              record,
              ...(mirroredPath ? { mirroredPath } : {}),
              audit: evaluateMetaPromptEnrichment(spec, bible),
            },
          };
        }
      }
    },
    image_project: async (raw) => {
      const args = schemas.image_project.parse(raw);
      switch (args.action) {
        case "create": {
          if (!args.projectDir)
            throw new Error("image_project create requires an absolute projectDir");
          let inheritedBible = args.visualBible;
          let resolvedOptionId = args.proposalOptionId;
          const proposalRecord = args.proposalBundleId
            ? imageProposal(args.proposalBundleId)
            : undefined;
          if (proposalRecord) {
            resolvedOptionId = resolvedOptionId ?? proposalRecord.selectedProposalId;
            if (!inheritedBible) {
              const option =
                proposalRecord.bundle.proposals.find((p) => p.id === resolvedOptionId) ??
                proposalRecord.bundle.proposals[0];
              if (option) {
                inheritedBible = {
                  sourceProposalBundleId: proposalRecord.id,
                  sourceProposalOptionId: option.id,
                  title: option.title,
                  styleDirection: option.styleDirection,
                  visualWorld: option.visualWorld,
                  lookAndCraft: option.lookAndCraft,
                  userIntentAnchor: proposalRecord.bundle.userIntentAnchor,
                  preservedUserConstraints: option.preservedUserConstraints,
                };
              }
            }
          }
          const promptRecord = args.promptSpecId
            ? store.getPromptSpec(args.promptSpecId)
            : undefined;
          if (args.promptSpecId && promptRecord?.domain !== "image") {
            throw new Error(`Image prompt spec not found: ${args.promptSpecId}`);
          }
          const created = workspace.createProject({
            projectId: args.projectId,
            projectDir: args.projectDir,
            title: args.title ?? args.name ?? "Image Project",
            width: args.width,
            height: args.height,
            creationMode: args.creationMode,
            proposalBundleId: proposalRecord?.id,
            proposalOptionId: resolvedOptionId,
            promptSpecId: promptRecord?.id,
            visualBible: inheritedBible,
          });
          if (proposalRecord) {
            workspace.mirrorProposalBundle(created.projectId, proposalRecord.id, proposalRecord);
          }
          if (promptRecord) {
            workspace.mirrorPromptSpec(created.projectId, promptRecord.id, {
              record: promptRecord,
            });
          }
          return { data: workspace.loadProject(created.projectId) };
        }
        case "get":
          return { data: loadProject(args) };
        case "list":
          return { data: { projects: workspace.listProjects() } };
        case "status": {
          const project = loadProject(args);
          const jobs = jobLedger.listJobs(project.projectDir, project.projectId);
          const latestQc = project.qcReports?.at(-1);
          const latestReview = project.reviews.at(-1);
          return {
            data: {
              projectId: project.projectId,
              title: project.title,
              projectDir: project.projectDir,
              dimensions: {
                width: project.width,
                height: project.height,
                aspectRatio: project.aspectRatio,
              },
              proposalBundleId: project.proposalBundleId,
              proposalOptionId: project.proposalOptionId,
              promptSpecId: project.promptSpecId,
              hasVisualBible: Boolean(project.visualBible),
              assetCounts: {
                total: project.assets.length,
                approved: project.assets.filter((a) => a.approvalStatus === "approved").length,
                draft: project.assets.filter(
                  (a) => !a.approvalStatus || a.approvalStatus === "draft",
                ).length,
                rejected: project.assets.filter((a) => a.approvalStatus === "rejected").length,
                derived: project.assets.filter((a) => Boolean(a.derivedFromAssetId)).length,
              },
              jobCounts: {
                total: jobs.length,
                completed: jobs.filter((j) => j.status === "completed").length,
                delegatedPending: jobs.filter((j) => j.status === "delegated_pending").length,
                failed: jobs.filter((j) => j.status === "failed").length,
                cancelled: jobs.filter((j) => j.status === "cancelled").length,
              },
              latestQc,
              latestReview,
              series: project.series,
              imageDefaults: defaultsStore.read(project.projectId),
            },
          };
        }
        case "set_visual_bible": {
          const project = loadProject(args);
          const updated = workspace.setVisualBible(
            project.projectId,
            unknownMap.parse(args.visualBible),
            {
              proposalBundleId: args.proposalBundleId,
              proposalOptionId: args.proposalOptionId,
              promptSpecId: args.promptSpecId,
            },
          );
          return { data: updated };
        }
        case "series_upsert": {
          const project = loadProject(args);
          const updated = workspace.upsertSeriesPlan(project.projectId, {
            seriesId: args.seriesId,
            title: args.title,
            targetCount: z.number().int().min(1).max(64).parse(args.targetCount),
            aspectRatio: args.aspectRatio,
            overviewAssetId: args.overviewAssetId,
            overviewConfirmed: args.overviewConfirmed,
            canaryPages: args.canaryPages,
            pages: args.pages,
          });
          return { data: { projectId: updated.projectId, series: updated.series } };
        }
        case "series_bind_page": {
          const project = loadProject(args);
          const updated = workspace.bindSeriesPage(project.projectId, {
            pageIndex: z.number().int().positive().max(64).parse(args.pageIndex),
            assetId: args.assetId,
            role: args.role,
            exactCopy: args.exactCopy,
            status: args.pageStatus,
            notes: args.notes,
          });
          return { data: { projectId: updated.projectId, series: updated.series } };
        }
        case "job_list": {
          const project = loadProject(args);
          const jobs = jobLedger.listJobs(project.projectDir, project.projectId, {
            status: args.jobStatus,
            limit: args.limit,
          });
          return { data: { projectId: project.projectId, jobs } };
        }
        case "job_status": {
          const project = loadProject(args);
          const jobId = nonempty.parse(args.jobId);
          const job = jobLedger.getJob(project.projectDir, project.projectId, jobId);
          if (!job) throw new Error(`Unknown image job: ${jobId}`);
          return { data: job };
        }
        case "job_cancel": {
          const project = loadProject(args);
          const jobId = nonempty.parse(args.jobId);
          return {
            data: jobLedger.cancelJob(project.projectDir, project.projectId, jobId, args.reason),
          };
        }
        case "role_job_list": {
          return {
            data: {
              jobs: roleJobManager
                .listJobs({
                  domain: "image",
                  projectId: args.projectId,
                  batchId: args.batchId,
                  limit: args.limit,
                })
                .map(summarizeAsyncRoleJob),
            },
          };
        }
        case "role_job_status": {
          const jobId = nonempty.parse(args.jobId);
          const job = roleJobManager.getJob(jobId);
          if (job?.domain !== "image") throw new Error(`Unknown image role job: ${jobId}`);
          return { data: job };
        }
        case "role_job_wait": {
          const jobId = args.jobId;
          const batchId = args.batchId;
          const ids = jobId
            ? [jobId]
            : batchId
              ? roleJobManager.listJobs({ domain: "image", batchId }).map((j) => j.jobId)
              : [];
          if (ids.length === 0) throw new Error("role_job_wait requires jobId or batchId");
          return { data: await roleJobManager.waitForJobs(ids, args.timeoutMs ?? 60_000) };
        }
        case "role_job_cancel": {
          const jobId = nonempty.parse(args.jobId);
          const existing = roleJobManager.getJob(jobId);
          if (existing?.domain !== "image") {
            throw new Error(`Unknown image role job: ${jobId}`);
          }
          return { data: roleJobManager.cancelJob(jobId) };
        }
        case "build_report": {
          const project = loadProject(args);
          return {
            data: workspace.buildProjectReport(project.projectId, {
              cleanupBuild: args.cleanupBuild,
            }),
          };
        }
        case "show_report": {
          const project = loadProject(args);
          return { data: workspace.readProjectReport(project.projectId) };
        }
        case "cleanup": {
          const project = loadProject(args);
          return {
            data: workspace.cleanupProjectArtifacts(project.projectId, {
              dryRun: args.dryRun,
              expertRuns: args.expertRuns,
              tempDirs: args.tempDirs,
              rejectedDrafts: args.rejectedDrafts,
            }),
          };
        }
        case "clear_cache": {
          const project = loadProject(args);
          return { data: workspace.clearProjectCache(project.projectId, args.dryRun) };
        }
      }
    },
    image_qc_and_handoff: async (raw) => {
      const args = schemas.image_qc_and_handoff.parse(raw);
      if (args.action === "inspect_tokens") {
        if (args.projectId) loadProject(args);
        const sourcePath = imageSource(args.projectId, args.assetId, args.imagePath);
        return { data: extractPlatformImageVisualTokens(sourcePath) };
      }
      const project = loadProject(args);
      const { projectId, projectDir } = project;
      switch (args.action) {
        case "verify_qc": {
          const report = runImageMachineQc(workspace, projectId, {
            assetIds: args.assetIds ?? (args.assetId ? [args.assetId] : undefined),
            expectedAspectRatio: args.expectedAspectRatio,
            aspectToleranceRatio: args.aspectToleranceRatio,
            minWidth: args.minWidth,
            minHeight: args.minHeight,
            checkBlackBorders: args.checkBlackBorders,
            requireAlpha: args.requireAlpha,
            checkSeries: args.checkSeries,
            persist: args.persist,
          });
          return { data: report };
        }
        case "submit_review": {
          let verdict = reviewVerdict.parse(args.verdict);
          const imageScorecard = PlatformImageScorecardSchema.safeParse(
            args.imageScorecard ?? args.scores,
          ).data;
          const blockingIssues = [...(args.blockingIssues ?? [])];
          if (verdict === "approve") {
            const failingAxes = Object.entries(imageScorecard ?? {})
              .filter(([, score]) => score < 6)
              .map(([axis]) => axis);
            if (!imageScorecard) {
              verdict = "revise";
              blockingIssues.push(
                `Approval requires all five image scorecard axes (0–10): ${Object.keys(PlatformImageScorecardSchema.shape).join(", ")}.`,
              );
            } else if (failingAxes.length > 0) {
              verdict = "revise";
              blockingIssues.push(`Image scorecard axes below 6/10: ${failingAxes.join(", ")}.`);
            } else if (blockingIssues.length > 0) {
              verdict = "revise";
            }
          }
          const record = {
            reviewId: platformShortId("review"),
            reviewer: args.reviewer ?? "external_brain",
            verdict,
            ...(args.summary ? { summary: args.summary } : {}),
            ...(args.scores ? { scores: args.scores } : {}),
            ...(imageScorecard || args.imageScorecard
              ? { imageScorecard: imageScorecard ?? args.imageScorecard }
              : {}),
            blockingIssues,
            warnings: args.warnings ?? [],
            assetIds: args.assetIds ?? (args.assetId ? [args.assetId] : []),
            ...(args.notes ? { notes: args.notes } : {}),
            submittedAt: new Date().toISOString(),
          };
          const updated = workspace.saveReview(projectId, record);
          const reviewerState = resolveReadyImageRoleExecutors("visual_reviewer");
          const reviewGate = defaultBrainGatePort.evaluateRoleDispatchGate({
            projectId,
            role: "visual_reviewer",
            roleInstance: "image_critic",
            action: "image_qc_and_handoff(submit_review)",
            roleEnabled: reviewerState.enabled,
            readyExecutorIds: reviewerState.readyExecutorIds,
            usedPlatformRole: false,
            bypassReason: args.bypassReason,
            failedRunId: args.failedRunId,
            verifyFailedRunId: makeImageFailedRunVerifier(projectId, projectDir),
          });
          recordImageRoleProvenance(projectDir, reviewGate.provenance);
          return {
            data: {
              projectId,
              review: record,
              totalReviews: updated.reviews.length,
              roleProvenance: reviewGate.provenance,
              ...(reviewGate.advisory ? { roleDispatchAdvisory: reviewGate.advisory } : {}),
            },
          };
        }
        case "approve_asset": {
          const assetId = EntityIdSchema.parse(args.assetId);
          const status = ImageApprovalStatusSchema.parse(
            args.approvalStatus ??
              (args.verdict === "approve" ? "approved" : args.verdict) ??
              "approved",
          );
          const result = workspace.approveAsset(projectId, assetId, status, args.notes);
          return {
            data: {
              projectId,
              asset: result.asset,
              ...(result.project.series ? { series: result.project.series } : {}),
            },
          };
        }
        case "visual_review": {
          if (args.async === true && !args.dryRun) {
            return enqueueAsyncImageRoleJob(
              "image_critic",
              projectId,
              args.executorId,
              async () => (await handlers.image_qc_and_handoff({ ...raw, async: false })).data,
            );
          }
          const evidenceImages =
            args.assetIds?.map((assetId) => ({
              path: workspace.resolveAssetPath(projectId, assetId),
              label: assetId,
              kind: "still",
            })) ??
            (args.assetId || args.imagePath
              ? [
                  {
                    path: imageSource(projectId, args.assetId, args.imagePath),
                    kind: "still",
                  },
                ]
              : undefined);
          const latestQc = project.qcReports?.at(-1);
          const baseEvidence = args.evidence ?? {};
          const evidence = PlatformVisualEvidenceBundleSchema.parse({
            ...baseEvidence,
            ...(baseEvidence.qcPassed === undefined && latestQc
              ? { qcPassed: latestQc.passed }
              : {}),
            ...(evidenceImages && { evidenceImages }),
            domain: "image",
            projectId,
          });
          const imageReviewBrief = {
            projectId,
            title: project.title,
            width: project.width,
            height: project.height,
            ...(project.visualBible ? { visualBible: project.visualBible } : {}),
            ...(project.series ? { series: project.series } : {}),
            ...(latestQc ? { latestQc } : {}),
          };
          const result = await defaultVisualReviewerRolePort.review({
            ...roleDispatchArgs.parse(args),
            repoRoot,
            dataRoot: projectDir,
            evidence,
            contextFiles: {
              "image-review-brief.json": {
                kind: "inline",
                content: `${JSON.stringify(imageReviewBrief, null, 2)}\n`,
              },
            },
            skillSearchRoots,
            brief: args.brief,
            requireQcPass: args.requireQcPass,
          });
          if (result.report && !args.dryRun) workspace.saveReview(projectId, result.report);
          if (!args.dryRun) {
            const gateRes = defaultBrainGatePort.evaluateRoleDispatchGate({
              projectId,
              role: "visual_reviewer",
              roleInstance: "image_critic",
              action: "image_qc_and_handoff(visual_review)",
              roleEnabled: true,
              readyExecutorIds: [],
              usedPlatformRole: true,
              outcome: result.report ? "succeeded" : "failed",
              executorId: result.selectedExecutorId,
              model: result.effectiveModel,
              runId: result.report?.reviewId,
            });
            recordImageRoleProvenance(projectDir, gateRes.provenance);
          }
          return { data: result };
        }
        case "export_handoff": {
          // Auto-resolve registered projectDir when omitted; still verify repo containment.
          const resolvedProjectDir = args.projectDir
            ? resolveUserProjectDir(args.projectDir, { repoRoot })
            : resolveUserProjectDir(projectDir, { repoRoot });
          const outputDir = args.outputDir
            ? resolveUserProjectDir(args.outputDir, { repoRoot, label: "outputDir" })
            : resolveContainedPlatformPath(resolvedProjectDir, "handoffs");
          if (!isPathInsideDir(outputDir, resolvedProjectDir))
            throw new Error("outputDir must be inside projectDir");
          const assetIds =
            args.assetIds ??
            (args.assetId ? [args.assetId] : project.assets.map((asset) => asset.assetId));
          if (
            !assetIds.length ||
            assetIds.length > 64 ||
            new Set(assetIds).size !== assetIds.length
          ) {
            throw new Error("Select between 1 and 64 unique image assets to export");
          }
          const metadataOverrides = ImageHandoffMetadataSchema.parse(args.metadata ?? {});
          const assets = assetIds.map((id) => {
            const asset = project.assets.find((item) => item.assetId === id);
            if (!asset) throw new Error(`Unknown image asset: ${id}`);
            if (!args.allowUnapproved && asset.approvalStatus === "rejected") {
              throw new Error(
                `Cannot export rejected image asset '${id}'. Pass allowUnapproved: true to override.`,
              );
            }
            const sourcePath = workspace.resolveAssetPath(projectId, id);
            const current = sha256FileStream(sourcePath);
            if (current.sha256 !== asset.sha256 || current.size !== asset.size) {
              throw new Error(`Image asset changed since import: ${id}`);
            }
            const metadata = ImageHandoffMetadataSchema.parse({
              ...ImageHandoffMetadataSchema.strip().parse(asset),
              ...metadataOverrides,
            });
            return { id, sourcePath, kind: "image" as const, metadata };
          });
          const latestQc = project.qcReports?.at(-1);
          if (!args.allowUnapproved) {
            const { report } = workspace.buildProjectReport(projectId);
            if (latestQc?.passed === false || report.deliveryGateStatus === "tech_qc_failed") {
              throw new Error(
                "Cannot export handoff after failed machine QC (tech_qc_failed). Pass allowUnapproved: true to override.",
              );
            }
            if (report.deliveryGateStatus === "visual_review_failed") {
              throw new Error(
                "Cannot export handoff after a failed visual review (visual_review_failed). Pass allowUnapproved: true to override.",
              );
            }
          }
          const autoChecks = [...(args.checks ?? [])];
          const latestReview = project.reviews.at(-1);
          if (!args.checks && latestQc) {
            autoChecks.push(
              HandoffCheckReceiptSchema.parse({
                checkerId: "image.verify_qc",
                verdict: latestQc.passed ? "passed" : "failed",
                summary: latestQc.passed
                  ? `Machine QC passed (${latestQc.assetChecks.length} asset(s))`
                  : `Machine QC failed: ${latestQc.blockingIssues.join("; ").slice(0, 300)}`,
                checkedAt: latestQc.checkedAt,
              }),
            );
          }
          if (!args.checks && latestReview) {
            const scorecard = PlatformImageScorecardSchema.safeParse(
              latestReview.imageScorecard ?? latestReview.scores,
            ).data;
            const minAxisScore = scorecard && Math.min(...Object.values(scorecard));
            const passed =
              latestReview.verdict === "approve" &&
              !reviewHasBlockingIssues(latestReview) &&
              minAxisScore !== undefined &&
              minAxisScore >= 6;
            const checkedAt = latestReview.submittedAt ?? latestReview.createdAt;
            autoChecks.push(
              HandoffCheckReceiptSchema.parse({
                checkerId: "image.visual_review",
                verdict: passed ? "passed" : "failed",
                summary:
                  typeof latestReview.summary === "string" && latestReview.summary.trim()
                    ? latestReview.summary.slice(0, 600)
                    : `Visual review ${passed ? "passed" : "did not meet approval criteria"}.`,
                checkedAt: typeof checkedAt === "string" ? checkedAt : undefined,
                metrics: { ...(scorecard ? { imageScorecard: scorecard, minAxisScore } : {}) },
              }),
            );
          }
          const bundleId = args.bundleId ?? platformShortId("handoff");
          fs.mkdirSync(outputDir, { recursive: true });
          // Reserve the directory so a concurrent export cannot overwrite an existing bundle.
          fs.mkdirSync(resolveContainedPlatformPath(outputDir, bundleId));
          const result = exportHandoffBundle({
            outputDir,
            bundleId,
            title: args.title,
            notes: args.notes,
            checks: autoChecks,
            producer: { domain: "image", projectId },
            assets,
          });
          importHandoffBundle(result.manifestPath, { expectedKinds: ["image"] });
          return { data: result };
        }
        case "import_handoff": {
          const bundle = importHandoffBundle(nonempty.parse(args.bundlePath), {
            expectedKinds: ["image"],
            requirePassedChecks: args.requirePassedChecks,
          });
          const sources = bundle.assets.map(({ entry, absolutePath }) => {
            if (!/.(png|jpe?g|webp|gif|bmp|tiff?|avif)$/i.test(absolutePath) || entry.bytes === 0) {
              throw new Error(`Unsupported handoff image: ${entry.filename}`);
            }
            const parsedMeta =
              bundle.manifest.producer.domain === "image"
                ? ImageHandoffMetadataSchema.parse(entry.metadata)
                : (() => {
                    const safe = ImageHandoffMetadataSchema.strip()
                      .partial()
                      .safeParse(entry.metadata);
                    return safe.success ? safe.data : {};
                  })();
            return {
              entry,
              absolutePath,
              metadata: parsedMeta,
            };
          });
          const assets = sources.map(({ entry, absolutePath, metadata }) => {
            const assetId =
              "asset-" +
              createHash("sha256")
                .update(
                  JSON.stringify([
                    bundle.manifest.producer,
                    bundle.manifest.bundleId,
                    entry.id,
                    entry.sha256,
                  ]),
                )
                .digest("hex")
                .slice(0, 32);
            const imported = workspace
              .loadProject(projectId)
              .assets.find((asset) => asset.assetId === assetId);
            if (imported) {
              const existing = sha256FileStream(workspace.resolveAssetPath(projectId, assetId));
              if (existing.sha256 !== entry.sha256 || existing.size !== entry.bytes) {
                throw new Error(`Previously imported image changed: ${assetId}`);
              }
              return imported;
            }
            return workspace.importImageAsset(projectId, {
              ...metadata,
              assetId,
              sourcePath: absolutePath,
            });
          });
          return { data: { manifest: bundle.manifest, assets } };
        }
      }
    },
    image_edit: async (raw, signal) => {
      const args = schemas.image_edit.parse(raw);
      const { projectId } = loadProject(args);
      switch (args.action) {
        case "crop": {
          const asset = await cropOrResizeImage(
            workspace,
            projectId,
            ImageCropResizeOptionsSchema.parse(args),
            signal,
          );
          return assetOutcome(projectId, args.returnImage, asset);
        }
        case "upscale": {
          const asset = await upscaleImage(
            workspace,
            projectId,
            ImageUpscaleOptionsSchema.parse(args),
            signal,
          );
          return assetOutcome(projectId, args.returnImage, asset);
        }
        case "fit_aspect": {
          const asset = await fitAspectImage(
            workspace,
            projectId,
            ImageFitAspectOptionsSchema.parse(args),
            signal,
          );
          return assetOutcome(projectId, args.returnImage, asset);
        }
        case "trim_border": {
          const result = await trimBorderImage(
            workspace,
            projectId,
            ImageTrimBorderOptionsSchema.parse(args),
            signal,
          );
          return assetOutcome(projectId, args.returnImage, result.asset, {
            trimmed: result.trimmed,
            detectedCrop: result.detectedCrop,
          });
        }
        case "remove_background": {
          const asset = await removeBackgroundImage(
            workspace,
            projectId,
            ImageRemoveBackgroundOptionsSchema.parse(args),
            signal,
          );
          return assetOutcome(projectId, args.returnImage, asset);
        }
        case "composite": {
          const asset = await compositeOverlayImage(
            workspace,
            projectId,
            ImageCompositeOptionsSchema.parse(args),
            signal,
          );
          return assetOutcome(projectId, args.returnImage, asset);
        }
        case "extract_parallax_layers": {
          const layers = await extractParallaxLayers(
            workspace,
            projectId,
            ImageParallaxOptionsSchema.parse(args),
            signal,
          );
          return withImages(
            layers,
            args.returnImage,
            args.returnImage === false
              ? []
              : Object.values(layers).map((asset) =>
                  workspace.resolveAssetPath(projectId, asset.assetId),
                ),
          );
        }
        case "contact_sheet": {
          const sheet = await composeContactSheet(
            workspace,
            projectId,
            ImageContactSheetOptionsSchema.parse(args),
            signal,
          );
          return withImages(sheet, args.returnImage, [sheet.outputPath]);
        }
        case "compare":
          return {
            data: compareImages(workspace, projectId, {
              assetIdA: EntityIdSchema.parse(args.assetIdA),
              assetIdB: EntityIdSchema.parse(args.assetIdB),
            }),
          };
      }
    },
    image_generate: async (raw, signal) => {
      const args = schemas.image_generate.parse(raw);
      const project = loadProject(args);
      const { projectId, projectDir } = project;
      switch (args.action) {
        case "import": {
          const asset = workspace.importImageAsset(projectId, {
            sourcePath: nonempty.parse(args.sourcePath),
            assetId: args.assetId,
            role: args.role,
            providerId: args.providerId,
            promptHash: args.promptHash,
            seed: args.seed,
            styleAnchorId: args.styleAnchorId,
            notes: args.notes,
            jobId: args.jobId,
            seriesPage: args.seriesPage,
            appliedReferences: args.appliedReferences,
            droppedReferences: args.droppedReferences,
          });
          const persistedPath = workspace.resolveAssetPath(projectId, asset.assetId);
          const reconciledJob = jobLedger.reconcileDelegatedImport(projectDir, projectId, {
            promptHash: args.promptHash,
            jobId: args.jobId,
            assetId: asset.assetId,
            outputPath: persistedPath,
            sha256: asset.sha256,
          });
          if (args.seriesPage && workspace.loadProject(projectId).series) {
            workspace.bindSeriesPage(projectId, {
              pageIndex: args.seriesPage,
              assetId: asset.assetId,
              status: "draft",
            });
          }
          return assetOutcome(
            projectId,
            args.returnImage,
            asset,
            reconciledJob ? { reconciledJob } : undefined,
          );
        }
        case "render_html": {
          const asset = await renderHtmlToImage(
            workspace,
            projectId,
            {
              htmlContent: args.htmlContent,
              url: args.url,
              width: args.width,
              height: args.height,
              deviceScaleFactor: args.deviceScaleFactor,
              omitBackground: args.omitBackground,
              waitMs: args.waitMs,
              assetId: args.assetId,
              filename: args.filename,
            },
            signal,
          );
          if (args.seriesPage && workspace.loadProject(projectId).series) {
            workspace.bindSeriesPage(projectId, {
              pageIndex: args.seriesPage,
              assetId: asset.assetId,
              status: "draft",
            });
          }
          const projectDir = workspace.getProjectPaths(projectId).projectDir;
          const workerState = resolveReadyImageRoleExecutors("workers");
          const workerRunId = args.workerRunId?.trim() || undefined;
          const gateRes = defaultBrainGatePort.evaluateRoleDispatchGate({
            projectId,
            role: "worker",
            roleInstance: "image_template_coder",
            action: "image_generate(render_html)",
            roleEnabled: workerState.enabled,
            readyExecutorIds: workerState.readyExecutorIds,
            usedPlatformRole: Boolean(workerRunId),
            runId: workerRunId,
            bypassReason: args.bypassReason?.trim() || args.bypassRoleReason?.trim(),
            failedRunId: args.failedRunId?.trim(),
            verifyFailedRunId: makeImageFailedRunVerifier(projectId, projectDir),
          });
          recordImageRoleProvenance(projectDir, gateRes.provenance);
          return assetOutcome(projectId, args.returnImage, asset, {
            roleProvenance: gateRes.provenance,
            ...(gateRes.advisory ? { roleDispatchAdvisory: gateRes.advisory } : {}),
          });
        }
        case "render_template": {
          loadRegistry();
          const rendered = await renderImageTemplateAsset(
            workspace,
            repoRoot,
            projectId,
            ImageRenderTemplateOptionsSchema.parse({
              presetId: args.presetId,
              props: args.props,
              imageAssetId: args.imageAssetId,
              fontId: args.fontId,
              width: args.width,
              height: args.height,
              deviceScaleFactor: args.deviceScaleFactor,
              omitBackground: args.omitBackground,
              assetId: args.assetId,
              filename: args.filename,
              seriesPage: args.seriesPage,
            }),
            signal,
          );
          if (args.seriesPage && workspace.loadProject(projectId).series) {
            workspace.bindSeriesPage(projectId, {
              pageIndex: args.seriesPage,
              assetId: rendered.asset.assetId,
              status: "draft",
            });
          }
          return assetOutcome(projectId, args.returnImage, rendered.asset, {
            templateId: rendered.template.id,
            usedFontId: rendered.usedFontId,
            usedImageSource: rendered.usedImageSource,
          });
        }
        case "author_batch": {
          const tasks = args.tasks;
          if (!tasks?.length) throw new Error("author_batch requires at least one task");
          if (args.async === true && !args.dryRun) {
            return enqueueAsyncImageRoleJob(
              "image_template_coder",
              projectId,
              undefined,
              async (jobSignal) =>
                (await handlers.image_generate({ ...raw, async: false }, jobSignal)).data,
            );
          }
          const result = await dispatchImageTemplateWorkerBatch({
            repoRoot,
            dataRoot,
            workspace,
            projectId,
            tasks,
            configPath,
            allocationOverride: args.allocationOverride,
            maxConcurrency: args.maxConcurrency,
            dryRun: args.dryRun,
            stageOnDryRun: args.stageOnDryRun,
            signal,
          });
          if (!args.dryRun) {
            const gateRes = defaultBrainGatePort.evaluateRoleDispatchGate({
              projectId,
              role: "worker",
              roleInstance: "image_template_coder",
              action: "image_generate(author_batch)",
              roleEnabled: true,
              readyExecutorIds: [],
              usedPlatformRole: true,
              outcome: result.ok ? "succeeded" : "failed",
            });
            recordImageRoleProvenance(
              workspace.getProjectPaths(projectId).projectDir,
              gateRes.provenance,
            );
          }
          return { data: result };
        }
        case "batch_generate": {
          const items = args.items;
          if (!items?.length) throw new Error("batch_generate requires at least one item");
          const registry = loadRegistry();
          const providers = configuredImageProviders(registry);
          const savedProviderId = defaultsStore.read(projectId)?.providerId;
          const { caps: providerCaps, failoverGroups } = imageProviderPoolMeta(registry);

          const allPoolNodesById = new Map<string, ProviderPoolNode>();
          let anyMultiNodePool = false;
          const itemStates = items.map((item, index) => {
            const explicitProviderId = item.providerId ?? args.providerId;
            const primary = selectImageProvider(providers, explicitProviderId, savedProviderId);
            const resolvedPool = resolveImagePoolForPrimary(
              providers,
              providerCaps,
              failoverGroups,
              primary,
              explicitProviderId,
            );
            const allowItemFailover = (item.allowFallback ?? args.allowFallback) !== false;
            const effectiveNodes =
              resolvedPool.hasMultiNodePool && !allowItemFailover && primary
                ? [
                    {
                      id: primary.id,
                      maxConcurrency: defaultImageProviderCap(primary, providerCaps),
                      isDefault: primary.isDefault,
                    },
                  ]
                : resolvedPool.nodes;
            if (effectiveNodes.length > 1) anyMultiNodePool = true;
            for (const node of effectiveNodes) {
              if (!allPoolNodesById.has(node.id)) allPoolNodesById.set(node.id, node);
            }
            return {
              index,
              item,
              explicitProviderId,
              primaryId: primary?.id,
              nodes: effectiveNodes,
              strictPrimaryId: effectiveNodes.length > 1 ? resolvedPool.strictPrimaryId : undefined,
              allowItemFailover,
              triedProviders: new Set<string>(),
              lastError: undefined as unknown,
              status: "pending" as "pending" | "running" | "done",
            };
          });

          const totalPoolCap = Math.max(
            1,
            [...allPoolNodesById.values()].reduce((sum, node) => sum + node.maxConcurrency, 0),
          );
          const nominalStrictCap = itemStates.every((st) => st.strictPrimaryId)
            ? Math.max(
                1,
                [...new Set(itemStates.map((st) => st.strictPrimaryId!))].reduce(
                  (sum, id) => sum + (allPoolNodesById.get(id)?.maxConcurrency ?? 4),
                  0,
                ),
              )
            : totalPoolCap;
          const concurrencyCap = Math.min(32, nominalStrictCap);
          const requestedConcurrency = args.maxConcurrency ?? concurrencyCap;
          const concurrency = Math.max(1, Math.min(concurrencyCap, requestedConcurrency));
          const effectiveConcurrency = Math.min(concurrency, items.length);
          const dispatchCap = Math.max(concurrency, Math.min(32, totalPoolCap));

          const poolTracker = new ProviderPoolTracker([...allPoolNodesById.values()]);
          const nodeRuntimes = new Map<
            string,
            { inFlight: number; degraded: boolean; consecutiveRateLimits: number }
          >();
          for (const node of allPoolNodesById.values()) {
            nodeRuntimes.set(node.id, { inFlight: 0, degraded: false, consecutiveRateLimits: 0 });
          }

          const results: Array<{
            index: number;
            ok: boolean;
            status: "completed" | "delegate_to_brain" | "failed";
            providerId?: string;
            result?: unknown;
            assetId?: string;
            error?: string;
          }> = new Array(items.length);

          let totalInFlight = 0;
          let completedCount = 0;
          let wake: (() => void) | undefined;
          const notify = () => wake?.();

          const getEligibleNodes = (st: (typeof itemStates)[number]): ProviderPoolNode[] => {
            const untried = st.nodes.filter((node) => !st.triedProviders.has(node.id));
            if (st.strictPrimaryId) {
              const strictRt = nodeRuntimes.get(st.strictPrimaryId);
              if (
                strictRt &&
                !strictRt.degraded &&
                !st.triedProviders.has(st.strictPrimaryId) &&
                untried.some((node) => node.id === st.strictPrimaryId)
              ) {
                return untried.filter((node) => node.id === st.strictPrimaryId);
              }
            }
            return untried;
          };

          const runItemOnNode = async (
            st: (typeof itemStates)[number],
            chosenNode: ProviderPoolNode | undefined,
          ) => {
            const providerId = chosenNode?.id;
            const rt = providerId ? nodeRuntimes.get(providerId) : undefined;
            const releaseShared = providerId
              ? acquireSharedProviderSlot("image", providerId)
              : undefined;
            st.status = "running";
            totalInFlight += 1;
            if (rt) rt.inFlight += 1;
            if (providerId) poolTracker.recordAttempt(providerId);
            const useNodeOverride = st.nodes.length > 1 && providerId !== undefined;
            try {
              const outcome = await executeSingleGenerateItem(
                projectId,
                {
                  ...st.item,
                  providerId: useNodeOverride
                    ? providerId
                    : (st.item.providerId ?? args.providerId),
                  model:
                    useNodeOverride && st.explicitProviderId && providerId !== st.explicitProviderId
                      ? undefined
                      : st.item.model,
                  promptSpecId: st.item.promptSpecId ?? args.promptSpecId,
                  compiledPromptContext:
                    st.item.compiledPromptContext ?? args.compiledPromptContext,
                  stage: st.item.stage ?? args.stage,
                  resolutionTier: st.item.resolutionTier ?? args.resolutionTier,
                  quality: st.item.quality ?? args.quality,
                  sizeOverride: st.item.sizeOverride ?? args.sizeOverride,
                  fitMode: st.item.fitMode ?? args.fitMode,
                  allowFallback: useNodeOverride
                    ? false
                    : (st.item.allowFallback ?? args.allowFallback),
                  allowDropExcessRefs: st.item.allowDropExcessRefs ?? args.allowDropExcessRefs,
                  seriesPage: st.item.seriesPage ?? args.seriesPage,
                  useCache: args.useCache,
                  persistDefaults: args.persistDefaults,
                  maxRetries: args.maxRetries,
                  autoVerifyQc: args.autoVerifyQc,
                  maxQualityRetries: args.maxQualityRetries,
                },
                signal,
              );
              if (providerId) {
                markSharedProviderHealthy("image", providerId);
                poolTracker.recordSuccess(providerId);
              }
              st.status = "done";
              completedCount += 1;
              results[st.index] = {
                index: st.index,
                ok: true,
                status: outcome.status,
                ...(providerId ? { providerId } : {}),
                result: outcome,
                ...(outcome.status === "completed" ? { assetId: outcome.asset.assetId } : {}),
              };
            } catch (error) {
              const errMsg = error instanceof Error ? error.message : String(error);
              st.lastError = error;
              if (providerId && rt && st.nodes.length > 1 && !signal?.aborted) {
                const classified = classifyProviderNodeFailure(error);
                if (classified.isNodeFailure) {
                  markSharedProviderDegraded(
                    "image",
                    providerId,
                    classified.reason,
                    classified.cooldownMs,
                  );
                  if (classified.isHardOutage || !classified.isRateLimited) {
                    rt.degraded = true;
                  } else {
                    rt.consecutiveRateLimits += 1;
                    if (rt.consecutiveRateLimits >= 2) rt.degraded = true;
                  }
                }
                poolTracker.recordFailure(providerId, classified.reason, rt.degraded);
                st.triedProviders.add(providerId);
                const peer =
                  classified.isNodeFailure && st.allowItemFailover
                    ? selectLeastUtilizedProvider(
                        st.nodes.filter((n) => !st.triedProviders.has(n.id)),
                        {
                          getInFlight: (id) => nodeRuntimes.get(id)?.inFlight ?? 0,
                          isDegraded: (id) => nodeRuntimes.get(id)?.degraded === true,
                          requireCapacity: false,
                        },
                      )
                    : undefined;
                if (peer) {
                  poolTracker.recordFailover({
                    itemKey: st.item.assetId ?? `idx_${st.index}`,
                    fromProviderId: providerId,
                    toProviderId: peer.id,
                    reason: classified.reason,
                    stage: "generate",
                  });
                  st.status = "pending";
                  return;
                }
              } else if (providerId) {
                poolTracker.recordFailure(providerId, errMsg, false);
              }
              st.status = "done";
              completedCount += 1;
              results[st.index] = {
                index: st.index,
                ok: false,
                status: "failed",
                ...(providerId ? { providerId } : {}),
                error: errMsg,
              };
            } finally {
              releaseShared?.();
              totalInFlight -= 1;
              if (rt) rt.inFlight -= 1;
              notify();
            }
          };

          const batchId = platformShortId("image-batch");
          const lease = { domain: "image", kind: "batch_generate", jobId: batchId };
          writeActiveJobLease(dataRoot, { ...lease, status: "running" });
          let leaseRefreshError: unknown;
          const leaseRefresh = setInterval(() => {
            try {
              writeActiveJobLease(dataRoot, { ...lease, status: "running" });
              leaseRefreshError = undefined;
            } catch (error) {
              leaseRefreshError = error;
            }
          }, 5 * 60_000).unref();

          try {
            while (completedCount < itemStates.length) {
              signal?.throwIfAborted();
              let dispatched = false;
              for (const st of itemStates) {
                if (st.status !== "pending") continue;
                if (st.nodes.length === 0) {
                  dispatched = true;
                  void runItemOnNode(st, undefined);
                  continue;
                }
                const eligible = getEligibleNodes(st);
                const healthy = eligible.filter((n) => !nodeRuntimes.get(n.id)?.degraded);
                if (healthy.length === 0) {
                  st.status = "done";
                  completedCount += 1;
                  const err = st.lastError;
                  results[st.index] = {
                    index: st.index,
                    ok: false,
                    status: "failed",
                    error:
                      err instanceof Error
                        ? err.message
                        : `No healthy image provider left for item #${st.index}.`,
                  };
                  dispatched = true;
                  continue;
                }
                if (totalInFlight >= dispatchCap) continue;
                const readyNow = healthy.filter((n) => {
                  const rt = nodeRuntimes.get(n.id)!;
                  return rt.inFlight < n.maxConcurrency;
                });
                if (readyNow.length === 0) continue;
                const chosen = selectLeastUtilizedProvider(readyNow, {
                  getInFlight: (id) => nodeRuntimes.get(id)?.inFlight ?? 0,
                  isDegraded: (id) => nodeRuntimes.get(id)?.degraded === true,
                });
                if (chosen) {
                  dispatched = true;
                  void runItemOnNode(st, chosen);
                }
              }
              if (completedCount >= itemStates.length) break;
              if (dispatched) continue;
              await new Promise<void>((resolve) => {
                const resume = () => {
                  wake = undefined;
                  signal?.removeEventListener("abort", resume);
                  resolve();
                };
                wake = resume;
                signal?.addEventListener("abort", resume, { once: true });
                if (signal?.aborted) resume();
              });
            }
            signal?.throwIfAborted();

            const completedAssetIds = results
              .filter((r) => r.status === "completed" && r.assetId)
              .map((r) => r.assetId!);
            const contactSheet =
              args.buildContactSheet && completedAssetIds.length > 0
                ? await composeContactSheet(
                    workspace,
                    projectId,
                    { assetIds: completedAssetIds },
                    signal,
                  )
                : undefined;

            if (leaseRefreshError) throw leaseRefreshError;
            const poolSummary =
              anyMultiNodePool || poolTracker.hasFailoverOrDegradation()
                ? poolTracker.buildSummary()
                : undefined;
            const payload = {
              projectId,
              total: items.length,
              completed: results.filter((r) => r.status === "completed").length,
              delegated: results.filter((r) => r.status === "delegate_to_brain").length,
              failed: results.filter((r) => r.status === "failed").length,
              concurrency,
              requestedConcurrency,
              effectiveConcurrency,
              ...(requestedConcurrency > concurrency
                ? {
                    concurrencyNotice: `Requested concurrency ${requestedConcurrency} was capped at ${concurrency}.`,
                  }
                : {}),
              ...(poolSummary ? poolSummary : {}),
              results,
              ...(contactSheet ? { contactSheet } : {}),
            };
            return withImages(
              payload,
              args.returnImage,
              contactSheet ? [contactSheet.outputPath] : [],
            );
          } finally {
            clearInterval(leaseRefresh);
            removeActiveJobLease(dataRoot, lease);
          }
        }
        case "generate": {
          const registry = loadRegistry();
          const providers = configuredImageProviders(registry);
          const savedProviderId = defaultsStore.read(projectId)?.providerId;
          const { caps: providerCaps, failoverGroups } = imageProviderPoolMeta(registry);
          const primary = selectImageProvider(providers, args.providerId, savedProviderId);
          const pool = resolveImagePoolForPrimary(
            providers,
            providerCaps,
            failoverGroups,
            primary,
            args.providerId,
          );
          const usePoolFailover = pool.hasMultiNodePool && args.allowFallback !== false;

          let result: Awaited<ReturnType<typeof executeSingleGenerateItem>>;
          let poolSummary: ReturnType<ProviderPoolTracker["buildSummary"]> | undefined;
          if (!usePoolFailover) {
            result = await executeSingleGenerateItem(
              projectId,
              {
                prompt: nonempty.parse(args.prompt),
                promptSpecId: args.promptSpecId,
                compiledPromptContext: args.compiledPromptContext,
                negativePrompt: args.negativePrompt,
                providerId: args.providerId,
                width: args.width,
                height: args.height,
                stage: args.stage,
                resolutionTier: args.resolutionTier,
                quality: args.quality,
                sizeOverride: args.sizeOverride,
                model: args.model,
                seed: args.seed,
                role: args.role,
                styleAnchorId: args.styleAnchorId,
                assetId: args.assetId,
                referenceAssetIds: args.referenceAssetIds,
                referencePaths: args.referencePaths,
                references: args.references,
                allowFallback: args.allowFallback,
                allowDropExcessRefs: args.allowDropExcessRefs,
                fitMode: args.fitMode,
                seriesPage: args.seriesPage,
                notes: args.notes,
                useCache: args.useCache,
                persistDefaults: args.persistDefaults,
              },
              signal,
            );
          } else {
            const tracker = new ProviderPoolTracker(pool.nodes);
            const tried = new Set<string>();
            let lastError: unknown;
            let succeededResult: Awaited<ReturnType<typeof executeSingleGenerateItem>> | undefined;
            while (tried.size < pool.nodes.length) {
              signal?.throwIfAborted();
              const eligible = pool.nodes.filter((n) => !tried.has(n.id));
              const chosen =
                tried.size === 0 && args.providerId
                  ? eligible.find((n) => n.id === args.providerId)
                  : (selectLeastUtilizedProvider(eligible, {
                      getInFlight: (id) => getSharedProviderInFlight("image", id),
                      isDegraded: (id) => isSharedProviderDegraded("image", id).degraded,
                      requireCapacity: false,
                    }) ?? eligible[0]);
              if (!chosen) break;
              tried.add(chosen.id);
              const releaseShared = acquireSharedProviderSlot("image", chosen.id);
              tracker.recordAttempt(chosen.id);
              try {
                succeededResult = await executeSingleGenerateItem(
                  projectId,
                  {
                    prompt: nonempty.parse(args.prompt),
                    promptSpecId: args.promptSpecId,
                    compiledPromptContext: args.compiledPromptContext,
                    negativePrompt: args.negativePrompt,
                    providerId: chosen.id,
                    width: args.width,
                    height: args.height,
                    stage: args.stage,
                    resolutionTier: args.resolutionTier,
                    quality: args.quality,
                    sizeOverride: args.sizeOverride,
                    model:
                      args.providerId && chosen.id !== args.providerId ? undefined : args.model,
                    seed: args.seed,
                    role: args.role,
                    styleAnchorId: args.styleAnchorId,
                    assetId: args.assetId,
                    referenceAssetIds: args.referenceAssetIds,
                    referencePaths: args.referencePaths,
                    references: args.references,
                    allowFallback: false,
                    allowDropExcessRefs: args.allowDropExcessRefs,
                    fitMode: args.fitMode,
                    seriesPage: args.seriesPage,
                    notes: args.notes,
                    useCache: args.useCache,
                    persistDefaults: args.persistDefaults,
                  },
                  signal,
                );
                markSharedProviderHealthy("image", chosen.id);
                tracker.recordSuccess(chosen.id);
                break;
              } catch (error) {
                lastError = error;
                if (signal?.aborted) throw error;
                const classified = classifyProviderNodeFailure(error);
                if (classified.isNodeFailure) {
                  markSharedProviderDegraded(
                    "image",
                    chosen.id,
                    classified.reason,
                    classified.cooldownMs,
                  );
                }
                tracker.recordFailure(chosen.id, classified.reason, classified.isNodeFailure);
                const remaining = pool.nodes.filter((n) => !tried.has(n.id));
                if (!classified.isNodeFailure || remaining.length === 0) throw error;
                const peer =
                  selectLeastUtilizedProvider(remaining, {
                    getInFlight: (id) => getSharedProviderInFlight("image", id),
                    isDegraded: (id) => isSharedProviderDegraded("image", id).degraded,
                    requireCapacity: false,
                  }) ?? remaining[0]!;
                tracker.recordFailover({
                  itemKey: args.assetId ?? "generate",
                  fromProviderId: chosen.id,
                  toProviderId: peer.id,
                  reason: classified.reason,
                  stage: "generate",
                });
              } finally {
                releaseShared();
              }
            }
            if (!succeededResult) {
              throw lastError ?? new Error("All image providers in failoverGroup failed.");
            }
            result = succeededResult;
            if (tracker.hasFailoverOrDegradation()) {
              poolSummary = tracker.buildSummary();
            }
          }
          const finalResult = poolSummary ? { ...result, ...poolSummary } : result;
          if (finalResult.status === "delegate_to_brain") {
            return { data: finalResult };
          }
          return withImages(
            finalResult,
            args.returnImage,
            args.returnImage === false ? [] : [finalResult.outputPath],
          );
        }
      }
    },
  };
  return {
    repoRoot,
    dataRoot,
    configPath,
    store,
    workspace,
    jobLedger,
    defaultsStore,
    inspectImageResources,
    handlers,
    close: () => store.close(),
  };
}

const descriptions: Record<keyof typeof schemas, string> = {
  image_env:
    "Inspect Image Studio capabilities and resource cards, run preflight, configure the registry, or manage role models.",
  image_catalog:
    "Discover skills, image providers and their capabilities, asset-pack templates, style anchors, and fonts.",
  image_project:
    "Create, inspect status, manage visual bible, multi-page series, job ledger, delivery reports, and cleanup.",
  image_ideation: "Manage creative proposals or dispatch the image director.",
  image_prompt: "Expand, evaluate, compile, or persist image prompt specs.",
  image_generate:
    "Generate single/batch images, import, render HTML/asset-pack templates, or run parallel template workers.",
  image_edit:
    "Crop, upscale, fit aspect, trim borders, remove background, composite, extract parallax layers, build contact sheets, or compare images.",
  image_qc_and_handoff:
    "Inspect tokens, run deterministic machine QC, submit or dispatch visual reviews, approve assets, and exchange verified bundles.",
};

export function createImageToolSpecs(
  ctx: ReturnType<typeof createImageHandlers>,
): DomainToolSpec[] {
  return (Object.keys(schemas) as Array<keyof typeof schemas>).map((name) => ({
    name,
    description: descriptions[name],
    inputSchema: schemas[name],
    handler: ctx.handlers[name],
  }));
}

export function createImageMcpServer(options: ImageServerOptions) {
  const ctx = createImageHandlers(options);
  const server = new McpServer({ name: "agentforge-image", version: "0.1.0" });
  const toolSpecs = createImageToolSpecs(ctx);
  bindDomainToolsToMcpServer(server, toolSpecs);
  function registerResource(name: string, uri: string, load: () => Promise<ImageToolOutcome>) {
    server.registerResource(name, uri, { mimeType: "application/json" }, async (resourceUri) => ({
      contents: [
        {
          uri: resourceUri.href,
          mimeType: "application/json",
          text: JSON.stringify((await load()).data, null, 2),
        },
      ],
    }));
  }
  registerResource("image-skills", "videocreator://skills", () =>
    ctx.handlers.image_catalog({ action: "list_skills" }),
  );
  registerResource("image-capabilities", "videocreator://image-capabilities", () =>
    ctx.handlers.image_env({ action: "info" }),
  );
  registerResource("image-resource-cards", "videocreator://resource-cards", async () => ({
    data: { domain: "image", cards: (await ctx.inspectImageResources()).resourceCards },
  }));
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
