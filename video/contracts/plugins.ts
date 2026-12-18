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
  /** Linked external MCP server ID in `mcps` when `kind === "mcp_tool"` (e.g. `comfy-mcp`). */
  mcpServerId: z.string().optional(),
  /** Tool name exposed by that MCP server (e.g. `generate_image` or `run_workflow`). */
  mcpToolName: z.string().optional(),
  /** JSON argument template supporting placeholders like `{{prompt}}`, `{{width}}`, `{{height}}`, `{{outputPath}}`, `{{seed}}`, `{{model}}`. */
  mcpArgsTemplate: z.record(z.string(), z.unknown()).optional(),
  /** CLI command for `cli_agent` (reference protocol), `agy_cli` (Antigravity stream JSON), or `codex_cli` (Codex exec JSONL). */
  command: z.string().optional(),
  /** Extra arguments for `cli_agent`. Antigravity and Codex use a fixed invocation. */
  args: z.array(z.string()).default([]),
  /** Environment variable names (never literal secrets) for HTTP/OpenAI-compatible providers. */
  baseUrlEnv: z.string().optional(),
  apiKeyEnv: z.string().optional(),
  modelEnv: z.string().optional(),
  defaultModel: z.string().max(120).optional(),
  endpointUrl: z.string().optional(),
  timeoutSec: z.number().int().min(5).max(600).default(120),
  notes: z.string().max(400).default(""),
});
export type DiffusionProviderPlugin = z.infer<typeof DiffusionProviderPluginSchema>;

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
  "tts",
  "asr_captions",
  "audio_synth",
  "modeling_3d",
  "game_engine",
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
  command: z.string().max(260).optional(),
  args: z.array(z.string()).default([]),
  probeArgs: z.array(z.string()).default(["--version"]),
  baseUrlEnv: z.string().optional(),
  apiKeyEnv: z.string().optional(),
  modelEnv: z.string().optional(),
  voiceEnv: z.string().optional(),
  defaultVoice: z.string().max(80).optional(),
  responseFormat: z.enum(["wav", "mp3", "opus", "flac"]).optional(),
  supportsInstructions: z.boolean().optional(),
  voices: z.array(z.string().min(1).max(80)).max(64).optional(),
  notes: z.string().max(300).default(""),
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

export const PluginRegistryConfigSchema = z.object({
  schemaVersion: z.literal(2).default(2),
  mode: z.literal("headless_pluggable").default("headless_pluggable"),
  brains: z.array(ExternalBrainPluginSchema).default([]),
  diffusionProviders: z.array(DiffusionProviderPluginSchema).default([]),
  mcps: z.array(ExternalMcpPluginSchema).default([]),
  skills: z.array(SkillPluginSchema).default([]),
  engines: z.array(EngineLibraryPluginSchema).default([]),
  tools: z.array(ToolchainPluginSchema).default([]),
  assetPacks: z.array(AssetPackPluginSchema).default([]),
  workers: WorkersPluginSectionSchema.default({}),
});
export type PluginRegistryConfig = z.infer<typeof PluginRegistryConfigSchema>;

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
  status: z.enum(["ready", "optional_unconfigured", "disabled", "unavailable"]),
  detail: z.string(),
});
export type PluginProbeItem = z.infer<typeof PluginProbeItemSchema>;

export { ExecutorEffortSchema, ExecutorTierSchema, WorkerRoleSchema };
