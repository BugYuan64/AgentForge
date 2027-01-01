import { z } from "zod";
import {
  PlatformExpertSlotCandidateSchema,
  RoleAdapterSelectionSchema,
  WorkerAllocationSlotSchema,
  WorkerLastUsedSelectionSchema,
} from "./expertSlots.js";

export const REFERENCE_PROTOCOL_VERSION = "videocreator.reference.v1" as const;
export const VIDEO_PROTOCOL_VERSION = "videocreator.video.v1" as const;

export const CoreWorkerRoleSchema = z.enum([
  "director",
  "template_filler",
  "shot_coder",
  "visual_reviewer",
  "blender_scene_coder",
]);
export type CoreWorkerRole = z.infer<typeof CoreWorkerRoleSchema>;

/** Open worker role identifier supporting built-in and domain-registered worker slots. */
export const WorkerRoleIdSchema = z
  .string()
  .trim()
  .regex(
    /^[a-z][a-z0-9_]{1,63}$/,
    "Role ID must be lowercase alphanumeric/underscore (2-64 chars, starting with a letter).",
  );
export type WorkerRoleId = CoreWorkerRole | (string & {});

/** Standard built-in executor kinds plus arbitrary custom plugin kinds registered at runtime. */
export const BuiltinExecutorKindSchema = z.enum([
  "codex_cli",
  "claude_cli",
  "agy_cli",
  "builtin_api",
  "deterministic_local",
]);
export type BuiltinExecutorKind = z.infer<typeof BuiltinExecutorKindSchema>;

export const ExtensibleExecutorKindSchema = z.union([
  BuiltinExecutorKindSchema,
  z.string().min(1).max(64),
]);
export type ExtensibleExecutorKind = BuiltinExecutorKind | (string & {});

export const RegistryExecutorEffortSchema = z.enum([
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
]);
export type RegistryExecutorEffort = z.infer<typeof RegistryExecutorEffortSchema>;

export const RegistryExecutorTierSchema = z.enum(["fast", "balanced", "high"]);
export type RegistryExecutorTier = z.infer<typeof RegistryExecutorTierSchema>;

export const RegistryExecutorDefinitionSchema = z.object({
  kind: ExtensibleExecutorKindSchema,
  enabled: z.boolean().default(true),
  binary: z.string().optional(),
  currentModel: z.string().min(1).max(160).nullable().optional(),
  currentEffort: RegistryExecutorEffortSchema.nullable().optional(),
  model: z.string().optional(),
  modelFamily: z.string().min(1).max(48).optional(),
  apiBaseUrl: z.string().optional(),
  apiKeyEnv: z.string().optional(),
  passEnv: z.array(z.string().min(1).max(80)).max(32).optional(),
  extraArgs: z.array(z.string()).default([]),
  effort: RegistryExecutorEffortSchema.optional(),
  tier: RegistryExecutorTierSchema.default("balanced"),
  /** @deprecated Concurrency belongs to roles (`roles.*`), not underlying executor resources (unlimited when omitted). */
  maxConcurrency: z.number().int().min(1).optional(),
  capabilities: z.array(z.string().min(1)).default([]),
  recommendedRoles: z.array(WorkerRoleIdSchema).default([]),
  purpose: z.string().max(240).optional(),
  whenToUse: z.string().max(320).optional(),
  notFor: z.array(z.string().min(1).max(160)).max(8).optional(),
  caveats: z.array(z.string().min(1).max(240)).max(8).optional(),
  setupHint: z.string().max(400).optional(),
  notes: z.string().max(400).default(""),
});
export type RegistryExecutorDefinition = z.infer<typeof RegistryExecutorDefinitionSchema>;

export const RegistryRoleBindingSchema = z.object({
  enabled: z.boolean().optional(),
  primary: z.string().min(1),
  primaryCandidateId: z.string().min(1).max(96).optional(),
  fallback: z.string().min(1).optional(),
  fallbackCandidateId: z.string().min(1).max(96).optional(),
  /** Unified role-level adapter bindings (mirrored with legacy `candidates`). */
  adapters: z.array(PlatformExpertSlotCandidateSchema).optional(),
  candidates: z.array(PlatformExpertSlotCandidateSchema).optional(),
  /** Last-used adapter selection recorded on the role interface (default for next run). */
  lastUsed: RoleAdapterSelectionSchema.optional(),
  maxConcurrency: z.number().int().min(1).optional(),
  requiresMultimodal: z.boolean().optional(),
  heterogeneousPolicy: z
    .enum(["warn_same_family", "prefer_heterogeneous", "strict_heterogeneous"])
    .optional(),
  timeoutSec: z.number().int().min(10).max(7200).default(1800),
  idleTimeoutSec: z.number().int().min(0).max(3600).optional(),
  maxRetries: z.number().int().min(0).max(3).default(1),
  skills: z.array(z.string().min(1)).default([]),
  mcps: z.array(z.string().min(1)).default([]),
});
export type RegistryRoleBinding = z.infer<typeof RegistryRoleBindingSchema>;

export const ExternalBrainPluginSchema = z.object({
  id: z.string().min(1).max(64),
  name: z.string().min(1).max(120),
  protocol: z.literal("mcp").default("mcp"),
  enabled: z.boolean().default(true),
  preferred: z.boolean().default(false),
  hostHint: z.string().max(120).default("antigravity / claude-code / codex / cursor"),
  purpose: z.string().max(240).optional(),
  setupHint: z.string().max(400).optional(),
  notes: z.string().max(400).default(""),
});
export type ExternalBrainPlugin = z.infer<typeof ExternalBrainPluginSchema>;

export const DiffusionProviderKindSchema = z.enum([
  "external_brain_agent",
  "mcp_tool",
  "external_agent_import",
  "cli_agent",
  "agy_cli",
  "codex_cli",
  "openai_compatible_image",
  "http_protocol",
]);
export type DiffusionProviderKind = z.infer<typeof DiffusionProviderKindSchema>;

export const ImageResolutionTierSchema = z.enum(["1K", "2K", "4K"]);
export type ImageResolutionTier = z.infer<typeof ImageResolutionTierSchema>;

export const ImageGenerationStageSchema = z.enum(["draft", "final"]);
export type ImageGenerationStage = z.infer<typeof ImageGenerationStageSchema>;

export const ImageQualitySchema = z.enum(["standard", "high"]);
export type ImageQuality = z.infer<typeof ImageQualitySchema>;

export const ImageReferenceModeSchema = z.enum([
  "none",
  "single_edit",
  "multi_attachment",
  "mcp_template",
  "delegated",
]);
export type ImageReferenceMode = z.infer<typeof ImageReferenceModeSchema>;

export const ImageResolutionProfileSchema = z.object({
  tier: ImageResolutionTierSchema,
  aspect: z.string().min(1).max(16),
  width: z.number().int().positive().max(16384),
  height: z.number().int().positive().max(16384),
  format: z.enum(["png", "webp", "jpeg"]).optional(),
});
export type ImageResolutionProfile = z.infer<typeof ImageResolutionProfileSchema>;

export const DiffusionProviderPluginSchema = z.object({
  id: z.string().min(1).max(64),
  name: z.string().min(1).max(120),
  kind: DiffusionProviderKindSchema,
  enabled: z.boolean().default(true),
  isDefault: z.boolean().default(false),
  optional: z.literal(true).default(true),
  protocolVersion: z.literal(REFERENCE_PROTOCOL_VERSION).default(REFERENCE_PROTOCOL_VERSION),
  mediaKinds: z
    .array(z.enum(["image", "video"]))
    .min(1)
    .default(["image"]),
  transport: z.enum(["stdio", "http"]).optional(),
  mcpServerId: z.string().optional(),
  mcpToolName: z.string().optional(),
  mcpArgsTemplate: z.record(z.string(), z.unknown()).optional(),
  command: z.string().optional(),
  args: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).optional(),
  passEnv: z.array(z.string().min(1).max(80)).max(32).optional(),
  url: z.string().url().optional(),
  baseUrlEnv: z.string().optional(),
  apiKeyEnv: z.string().optional(),
  modelEnv: z.string().optional(),
  defaultModel: z.string().max(120).optional(),
  endpointUrl: z.string().optional(),
  timeoutSec: z.number().int().min(5).max(600).default(120),
  /** Maximum concurrent requests allowed for this image provider in pooled/batch generation. */
  maxConcurrency: z.number().int().min(1).max(32).optional(),
  /** Optional pool/failover group id shared by interchangeable mirror providers (e.g. "muse-image"). */
  failoverGroup: z.string().min(1).max(64).optional(),
  resolutionProfiles: z.array(ImageResolutionProfileSchema).max(32).optional(),
  maxLongEdge: z.number().int().positive().max(16384).optional(),
  defaultDraftTier: ImageResolutionTierSchema.optional(),
  defaultFinalTier: ImageResolutionTierSchema.optional(),
  defaultDraftResolution: z.string().max(32).optional(),
  defaultFinalResolution: z.string().max(32).optional(),
  outputFormats: z
    .array(z.enum(["png", "webp", "jpeg"]))
    .max(6)
    .optional(),
  supportsReferenceImages: z.boolean().optional(),
  maxReferenceImages: z.number().int().min(0).max(16).optional(),
  referenceMode: ImageReferenceModeSchema.optional(),
  supportsSeed: z.boolean().optional(),
  purpose: z.string().max(240).optional(),
  whenToUse: z.string().max(320).optional(),
  notFor: z.array(z.string().min(1).max(160)).max(8).optional(),
  caveats: z.array(z.string().min(1).max(240)).max(8).optional(),
  setupHint: z.string().max(400).optional(),
  recommendedFor: z.array(z.string().min(1)).optional(),
  licenseNote: z.string().max(160).optional(),
  notes: z.string().max(400).default(""),
});
export type DiffusionProviderPlugin = z.infer<typeof DiffusionProviderPluginSchema>;

export const VideoProviderKindSchema = z.enum([
  "mcp_tool",
  "cli_agent",
  "http_api",
  "external_brain_agent",
]);
export type VideoProviderKind = z.infer<typeof VideoProviderKindSchema>;

export const VideoProviderModeSchema = z.enum(["t2v", "i2v", "first_last", "full_ref"]);
export type VideoProviderMode = z.infer<typeof VideoProviderModeSchema>;

export const VideoResolutionSchema = z.enum(["480p", "720p", "1080p", "4k"]);
export type VideoResolution = z.infer<typeof VideoResolutionSchema>;

export const VideoProviderPluginSchema = z.object({
  id: z.string().min(1).max(64),
  name: z.string().min(1).max(120),
  kind: VideoProviderKindSchema,
  enabled: z.boolean().default(false),
  isDefault: z.boolean().default(false),
  optional: z.literal(true).default(true),
  protocolVersion: z.literal(VIDEO_PROTOCOL_VERSION).default(VIDEO_PROTOCOL_VERSION),
  modes: z.array(VideoProviderModeSchema).min(1).default(["i2v"]),
  supportedResolutions: z.array(VideoResolutionSchema).min(1).optional(),
  defaultDraftResolution: VideoResolutionSchema.optional(),
  defaultFinalResolution: VideoResolutionSchema.optional(),
  supportsNativeAudio: z.boolean().default(false),
  durationRangeSec: z.tuple([z.number().positive(), z.number().positive()]).optional(),
  minDurationSec: z.number().positive().optional(),
  supportedDurations: z.array(z.number().positive()).min(1).optional(),
  supportsSeed: z.boolean().optional(),
  supportsFirstFrameDataUrl: z.boolean().optional(),
  supportsLastFrameDataUrl: z.boolean().optional(),
  /** Explicit override indicating whether the upstream endpoint genuinely honors first-frame image anchoring (false if known to ignore input_reference and degrade to T2V). */
  effectiveI2vAnchor: z.boolean().optional(),
  accountProbeHint: z.string().max(240).optional(),
  promptCharLimit: z.number().int().positive().max(64000).default(8000),
  negativeCharLimit: z.number().int().nonnegative().max(16000).default(2500),
  baseUrlEnv: z.string().optional(),
  apiKeyEnv: z.string().optional(),
  modelEnv: z.string().optional(),
  defaultModel: z.string().max(120).optional(),
  endpointPath: z.string().max(200).optional(),
  statusPathTemplate: z.string().max(200).optional(),
  contentPathTemplate: z.string().max(200).optional(),
  cancelPathTemplate: z.string().max(200).optional(),
  authHeaderName: z.string().min(1).max(80).optional(),
  transport: z.enum(["stdio", "http"]).optional(),
  command: z.string().optional(),
  args: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).optional(),
  passEnv: z.array(z.string().min(1).max(80)).max(32).optional(),
  url: z.string().url().optional(),
  mcpToolName: z.string().min(1).max(120).optional(),
  mcpStatusToolName: z.string().min(1).max(120).optional(),
  mcpCancelToolName: z.string().min(1).max(120).optional(),
  mcpArgsTemplate: z.record(z.string(), z.unknown()).optional(),
  region: z.enum(["cn", "global"]).optional(),
  supportsDraftToFinal: z.boolean().optional(),
  supportsElements: z.boolean().optional(),
  supportsMotionControl: z.boolean().optional(),
  supportsWatermarkFree: z.boolean().optional(),
  supportsBatchPoll: z.boolean().optional(),
  supportsRemoteCancel: z.boolean().optional(),
  /** Wire format for HTTP video submission: standard OpenAI `/v1/videos` multipart or JSON body. */
  requestFormat: z.enum(["json", "multipart"]).optional(),
  /** JSON key(s) used when embedding `first_frame` as a data URL in `json` mode (default: `input_reference`). */
  firstFrameField: z.enum(["input_reference", "first_frame_image", "both"]).optional(),
  lastFrameField: z.enum(["last_frame_image", "end_frame_image", "last_frame"]).optional(),
  /** Maximum concurrent remote jobs allowed for this provider in `diffusion_batch`. */
  maxConcurrency: z.number().int().min(1).max(32).optional(),
  /** Optional pool/failover group id shared by interchangeable mirror providers (e.g. "muse-video"). */
  failoverGroup: z.string().min(1).max(64).optional(),
  /** Abort polling with UPSTREAM_QUEUE_STALLED if a job remains queued with zero progress past this threshold (seconds). */
  queueStallTimeoutSec: z.number().int().min(60).max(3600).optional(),
  /** Abort polling with UPSTREAM_RUNNING_STALLED if a running job reports the same numeric progress with zero advancement past this threshold (seconds). */
  runningStallTimeoutSec: z.number().int().min(60).max(3600).optional(),
  timeoutSec: z.number().int().min(10).max(1800).default(300),
  submitTimeoutSec: z.number().int().min(10).max(600).optional(),
  queueTimeoutSec: z.number().int().min(30).max(3600).optional(),
  renderTimeoutSec: z.number().int().min(30).max(3600).optional(),
  purpose: z.string().max(240).optional(),
  whenToUse: z.string().max(320).optional(),
  notFor: z.array(z.string().min(1).max(160)).max(8).optional(),
  caveats: z.array(z.string().min(1).max(240)).max(8).optional(),
  setupHint: z.string().max(400).optional(),
  recommendedFor: z.array(z.string().min(1)).optional(),
  licenseNote: z.string().max(160).optional(),
  notes: z.string().max(400).default(""),
});
export type VideoProviderPlugin = z.infer<typeof VideoProviderPluginSchema>;

export const ExternalMcpPluginSchema = z.object({
  id: z.string().min(1).max(64),
  name: z.string().min(1).max(120),
  enabled: z.boolean().default(false),
  transport: z.enum(["stdio", "http"]).default("stdio"),
  command: z.string().min(1).optional(),
  args: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).default({}),
  passEnv: z.array(z.string().min(1).max(80)).max(32).optional(),
  url: z.string().url().optional(),
  purpose: z.string().max(240).default(""),
  recommendedFor: z.array(z.string().min(1)).default([]),
  licenseNote: z.string().max(160).optional(),
});
export type ExternalMcpPlugin = z.infer<typeof ExternalMcpPluginSchema>;

export const SkillPluginSchema = z.object({
  id: z.string().min(1).max(64),
  name: z.string().min(1).max(120),
  enabled: z.boolean().default(true),
  source: z.literal("builtin_preset").default("builtin_preset"),
  path: z.string().min(1),
  tags: z.array(z.string().min(1)).default([]),
  description: z.string().max(300).default(""),
});
export type SkillPlugin = z.infer<typeof SkillPluginSchema>;

export const EngineLibraryKindSchema = z.enum([
  "remotion_core",
  "remotion_three_3d",
  "animation_primitives",
  "sculta_3d_companion",
  "external_cli_renderer",
  "custom_shot_library",
]);
export type EngineLibraryKind = z.infer<typeof EngineLibraryKindSchema>;

export const EngineLibraryPluginSchema = z.object({
  id: z.string().min(1).max(64),
  name: z.string().min(1).max(120),
  kind: EngineLibraryKindSchema,
  enabled: z.boolean().default(true),
  packageName: z.string().max(120).optional(),
  command: z.string().max(240).optional(),
  args: z.array(z.string()).default([]),
  supportedAssetKinds: z.array(z.string().min(1)).default([]),
  allowedCustomShotImports: z.array(z.string().min(1)).default([]),
  purpose: z.string().max(240).optional(),
  whenToUse: z.string().max(320).optional(),
  notFor: z.array(z.string().min(1).max(160)).max(8).optional(),
  caveats: z.array(z.string().min(1).max(240)).max(8).optional(),
  setupHint: z.string().max(400).optional(),
  notes: z.string().max(400).default(""),
});
export type EngineLibraryPlugin = z.infer<typeof EngineLibraryPluginSchema>;

export const ToolchainCategorySchema = z.enum([
  "media_processor",
  "media_probe",
  "browser_runtime",
  "browser_capture",
  "tts",
  "asr_captions",
  "audio_synth",
  "modeling_3d",
  "game_engine",
  "game_engine_addon",
  "animation_cli",
  "asset_fetcher",
  "custom_cli",
]);
export type ToolchainCategory = z.infer<typeof ToolchainCategorySchema>;

export const ToolchainPluginSchema = z.object({
  id: z.string().min(1).max(64),
  name: z.string().min(1).max(120),
  category: ToolchainCategorySchema,
  enabled: z.boolean().default(true),
  required: z.boolean().default(false),
  engineId: z.string().min(1).max(64).optional(),
  parentToolId: z.string().min(1).max(64).optional(),
  transport: z.enum(["stdio", "http"]).optional(),
  command: z.string().max(260).optional(),
  args: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).optional(),
  passEnv: z.array(z.string().min(1).max(80)).max(32).optional(),
  url: z.string().url().optional(),
  probeArgs: z.array(z.string()).default(["--version"]),
  baseUrlEnv: z.string().optional(),
  apiKeyEnv: z.string().optional(),
  modelEnv: z.string().optional(),
  voiceEnv: z.string().optional(),
  defaultVoice: z.string().max(80).optional(),
  responseFormat: z.enum(["wav", "mp3", "opus", "flac"]).optional(),
  supportsInstructions: z.boolean().optional(),
  voices: z.array(z.string().min(1).max(80)).max(64).optional(),
  purpose: z.string().max(240).optional(),
  whenToUse: z.string().max(320).optional(),
  notFor: z.array(z.string().min(1).max(160)).max(8).optional(),
  caveats: z.array(z.string().min(1).max(240)).max(8).optional(),
  setupHint: z.string().max(400).optional(),
  recommendedFor: z.array(z.string().min(1)).optional(),
  licenseNote: z.string().max(160).optional(),
  notes: z.string().max(400).default(""),
});
export type ToolchainPlugin = z.infer<typeof ToolchainPluginSchema>;

export const AssetPackSourceSchema = z.enum([
  "builtin_presets",
  "builtin_library",
  "external_pack",
]);
export type AssetPackSource = z.infer<typeof AssetPackSourceSchema>;

export const AssetPackCategorySchema = z.enum([
  "*",
  "library",
  "hdri",
  "audio",
  "materials",
  "models",
  "fonts",
  "vectors",
  "style-anchors",
  "blender-rigs",
  "shots",
  "luts",
  "shaders",
  "image-templates",
  "manim",
  "workflows",
  "methodology-packs",
  "rigs",
  "systems",
  "ui",
  "test-harnesses",
]);
export type AssetPackCategory = z.infer<typeof AssetPackCategorySchema>;

export const AssetPackPluginSchema = z.object({
  id: z.string().min(1).max(64),
  name: z.string().min(1).max(120),
  enabled: z.boolean().default(true),
  source: AssetPackSourceSchema.default("external_pack"),
  rootPath: z.string().min(1).max(300),
  categories: z.array(AssetPackCategorySchema).min(1).default(["*"]),
  priority: z.number().int().min(0).max(1000).default(100),
  tags: z.array(z.string().min(1)).optional(),
  purpose: z.string().max(240).optional(),
  whenToUse: z.string().max(320).optional(),
  notFor: z.array(z.string().min(1).max(160)).max(8).optional(),
  caveats: z.array(z.string().min(1).max(240)).max(8).optional(),
  setupHint: z.string().max(400).optional(),
  licenseNote: z.string().max(160).optional(),
  notes: z.string().max(400).default(""),
});
export type AssetPackPlugin = z.infer<typeof AssetPackPluginSchema>;

export const WorkersSlotsSchema = z
  .object({
    director: RegistryRoleBindingSchema,
    template_filler: RegistryRoleBindingSchema.optional(),
    shot_coder: RegistryRoleBindingSchema.optional(),
    visual_reviewer: RegistryRoleBindingSchema,
    blender_scene_coder: RegistryRoleBindingSchema.optional(),
  })
  .catchall(RegistryRoleBindingSchema.optional());
export type WorkersSlots = z.infer<typeof WorkersSlotsSchema>;

export const WorkersPluginSectionSchema = z.object({
  enabled: z.boolean().default(false),
  notes: z
    .string()
    .max(300)
    .default(
      "Optional pluggable worker orchestration. Disabled by default when external MCP brains drive the headless engine directly.",
    ),
  executors: z.record(z.string(), RegistryExecutorDefinitionSchema).default({}),
  slots: WorkersSlotsSchema.optional(),
});
export type WorkersPluginSection = z.infer<typeof WorkersPluginSectionSchema>;

export const DOMAIN_TOOL_POOLS = [
  "modelingTools",
  "browserCapture",
  "audioTools",
  "mediaTools",
  "gameTools",
] as const;
export type DomainToolPoolKey = (typeof DOMAIN_TOOL_POOLS)[number];

export const RESOURCE_POOLS = [
  "brains",
  "imageProviders",
  "videoProviders",
  ...DOMAIN_TOOL_POOLS,
  "engines",
  "skills",
  "assetPacks",
] as const;
export type ResourcePoolKey = (typeof RESOURCE_POOLS)[number];

export type PluginDomainId = "image" | "video" | "modeling" | "game";

/** Logical domain slices projected from the single-source root registry (Plan A). */
export const DOMAIN_POOL_SLICES: Record<PluginDomainId, readonly string[]> = {
  image: ["imageProviders", "browserCapture", "mediaTools"],
  video: [
    "imageProviders",
    "videoProviders",
    "browserCapture",
    "audioTools",
    "mediaTools",
    "engines",
  ],
  modeling: ["modelingTools"],
  game: ["gameTools"],
} as const;

export const CoderWorkerSlotsSchema = z
  .object({
    template_filler: RegistryRoleBindingSchema.optional(),
    shot_coder: RegistryRoleBindingSchema.optional(),
    blender_scene_coder: RegistryRoleBindingSchema.optional(),
  })
  .catchall(RegistryRoleBindingSchema.optional());
export type CoderWorkerSlots = z.infer<typeof CoderWorkerSlotsSchema>;

export const RolesBrainSectionSchema = z.object({
  enabled: z.boolean().default(true),
  entries: z.array(ExternalBrainPluginSchema).default([]),
});
export type RolesBrainSection = z.infer<typeof RolesBrainSectionSchema>;

export const RolesWorkersSectionSchema = z.object({
  enabled: z.boolean().default(false),
  notes: z
    .string()
    .max(300)
    .default(
      "Optional parallel coding workers (built-in and domain-registered slots). Independent from director and visualReviewer.",
    ),
  /** Default single-compute primary executor inherited by worker slots that do not override it. */
  primary: z.string().min(1).optional(),
  primaryCandidateId: z.string().min(1).max(96).optional(),
  /** Default single-compute fallback executor inherited by worker slots that do not override it. */
  fallback: z.string().min(1).optional(),
  fallbackCandidateId: z.string().min(1).max(96).optional(),
  /** Optional concurrency cap for workers (unlimited when omitted). */
  maxConcurrency: z.number().int().min(1).optional(),
  /** Default wall timeout (sec) inherited by worker slots that do not override it. */
  timeoutSec: z.number().int().min(10).max(7200).optional(),
  /** Default idle-stall timeout (sec) inherited by worker slots that do not override it. */
  idleTimeoutSec: z.number().int().min(0).max(3600).optional(),
  /** Unified role-level adapter registry shared across parallel worker slots. */
  adapters: z.array(PlatformExpertSlotCandidateSchema).optional(),
  /** Last-used default compute selection (or explicit allocationSet) recorded on the Worker role interface. */
  lastUsed: WorkerLastUsedSelectionSchema.optional(),
  /** Optional per-slot-role executor allocation preferences (e.g., routing logic vs visual slots to heterogeneous adapters). */
  slotPreferences: z
    .record(z.string().min(1).max(64), z.array(WorkerAllocationSlotSchema).min(1))
    .optional(),
  slots: CoderWorkerSlotsSchema.optional(),
});
export type RolesWorkersSection = z.infer<typeof RolesWorkersSectionSchema>;

export const RolesPluginSectionSchema = z.object({
  brain: RolesBrainSectionSchema.optional(),
  director: RegistryRoleBindingSchema.optional(),
  visualReviewer: RegistryRoleBindingSchema.optional(),
  workers: RolesWorkersSectionSchema.optional(),
});
export type RolesPluginSection = z.infer<typeof RolesPluginSectionSchema>;

export const PluginRegistryConfigSchema = z.object({
  schemaVersion: z.union([z.literal(2), z.literal(3), z.literal(4)]).default(3),
  mode: z.literal("headless_pluggable").default("headless_pluggable"),
  executors: z.record(z.string(), RegistryExecutorDefinitionSchema).optional(),
  roles: RolesPluginSectionSchema.optional(),
  brains: z.array(ExternalBrainPluginSchema).default([]),
  imageProviders: z.array(DiffusionProviderPluginSchema).default([]),
  videoProviders: z.array(VideoProviderPluginSchema).default([]),
  modelingTools: z.array(ToolchainPluginSchema).default([]),
  browserCapture: z.array(ToolchainPluginSchema).default([]),
  audioTools: z.array(ToolchainPluginSchema).default([]),
  mediaTools: z.array(ToolchainPluginSchema).default([]),
  gameTools: z.array(ToolchainPluginSchema).default([]),
  engines: z.array(EngineLibraryPluginSchema).default([]),
  skills: z.array(SkillPluginSchema).default([]),
  assetPacks: z.array(AssetPackPluginSchema).default([]),
  workers: WorkersPluginSectionSchema.default({}),
  /** Legacy v2 compatibility fields (automatically migrated into domain pools on load). */
  diffusionProviders: z.array(DiffusionProviderPluginSchema).optional(),
  mcps: z.array(ExternalMcpPluginSchema).optional(),
  tools: z.array(ToolchainPluginSchema).optional(),
});
export type PluginRegistryConfig = z.infer<typeof PluginRegistryConfigSchema>;

export const EnableChangeActionSchema = z.enum(["toggled", "added_enabled", "removed"]);
export type EnableChangeAction = z.infer<typeof EnableChangeActionSchema>;

export const PendingEnableApprovalSchema = z.object({
  category: z.string().min(1),
  id: z.string().min(1),
  action: EnableChangeActionSchema,
  previousEnabled: z.boolean().nullable(),
  requestedEnabled: z.boolean().nullable(),
});
export type PendingEnableApproval = z.infer<typeof PendingEnableApprovalSchema>;

export const EnableAuditRecordSchema = z.object({
  timestamp: z.string().min(1),
  category: z.string().min(1),
  id: z.string().min(1),
  action: EnableChangeActionSchema,
  previousEnabled: z.boolean().nullable(),
  nextEnabled: z.boolean().nullable(),
  approvalNote: z.string().min(1).max(400),
});
export type EnableAuditRecord = z.infer<typeof EnableAuditRecordSchema>;

export class ResourceEnableApprovalError extends Error {
  readonly code = "RESOURCE_ENABLE_APPROVAL_REQUIRED" as const;

  constructor(
    readonly pendingApproval: PendingEnableApproval[],
    message?: string,
  ) {
    const summary = pendingApproval
      .map(
        (item) =>
          `${item.category}.${item.id} (${String(item.previousEnabled)} -> ${String(item.requestedEnabled)})`,
      )
      .join(", ");
    super(
      message ??
        `Modifying resource 'enabled' flags requires explicit user approval (${summary}). Ask the user first; only pass userApprovedEnableToggle=true with approvalNote after explicit user confirmation.`,
    );
    this.name = "ResourceEnableApprovalError";
  }
}

export const PluginProbeItemSchema = z.object({
  category: z.enum([
    "brains",
    "executors",
    "roles",
    "imageProviders",
    "videoProviders",
    "modelingTools",
    "browserCapture",
    "audioTools",
    "mediaTools",
    "gameTools",
    "diffusionProviders",
    "mcps",
    "skills",
    "engines",
    "tools",
    "assetPacks",
    "workers",
  ]),
  id: z.string().min(1),
  enabled: z.boolean(),
  available: z.boolean(),
  status: z.enum([
    "ready",
    "optional_unconfigured",
    "disabled",
    "unavailable",
    "unimplemented_slot",
  ]),
  detail: z.string(),
});
export type PluginProbeItem = z.infer<typeof PluginProbeItemSchema>;

/**
 * Tool IDs that have a real runtime adapter implementation ("adapt before pooling").
 * Unadapted L0 stub IDs (`playwright-mcp`, `yt-dlp`, `python-audio`) are excluded from defaults
 * and reported honestly as `unimplemented_slot` if manually configured.
 * Optional adapted Layer-2A drivers (`asr-whisper`, `imagemagick`, `sox`) are registered below
 * and remain opt-in outside default pools.
 */
export const UNADAPTED_L0_TOOL_IDS = new Set<string>(["playwright-mcp", "yt-dlp", "python-audio"]);

const registeredAdaptedToolIds = new Set<string>([
  "blender-3d",
  "sculta-mcp",
  "chromium",
  "edge-tts",
  "kokoro-local",
  "openai-tts",
  "asr-whisper",
  "sox",
  "ffmpeg",
  "ffprobe",
  "imagemagick",
  "manim",
  "godot",
  "godot-export-templates",
]);

export function registerAdaptedToolId(toolId: string): void {
  const id = toolId.trim();
  if (!id) return;
  registeredAdaptedToolIds.add(id);
  UNADAPTED_L0_TOOL_IDS.delete(id);
}

export function isUnadaptedL0ToolId(toolId: string): boolean {
  return UNADAPTED_L0_TOOL_IDS.has(toolId.trim()) && !registeredAdaptedToolIds.has(toolId.trim());
}

/** Classifies a flat ToolchainPlugin into its canonical v3 functional domain pool. */
export function domainPoolForTool(
  tool: Pick<ToolchainPlugin, "id" | "category">,
): DomainToolPoolKey {
  if (tool.category === "modeling_3d" || tool.id === "sculta-mcp" || tool.id === "blender-3d") {
    return "modelingTools";
  }
  if (
    tool.category === "browser_runtime" ||
    tool.category === "browser_capture" ||
    tool.id === "chromium" ||
    tool.id === "playwright-mcp"
  ) {
    return "browserCapture";
  }
  if (
    tool.category === "tts" ||
    tool.category === "asr_captions" ||
    tool.category === "audio_synth"
  ) {
    return "audioTools";
  }
  if (tool.category === "game_engine" || tool.category === "game_engine_addon") {
    return "gameTools";
  }
  return "mediaTools";
}

/** Returns all image generation providers across v3 (`imageProviders`) and legacy v2 (`diffusionProviders`). */
export function allImageProviders(config: PluginRegistryConfig): DiffusionProviderPlugin[] {
  if (config.imageProviders.length > 0) return config.imageProviders;
  return config.diffusionProviders ?? [];
}

/** Returns all functional domain tools aggregated across the 5 domain tool pools (plus legacy v2 `tools`). */
export function allDomainTools(config: PluginRegistryConfig): ToolchainPlugin[] {
  const byId = new Map<string, ToolchainPlugin>();
  for (const pool of DOMAIN_TOOL_POOLS) {
    for (const item of config[pool]) {
      byId.set(item.id, item);
    }
  }
  for (const legacy of config.tools ?? []) {
    if (!byId.has(legacy.id)) byId.set(legacy.id, legacy);
  }
  return [...byId.values()];
}

export function findDomainTool(
  config: PluginRegistryConfig,
  id: string,
): { pool: DomainToolPoolKey | "tools"; tool: ToolchainPlugin } | undefined {
  for (const pool of DOMAIN_TOOL_POOLS) {
    const found = config[pool].find((item) => item.id === id);
    if (found) return { pool, tool: found };
  }
  const legacy = config.tools?.find((item) => item.id === id);
  return legacy ? { pool: "tools", tool: legacy } : undefined;
}

/** Projects all MCP-transport resources across domain pools (and legacy v2 `mcps`) into ExternalMcpPlugin records. */
export function collectMcpCapableResources(
  config: PluginRegistryConfig,
  options: { enabledOnly?: boolean } = {},
): Array<ExternalMcpPlugin & { sourcePool: string }> {
  const byId = new Map<string, ExternalMcpPlugin & { sourcePool: string }>();
  const registerMcp = (sourcePool: string, entry: ExternalMcpPlugin) => {
    if (options.enabledOnly && !entry.enabled) return;
    if (!byId.has(entry.id)) {
      byId.set(entry.id, { ...entry, sourcePool });
    }
  };
  for (const pool of DOMAIN_TOOL_POOLS) {
    for (const item of config[pool]) {
      if (!item.transport) continue;
      registerMcp(pool, {
        id: item.id,
        name: item.name,
        enabled: item.enabled,
        transport: item.transport,
        command: item.command,
        args: item.args,
        env: item.env ?? {},
        passEnv: item.passEnv,
        url: item.url,
        purpose: item.purpose ?? item.notes ?? "",
        recommendedFor: item.recommendedFor ?? [],
        licenseNote: item.licenseNote,
      });
    }
  }
  for (const provider of allImageProviders(config)) {
    if (!provider.transport) continue;
    registerMcp("imageProviders", {
      id: provider.id,
      name: provider.name,
      enabled: provider.enabled,
      transport: provider.transport,
      command: provider.command,
      args: provider.args,
      env: provider.env ?? {},
      passEnv: provider.passEnv,
      url: provider.url,
      purpose: provider.purpose ?? provider.notes ?? "",
      recommendedFor: provider.recommendedFor ?? [],
      licenseNote: provider.licenseNote,
    });
  }
  for (const provider of config.videoProviders) {
    if (!provider.transport) continue;
    registerMcp("videoProviders", {
      id: provider.id,
      name: provider.name,
      enabled: provider.enabled,
      transport: provider.transport,
      command: provider.command,
      args: provider.args,
      env: provider.env ?? {},
      passEnv: provider.passEnv,
      url: provider.url,
      purpose: provider.purpose ?? provider.notes ?? "",
      recommendedFor: provider.recommendedFor ?? [],
      licenseNote: provider.licenseNote,
    });
  }
  for (const legacy of config.mcps ?? []) {
    registerMcp("mcps", legacy);
  }
  return [...byId.values()];
}
