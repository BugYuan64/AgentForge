import { z } from "zod";
import {
  RegistryExecutorDefinitionSchema,
  RolesPluginSectionSchema,
  SkillPluginSchema,
} from "../contracts/pluginRegistry.js";
import type {
  ToolDriverSkillRef,
  ToolInvokeRequest,
  ToolInvokeResult,
  ToolProbeContext,
  ToolProbeReport,
  ToolVerifyInput,
  ToolVerifyResult,
} from "../plugins/toolDriver.js";

/**
 * Structured namespaced resource tag (`<namespace>:<value>`):
 * - `category:*`   (covers the 10 Layer-2 resource categories. Layer-1 executors live in the top-level `executors` pool.)
 * - `capability:*` (fine-grained capability matched by ResourceSetRegistry / WorkflowNodes)
 * - `domain:*`     (owner or applicable domain: image | video | modeling | game | shared)
 * - `transport:*`  (carrier kind: binary | script_runtime | companion_mcp | cli_agent | http_api | external_brain | npm_package | fs_pack)
 * - `governance:*` (compliance & policy flags: external_gpl_process | opt_in_disabled | requires_oauth)
 */
export const ResourceTagSchema = z
  .string()
  .trim()
  .regex(
    /^[a-z][a-z0-9_]*:[a-z0-9][a-z0-9_.*-]*$/,
    "Resource tag must follow '<namespace>:<value>' lowercase format (e.g. 'category:media_tool').",
  );
export type ResourceTag = z.infer<typeof ResourceTagSchema>;

export const DISABLEABLE_RESOURCE_TAG_PREFIXES = ["category:", "domain:", "capability:"] as const;

export function isDisableableResourceTag(tag: string): boolean {
  return DISABLEABLE_RESOURCE_TAG_PREFIXES.some((prefix) => tag.startsWith(prefix));
}

export const DisableableResourceTagSchema = ResourceTagSchema.refine(
  isDisableableResourceTag,
  "disabledTags only permits 'category:*', 'domain:*', or 'capability:*' tags ('transport:*' and 'governance:*' cannot be disabled).",
);

export const RESOURCE_CATEGORY_TAGS = {
  image_provider: "category:image_provider",
  video_provider: "category:video_provider",
  modeling_tool: "category:modeling_tool",
  browser_capture: "category:browser_capture",
  audio_tool: "category:audio_tool",
  media_tool: "category:media_tool",
  game_tool: "category:game_tool",
  compute_backend: "category:compute_backend",
  code_engine: "category:code_engine",
  asset_pack: "category:asset_pack",
} as const satisfies Record<string, ResourceTag>;

export type ResourceCategoryName = keyof typeof RESOURCE_CATEGORY_TAGS;

export const ResourceBindingSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("binary"),
    command: z.string().max(400).optional(),
    args: z.array(z.string().max(300)).default([]),
    probeArgs: z.array(z.string().max(120)).default([]),
    env: z.record(z.string(), z.string()).default({}),
    passEnv: z.array(z.string().min(1).max(80)).max(32).optional(),
  }),
  z.object({
    kind: z.literal("script_runtime"),
    command: z.string().max(400).optional(),
    args: z.array(z.string().max(300)).default([]),
    probeArgs: z.array(z.string().max(120)).default([]),
    env: z.record(z.string(), z.string()).default({}),
    passEnv: z.array(z.string().min(1).max(80)).max(32).optional(),
  }),
  z.object({
    kind: z.literal("companion_mcp"),
    transport: z.enum(["stdio", "http"]).default("stdio"),
    command: z.string().max(400).optional(),
    args: z.array(z.string().max(300)).default([]),
    url: z.string().url().optional(),
    env: z.record(z.string(), z.string()).default({}),
    passEnv: z.array(z.string().min(1).max(80)).max(32).optional(),
  }),
  z.object({
    kind: z.literal("cli_agent"),
    command: z.string().max(400).optional(),
    args: z.array(z.string().max(300)).default([]),
    env: z.record(z.string(), z.string()).default({}),
    passEnv: z.array(z.string().min(1).max(80)).max(32).optional(),
  }),
  z.object({
    kind: z.literal("http_api"),
    endpointUrl: z.string().url().optional(),
    baseUrlEnv: z.string().max(120).optional(),
    apiKeyEnv: z.string().max(120).optional(),
    modelEnv: z.string().max(120).optional(),
    env: z.record(z.string(), z.string()).default({}),
    passEnv: z.array(z.string().min(1).max(80)).max(32).optional(),
  }),
  z.object({
    kind: z.literal("external_brain"),
    protocol: z.string().max(80).default("mcp"),
  }),
  z.object({
    kind: z.literal("npm_package"),
    packageName: z.string().max(160).optional(),
    command: z.string().max(240).optional(),
    args: z.array(z.string().max(200)).default([]),
  }),
  z.object({
    kind: z.literal("fs_pack"),
    rootPath: z.string().max(400).default(""),
    source: z.string().max(80).optional(),
  }),
]);
export type ResourceBinding = z.infer<typeof ResourceBindingSchema>;
export type ResourceBindingKind = ResourceBinding["kind"];

export const ResourcePoolEntrySchema = z.object({
  id: z.string().min(1).max(80),
  name: z.string().min(1).max(160),
  adapterId: z.string().min(1).max(80),
  enabled: z.boolean().default(false),
  required: z.boolean().optional(),
  isDefault: z.boolean().optional(),
  parentResourceId: z.string().min(1).max(80).optional(),
  tags: z.array(ResourceTagSchema).default([]),
  disabledTags: z.array(DisableableResourceTagSchema).optional(),
  binding: ResourceBindingSchema,
  config: z.record(z.string(), z.unknown()).default({}),
  notes: z.string().max(600).default(""),
});
export type ResourcePoolEntry = z.infer<typeof ResourcePoolEntrySchema>;
export type ResourcePoolEntryInput = z.input<typeof ResourcePoolEntrySchema>;

export const ResourceTagQuerySchema = z.object({
  allTags: z.array(ResourceTagSchema).optional(),
  anyTags: z.array(ResourceTagSchema).optional(),
  noneTags: z.array(ResourceTagSchema).optional(),
  adapterIds: z.array(z.string().min(1).max(80)).optional(),
  onlyEnabled: z.boolean().optional(),
});
export type ResourceTagQuery = z.infer<typeof ResourceTagQuerySchema>;

export const DomainResourceSubscriptionSchema = z.object({
  domain: z.enum(["image", "video", "modeling", "game", "cross_domain"]),
  selectors: z.array(ResourceTagQuerySchema).min(1),
});
export type DomainResourceSubscription = z.infer<typeof DomainResourceSubscriptionSchema>;

export const UnifiedSkillsSectionSchema = z.union([
  z.object({
    disabled: z.array(z.string().min(1).max(80)).default([]),
    entries: z.array(SkillPluginSchema).optional(),
  }),
  z.array(SkillPluginSchema),
]);
export type UnifiedSkillsSection = z.infer<typeof UnifiedSkillsSectionSchema>;

export const UnifiedResourceRegistryFileSchema = z.object({
  schemaVersion: z.literal(5),
  mode: z.literal("headless_pluggable").default("headless_pluggable"),
  executors: z.record(z.string().min(1).max(80), RegistryExecutorDefinitionSchema).optional(),
  resources: z.array(ResourcePoolEntrySchema).default([]),
  roles: RolesPluginSectionSchema.optional(),
  skills: UnifiedSkillsSectionSchema.optional(),
});
export type UnifiedResourceRegistryFile = z.infer<typeof UnifiedResourceRegistryFileSchema>;
export type UnifiedResourceRegistryFileInput = z.input<typeof UnifiedResourceRegistryFileSchema>;

/**
 * Unified resource adapter contract (`ResourcePlugin = ResourceTarget + ResourceAdapterPlugin`).
 * Each adapter owns its canonical tags (`canonicalTags`) so JSON instances can specialize
 * allowed prefixes (`domain:*`, `capability:*`, `governance:*`) without spoofing or stripping
 * adapter-owned category/transport identity.
 */
export interface ResourceAdapterPlugin<TCompat = Record<string, unknown>> {
  readonly adapterId: string;
  readonly name: string;
  readonly bindingKind: ResourceBindingKind;
  readonly canonicalTags: readonly ResourceTag[];
  /** Tag prefixes that instance JSON is permitted to append alongside `canonicalTags`. */
  readonly allowedInstanceTagPrefixes?: readonly string[];
  readonly licenseBoundary?: "external_gpl_process" | "standard";
  readonly workerSkillRefs?: ReadonlyArray<ToolDriverSkillRef>;

  probe(
    entry: ResourcePoolEntry,
    ctx: ToolProbeContext,
  ): Promise<ToolProbeReport<TCompat>> | ToolProbeReport<TCompat>;

  invoke?(entry: ResourcePoolEntry, req: ToolInvokeRequest): Promise<ToolInvokeResult>;

  getCompatProfile?(probe: ToolProbeReport<TCompat>): TCompat;

  verifyArtifact?(input: ToolVerifyInput): Promise<ToolVerifyResult> | ToolVerifyResult;

  validateConfig?(config: Record<string, unknown>): void;
}
