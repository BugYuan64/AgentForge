import { z } from "zod";
import type {
  AssetPackPlugin,
  DiffusionProviderPlugin,
  EngineLibraryPlugin,
  ExternalBrainPlugin,
  PluginRegistryConfig,
  RegistryExecutorDefinition,
  ToolchainPlugin,
  VideoProviderPlugin,
} from "../contracts/pluginRegistry.js";
import { allImageProviders, DOMAIN_TOOL_POOLS } from "../contracts/pluginRegistry.js";
import { defaultToolDriverRegistry, type ToolDriverSkillRef } from "../plugins/toolDriver.js";
import { defaultComputeBackendRegistry } from "./computeSession.js";
import {
  type ComputeBackendDefinition,
  RESOURCE_CATEGORY_TAGS,
  type ResourcePoolEntry,
  type ResourceTag,
  type UnifiedResourceRegistryFile,
} from "./contracts.js";
import { defaultResourcePluginRegistry } from "./registry.js";

export const ResourceCardLinkedSkillSchema = z.object({
  skillId: z.string().min(1).max(120),
  referencePath: z.string().max(240).optional(),
  required: z.boolean().optional(),
  when: z.string().max(240).optional(),
});
export type ResourceCardLinkedSkill = z.infer<typeof ResourceCardLinkedSkillSchema>;

export const ResourceCardProbeSummarySchema = z.object({
  available: z.boolean(),
  status: z.string().min(1).max(64),
  resolvedPath: z.string().max(500).optional(),
  detail: z.string().max(400).optional(),
});
export type ResourceCardProbeSummary = z.infer<typeof ResourceCardProbeSummarySchema>;

export const ResourceCardSetupSchema = z.object({
  hint: z.string().max(400).optional(),
  envVars: z.array(z.string().min(1).max(80)).max(16).optional(),
  governanceTags: z.array(z.string().min(1).max(80)).max(16).optional(),
  licenseBoundary: z.string().max(180).optional(),
});
export type ResourceCardSetup = z.infer<typeof ResourceCardSetupSchema>;

/**
 * Tier 1 (L1) compact agent-facing Resource Card summary.
 * Included in list/summary views with minimal token overhead:
 * - Always separates operational `setupHint` from usage `summary`.
 * - Surfaces `setupHint` ONLY when the resource is disabled or unavailable.
 */
export const ResourceCardSummarySchema = z.object({
  id: z.string().min(1).max(80),
  name: z.string().min(1).max(160),
  category: z.string().min(1).max(64),
  categories: z.array(z.string().min(1).max(64)).optional(),
  domain: z.string().min(1).max(64),
  adapterId: z.string().min(1).max(80).optional(),
  enabled: z.boolean(),
  isDefault: z.boolean().optional(),
  available: z.boolean().optional(),
  status: z.string().min(1).max(64).optional(),
  summary: z.string().min(1).max(320),
  tags: z.array(z.string().min(1).max(80)).default([]),
  quickCapabilities: z.record(z.string(), z.unknown()).optional(),
  /** Surfaced on L1 summary ONLY when disabled or unavailable so ready resources stay concise. */
  setupHint: z.string().max(400).optional(),
});
export type ResourceCardSummary = z.infer<typeof ResourceCardSummarySchema>;

/**
 * Tier 2 (L2) full on-demand Resource Card returned by `describe_resource` / `provider_capabilities`.
 */
export const ResourceCardDetailSchema = ResourceCardSummarySchema.extend({
  whenToUse: z.string().min(1).max(400),
  notFor: z.array(z.string().min(1).max(200)).default([]),
  capabilities: z.record(z.string(), z.unknown()).default({}),
  caveats: z.array(z.string().min(1).max(280)).default([]),
  linkedSkills: z.array(ResourceCardLinkedSkillSchema).default([]),
  compatProfile: z.record(z.string(), z.unknown()).optional(),
  setup: ResourceCardSetupSchema.optional(),
  probe: ResourceCardProbeSummarySchema.optional(),
});
export type ResourceCardDetail = z.infer<typeof ResourceCardDetailSchema>;

export interface ResourceCardCatalogEntry {
  id: string;
  category?: string;
  domain?: string;
  summary: string;
  whenToUse: string;
  notFor?: readonly string[];
  caveats?: readonly string[];
  setupHint?: string;
  linkedSkills?: ReadonlyArray<ResourceCardLinkedSkill>;
  quickCapabilities?: Record<string, unknown>;
  capabilities?: Record<string, unknown>;
}

const SETUP_SENTENCE_RE =
  /\b(?:disabled by default|set\s+[A-Z0-9_]+|install\s+|oauth|login|option b|approval|enable\s+in|enable\s+via|store secrets|\.env|never read ~\/\.kling|requires explicit user approval|leave command empty)\b/i;

/**
 * Splits legacy free-text `notes` into clean usage guidance vs operational setup instructions
 * when structured `purpose`/`whenToUse`/`setupHint` fields are not explicitly provided.
 */
export function splitNotesIntoUsageAndSetup(notes: string | undefined): {
  usage?: string;
  setupHint?: string;
} {
  const cleaned = notes?.trim();
  if (!cleaned) return {};
  const sentences = cleaned
    .split(/(?<=[.!?。！？])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const usageParts: string[] = [];
  const setupParts: string[] = [];
  for (const sentence of sentences) {
    if (SETUP_SENTENCE_RE.test(sentence)) {
      setupParts.push(sentence);
    } else {
      usageParts.push(sentence);
    }
  }
  return {
    ...(usageParts.length > 0 ? { usage: usageParts.join(" ").slice(0, 320) } : {}),
    ...(setupParts.length > 0 ? { setupHint: setupParts.join(" ").slice(0, 400) } : {}),
  };
}

export class ResourceCardCatalogRegistry {
  private readonly entries = new Map<string, ResourceCardCatalogEntry>();

  register(entry: ResourceCardCatalogEntry, options: { replace?: boolean } = {}): void {
    if (!options.replace && this.entries.has(entry.id)) return;
    this.entries.set(entry.id, entry);
  }

  registerMany(
    entries: readonly ResourceCardCatalogEntry[],
    options: { replace?: boolean } = {},
  ): void {
    for (const entry of entries) {
      this.register(entry, options);
    }
  }

  get(id: string): ResourceCardCatalogEntry | undefined {
    return this.entries.get(id);
  }

  list(): ResourceCardCatalogEntry[] {
    return [...this.entries.values()];
  }
}

export const defaultResourceCardCatalog = new ResourceCardCatalogRegistry();

function dedupeLinkedSkills(
  lists: ReadonlyArray<ReadonlyArray<ResourceCardLinkedSkill | ToolDriverSkillRef> | undefined>,
): ResourceCardLinkedSkill[] {
  const seen = new Set<string>();
  const out: ResourceCardLinkedSkill[] = [];
  for (const list of lists) {
    if (!list) continue;
    for (const item of list) {
      if (!item?.skillId || seen.has(item.skillId)) continue;
      seen.add(item.skillId);
      const refPath = "referencePath" in item ? item.referencePath : undefined;
      const required = "required" in item ? item.required : undefined;
      const when = "when" in item ? item.when : undefined;
      out.push({
        skillId: item.skillId,
        ...(refPath ? { referencePath: refPath } : {}),
        ...(required !== undefined ? { required } : {}),
        ...(when ? { when } : {}),
      });
    }
  }
  return out;
}

function dedupeStrings(values: ReadonlyArray<string | undefined>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    const trimmed = value?.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

function resolveCategoryFromTags(tags: readonly string[], fallback: string): string {
  const catTag = tags.find((t) => t.startsWith("category:"));
  return catTag ? catTag.slice("category:".length) : fallback;
}

function resolveDomainFromTags(tags: readonly string[], fallback: string): string {
  const domainTags = tags
    .filter((t) => t.startsWith("domain:"))
    .map((t) => t.slice("domain:".length));
  if (domainTags.length === 0) return fallback;
  if (domainTags.includes("shared") || domainTags.length > 1) return "shared";
  return domainTags[0]!;
}

function inferImageQuickCapabilities(provider: DiffusionProviderPlugin): Record<string, unknown> {
  const quick: Record<string, unknown> = {
    kind: provider.kind,
    mediaKinds: [...provider.mediaKinds],
  };
  if (provider.defaultModel) quick.defaultModel = provider.defaultModel;
  if (provider.maxLongEdge) quick.maxLongEdge = provider.maxLongEdge;
  if (provider.defaultDraftTier) quick.defaultDraftTier = provider.defaultDraftTier;
  if (provider.defaultFinalTier) quick.defaultFinalTier = provider.defaultFinalTier;
  if (provider.referenceMode) quick.referenceMode = provider.referenceMode;
  if (provider.outputFormats?.length) quick.outputFormats = [...provider.outputFormats];
  return quick;
}

function inferImageCapabilities(provider: DiffusionProviderPlugin): Record<string, unknown> {
  const caps: Record<string, unknown> = {
    ...inferImageQuickCapabilities(provider),
    timeoutSec: provider.timeoutSec,
  };
  if (provider.resolutionProfiles?.length) {
    caps.resolutionProfiles = provider.resolutionProfiles.map((p) => ({ ...p }));
  }
  if (provider.defaultDraftResolution)
    caps.defaultDraftResolution = provider.defaultDraftResolution;
  if (provider.defaultFinalResolution)
    caps.defaultFinalResolution = provider.defaultFinalResolution;
  if (provider.supportsReferenceImages !== undefined) {
    caps.supportsReferenceImages = provider.supportsReferenceImages;
  }
  if (provider.maxReferenceImages !== undefined) {
    caps.maxReferenceImages = provider.maxReferenceImages;
  }
  if (provider.supportsSeed !== undefined) caps.supportsSeed = provider.supportsSeed;
  if (provider.recommendedFor?.length) caps.recommendedFor = [...provider.recommendedFor];
  return caps;
}

const VIDEO_RES_RANK: Record<string, number> = {
  "480p": 480,
  "720p": 720,
  "1080p": 1080,
  "2k": 1440,
  "4k": 2160,
};

function highestVideoRes(resolutions: readonly string[] | undefined): string | undefined {
  if (!resolutions?.length) return undefined;
  return [...resolutions].sort(
    (a, b) => (VIDEO_RES_RANK[b.toLowerCase()] ?? 0) - (VIDEO_RES_RANK[a.toLowerCase()] ?? 0),
  )[0];
}

function inferVideoQuickCapabilities(provider: VideoProviderPlugin): Record<string, unknown> {
  const highest = highestVideoRes(provider.supportedResolutions) ?? provider.defaultFinalResolution;
  return {
    kind: provider.kind,
    modes: [...provider.modes],
    ...(highest ? { maxResolution: highest } : {}),
    recommendedWorkflow:
      provider.supportsDraftToFinal === true ? "draft_then_upscale" : "direct_final",
    supportsDraftToFinal: provider.supportsDraftToFinal === true,
    supportsNativeAudio: provider.supportsNativeAudio,
    ...(provider.durationRangeSec ? { durationRangeSec: [...provider.durationRangeSec] } : {}),
  };
}

function inferVideoCapabilities(provider: VideoProviderPlugin): Record<string, unknown> {
  return {
    ...inferVideoQuickCapabilities(provider),
    ...(provider.defaultModel ? { defaultModel: provider.defaultModel } : {}),
    ...(provider.region ? { region: provider.region } : {}),
    ...(provider.supportedResolutions
      ? { supportedResolutions: [...provider.supportedResolutions] }
      : {}),
    ...(provider.defaultDraftResolution
      ? { defaultDraftResolution: provider.defaultDraftResolution }
      : {}),
    ...(provider.defaultFinalResolution
      ? { defaultFinalResolution: provider.defaultFinalResolution }
      : {}),
    ...(provider.minDurationSec !== undefined ? { minDurationSec: provider.minDurationSec } : {}),
    ...(provider.supportedDurations?.length
      ? { supportedDurations: [...provider.supportedDurations] }
      : {}),
    ...(provider.supportsSeed !== undefined ? { supportsSeed: provider.supportsSeed } : {}),
    ...(provider.supportsFirstFrameDataUrl !== undefined
      ? { supportsFirstFrameDataUrl: provider.supportsFirstFrameDataUrl }
      : {}),
    ...(provider.supportsLastFrameDataUrl !== undefined
      ? { supportsLastFrameDataUrl: provider.supportsLastFrameDataUrl }
      : {}),
    ...(provider.supportsElements !== undefined
      ? { supportsElements: provider.supportsElements }
      : {}),
    ...(provider.supportsMotionControl !== undefined
      ? { supportsMotionControl: provider.supportsMotionControl }
      : {}),
    ...(provider.supportsWatermarkFree !== undefined
      ? { supportsWatermarkFree: provider.supportsWatermarkFree }
      : {}),
    promptCharLimit: provider.promptCharLimit,
    negativeCharLimit: provider.negativeCharLimit,
    timeoutSec: provider.timeoutSec,
  };
}

export interface BuildResourceCardInput {
  id: string;
  name: string;
  category: string;
  categories?: string[];
  domain: string;
  adapterId?: string;
  enabled: boolean;
  isDefault?: boolean;
  tags?: readonly string[];
  purpose?: string;
  whenToUse?: string;
  notFor?: readonly string[];
  caveats?: readonly string[];
  setupHint?: string;
  notes?: string;
  envVars?: readonly string[];
  licenseNote?: string;
  quickCapabilities?: Record<string, unknown>;
  capabilities?: Record<string, unknown>;
  linkedSkills?: ReadonlyArray<ResourceCardLinkedSkill>;
  probe?: ResourceCardProbeSummary;
  compatProfile?: Record<string, unknown>;
}

export function buildResourceCardSummary(input: BuildResourceCardInput): ResourceCardSummary {
  const catalog = defaultResourceCardCatalog.get(input.id);
  const split = splitNotesIntoUsageAndSetup(input.notes);
  const tags = dedupeStrings(input.tags ?? []);
  const summary = (
    input.purpose?.trim() ||
    catalog?.summary ||
    split.usage ||
    `${input.name} (${input.category}).`
  ).slice(0, 320);

  const setupHint = (input.setupHint?.trim() || catalog?.setupHint || split.setupHint)?.slice(
    0,
    400,
  );
  const available = input.probe?.available;
  const status = input.probe?.status ?? (input.enabled ? "ready" : "disabled");
  const needsSetupHint = !input.enabled || available === false || status === "blocked";

  const quickCapabilities =
    input.quickCapabilities || catalog?.quickCapabilities
      ? { ...(catalog?.quickCapabilities ?? {}), ...(input.quickCapabilities ?? {}) }
      : undefined;

  return ResourceCardSummarySchema.parse({
    id: input.id,
    name: input.name,
    category: input.categories
      ? input.category
      : (catalog?.category ?? resolveCategoryFromTags(tags, input.category)),
    ...(input.categories ? { categories: input.categories } : {}),
    domain: input.categories
      ? input.domain
      : (catalog?.domain ?? resolveDomainFromTags(tags, input.domain)),
    ...(input.adapterId ? { adapterId: input.adapterId } : {}),
    enabled: input.enabled,
    ...(input.isDefault !== undefined ? { isDefault: input.isDefault } : {}),
    ...(available !== undefined ? { available } : {}),
    status,
    summary,
    tags,
    ...(quickCapabilities && Object.keys(quickCapabilities).length > 0
      ? { quickCapabilities }
      : {}),
    ...(needsSetupHint && setupHint ? { setupHint } : {}),
  });
}

export function buildResourceCardDetail(input: BuildResourceCardInput): ResourceCardDetail {
  const summaryCard = buildResourceCardSummary(input);
  const catalog = defaultResourceCardCatalog.get(input.id);
  const split = splitNotesIntoUsageAndSetup(input.notes);
  const driver = defaultToolDriverRegistry.get(input.id);
  const adapter = input.adapterId ? defaultResourcePluginRegistry.get(input.adapterId) : undefined;

  const whenToUse = (
    input.whenToUse?.trim() ||
    catalog?.whenToUse ||
    input.purpose?.trim() ||
    summaryCard.summary
  ).slice(0, 400);

  const notFor = dedupeStrings([...(input.notFor ?? []), ...(catalog?.notFor ?? [])]);
  const caveats = dedupeStrings([...(input.caveats ?? []), ...(catalog?.caveats ?? [])]);
  const linkedSkills = dedupeLinkedSkills([
    input.linkedSkills,
    catalog?.linkedSkills,
    driver?.workerSkillRefs,
    adapter?.workerSkillRefs,
  ]);

  let compatProfile = input.compatProfile;
  if (!compatProfile && driver?.getCompatProfile) {
    try {
      const derived = driver.getCompatProfile({
        toolId: input.id,
        available: input.probe?.available ?? input.enabled,
        status: (input.probe?.status as "ready" | "degraded" | "blocked" | "disabled") ?? "ready",
        resolvedPath: input.probe?.resolvedPath,
        detail: input.probe?.detail ?? "",
      });
      if (derived && typeof derived === "object" && Object.keys(derived).length > 0) {
        compatProfile = derived as Record<string, unknown>;
      }
    } catch {
      // Optional driver compat inspection.
    }
  }

  const setupHint = (input.setupHint?.trim() || catalog?.setupHint || split.setupHint)?.slice(
    0,
    400,
  );
  const governanceTags = summaryCard.tags.filter((t) => t.startsWith("governance:"));
  const licenseBoundary =
    input.licenseNote?.trim() ||
    (driver?.licenseBoundary === "external_gpl_process" ||
    adapter?.licenseBoundary === "external_gpl_process"
      ? "external_gpl_process"
      : undefined);
  const envVars = dedupeStrings(input.envVars ?? []);
  const setup: ResourceCardSetup | undefined =
    setupHint || envVars.length > 0 || governanceTags.length > 0 || licenseBoundary
      ? {
          ...(setupHint ? { hint: setupHint } : {}),
          ...(envVars.length > 0 ? { envVars } : {}),
          ...(governanceTags.length > 0 ? { governanceTags } : {}),
          ...(licenseBoundary ? { licenseBoundary } : {}),
        }
      : undefined;

  const capabilities: Record<string, unknown> = {
    ...(catalog?.capabilities ?? {}),
    ...(input.capabilities ?? {}),
  };

  return ResourceCardDetailSchema.parse({
    ...summaryCard,
    whenToUse,
    notFor,
    capabilities,
    caveats,
    linkedSkills,
    ...(compatProfile ? { compatProfile } : {}),
    ...(setup ? { setup } : {}),
    ...(input.probe ? { probe: input.probe } : {}),
  });
}

export function buildCardInputFromImageProvider(
  provider: DiffusionProviderPlugin,
  probe?: ResourceCardProbeSummary,
): BuildResourceCardInput {
  const envVars = [provider.baseUrlEnv, provider.apiKeyEnv, provider.modelEnv].filter(
    (v): v is string => Boolean(v?.trim()),
  );
  return {
    id: provider.id,
    name: provider.name,
    category: "image_provider",
    domain: "image",
    enabled: provider.enabled,
    isDefault: provider.isDefault,
    tags: [
      "category:image_provider",
      "capability:t2i",
      "domain:image",
      ...(provider.enabled ? [] : ["governance:opt_in_disabled"]),
    ],
    purpose: provider.purpose,
    whenToUse: provider.whenToUse,
    notFor: provider.notFor,
    caveats: provider.caveats,
    setupHint: provider.setupHint,
    notes: provider.notes,
    envVars,
    licenseNote: provider.licenseNote,
    quickCapabilities: inferImageQuickCapabilities(provider),
    capabilities: inferImageCapabilities(provider),
    probe,
  };
}

export function buildCardInputFromVideoProvider(
  provider: VideoProviderPlugin,
  probe?: ResourceCardProbeSummary,
): BuildResourceCardInput {
  const envVars = [provider.baseUrlEnv, provider.apiKeyEnv, provider.modelEnv].filter(
    (v): v is string => Boolean(v?.trim()),
  );
  return {
    id: provider.id,
    name: provider.name,
    category: "video_provider",
    domain: "video",
    enabled: provider.enabled,
    isDefault: provider.isDefault,
    tags: [
      "category:video_provider",
      ...provider.modes.map((m) => `capability:${m}`),
      "domain:video",
      ...(provider.id.includes("kling") ? ["governance:requires_oauth"] : []),
      ...(provider.enabled ? [] : ["governance:opt_in_disabled"]),
    ],
    purpose: provider.purpose,
    whenToUse: provider.whenToUse,
    notFor: provider.notFor,
    caveats: provider.caveats,
    setupHint: provider.setupHint,
    notes: provider.notes,
    envVars,
    licenseNote: provider.licenseNote,
    quickCapabilities: inferVideoQuickCapabilities(provider),
    capabilities: inferVideoCapabilities(provider),
    probe,
  };
}

const DOMAIN_FOR_TOOL_POOL: Record<string, { category: string; domain: string }> = {
  modelingTools: { category: "modeling_tool", domain: "modeling" },
  browserCapture: { category: "browser_capture", domain: "shared" },
  audioTools: { category: "audio_tool", domain: "video" },
  mediaTools: { category: "media_tool", domain: "shared" },
  gameTools: { category: "game_tool", domain: "game" },
};

export function buildCardInputFromToolchain(
  pool: string,
  tool: ToolchainPlugin,
  probe?: ResourceCardProbeSummary,
): BuildResourceCardInput {
  const mapped = DOMAIN_FOR_TOOL_POOL[pool] ?? { category: "media_tool", domain: "shared" };
  const envVars = [tool.baseUrlEnv, tool.apiKeyEnv, tool.modelEnv, tool.voiceEnv].filter(
    (v): v is string => Boolean(v?.trim()),
  );
  const quick: Record<string, unknown> = { toolCategory: tool.category };
  if (tool.defaultVoice) quick.defaultVoice = tool.defaultVoice;
  if (tool.voices?.length) quick.voicesCount = tool.voices.length;
  if (tool.engineId) quick.engineId = tool.engineId;
  if (tool.licenseNote) quick.licenseBoundary = tool.licenseNote;

  const caps: Record<string, unknown> = {
    ...quick,
    ...(tool.voices?.length ? { voices: [...tool.voices] } : {}),
    ...(tool.responseFormat ? { responseFormat: tool.responseFormat } : {}),
    ...(tool.supportsInstructions !== undefined
      ? { supportsInstructions: tool.supportsInstructions }
      : {}),
    ...(tool.transport ? { transport: tool.transport } : {}),
    ...(tool.recommendedFor?.length ? { recommendedFor: [...tool.recommendedFor] } : {}),
  };

  return {
    id: tool.id,
    name: tool.name,
    category: mapped.category,
    domain: mapped.domain,
    enabled: tool.enabled,
    tags: [
      `category:${mapped.category}`,
      `domain:${mapped.domain}`,
      ...(tool.licenseNote?.toLowerCase().includes("gpl")
        ? ["governance:external_gpl_process"]
        : []),
      ...(tool.enabled ? [] : ["governance:opt_in_disabled"]),
    ],
    purpose: tool.purpose,
    whenToUse: tool.whenToUse,
    notFor: tool.notFor,
    caveats: tool.caveats,
    setupHint: tool.setupHint,
    notes: tool.notes,
    envVars,
    licenseNote: tool.licenseNote,
    quickCapabilities: quick,
    capabilities: caps,
    probe,
  };
}

export function buildCardInputFromEngine(
  engine: EngineLibraryPlugin,
  probe?: ResourceCardProbeSummary,
): BuildResourceCardInput {
  return {
    id: engine.id,
    name: engine.name,
    category: "code_engine",
    domain: "video",
    enabled: engine.enabled,
    tags: ["category:code_engine", "domain:video", "transport:npm_package"],
    purpose: engine.purpose,
    whenToUse: engine.whenToUse,
    notFor: engine.notFor,
    caveats: engine.caveats,
    setupHint: engine.setupHint,
    notes: engine.notes,
    quickCapabilities: {
      kind: engine.kind,
      ...(engine.packageName ? { packageName: engine.packageName } : {}),
      allowedImportsCount: engine.allowedCustomShotImports.length,
    },
    capabilities: {
      kind: engine.kind,
      ...(engine.packageName ? { packageName: engine.packageName } : {}),
      supportedAssetKinds: [...engine.supportedAssetKinds],
      allowedCustomShotImports: [...engine.allowedCustomShotImports],
    },
    probe,
  };
}

export function buildCardInputFromAssetPack(
  pack: AssetPackPlugin,
  probe?: ResourceCardProbeSummary,
): BuildResourceCardInput {
  const domain = pack.rootPath.includes("modeling")
    ? "modeling"
    : pack.rootPath.includes("game")
      ? "game"
      : "shared";
  return {
    id: pack.id,
    name: pack.name,
    category: "asset_pack",
    domain,
    enabled: pack.enabled,
    tags: ["category:asset_pack", `domain:${domain}`, "transport:fs_pack"],
    purpose: pack.purpose,
    whenToUse: pack.whenToUse,
    notFor: pack.notFor,
    caveats: pack.caveats,
    setupHint: pack.setupHint,
    notes: pack.notes,
    licenseNote: pack.licenseNote,
    quickCapabilities: {
      source: pack.source,
      categories: [...pack.categories],
      priority: pack.priority,
    },
    capabilities: {
      source: pack.source,
      rootPath: pack.rootPath,
      categories: [...pack.categories],
      priority: pack.priority,
    },
    probe,
  };
}

export function buildCardInputFromBrain(brain: ExternalBrainPlugin): BuildResourceCardInput {
  return {
    id: brain.id,
    name: brain.name,
    category: "brain",
    domain: "shared",
    enabled: brain.enabled,
    isDefault: brain.preferred,
    tags: ["category:brain", "domain:shared", "transport:external_brain"],
    purpose: brain.purpose,
    setupHint: brain.setupHint,
    notes: brain.notes,
    quickCapabilities: { protocol: brain.protocol, hostHint: brain.hostHint },
    capabilities: { protocol: brain.protocol, hostHint: brain.hostHint },
  };
}

export function buildCardInputFromExecutor(
  id: string,
  executor: RegistryExecutorDefinition,
  probe?: ResourceCardProbeSummary,
): BuildResourceCardInput {
  return {
    id,
    name: id,
    category: "executor",
    domain: "shared",
    enabled: executor.enabled,
    tags: ["category:executor", "domain:shared", `transport:${executor.kind}`],
    purpose: executor.purpose,
    whenToUse: executor.whenToUse,
    notFor: executor.notFor,
    caveats: executor.caveats,
    setupHint: executor.setupHint,
    notes: executor.notes,
    envVars: executor.apiKeyEnv ? [executor.apiKeyEnv] : [],
    quickCapabilities: {
      kind: executor.kind,
      tier: executor.tier,
      ...(executor.currentModel ? { currentModel: executor.currentModel } : {}),
      ...(executor.currentEffort ? { currentEffort: executor.currentEffort } : {}),
    },
    capabilities: {
      kind: executor.kind,
      tier: executor.tier,
      ...(executor.binary ? { binary: executor.binary } : {}),
      ...(executor.currentModel !== undefined ? { currentModel: executor.currentModel } : {}),
      ...(executor.currentEffort !== undefined ? { currentEffort: executor.currentEffort } : {}),
      ...(executor.modelFamily ? { modelFamily: executor.modelFamily } : {}),
      capabilities: [...executor.capabilities],
      recommendedRoles: [...executor.recommendedRoles],
    },
    probe,
  };
}

export function buildCardInputFromComputeBackend(
  id: string,
  def: ComputeBackendDefinition,
  probe?: ResourceCardProbeSummary,
): BuildResourceCardInput {
  const tags = dedupeStrings([
    RESOURCE_CATEGORY_TAGS.compute_backend,
    ...defaultComputeBackendRegistry.resolveEffectiveTags(id, def),
  ]);
  const { enabled } = defaultComputeBackendRegistry.evaluateEnabledState(id, def);
  const capabilities = { modes: def.supportedModes, mountKinds: def.supportedMountKinds };
  return {
    id,
    name: def.name,
    category: "compute_backend",
    domain: resolveDomainFromTags(tags, "shared"),
    adapterId: def.adapterId,
    enabled,
    tags,
    notes: def.notes,
    quickCapabilities: capabilities,
    capabilities: { ...capabilities, transport: def.binding.kind },
    probe,
  };
}

export function buildCardInputFromUnifiedEntry(
  entry: ResourcePoolEntry,
  effectiveTags?: readonly ResourceTag[],
  probe?: ResourceCardProbeSummary,
): BuildResourceCardInput {
  const tags = effectiveTags ? [...effectiveTags] : [...entry.tags];
  const category = resolveCategoryFromTags(tags, "resource");
  const domain = resolveDomainFromTags(tags, "shared");
  const cfg = entry.config ?? {};
  const envVars: string[] = [];
  if (entry.binding.kind === "http_api") {
    for (const key of [entry.binding.baseUrlEnv, entry.binding.apiKeyEnv, entry.binding.modelEnv]) {
      if (key?.trim()) envVars.push(key.trim());
    }
  }
  const quick: Record<string, unknown> = { transport: entry.binding.kind };
  if (typeof cfg.defaultModel === "string") quick.defaultModel = cfg.defaultModel;
  if (typeof cfg.maxLongEdge === "number") quick.maxLongEdge = cfg.maxLongEdge;
  if (typeof cfg.defaultDraftTier === "string") quick.defaultDraftTier = cfg.defaultDraftTier;
  if (typeof cfg.defaultFinalTier === "string") quick.defaultFinalTier = cfg.defaultFinalTier;
  if (Array.isArray(cfg.modes)) quick.modes = cfg.modes;
  if (Array.isArray(cfg.supportedResolutions)) {
    const highest = highestVideoRes(cfg.supportedResolutions as string[]);
    if (highest) quick.maxResolution = highest;
  }
  if (typeof cfg.supportsDraftToFinal === "boolean") {
    quick.supportsDraftToFinal = cfg.supportsDraftToFinal;
    quick.recommendedWorkflow = cfg.supportsDraftToFinal ? "draft_then_upscale" : "direct_final";
  }

  return {
    id: entry.id,
    name: entry.name,
    category,
    domain,
    adapterId: entry.adapterId,
    enabled: entry.enabled,
    isDefault: entry.isDefault,
    tags,
    purpose: typeof cfg.purpose === "string" ? cfg.purpose : undefined,
    whenToUse: typeof cfg.whenToUse === "string" ? cfg.whenToUse : undefined,
    notFor: Array.isArray(cfg.notFor) ? (cfg.notFor as string[]) : undefined,
    caveats: Array.isArray(cfg.caveats) ? (cfg.caveats as string[]) : undefined,
    setupHint: typeof cfg.setupHint === "string" ? cfg.setupHint : undefined,
    notes: entry.notes,
    envVars,
    licenseNote: typeof cfg.licenseNote === "string" ? cfg.licenseNote : undefined,
    quickCapabilities: quick,
    capabilities: {
      ...cfg,
      transport: entry.binding.kind,
      ...(entry.disabledTags?.length ? { disabledTags: [...entry.disabledTags] } : {}),
    },
    probe,
  };
}

export interface ConfigResourceCardOptions {
  domain?: string;
  category?: string;
  onlyEnabled?: boolean;
  includeExecutors?: boolean;
  probesByKey?: ReadonlyMap<string, ResourceCardProbeSummary>;
  unified?: UnifiedResourceRegistryFile;
}

function collectConfigCardInputs(
  config: PluginRegistryConfig,
  { probesByKey, unified }: ConfigResourceCardOptions,
): BuildResourceCardInput[] {
  const probeOf = (pool: string, id: string) =>
    probesByKey?.get(`${pool}:${id}`) ?? probesByKey?.get(id);
  const inputs: BuildResourceCardInput[] = [];

  const brains = config.brains?.length ? config.brains : (config.roles?.brain?.entries ?? []);
  for (const brain of brains) {
    inputs.push(buildCardInputFromBrain(brain));
  }
  const providers = new Map(
    allImageProviders(config).map((provider) => [
      provider.id,
      buildCardInputFromImageProvider(provider, probeOf("imageProviders", provider.id)),
    ]),
  );
  const unifiedResources = new Map(unified?.resources.map((entry) => [entry.id, entry]));
  for (const provider of config.videoProviders ?? []) {
    const video = buildCardInputFromVideoProvider(provider, probeOf("videoProviders", provider.id));
    const image = providers.get(provider.id);
    if (!image) {
      providers.set(provider.id, video);
      continue;
    }
    const entry = unifiedResources.get(provider.id);
    providers.set(provider.id, {
      ...image,
      categories: [image.category, video.category],
      domain: "shared",
      adapterId: entry?.adapterId,
      enabled: image.enabled || video.enabled,
      isDefault: image.isDefault || video.isDefault,
      tags: dedupeStrings([
        ...(image.tags ?? []),
        ...(video.tags ?? []),
        "domain:shared",
        ...(entry ? defaultResourcePluginRegistry.resolveEffectiveTags(entry) : []),
      ]),
      envVars: dedupeStrings([...(image.envVars ?? []), ...(video.envVars ?? [])]),
      quickCapabilities: { ...video.quickCapabilities, ...image.quickCapabilities },
      capabilities: {
        ...video.capabilities,
        ...image.capabilities,
        image: image.capabilities,
        video: video.capabilities,
      },
      probe:
        [image.probe, video.probe].find((probe) => probe?.available) ?? image.probe ?? video.probe,
    });
  }
  inputs.push(...providers.values());
  for (const pool of DOMAIN_TOOL_POOLS) {
    for (const tool of config[pool] ?? []) {
      inputs.push(buildCardInputFromToolchain(pool, tool, probeOf(pool, tool.id)));
    }
  }
  for (const engine of config.engines ?? []) {
    inputs.push(buildCardInputFromEngine(engine, probeOf("engines", engine.id)));
  }
  for (const pack of config.assetPacks ?? []) {
    inputs.push(buildCardInputFromAssetPack(pack, probeOf("assetPacks", pack.id)));
  }
  for (const [execId, execDef] of Object.entries(config.workers?.executors ?? {})) {
    inputs.push(buildCardInputFromExecutor(execId, execDef, probeOf("executors", execId)));
  }
  for (const [id, backend] of Object.entries(unified?.compute ?? {})) {
    inputs.push(buildCardInputFromComputeBackend(id, backend, probeOf("compute", id)));
  }
  return inputs;
}

function matchesDomainFilter(cardDomain: string, filterDomain: string | undefined): boolean {
  if (!filterDomain) return true;
  if (cardDomain === "shared" || cardDomain === filterDomain) return true;
  // Video domain also consumes image providers for reference plates.
  if (filterDomain === "video" && cardDomain === "image") return true;
  return false;
}

export function buildResourceCardsFromConfig(
  config: PluginRegistryConfig,
  options: ConfigResourceCardOptions = {},
): ResourceCardSummary[] {
  const inputs = collectConfigCardInputs(config, options);
  const cards: ResourceCardSummary[] = [];
  for (const input of inputs) {
    if (options.includeExecutors === false && input.category === "executor") continue;
    const card = buildResourceCardSummary(input);
    if (options.onlyEnabled && !card.enabled) continue;
    if (
      options.category &&
      card.category !== options.category &&
      !card.categories?.includes(options.category)
    )
      continue;
    if (!matchesDomainFilter(card.domain, options.domain)) continue;
    cards.push(card);
  }
  return cards;
}

export function describeResourceFromConfig(
  config: PluginRegistryConfig,
  resourceId: string,
  probesByKey?: ReadonlyMap<string, ResourceCardProbeSummary>,
  unified?: UnifiedResourceRegistryFile,
): ResourceCardDetail | undefined {
  const target = resourceId.trim();
  if (!target) return undefined;
  const inputs = collectConfigCardInputs(config, { probesByKey, unified });
  const found = inputs.find((item) => item.id === target);
  if (!found) return undefined;
  return buildResourceCardDetail(found);
}
