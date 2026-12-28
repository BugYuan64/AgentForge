import { z } from "zod";
import { VideoProviderModeSchema, VideoResolutionSchema } from "./pluginRegistry.js";

/**
 * Tracks where each resolved diffusion generation parameter originated.
 * Precedence (highest -> lowest):
 * explicit > approved_draft > shot > storyboard > proposal > last_used > env > plugin_default
 */
export const DiffusionParamSourceSchema = z.enum([
  "explicit",
  "approved_draft",
  "shot",
  "storyboard",
  "proposal",
  "last_used",
  "env",
  "plugin_default",
]);
export type DiffusionParamSource = z.infer<typeof DiffusionParamSourceSchema>;

export const DiffusionStageSchema = z.enum(["draft", "final"]);
export type DiffusionStage = z.infer<typeof DiffusionStageSchema>;

/**
 * Strict allowlist of reusable diffusion video parameters that may live in proposals,
 * storyboards, shots, and last-used defaults.
 *
 * Explicitly excludes per-request content, references, credentials, endpoints, and enable flags:
 * prompt, negativePrompt, referencePaths, referenceUrls, namedInputs, elements, motionId,
 * sourceWorkRef, draftJobId, outputFilename, taskTraceId, rationale, videoUrl, apiKey, enabled.
 */
export const DiffusionReusableParamsSchema = z
  .object({
    providerId: z.string().trim().min(1).max(64).optional(),
    model: z.string().trim().min(1).max(160).optional(),
    mode: VideoProviderModeSchema.optional(),
    durationSec: z.number().positive().max(120).optional(),
    aspectRatio: z.string().trim().min(1).max(32).optional(),
    resolution: VideoResolutionSchema.optional(),
    stage: DiffusionStageSchema.optional(),
    enableAudio: z.boolean().optional(),
    noWatermark: z.boolean().optional(),
    hdr: z.enum(["none", "hdr"]).optional(),
    imageCount: z.number().int().min(1).max(4).optional(),
    keepOriginalSound: z.boolean().optional(),
    workflowId: z.string().trim().min(1).max(120).optional(),
    seed: z.number().int().optional(),
  })
  .strict();
export type DiffusionReusableParams = z.infer<typeof DiffusionReusableParamsSchema>;

/**
 * Nullable patch schema for updating proposal/storyboard/shot diffusion configs.
 * Setting a field to `null` clears that override so resolution falls back to lower layers.
 */
export const DiffusionReusableParamsPatchSchema = z
  .object({
    providerId: z.string().trim().min(1).max(64).nullable().optional(),
    model: z.string().trim().min(1).max(160).nullable().optional(),
    mode: VideoProviderModeSchema.nullable().optional(),
    durationSec: z.number().positive().max(120).nullable().optional(),
    aspectRatio: z.string().trim().min(1).max(32).nullable().optional(),
    resolution: VideoResolutionSchema.nullable().optional(),
    stage: DiffusionStageSchema.nullable().optional(),
    enableAudio: z.boolean().nullable().optional(),
    noWatermark: z.boolean().nullable().optional(),
    hdr: z.enum(["none", "hdr"]).nullable().optional(),
    imageCount: z.number().int().min(1).max(4).nullable().optional(),
    keepOriginalSound: z.boolean().nullable().optional(),
    workflowId: z.string().trim().min(1).max(120).nullable().optional(),
    seed: z.number().int().nullable().optional(),
  })
  .strict();
export type DiffusionReusableParamsPatch = z.infer<typeof DiffusionReusableParamsPatchSchema>;

export const DiffusionStoredParamsSchema = DiffusionReusableParamsSchema.omit({
  providerId: true,
  resolution: true,
  stage: true,
}).strict();
export type DiffusionStoredParams = z.infer<typeof DiffusionStoredParamsSchema>;

export const DiffusionFieldMetaSchema = z.object({
  submittedAtMs: z.number().int().nonnegative(),
  jobId: z.string().min(1).max(120),
  sourceProjectId: z.string().min(1).max(160).optional(),
  sourceJobId: z.string().min(1).max(160).optional(),
  updatedAt: z.string(),
});
export type DiffusionFieldMeta = z.infer<typeof DiffusionFieldMetaSchema>;

export const VideoProviderLastUsedEntrySchema = z.object({
  params: DiffusionStoredParamsSchema.default({}),
  draftResolution: VideoResolutionSchema.optional(),
  finalResolution: VideoResolutionSchema.optional(),
  lastStage: DiffusionStageSchema.optional(),
  /** Runtime observation persisted when the upstream endpoint ignores first-frame anchors and echoes a T2V prompt. */
  observedServerIgnoredFirstFrame: z.boolean().optional(),
  observedServerIgnoredFirstFrameAt: z.string().optional(),
  fieldMeta: z.record(z.string(), DiffusionFieldMetaSchema).default({}),
  updatedAt: z.string(),
  lastJobId: z.string().min(1).max(120).optional(),
});
export type VideoProviderLastUsedEntry = z.infer<typeof VideoProviderLastUsedEntrySchema>;

export const DiffusionDefaultsStoreSchema = z.object({
  schemaVersion: z.literal(1).default(1),
  revision: z.number().int().min(0).default(0),
  activeVideoProviderId: z.string().min(1).max(64).optional(),
  activeVideoProviderMeta: DiffusionFieldMetaSchema.optional(),
  videoProviders: z.record(z.string(), VideoProviderLastUsedEntrySchema).default({}),
  imageProviders: z.record(z.string(), z.record(z.string(), z.unknown())).default({}),
  updatedAt: z.string(),
});
export type DiffusionDefaultsStoreData = z.infer<typeof DiffusionDefaultsStoreSchema>;

/**
 * Frozen write-back intent recorded on a diffusion job at submission time so async
 * polling writes back the exact submitted parameters under per-field LWW ordering.
 */
export const DiffusionWritebackContextSchema = z.object({
  submittedAtMs: z.number().int().nonnegative(),
  providerId: z.string().min(1).max(64),
  stage: DiffusionStageSchema,
  isDraftToFinal: z.boolean().default(false),
  persistDefaults: z.boolean().default(true),
  persistSeed: z.boolean().default(true),
  patch: DiffusionReusableParamsSchema.omit({ providerId: true }),
});
export type DiffusionWritebackContext = z.infer<typeof DiffusionWritebackContextSchema>;

export const DiffusionDefaultsWritebackResultSchema = z.object({
  ok: z.boolean(),
  persistedPath: z.string().optional(),
  providerId: z.string().optional(),
  updatedFields: z.array(z.string()).default([]),
  skippedFields: z.array(z.string()).default([]),
  skippedReason: z.string().optional(),
  warning: z.string().optional(),
  updatedAt: z.string().optional(),
});
export type DiffusionDefaultsWritebackResult = z.infer<
  typeof DiffusionDefaultsWritebackResultSchema
>;

export const DiffusionRosterProviderSummarySchema = z.object({
  providerId: z.string().min(1).max(64),
  name: z.string().min(1).max(120),
  kind: z.string().min(1).max(64),
  enabled: z.boolean(),
  isDefault: z.boolean(),
  isActiveDefault: z.boolean(),
  summary: z.string().max(400).optional(),
  recommendedWorkflow: z.enum(["draft_then_upscale", "direct_final"]).optional(),
  modes: z.array(VideoProviderModeSchema),
  supportedResolutions: z.array(VideoResolutionSchema).optional(),
  defaultDraftResolution: VideoResolutionSchema.optional(),
  defaultFinalResolution: VideoResolutionSchema.optional(),
  durationRangeSec: z.tuple([z.number().positive(), z.number().positive()]).optional(),
  minDurationSec: z.number().positive().optional(),
  supportedDurations: z.array(z.number().positive()).min(1).optional(),
  supportsNativeAudio: z.boolean(),
  supportsDraftToFinal: z.boolean().optional(),
  supportsSeed: z.boolean().optional(),
  supportsFirstFrameDataUrl: z.boolean().optional(),
  supportsLastFrameDataUrl: z.boolean().optional(),
  effectiveDefaults: DiffusionReusableParamsSchema,
  draftResolution: VideoResolutionSchema.optional(),
  finalResolution: VideoResolutionSchema.optional(),
  lastStage: DiffusionStageSchema.optional(),
  paramSources: z.record(z.string(), DiffusionParamSourceSchema),
  envOverrideHint: z.string().optional(),
  lastUsedUpdatedAt: z.string().optional(),
  accountStatus: z.enum(["ready", "exhausted", "unknown"]).optional(),
  credits: z.number().optional(),
});
export type DiffusionRosterProviderSummary = z.infer<typeof DiffusionRosterProviderSummarySchema>;

export const DiffusionProviderRosterSchema = z.object({
  selectionPolicy: z
    .literal("last_used_default_no_weights")
    .default("last_used_default_no_weights"),
  defaultsStorePath: z.string().min(1),
  activeVideoProviderId: z.string().min(1).max(64).optional(),
  activeSelectionSource: z.enum(["last_used", "plugin_default", "first_enabled", "none"]),
  providers: z.array(DiffusionRosterProviderSummarySchema),
  userPromptHint: z.string(),
});
export type DiffusionProviderRoster = z.infer<typeof DiffusionProviderRosterSchema>;

export const FORBIDDEN_DIFFUSION_DEFAULT_KEYS = new Set([
  "prompt",
  "negativePrompt",
  "negative_prompt",
  "promptSpec",
  "promptSpecId",
  "referencePaths",
  "referenceUrls",
  "namedInputs",
  "elements",
  "motionId",
  "motionDirection",
  "sourceWorkRef",
  "draftJobId",
  "outputFilename",
  "outputDir",
  "projectDir",
  "taskTraceId",
  "rationale",
  "videoUrl",
  "urlWithoutWatermark",
  "previewUrl",
  "apiKey",
  "api_key",
  "apiKeyEnv",
  "baseUrl",
  "baseUrlEnv",
  "endpointPath",
  "authHeaderName",
  "command",
  "args",
  "enabled",
  "isDefault",
]);
