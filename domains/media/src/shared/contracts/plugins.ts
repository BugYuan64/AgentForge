import { z } from "zod";
import {
  ExecutorDefinitionSchema,
  ExecutorEffortSchema,
  ExecutorTierSchema,
  RoleBindingSchema,
  WorkerRoleSchema,
} from "./agents.js";
import { ReferenceImageInputSchema } from "./promptBlueprint.js";
import { ReferenceRoleSchema } from "./reference.js";

export const REFERENCE_PROTOCOL_VERSION = "videocreator.reference.v1" as const;
export const VIDEO_PROTOCOL_VERSION = "videocreator.video.v1" as const;

export const ExternalBrainPluginSchema = z.object({
  id: z.string().min(1).max(64),
  name: z.string().min(1).max(120),
  protocol: z.literal("mcp").default("mcp"),
  enabled: z.boolean().default(true),
  preferred: z.boolean().default(false),
  hostHint: z.string().max(120).default("antigravity / claude-code / codex / cursor"),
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
  /** Embedded MCP transport for `kind === "mcp_tool"` (e.g. self-contained `comfyui-mcp`). */
  transport: z.enum(["stdio", "http"]).optional(),
  /** Legacy v2 linked external MCP server ID (migrated to embedded `transport`/`command`/`args` in v3). */
  mcpServerId: z.string().optional(),
  /** Tool name exposed by that MCP server (e.g. `generate_image` or `run_workflow`). */
  mcpToolName: z.string().optional(),
  /** JSON argument template supporting placeholders like `{{prompt}}`, `{{width}}`, `{{height}}`, `{{outputPath}}`, `{{seed}}`, `{{model}}`. */
  mcpArgsTemplate: z.record(z.string(), z.unknown()).optional(),
  /** CLI command for `cli_agent`, `agy_cli`, `codex_cli`, or embedded stdio `mcp_tool`. */
  command: z.string().optional(),
  /** Extra arguments for `cli_agent` or embedded stdio `mcp_tool`. */
  args: z.array(z.string()).default([]),
  /** Static non-secret env vars for embedded MCP/CLI processes. */
  env: z.record(z.string(), z.string()).optional(),
  /** Explicit host env keys allowed through secret stripping for subprocesses. */
  passEnv: z.array(z.string().min(1).max(80)).max(32).optional(),
  /** Optional HTTP MCP endpoint URL when `transport === "http"`. */
  url: z.string().url().optional(),
  /** Environment variable names (never literal secrets) for HTTP/OpenAI-compatible providers. */
  baseUrlEnv: z.string().optional(),
  apiKeyEnv: z.string().optional(),
  modelEnv: z.string().optional(),
  defaultModel: z.string().max(120).optional(),
  endpointUrl: z.string().optional(),
  timeoutSec: z.number().int().min(5).max(600).default(120),
  purpose: z.string().max(240).optional(),
  recommendedFor: z.array(z.string().min(1)).optional(),
  licenseNote: z.string().max(160).optional(),
  notes: z.string().max(400).default(""),
});
export type DiffusionProviderPlugin = z.infer<typeof DiffusionProviderPluginSchema>;

export const VideoProviderKindSchema = z.enum([
  "http_video_api",
  "mcp_tool",
  "cli_agent",
  "external_brain_agent",
]);
export type VideoProviderKind = z.infer<typeof VideoProviderKindSchema>;

export const VideoProviderModeSchema = z.enum(["t2v", "i2v", "first_last", "full_ref"]);
export type VideoProviderMode = z.infer<typeof VideoProviderModeSchema>;

export const VideoProviderPluginSchema = z.object({
  id: z.string().min(1).max(64),
  name: z.string().min(1).max(120),
  kind: VideoProviderKindSchema,
  enabled: z.boolean().default(false),
  isDefault: z.boolean().default(false),
  optional: z.literal(true).default(true),
  protocolVersion: z.literal(VIDEO_PROTOCOL_VERSION).default(VIDEO_PROTOCOL_VERSION),
  modes: z.array(VideoProviderModeSchema).min(1).default(["i2v"]),
  supportsNativeAudio: z.boolean().default(false),
  durationRangeSec: z.tuple([z.number().positive(), z.number().positive()]).optional(),
  promptCharLimit: z.number().int().positive().max(64000).default(8000),
  negativeCharLimit: z.number().int().nonnegative().max(16000).default(2500),
  baseUrlEnv: z.string().optional(),
  apiKeyEnv: z.string().optional(),
  modelEnv: z.string().optional(),
  defaultModel: z.string().max(120).optional(),
  endpointPath: z.string().max(200).optional(),
  statusPathTemplate: z.string().max(200).optional(),
  transport: z.enum(["stdio", "http"]).optional(),
  command: z.string().optional(),
  args: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).optional(),
  passEnv: z.array(z.string().min(1).max(80)).max(32).optional(),
  url: z.string().url().optional(),
  mcpToolName: z.string().min(1).max(120).optional(),
  mcpArgsTemplate: z.record(z.string(), z.unknown()).optional(),
  region: z.enum(["cn", "global"]).optional(),
  supportsDraftToFinal: z.boolean().optional(),
  supportsElements: z.boolean().optional(),
  supportsMotionControl: z.boolean().optional(),
  timeoutSec: z.number().int().min(10).max(1800).default(300),
  purpose: z.string().max(240).optional(),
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
  notes: z.string().max(300).default(""),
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
  /** Optional canonical engine ID for primary engine resources (e.g. `"godot4"`). */
  engineId: z.string().min(1).max(64).optional(),
  /** Optional parent tool ID for addon/template slots tied to a primary engine (e.g. `"godot"`). */
  parentToolId: z.string().min(1).max(64).optional(),
  /** Optional MCP transport when this functional resource is integrated via MCP (e.g. `sculta-mcp`, `playwright-mcp`). */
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
  licenseNote: z.string().max(160).optional(),
  notes: z.string().max(400).default(""),
});
export type AssetPackPlugin = z.infer<typeof AssetPackPluginSchema>;

export const PromptPackSourceSchema = z.enum(["builtin_prompt_pack", "external_pack"]);
export type PromptPackSource = z.infer<typeof PromptPackSourceSchema>;

export const PromptPackCategorySchema = z.enum([
  "style_pack",
  "cinematic_motion",
  "static_visual",
  "directing_grammar",
  "mixed",
]);
export type PromptPackCategory = z.infer<typeof PromptPackCategorySchema>;

export const PromptPackPluginSchema = z.object({
  id: z.string().min(1).max(64),
  name: z.string().min(1).max(120),
  enabled: z.boolean().default(true),
  source: PromptPackSourceSchema.default("builtin_prompt_pack"),
  rootPath: z.string().min(1).max(300),
  category: PromptPackCategorySchema.default("style_pack"),
  subdomain: z.enum(["video_code", "video_diffusion", "hybrid"]).optional(),
  priority: z.number().int().min(0).max(1000).default(100),
  tags: z.array(z.string().min(1).max(48)).max(16).default([]),
  licenseNote: z.string().max(160).optional(),
  notes: z.string().max(400).default(""),
});
export type PromptPackPlugin = z.infer<typeof PromptPackPluginSchema>;

export const WorkersPluginSectionSchema = z.object({
  enabled: z.boolean().default(false),
  notes: z
    .string()
    .max(300)
    .default(
      "Optional pluggable worker orchestration. Disabled by default when external MCP brains drive the headless engine directly.",
    ),
  executors: z.record(z.string(), ExecutorDefinitionSchema).default({}),
  slots: z
    .object({
      director: RoleBindingSchema,
      template_filler: RoleBindingSchema,
      shot_coder: RoleBindingSchema,
      visual_reviewer: RoleBindingSchema,
    })
    .optional(),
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

export const PluginRegistryConfigSchema = z.object({
  schemaVersion: z.union([z.literal(2), z.literal(3)]).default(3),
  mode: z.literal("headless_pluggable").default("headless_pluggable"),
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
  promptPacks: z.array(PromptPackPluginSchema).default([]),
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

/** Protocol contract sent to pluggable CLI / HTTP diffusion reference providers. */
export const ReferenceProtocolRequestSchema = z.object({
  protocol: z.literal(REFERENCE_PROTOCOL_VERSION).default(REFERENCE_PROTOCOL_VERSION),
  projectId: z.string().min(1),
  shotId: z.string().min(1).optional(),
  prompt: z.string().min(1).max(8000),
  negativePrompt: z.string().max(2500).optional(),
  role: ReferenceRoleSchema.default("style_anchor"),
  mediaKind: z.enum(["image", "video"]).default("image"),
  width: z.number().int().min(256).max(3840).default(1280),
  height: z.number().int().min(256).max(3840).default(720),
  outputPath: z.string().min(1),
  model: z.string().max(120).optional(),
  seed: z.number().int().optional(),
  referenceImages: z.array(ReferenceImageInputSchema).max(8).optional(),
  extra: z.record(z.string(), z.unknown()).default({}),
});
export type ReferenceProtocolRequest = z.infer<typeof ReferenceProtocolRequestSchema>;

/** Protocol contract returned by pluggable CLI / HTTP diffusion reference providers. */
export const ReferenceProtocolResponseSchema = z.object({
  protocol: z.literal(REFERENCE_PROTOCOL_VERSION).default(REFERENCE_PROTOCOL_VERSION),
  ok: z.boolean(),
  outputPath: z.string().min(1).optional(),
  imageBase64: z.string().min(1).optional(),
  mimeType: z.string().min(1).optional(),
  model: z.string().optional(),
  seed: z.number().int().optional(),
  revisedPrompt: z.string().optional(),
  metadata: z.record(z.string(), z.unknown()).default({}),
  error: z.string().optional(),
});
export type ReferenceProtocolResponse = z.infer<typeof ReferenceProtocolResponseSchema>;

export const PluginProbeItemSchema = z.object({
  category: z.enum([
    "brains",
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
    "promptPacks",
    "workers",
  ]),
  id: z.string().min(1),
  enabled: z.boolean(),
  available: z.boolean(),
  status: z.enum(["ready", "optional_unconfigured", "disabled", "unavailable"]),
  detail: z.string(),
});
export type PluginProbeItem = z.infer<typeof PluginProbeItemSchema>;

export { ExecutorEffortSchema, ExecutorTierSchema, WorkerRoleSchema };
