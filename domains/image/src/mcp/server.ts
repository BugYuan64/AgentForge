import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { DomainPluginRegistryFileSchema } from "../../../../platform/config/registryCore.js";
import {
  loadDomainSliceRegistry,
  saveDomainSliceRegistry,
} from "../../../../platform/config/registryKernel.js";
import {
  isSkillDisabled,
  isToolDisabled,
  ResourceDisabledError,
} from "../../../../platform/config/runtimeContext.js";
import {
  HandoffCheckReceiptSchema,
  ImageHandoffMetadataSchema,
} from "../../../../platform/contracts/handoff.js";
import {
  CreationModeSchema,
  CreativeProposalBundleSchema,
  DirectorModeSchema,
  EntityIdSchema,
  evaluateProposalBundleRichness,
  ImagePromptSpecSchema,
  MetaPromptBriefSchema,
  PlatformExecutorEffortSchema,
  PlatformSlotRoleSchema,
  PlatformVisualEvidenceBundleSchema,
  ProjectBibleSchema,
  PromptEntryModeSchema,
  RoleModelSwitchRequestSchema,
  RoleModelSwitchScopeSchema,
  WorkerAllocationSlotSchema,
} from "../../../../platform/contracts/index.js";
import { exportHandoffBundle, importHandoffBundle } from "../../../../platform/core/handoff.js";
import { platformShortId, sha256FileStream } from "../../../../platform/core/hash.js";
import { resolveContainedPlatformPath } from "../../../../platform/core/paths.js";
import { isPathInsideDir, resolveUserProjectDir } from "../../../../platform/core/projectRoots.js";
import { PlatformStore } from "../../../../platform/core/store.js";
import "../../../../platform/drivers/chromiumDriver.js";
import "../../../../resources/src/index.js";
import { defaultWorkerCircuitBreaker } from "../../../../platform/executors/circuitBreaker.js";
import { buildMcpErrorResult } from "../../../../platform/mcp/errorEnvelope.js";
import { extractPlatformImageVisualTokens } from "../../../../platform/media-utils/imageMetrics.js";
import { defaultToolDriverRegistry } from "../../../../platform/plugins/toolDriver.js";
import { compilePromptSpec } from "../../../../platform/prompt/compiler.js";
import {
  buildMetaPromptExpansionContract,
  evaluateMetaPromptEnrichment,
} from "../../../../platform/prompt/methodology.js";
import { defaultResourcePluginRegistry } from "../../../../platform/resources/registry.js";
import {
  buildRoleExecutionRoster,
  defaultBrainGatePort,
  defaultDirectorRolePort,
  defaultVisualReviewerRolePort,
  listRoleModelCatalog,
  switchRoleModel,
} from "../../../../platform/roles/index.js";
import {
  discoverDomainSkills,
  groupSkillsByTier,
  readDomainSkill,
} from "../../../../platform/skills/loader.js";
import { matchDomainStyleSkills } from "../../../../platform/skills/resolver.js";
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
  ImageDroppedReferenceSchema,
  ImageReviewAxesSchema,
  ImageSeriesPageSchema,
  ImageWorkspace,
} from "../imageWorkspace.js";
import {
  generateImageWithProvider,
  ImageFitModeSchema,
  type ImageReferenceInput,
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
const nonempty = z.string().min(1);
const dimension = z.number().int().positive();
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
  negativePrompt: z.string().optional(),
  providerId: nonempty.optional(),
  width: dimension.optional(),
  height: dimension.optional(),
  model: nonempty.optional(),
  seed: z.number().int().optional(),
  role: z.string().min(1).max(64).optional(),
  styleAnchorId: z.string().min(1).max(120).optional(),
  assetId: EntityIdSchema.optional(),
  referenceAssetIds: z.array(EntityIdSchema).max(8).optional(),
  referencePaths: z.array(nonempty).max(8).optional(),
  references: z.array(structuredReferenceArg).max(16).optional(),
  allowFallback: z.boolean().optional(),
  fitMode: ImageFitModeSchema.optional(),
  seriesPage: z.number().int().positive().max(64).optional(),
  notes: z.string().optional(),
});

const schemas = {
  image_env: z.object({
    action: z
      .enum(["info", "preflight", "registry", "configure", "list_models", "switch_model"])
      .default("info"),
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
    action: z
      .enum([
        "list_skills",
        "read_skill",
        "list_providers",
        "list_templates",
        "list_style_anchors",
        "list_fonts",
      ])
      .default("list_skills"),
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
    verdict: z.string().min(1).max(64).optional(),
    approvalStatus: ImageApprovalStatusSchema.optional(),
    summary: z.string().max(2000).optional(),
    scores: z.record(z.string(), z.number()).optional(),
    imageScorecard: z.record(z.string(), z.number()).optional(),
    blockingIssues: textList.optional(),
    warnings: textList.optional(),
    reviewer: z.string().max(120).optional(),
    bundleId: EntityIdSchema.optional(),
    bundlePath: nonempty.optional(),
    title: z.string().min(1).max(160).optional(),
    notes: z.string().max(1000).optional(),
    outputDir: nonempty.optional(),
    metadata: unknownMap.optional(),
    checks: z.array(HandoffCheckReceiptSchema).max(32).optional(),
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
    negativePrompt: z.string().optional(),
    width: dimension.optional(),
    height: dimension.optional(),
    model: nonempty.optional(),
    seed: z.number().int().optional(),
    role: z.string().min(1).max(64).optional(),
    styleAnchorId: z.string().min(1).max(120).optional(),
    assetId: EntityIdSchema.optional(),
    referenceAssetIds: z.array(EntityIdSchema).max(8).optional(),
    referencePaths: z.array(nonempty).max(8).optional(),
    references: z.array(structuredReferenceArg).max(16).optional(),
    allowFallback: z.boolean().optional(),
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
    maxConcurrency: z.number().int().min(1).max(8).optional(),
    allocationOverride: z.array(WorkerAllocationSlotSchema).optional(),
    dryRun: z.boolean().optional(),
    stageOnDryRun: z.boolean().optional(),
    returnImage: z.boolean().optional(),
  }),
};

export function createImageHandlers(options: ImageServerOptions) {
  const repoRoot = path.resolve(options.repoRoot);
  const dataRoot = path.resolve(options.dataRoot ?? path.join(repoRoot, "domains/image/.local"));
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
  const defaultsStore = new ImageDefaultsStore(dataRoot);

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

  async function providerStatus() {
    const { config } = loadRegistry();
    return probeImageProviders(config.pools.imageProviders ?? []);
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

  async function executeSingleGenerateItem(
    projectId: string,
    item: z.infer<typeof batchGenerateItemArg> & {
      useCache?: boolean;
      persistDefaults?: boolean;
    },
    signal?: AbortSignal,
  ) {
    const project = workspace.loadProject(projectId);
    const { config } = loadRegistry();
    const providers = config.pools.imageProviders ?? [];
    const savedDefaults = defaultsStore.read();

    const defaultProviderStillEnabled =
      savedDefaults?.providerId &&
      providers.some(
        (p) =>
          p.id === savedDefaults.providerId &&
          p.enabled &&
          !isToolDisabled(savedDefaults.providerId),
      )
        ? savedDefaults.providerId
        : undefined;

    const effectiveProviderId = item.providerId ?? defaultProviderStillEnabled;
    const width = item.width ?? project.width;
    const height = item.height ?? project.height;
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

    const selectedMeta =
      providers.find((p) => p.id === effectiveProviderId) ??
      providers.find((p) => p.enabled && !isToolDisabled(p.id) && p.isDefault) ??
      providers.find((p) => p.enabled && !isToolDisabled(p.id));

    const selectedDefaultModel =
      typeof selectedMeta?.defaultModel === "string" ? selectedMeta.defaultModel : undefined;

    const cacheKey = computeImageCacheKey({
      prompt: item.prompt,
      negativePrompt: item.negativePrompt,
      width,
      height,
      seed: item.seed,
      providerId: selectedMeta?.id ?? effectiveProviderId ?? "default",
      model: model ?? selectedDefaultModel,
      fitMode,
      references,
    });

    if (item.useCache !== false) {
      const cachedJob = jobLedger.findCompletedByCacheKey(project.projectDir, projectId, cacheKey);
      const cachedAsset = cachedJob?.assetId
        ? project.assets.find((a) => a.assetId === cachedJob.assetId)
        : undefined;
      if (cachedJob && cachedAsset) {
        const persistedPath = workspace.resolveAssetPath(projectId, cachedAsset.assetId);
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
        };
      }
    }

    const promptHash = createHash("sha256")
      .update(
        JSON.stringify({
          prompt: item.prompt,
          negativePrompt: item.negativePrompt ?? "",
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
      const tempOutputPath = path.join(tempDir, "generated.png");
      const result = await generateImageWithProvider(
        providers,
        {
          projectId,
          prompt: item.prompt,
          negativePrompt: item.negativePrompt,
          providerId: effectiveProviderId,
          width,
          height,
          model,
          seed: item.seed,
          role: item.role,
          styleAnchorId: item.styleAnchorId,
          assetId: item.assetId,
          references: references.length ? references : undefined,
          allowFallback: item.allowFallback ?? false,
          fitMode,
          outputPath: tempOutputPath,
        },
        { signal },
      );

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
        assetId: item.assetId,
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
        defaultsStore.write({
          providerId: result.providerId,
          ...(item.model ? { model: item.model } : {}),
          width,
          height,
          fitMode,
        });
      }

      return {
        ...result,
        outputPath: persistedPath,
        cacheHit: false,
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
          const { config, sourceMode, subscribedResources } = loadRegistry();
          const imageProviders = config.pools.imageProviders ?? [];
          const tools = [
            ...(config.pools.mediaTools ?? []),
            ...(config.pools.browserCapture ?? []),
          ];
          const allEntries = (subscribedResources ?? []).map((item) => item.entry);
          const [providerProbes, toolProbes, resourcePoolProbes] = await Promise.all([
            providerStatus(),
            Promise.all(
              tools.map((slot) => defaultToolDriverRegistry.probe(slot.id, slot, { repoRoot })),
            ),
            Promise.all(
              (subscribedResources ?? []).map(async (item) => ({
                id: item.entry.id,
                adapterId: item.entry.adapterId,
                effectiveTags: item.effectiveTags,
                effectivelyEnabled: item.effectivelyEnabled,
                probe: await defaultResourcePluginRegistry.probeEntry(item.entry, allEntries, {
                  repoRoot,
                }),
              })),
            ),
          ]);
          return {
            data: {
              domain: "image",
              sourceMode,
              imageProviders,
              tools,
              providerProbes,
              toolProbes,
              subscribedResources: resourcePoolProbes,
              imageDefaults: defaultsStore.read(),
              openCircuits: defaultWorkerCircuitBreaker.snapshot(),
              roleExecutionRoster: roster(),
            },
          };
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
              imageDefaults: defaultsStore.read(),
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
      loadRegistry();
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
          return { data: { providers: await providerStatus() } };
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
          const gate = defaultBrainGatePort.evaluateProposalGate({
            bundleId: saved.id,
            availableOptionIds: bundle.proposals.map((p) => p.id),
          });
          return {
            data: {
              ...saved,
              ...(mirroredPath ? { mirroredPath } : {}),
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
          const result = await defaultDirectorRolePort.dispatch({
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
          const proposal =
            result.proposals &&
            store.saveProposalBundle({ projectId, title: args.title, bundle: result.proposals });
          const mirroredPath = proposal
            ? workspace.mirrorProposalBundle(projectId, proposal.id, proposal)
            : undefined;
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
              imageDefaults: defaultsStore.read(),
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
          let verdict = nonempty.parse(args.verdict);
          const imageScorecard =
            args.imageScorecard ?? ImageReviewAxesSchema.safeParse(args.scores).data;
          const blockingIssues = [...(args.blockingIssues ?? [])];
          if (verdict === "approve" && imageScorecard) {
            const failingAxes = Object.entries(imageScorecard)
              .filter(([, score]) => score < 6)
              .map(([axis]) => axis);
            if (failingAxes.length > 0) {
              verdict = "revise";
              blockingIssues.push(`Image scorecard axes below 6/10: ${failingAxes.join(", ")}.`);
            }
          }
          const record = {
            reviewId: platformShortId("review"),
            reviewer: args.reviewer ?? "external_brain",
            verdict,
            ...(args.summary ? { summary: args.summary } : {}),
            ...(args.scores ? { scores: args.scores } : {}),
            ...(imageScorecard ? { imageScorecard } : {}),
            blockingIssues,
            warnings: args.warnings ?? [],
            assetIds: args.assetIds ?? (args.assetId ? [args.assetId] : []),
            ...(args.notes ? { notes: args.notes } : {}),
            submittedAt: new Date().toISOString(),
          };
          const updated = workspace.saveReview(projectId, record);
          return {
            data: {
              projectId,
              review: record,
              totalReviews: updated.reviews.length,
            },
          };
        }
        case "approve_asset": {
          const assetId = EntityIdSchema.parse(args.assetId);
          const status = ImageApprovalStatusSchema.parse(
            args.approvalStatus ?? args.verdict ?? "approved",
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
          const autoChecks =
            !args.checks && latestQc
              ? [
                  HandoffCheckReceiptSchema.parse({
                    checkerId: "image.verify_qc",
                    verdict: latestQc.passed ? "passed" : "failed",
                    summary: latestQc.passed
                      ? `Machine QC passed (${latestQc.assetChecks.length} asset(s))`
                      : `Machine QC failed: ${latestQc.blockingIssues.join("; ").slice(0, 300)}`,
                    checkedAt: latestQc.checkedAt,
                  }),
                ]
              : args.checks;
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
          return assetOutcome(projectId, args.returnImage, asset);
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
          return { data: result };
        }
        case "batch_generate": {
          const items = args.items;
          if (!items?.length) throw new Error("batch_generate requires at least one item");
          const concurrency = Math.max(1, Math.min(3, args.maxConcurrency ?? 2));
          const results: Array<{
            index: number;
            ok: boolean;
            status: "completed" | "delegate_to_brain" | "failed";
            result?: unknown;
            assetId?: string;
            error?: string;
          }> = new Array(items.length);
          let cursor = 0;

          async function runWorker() {
            while (cursor < items!.length) {
              const index = cursor++;
              const item = items![index]!;
              try {
                const outcome = await executeSingleGenerateItem(
                  projectId,
                  {
                    ...item,
                    providerId: item.providerId ?? args.providerId,
                    fitMode: item.fitMode ?? args.fitMode,
                    allowFallback: item.allowFallback ?? args.allowFallback,
                    useCache: args.useCache,
                    persistDefaults: args.persistDefaults,
                  },
                  signal,
                );
                results[index] = {
                  index,
                  ok: true,
                  status: outcome.status,
                  result: outcome,
                  ...(outcome.status === "completed" ? { assetId: outcome.asset.assetId } : {}),
                };
              } catch (error) {
                results[index] = {
                  index,
                  ok: false,
                  status: "failed",
                  error: error instanceof Error ? error.message : String(error),
                };
              }
            }
          }

          await Promise.all(
            Array.from({ length: Math.min(concurrency, items.length) }, () => runWorker()),
          );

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

          const payload = {
            projectId,
            total: items.length,
            completed: results.filter((r) => r.status === "completed").length,
            delegated: results.filter((r) => r.status === "delegate_to_brain").length,
            failed: results.filter((r) => r.status === "failed").length,
            concurrency,
            results,
            ...(contactSheet ? { contactSheet } : {}),
          };
          return withImages(
            payload,
            args.returnImage,
            contactSheet ? [contactSheet.outputPath] : [],
          );
        }
        case "generate": {
          const result = await executeSingleGenerateItem(
            projectId,
            {
              prompt: nonempty.parse(args.prompt),
              negativePrompt: args.negativePrompt,
              providerId: args.providerId,
              width: args.width,
              height: args.height,
              model: args.model,
              seed: args.seed,
              role: args.role,
              styleAnchorId: args.styleAnchorId,
              assetId: args.assetId,
              referenceAssetIds: args.referenceAssetIds,
              referencePaths: args.referencePaths,
              references: args.references,
              allowFallback: args.allowFallback,
              fitMode: args.fitMode,
              seriesPage: args.seriesPage,
              notes: args.notes,
              useCache: args.useCache,
              persistDefaults: args.persistDefaults,
            },
            signal,
          );
          if (result.status === "delegate_to_brain") {
            return { data: result };
          }
          return withImages(
            result,
            args.returnImage,
            args.returnImage === false ? [] : [result.outputPath],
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
    handlers,
    close: () => store.close(),
  };
}

const descriptions: Record<keyof typeof schemas, string> = {
  image_env:
    "Inspect or preflight Image Studio capabilities, configure its registry, or manage role models.",
  image_catalog:
    "Discover built-in skills, providers, asset-pack image templates, style anchors, and fonts.",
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

function toCallToolResult(outcome: ImageToolOutcome): CallToolResult {
  const content: CallToolResult["content"] = [
    { type: "text", text: JSON.stringify(outcome.data, null, 2) },
  ];
  for (const image of outcome.inlineImages ?? []) {
    content.push({
      type: "image",
      data: fs.readFileSync(image.path).toString("base64"),
      mimeType: image.mimeType ?? "image/png",
    });
  }
  return { content };
}

export function createImageMcpServer(options: ImageServerOptions) {
  const ctx = createImageHandlers(options);
  const server = new McpServer({ name: "agentforge-image", version: "0.1.0" });
  for (const name of Object.keys(schemas) as Array<keyof typeof schemas>) {
    server.registerTool(
      name,
      { description: descriptions[name], inputSchema: schemas[name] },
      async (args: Record<string, unknown>, extra: { signal?: AbortSignal }) => {
        try {
          return toCallToolResult(await ctx.handlers[name](args, extra.signal));
        } catch (error) {
          return buildMcpErrorResult(error, name);
        }
      },
    );
  }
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
  const originalClose = server.close.bind(server);
  server.close = async () => {
    try {
      await originalClose();
    } finally {
      ctx.close();
    }
  };
  return { server, ctx };
}
