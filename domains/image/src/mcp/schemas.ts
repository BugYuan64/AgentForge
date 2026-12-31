import { z } from "zod";
import { HandoffCheckReceiptSchema } from "../../../../platform/contracts/handoff.js";
import {
  CompiledPromptPackageSchema,
  CreationModeSchema,
  DirectorModeSchema,
  EntityIdSchema,
  ImageGenerationStageSchema,
  ImageQualitySchema,
  ImageResolutionTierSchema,
  PlatformExecutorEffortSchema,
  PlatformSlotRoleSchema,
  PromptEntryModeSchema,
  RoleModelSwitchScopeSchema,
  WorkerAllocationSlotSchema,
} from "../../../../platform/contracts/index.js";
import {
  ImageCompositeOptionsSchema,
  ImageContactSheetOptionsSchema,
  ImageCropResizeOptionsSchema,
  ImageFitAspectOptionsSchema,
  ImageParallaxOptionsSchema,
  ImageRemoveBackgroundOptionsSchema,
  ImageTrimBorderOptionsSchema,
  ImageUpscaleOptionsSchema,
} from "../imageEdit.js";
import { ImageJobStatusSchema } from "../imageJobLedger.js";
import { ImageQcOptionsSchema } from "../imageQc.js";
import { ImageRenderTemplateOptionsSchema } from "../imageTemplates.js";
import { ImageTemplateWorkerTaskInputSchema } from "../imageWorkers.js";
import {
  ImageAppliedReferenceSchema,
  ImageApprovalStatusSchema,
  ImageDroppedReferenceSchema,
  ImageSeriesPageSchema,
} from "../imageWorkspace.js";
import { ImageFitModeSchema } from "../providers/imageGen.js";

export const textList = z.array(z.string());
export const textMap = z.record(z.string(), z.string());
export const unknownMap = z.record(z.string(), z.unknown());
export const reviewVerdict = z.enum(["approve", "revise", "needs_brain_visual_review"]);
export const reviewScores = z.record(z.string(), z.number().min(0).max(10));
export const nonempty = z.string().min(1);
export const dimension = z.number().int().positive();

export const generationResolutionArgs = {
  stage: ImageGenerationStageSchema.optional(),
  resolutionTier: ImageResolutionTierSchema.optional(),
  quality: ImageQualitySchema.optional(),
  sizeOverride: nonempty.optional(),
};

export const projectArgs = z.object({
  projectId: EntityIdSchema.optional(),
  projectDir: nonempty.optional(),
});

export const roleDispatchArgs = z.object({
  candidateId: nonempty.optional(),
  executorId: nonempty.optional(),
  model: nonempty.optional(),
  effort: nonempty.optional(),
  timeoutSec: z.number().positive().optional(),
  skills: textList.optional(),
  styleSkills: textList.optional(),
  dryRun: z.boolean().optional(),
});

export const structuredReferenceArg = z
  .object({
    assetId: EntityIdSchema.optional(),
    sourcePath: nonempty.optional(),
    role: z.string().min(1).max(64).default("style_reference"),
    label: z.string().max(120).optional(),
    gridCell: z.string().max(32).optional(),
    notes: z.string().max(300).optional(),
  })
  .refine((v) => Boolean(v.assetId) !== Boolean(v.sourcePath), "Pass assetId or sourcePath");

export const batchGenerateItemArg = z.object({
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

export const schemas = {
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
        "list_compute",
        "switch_compute",
      ])
      .default("info"),
    resourceId: nonempty.optional(),
    computeTarget: z.string().optional(),
    mounts: z.record(z.string(), z.unknown()).optional(),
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
    timeoutMs: z.number().int().positive().optional(),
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

export const descriptions: Record<keyof typeof schemas, string> = {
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
