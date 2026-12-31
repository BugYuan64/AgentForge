import fs from "node:fs";
import path from "node:path";
import {
  type AssetPackPlugin,
  AssetPackPluginSchema,
  allDomainTools,
  DiffusionProviderPluginSchema,
  DOMAIN_POOL_SLICES,
  DOMAIN_TOOL_POOLS,
  type DomainToolPoolKey,
  domainPoolForTool,
  EnableAuditRecordSchema,
  type PendingEnableApproval,
  type PluginDomainId,
  type PluginRegistryConfig,
  PluginRegistryConfigSchema,
  RESOURCE_POOLS,
  type RegistryExecutorDefinition,
  type RegistryRoleBinding,
  ResourceEnableApprovalError,
  type RolesPluginSection,
  type ToolchainPlugin,
  ToolchainPluginSchema,
  type VideoProviderPlugin,
  VideoProviderPluginSchema,
} from "../contracts/pluginRegistry.js";
import { atomicWritePlatformFile } from "../core/paths.js";
import {
  RESOURCE_CATEGORY_TAGS,
  type UnifiedResourceRegistryFile,
  UnifiedResourceRegistryFileSchema,
} from "../resources/contracts.js";
import {
  isUnifiedResourceRegistryOverride,
  mergeUnifiedResourceRegistries,
  pluginRegistryToUnifiedResources,
  projectLegacyResourcePools,
  unifiedResourcesToPluginRegistryConfig,
  updateUnifiedResourceRegistryFromProjection,
} from "../resources/migration.js";
import {
  defaultDomainSubscriptionRegistry,
  defaultResourcePluginRegistry,
  type ResolvedResourceEntry,
} from "../resources/registry.js";
import { loadProjectEnv } from "./envLoader.js";
import {
  type DomainPluginPoolItem,
  type DomainPluginRegistryFile,
  DomainPluginRegistryFileSchema,
  isIgnoredRepoLocalOverridePath,
  loadDomainPluginConfig,
  resolveLocalPluginOverridePath,
  saveDomainPluginConfig,
} from "./registryCore.js";
import {
  defaultPlatformConfigContext,
  type PlatformConfigContext,
  type RuntimeToolSlot,
} from "./runtimeContext.js";

export class PluginRegistryError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "PluginRegistryError";
  }
}

export type PluginSaveTarget = "auto" | "base" | "local";

export function prefersTopLevelRoles(schemaVersion?: number): boolean {
  return (schemaVersion ?? 3) >= 4;
}

export function resolveRegistryRoleBinding(
  config: PluginRegistryConfig,
  role: string,
): RegistryRoleBinding | undefined {
  const topLevel =
    role === "director"
      ? config.roles?.director
      : role === "visual_reviewer"
        ? config.roles?.visualReviewer
        : config.roles?.workers?.slots?.[role];
  const legacy = config.workers.slots?.[role];
  return prefersTopLevelRoles(config.schemaVersion) ? (topLevel ?? legacy) : (legacy ?? topLevel);
}

export function setRegistryRoleBinding(
  config: PluginRegistryConfig,
  role: string,
  binding: RegistryRoleBinding,
): void {
  config.roles ??= {};
  const roles = config.roles;
  if (role === "director") {
    roles.director = binding;
  } else if (role === "visual_reviewer") {
    roles.visualReviewer = binding;
  } else {
    roles.workers ??= {
      enabled: config.workers.enabled,
      notes: config.workers.notes,
    };
    roles.workers.slots ??= {};
    roles.workers.slots[role] = binding;
  }
  if (!prefersTopLevelRoles(config.schemaVersion) && config.workers.slots) {
    config.workers.slots[role] = binding;
  }
}

export interface PluginRegistryPatch {
  brains?: PluginRegistryConfig["brains"];
  executors?: Record<string, Partial<RegistryExecutorDefinition> | Record<string, unknown>>;
  roles?: Partial<RolesPluginSection> & Record<string, unknown>;
  imageProviders?: PluginRegistryConfig["imageProviders"];
  videoProviders?: PluginRegistryConfig["videoProviders"];
  modelingTools?: PluginRegistryConfig["modelingTools"];
  browserCapture?: PluginRegistryConfig["browserCapture"];
  audioTools?: PluginRegistryConfig["audioTools"];
  mediaTools?: PluginRegistryConfig["mediaTools"];
  gameTools?: PluginRegistryConfig["gameTools"];
  diffusionProviders?: PluginRegistryConfig["diffusionProviders"];
  mcps?: PluginRegistryConfig["mcps"];
  tools?: PluginRegistryConfig["tools"];
  skills?: PluginRegistryConfig["skills"];
  engines?: PluginRegistryConfig["engines"];
  assetPacks?: PluginRegistryConfig["assetPacks"];
  workers?: Partial<PluginRegistryConfig["workers"]>;
  target?: PluginSaveTarget;
  userApprovedEnableToggle?: boolean;
  approvalNote?: string;
  auditRoot?: string;
  mergeMode?: "replace" | "merge";
}

export interface ValidateRegistryKernelOptions {
  defaultAssetPacks?: () => AssetPackPlugin[];
  defaultKokoroTool?: () => ToolchainPlugin;
}

const secretLiteralPattern =
  /(?:(?:^|\b)(?:sk-(?:proj-|ant-)?[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|hf_[A-Za-z0-9]{20,}|r8_[A-Za-z0-9]{20,})|\bBearer\s+[A-Za-z0-9._-]{20,}|https?:\/\/[^/\s:@]+:[^/\s@]{6,}@)/;

export function assertNoPlaintextSecrets(value: unknown, rootLabel = ""): void {
  const checkField = (label: string, text: string | undefined) => {
    if (text && secretLiteralPattern.test(text)) {
      throw new PluginRegistryError(
        `Refusing plaintext secret in '${label}'. Store only an env variable name in resources/registry/agentforge.resources.json and keep secrets in .env.`,
      );
    }
  };
  const scanValue = (label: string, current: unknown): void => {
    if (typeof current === "string") {
      checkField(label, current);
      return;
    }
    if (Array.isArray(current)) {
      for (const [index, entry] of current.entries()) {
        const entryId =
          entry && typeof entry === "object" && "id" in entry && typeof entry.id === "string"
            ? entry.id
            : String(index);
        scanValue(label ? `${label}.${entryId}` : entryId, entry);
      }
      return;
    }
    if (current && typeof current === "object") {
      for (const [key, nested] of Object.entries(current)) {
        scanValue(label ? `${label}.${key}` : key, nested);
      }
    }
  };
  scanValue(rootLabel, value);
}

export function resolveRootPluginConfigPath(repoRoot: string, configPath?: string): string {
  return path.resolve(repoRoot, configPath ?? "resources/registry/agentforge.resources.json");
}

export function resolveLocalOverridePath(configPath: string): string {
  return resolveLocalPluginOverridePath(configPath);
}

function isV5RegistryDocument(raw: unknown): boolean {
  return (
    typeof raw === "object" &&
    raw !== null &&
    !Array.isArray(raw) &&
    (raw as Record<string, unknown>).schemaVersion === 5
  );
}

function upgradeLegacySkillPath(rawPath: string): string {
  const norm = rawPath.replaceAll("\\", "/").trim();
  const nestedLegacy = /^(.+\/skills)\/(?:builtin|workflows)\/([^/]+)\/SKILL\.md$/.exec(norm);
  if (nestedLegacy?.[1] && nestedLegacy[2]) {
    return `${nestedLegacy[1]}/domain/${nestedLegacy[2]}/SKILL.md`;
  }
  return rawPath;
}

function legacyMcpCategory(id: string): ToolchainPlugin["category"] {
  if (id === "sculta-mcp") return "modeling_3d";
  if (id === "playwright-mcp") return "browser_capture";
  return "custom_cli";
}

function normalizeExecutorModelFields(def: RegistryExecutorDefinition): RegistryExecutorDefinition {
  const effectiveModel =
    def.currentModel !== undefined
      ? def.currentModel
      : def.model !== undefined
        ? def.model
        : undefined;
  const effectiveEffort =
    def.currentEffort !== undefined
      ? def.currentEffort
      : def.effort !== undefined
        ? def.effort
        : undefined;
  return {
    ...def,
    ...(effectiveModel !== undefined ? { currentModel: effectiveModel } : {}),
    ...(effectiveModel ? { model: effectiveModel } : { model: undefined }),
    ...(effectiveEffort !== undefined ? { currentEffort: effectiveEffort } : {}),
    ...(effectiveEffort ? { effort: effectiveEffort } : { effort: undefined }),
  };
}

function normalizeCandidateEntries<
  T extends {
    currentModel?: string | null;
    model?: string;
    currentEffort?: string | null;
    effort?: string;
  },
>(list: T[] | undefined): T[] | undefined {
  if (!list?.length) return list;
  return list.map((candidate) => {
    const effectiveModel =
      candidate.currentModel !== undefined
        ? candidate.currentModel
        : candidate.model !== undefined
          ? candidate.model
          : undefined;
    const effectiveEffort =
      candidate.currentEffort !== undefined
        ? candidate.currentEffort
        : candidate.effort !== undefined
          ? candidate.effort
          : undefined;
    return {
      ...candidate,
      ...(effectiveModel !== undefined ? { currentModel: effectiveModel } : {}),
      ...(effectiveModel ? { model: effectiveModel } : { model: undefined }),
      ...(effectiveEffort !== undefined ? { currentEffort: effectiveEffort } : {}),
      ...(effectiveEffort ? { effort: effectiveEffort } : { effort: undefined }),
    };
  });
}

function normalizeRoleBindingCandidates(binding: RegistryRoleBinding): RegistryRoleBinding {
  const sourceList = binding.adapters?.length ? binding.adapters : binding.candidates;
  const normalized = normalizeCandidateEntries(sourceList);
  const nextLastUsed = binding.lastUsed
    ? {
        ...binding.lastUsed,
        adapterId: binding.lastUsed.adapterId.trim(),
      }
    : undefined;
  return {
    ...binding,
    ...(normalized ? { candidates: normalized } : {}),
    ...(binding.adapters !== undefined && normalized ? { adapters: normalized } : {}),
    ...(nextLastUsed ? { lastUsed: nextLastUsed } : {}),
  };
}

function applyRolesOverlayToWorkers(
  workersRaw: unknown,
  rolesRaw: unknown,
  legacyOverride?: Partial<PluginRegistryConfig["workers"]>,
): Record<string, unknown> {
  const workers =
    workersRaw && typeof workersRaw === "object" && !Array.isArray(workersRaw)
      ? { ...(workersRaw as Record<string, unknown>) }
      : {};
  if (!rolesRaw || typeof rolesRaw !== "object" || Array.isArray(rolesRaw)) {
    return workers;
  }
  const roles = rolesRaw as Record<string, unknown>;
  const existingSlots =
    workers.slots && typeof workers.slots === "object" && !Array.isArray(workers.slots)
      ? { ...(workers.slots as Record<string, unknown>) }
      : {};
  if (roles.director !== undefined && legacyOverride?.slots?.director === undefined) {
    existingSlots.director = roles.director;
  }
  if (roles.visualReviewer !== undefined && legacyOverride?.slots?.visual_reviewer === undefined) {
    existingSlots.visual_reviewer = roles.visualReviewer;
  }
  const roleWorkers =
    roles.workers && typeof roles.workers === "object" && !Array.isArray(roles.workers)
      ? (roles.workers as Record<string, unknown>)
      : undefined;
  if (roleWorkers) {
    if (typeof roleWorkers.enabled === "boolean" && legacyOverride?.enabled === undefined) {
      workers.enabled = roleWorkers.enabled;
    }
    if (typeof roleWorkers.notes === "string" && legacyOverride?.notes === undefined) {
      workers.notes = roleWorkers.notes;
    }
    if (
      roleWorkers.slots &&
      typeof roleWorkers.slots === "object" &&
      !Array.isArray(roleWorkers.slots)
    ) {
      for (const [k, v] of Object.entries(roleWorkers.slots as Record<string, unknown>)) {
        if (legacyOverride?.slots?.[k] === undefined) existingSlots[k] = v;
      }
    }
  }
  if (existingSlots.director !== undefined && existingSlots.visual_reviewer !== undefined) {
    workers.slots = existingSlots;
  }
  return workers;
}

function synchronizeTopLevelRolesAndLegacyWorkers(
  config: PluginRegistryConfig,
): PluginRegistryConfig {
  const preferTopLevelRoles = prefersTopLevelRoles(config.schemaVersion);
  // 1. Sync shared executors pool <-> legacy workers.executors
  const rawExecutors: Record<string, RegistryExecutorDefinition> = preferTopLevelRoles
    ? {
        ...(config.workers.executors ?? {}),
        ...(config.executors ?? {}),
      }
    : {
        ...(config.executors ?? {}),
        ...(config.workers.executors ?? {}),
      };
  const executors: Record<string, RegistryExecutorDefinition> = Object.fromEntries(
    Object.entries(rawExecutors).map(([id, def]) => [id, normalizeExecutorModelFields(def)]),
  );

  // 2. Sync brains <-> roles.brain.entries
  const brainEntries =
    config.roles?.brain?.entries && config.roles.brain.entries.length > 0
      ? config.roles.brain.entries
      : config.brains;
  const brainEnabled = config.roles?.brain?.enabled ?? true;

  // 3. Sync independent expert slots & parallel coding worker slots
  const rawLegacySlots = config.workers.slots;
  const directorBinding = resolveRegistryRoleBinding(config, "director");
  const visualReviewerBinding = resolveRegistryRoleBinding(config, "visual_reviewer");
  const coderWorkerEnabled = preferTopLevelRoles
    ? (config.roles?.workers?.enabled ?? config.workers.enabled)
    : config.workers.enabled;
  const coderWorkerNotes = preferTopLevelRoles
    ? (config.roles?.workers?.notes ?? config.workers.notes)
    : config.workers.notes || config.roles?.workers?.notes || "";

  const coderSlotsInput: Record<string, RegistryRoleBinding> = {};
  if (preferTopLevelRoles) {
    if (rawLegacySlots) {
      for (const [key, binding] of Object.entries(rawLegacySlots)) {
        if (key === "director" || key === "visual_reviewer" || !binding) continue;
        coderSlotsInput[key] = normalizeRoleBindingCandidates(binding);
      }
    }
    if (config.roles?.workers?.slots) {
      for (const [key, binding] of Object.entries(config.roles.workers.slots)) {
        if (!binding) continue;
        coderSlotsInput[key] = normalizeRoleBindingCandidates(binding);
      }
    }
  } else {
    if (config.roles?.workers?.slots) {
      for (const [key, binding] of Object.entries(config.roles.workers.slots)) {
        if (!binding) continue;
        coderSlotsInput[key] = normalizeRoleBindingCandidates(binding);
      }
    }
    if (rawLegacySlots) {
      for (const [key, binding] of Object.entries(rawLegacySlots)) {
        if (key === "director" || key === "visual_reviewer" || !binding) continue;
        coderSlotsInput[key] = normalizeRoleBindingCandidates(binding);
      }
    }
  }

  const normalizedDirector = directorBinding
    ? normalizeRoleBindingCandidates(directorBinding)
    : undefined;
  const normalizedReviewer = visualReviewerBinding
    ? normalizeRoleBindingCandidates(visualReviewerBinding)
    : undefined;

  const syncedLegacySlots =
    normalizedDirector && normalizedReviewer
      ? {
          director: normalizedDirector,
          visual_reviewer: normalizedReviewer,
          ...coderSlotsInput,
        }
      : rawLegacySlots
        ? (Object.fromEntries(
            Object.entries({
              ...rawLegacySlots,
              ...(normalizedDirector ? { director: normalizedDirector } : {}),
              ...(normalizedReviewer ? { visual_reviewer: normalizedReviewer } : {}),
              ...coderSlotsInput,
            }).map(([k, v]) => [k, v ? normalizeRoleBindingCandidates(v) : v]),
          ) as PluginRegistryConfig["workers"]["slots"])
        : undefined;

  const normalizedWorkersAdapters = normalizeCandidateEntries(config.roles?.workers?.adapters);
  const normalizedWorkersLastUsed = config.roles?.workers?.lastUsed
    ? config.roles.workers.lastUsed.allocationSet?.length
      ? {
          ...config.roles.workers.lastUsed,
          concurrency: config.roles.workers.lastUsed.allocationSet.length,
          allocationSet: config.roles.workers.lastUsed.allocationSet.map((slot, idx) => ({
            ...slot,
            slotIndex: idx,
            adapterId: slot.adapterId.trim(),
          })),
        }
      : {
          ...config.roles.workers.lastUsed,
          ...(config.roles.workers.lastUsed.adapterId
            ? { adapterId: config.roles.workers.lastUsed.adapterId.trim() }
            : {}),
        }
    : undefined;

  const roles: RolesPluginSection = {
    brain: {
      enabled: brainEnabled,
      entries: brainEntries,
    },
    ...(normalizedDirector ? { director: normalizedDirector } : {}),
    ...(normalizedReviewer ? { visualReviewer: normalizedReviewer } : {}),
    workers: {
      enabled: coderWorkerEnabled,
      notes: coderWorkerNotes,
      ...(config.roles?.workers?.primary ? { primary: config.roles.workers.primary } : {}),
      ...(config.roles?.workers?.primaryCandidateId
        ? { primaryCandidateId: config.roles.workers.primaryCandidateId }
        : {}),
      ...(config.roles?.workers?.fallback ? { fallback: config.roles.workers.fallback } : {}),
      ...(config.roles?.workers?.fallbackCandidateId
        ? { fallbackCandidateId: config.roles.workers.fallbackCandidateId }
        : {}),
      ...(config.roles?.workers?.maxConcurrency !== undefined
        ? { maxConcurrency: config.roles.workers.maxConcurrency }
        : {}),
      ...(config.roles?.workers?.timeoutSec !== undefined
        ? { timeoutSec: config.roles.workers.timeoutSec }
        : {}),
      ...(config.roles?.workers?.idleTimeoutSec !== undefined
        ? { idleTimeoutSec: config.roles.workers.idleTimeoutSec }
        : {}),
      ...(normalizedWorkersAdapters ? { adapters: normalizedWorkersAdapters } : {}),
      ...(normalizedWorkersLastUsed ? { lastUsed: normalizedWorkersLastUsed } : {}),
      ...(Object.keys(coderSlotsInput).length > 0 ? { slots: coderSlotsInput } : {}),
    },
  };

  return {
    ...config,
    brains: brainEntries,
    executors,
    roles,
    workers: {
      ...config.workers,
      enabled: coderWorkerEnabled,
      notes: coderWorkerNotes,
      executors,
      ...(syncedLegacySlots ? { slots: syncedLegacySlots } : {}),
    },
  };
}

export function migratePluginRegistryV2ToV3(
  raw: unknown,
  options: Pick<ValidateRegistryKernelOptions, "defaultKokoroTool"> = {},
): PluginRegistryConfig {
  const parsed = PluginRegistryConfigSchema.safeParse(raw);
  if (!parsed.success) {
    throw new PluginRegistryError(
      parsed.error.issues
        .map(({ path: field, message }) => `${field.join(".") || "plugins"}: ${message}`)
        .join("; "),
    );
  }
  assertNoPlaintextSecrets(parsed.data);
  const { diffusionProviders = [], mcps = [], tools = [], ...config } = parsed.data;
  const imageProviders = new Map(
    [...diffusionProviders, ...config.imageProviders].map((provider) => [provider.id, provider]),
  );
  const legacyMcps = new Map(mcps.map((mcp) => [mcp.id, mcp]));
  const foldedMcps = new Set<string>();
  for (const [id, provider] of imageProviders) {
    const { mcpServerId, ...embedded } = provider;
    if (!mcpServerId) continue;
    const linked = provider.kind === "mcp_tool" ? legacyMcps.get(mcpServerId) : undefined;
    if (!linked) {
      imageProviders.set(id, embedded);
      continue;
    }
    const { id: linkedId, name: _linkedName, ...transport } = linked;
    imageProviders.set(id, {
      ...embedded,
      ...transport,
      enabled: provider.enabled && linked.enabled,
    });
    foldedMcps.add(linkedId);
  }

  const unusedComfyCli = imageProviders.get("comfyui-cli");
  if (
    imageProviders.has("comfyui-mcp") &&
    unusedComfyCli?.enabled === false &&
    !unusedComfyCli.command?.trim()
  ) {
    imageProviders.delete(unusedComfyCli.id);
  }

  const domainTools = new Map<string, ToolchainPlugin>();
  for (const mcp of mcps) {
    if (foldedMcps.has(mcp.id)) continue;
    if (mcp.id === "comfy-mcp") {
      if (!imageProviders.has(mcp.id)) {
        imageProviders.set(
          mcp.id,
          DiffusionProviderPluginSchema.parse({
            ...mcp,
            kind: "mcp_tool",
            mcpToolName: "generate_image",
          }),
        );
      }
    } else {
      domainTools.set(
        mcp.id,
        ToolchainPluginSchema.parse({
          ...mcp,
          category: legacyMcpCategory(mcp.id),
        }),
      );
    }
  }
  for (const tool of tools) {
    const mcp = domainTools.get(tool.id);
    domainTools.set(
      tool.id,
      mcp ? { ...tool, ...mcp, enabled: tool.enabled && mcp.enabled } : tool,
    );
  }
  const explicitToolIds = new Set(
    DOMAIN_TOOL_POOLS.flatMap((pool) => config[pool].map((tool) => tool.id)),
  );
  for (const tool of domainTools.values()) {
    if (!explicitToolIds.has(tool.id)) config[domainPoolForTool(tool)].push(tool);
  }
  for (const tool of config.gameTools) {
    if (tool.id === "godot") tool.engineId ??= "godot4";
    if (tool.id === "godot-export-templates") {
      if (tool.category === "game_engine") tool.category = "game_engine_addon";
      tool.parentToolId ??= "godot";
    }
  }
  if (config.modelingTools.some((tool) => tool.id === "sculta-mcp")) {
    config.engines = config.engines.filter((engine) => engine.id !== "sculta-3d-companion");
  }
  if (options.defaultKokoroTool) {
    const kokoro = options.defaultKokoroTool();
    if (
      !config.audioTools.some((tool) => tool.id === kokoro.id) &&
      config.audioTools.some((tool) => tool.id === "edge-tts" || tool.id === "openai-tts")
    ) {
      config.audioTools.push(structuredClone(kokoro));
    }
  }
  for (const skill of config.skills) {
    skill.path = upgradeLegacySkillPath(skill.path);
  }
  const legacyWorkers = (raw as { workers?: unknown }).workers;
  const roleWorkers = config.roles?.workers;
  if (roleWorkers) {
    if (!legacyWorkers || !Object.hasOwn(legacyWorkers, "enabled")) {
      config.workers.enabled = roleWorkers.enabled;
    }
    if (!legacyWorkers || !Object.hasOwn(legacyWorkers, "notes")) {
      config.workers.notes = roleWorkers.notes;
    }
  }
  return synchronizeTopLevelRolesAndLegacyWorkers({
    ...config,
    schemaVersion: prefersTopLevelRoles(config.schemaVersion) ? config.schemaVersion : 3,
    imageProviders: [...imageProviders.values()],
  });
}

export function validatePluginRegistryConfig(
  raw: unknown,
  options: ValidateRegistryKernelOptions = {},
): PluginRegistryConfig {
  if (isV5RegistryDocument(raw)) {
    assertNoPlaintextSecrets(raw, "unifiedResources");
    const unified = UnifiedResourceRegistryFileSchema.parse(raw);
    const projected = unifiedResourcesToPluginRegistryConfig(unified);
    return validatePluginRegistryConfig(projected, options);
  }
  const normalized =
    typeof raw === "object" &&
    raw !== null &&
    !Array.isArray(raw) &&
    !Object.hasOwn(raw, "assetPacks") &&
    options.defaultAssetPacks
      ? { ...(raw as Record<string, unknown>), assetPacks: options.defaultAssetPacks() }
      : raw;
  const config = migratePluginRegistryV2ToV3(normalized, options);
  const seenToolIds = new Set<string>();
  for (const pool of DOMAIN_TOOL_POOLS) {
    for (const { id } of config[pool]) {
      if (seenToolIds.has(id)) {
        throw new PluginRegistryError(`Duplicate resource ID '${id}' in ${pool}.`);
      }
      seenToolIds.add(id);
    }
  }
  // Allow a dual-category resource (image_provider + video_provider) to project under the same ID
  // into both imageProviders and videoProviders, while still rejecting duplicates within a pool or
  // collisions with domain tool pools.
  for (const pool of ["imageProviders", "videoProviders"] as const) {
    const seenPoolIds = new Set<string>();
    for (const { id } of config[pool]) {
      if (seenPoolIds.has(id) || seenToolIds.has(id)) {
        throw new PluginRegistryError(`Duplicate resource ID '${id}' in ${pool}.`);
      }
      seenPoolIds.add(id);
    }
  }
  for (const skill of config.skills) {
    const normalizedPath = skill.path.replaceAll("\\", "/").trim();
    if (
      path.isAbsolute(skill.path) ||
      /^[A-Za-z]:/.test(normalizedPath) ||
      normalizedPath.startsWith("/") ||
      normalizedPath.split("/").includes("..")
    ) {
      throw new PluginRegistryError(
        `External or absolute skill path is not allowed for '${skill.id}': '${skill.path}'. Platform skills must reside inside the repository's built-in skill directory.`,
      );
    }
  }
  const allExecutors = config.executors ?? config.workers.executors;
  const validateBinding = (label: string, binding: RegistryRoleBinding | undefined) => {
    if (!binding) return;
    if (!Object.hasOwn(allExecutors, binding.primary)) {
      throw new PluginRegistryError(
        `${label}.primary references unknown executor '${binding.primary}'`,
      );
    }
    if (binding.fallback && !Object.hasOwn(allExecutors, binding.fallback)) {
      throw new PluginRegistryError(
        `${label}.fallback references unknown executor '${binding.fallback}'`,
      );
    }
    if (binding.candidates?.length) {
      const seenCandidates = new Set<string>();
      for (const candidate of binding.candidates) {
        const key = candidate.candidateId?.trim() || candidate.executorId;
        if (seenCandidates.has(key)) {
          throw new PluginRegistryError(`Duplicate candidate '${key}' in ${label}.candidates`);
        }
        seenCandidates.add(key);
        if (!Object.hasOwn(allExecutors, candidate.executorId)) {
          throw new PluginRegistryError(
            `${label}.candidates references unknown executor '${candidate.executorId}'`,
          );
        }
      }
    }
  };
  if (config.workers.slots) {
    for (const [role, binding] of Object.entries(config.workers.slots)) {
      validateBinding(`workers.slots.${role}`, binding);
    }
  }
  if (config.roles?.director) {
    validateBinding("roles.director", config.roles.director);
  }
  if (config.roles?.visualReviewer) {
    validateBinding("roles.visualReviewer", config.roles.visualReviewer);
  }
  if (config.roles?.workers?.slots) {
    for (const [role, binding] of Object.entries(config.roles.workers.slots)) {
      validateBinding(`roles.workers.slots.${role}`, binding);
    }
  }
  return config;
}

export function resolveToolCommandPath(
  repoRoot: string,
  tool: Pick<ToolchainPlugin, "command">,
): string | undefined {
  const command = tool.command?.trim();
  if (!command) return undefined;
  const candidate =
    !path.isAbsolute(command) && /[\\/]/.test(command) ? path.resolve(repoRoot, command) : command;
  return fs.statSync(candidate, { throwIfNoEntry: false })?.isFile() ? candidate : command;
}

export function disabledParentToolDetail(
  tool: Pick<ToolchainPlugin, "id" | "parentToolId">,
  allTools: readonly Pick<ToolchainPlugin, "id" | "enabled">[],
): string | undefined {
  const parentId = tool.parentToolId?.trim();
  if (!parentId) return undefined;
  const parent = allTools.find((entry) => entry.id === parentId);
  if (!parent) return `Disabled because parent tool '${parentId}' is not registered.`;
  if (!parent.enabled) {
    return `Disabled because parent tool '${parentId}' is disabled (enabled=false).`;
  }
  return undefined;
}

export function hydratePlatformConfigContext(
  repoRoot: string,
  config: PluginRegistryConfig,
  context: PlatformConfigContext = defaultPlatformConfigContext,
): void {
  const tools = allDomainTools(config);
  context.setConfiguredTools(
    tools.map((tool) => ({
      ...tool,
      enabled: tool.enabled && !disabledParentToolDetail(tool, tools),
      command: resolveToolCommandPath(repoRoot, tool),
    })),
  );
  context.setActiveAssetPacks(
    repoRoot,
    config.assetPacks.map((pack) => ({ ...pack, categories: [...pack.categories] })),
  );
  context.setDisabledSkills(
    config.skills.filter((skill) => skill.enabled === false).map((skill) => skill.id),
  );
}

type RegistryEntry = Record<string, unknown> & { id: string };

function mergeArrayById(
  base: readonly { id: string }[],
  override: unknown,
): Record<string, unknown>[] {
  if (!Array.isArray(override)) return base.map((item) => ({ ...item }));
  const result = base.map((item) => ({ ...item }) as Record<string, unknown>);
  for (const rawEntry of override) {
    if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) continue;
    const entry = rawEntry as Record<string, unknown>;
    const id = typeof entry.id === "string" ? entry.id : undefined;
    if (!id) continue;
    const existingIndex = result.findIndex((item) => item.id === id);
    if (entry.$remove === true) {
      if (existingIndex >= 0) result.splice(existingIndex, 1);
      continue;
    }
    const { $remove: _ignored, ...cleanEntry } = entry;
    if (existingIndex >= 0) {
      result[existingIndex] = { ...result[existingIndex], ...cleanEntry };
    } else {
      result.push(cleanEntry);
    }
  }
  return result;
}

function overrideEntries(override: unknown): RegistryEntry[] {
  if (!Array.isArray(override)) return [];
  return override.filter(
    (entry): entry is RegistryEntry =>
      entry !== null &&
      typeof entry === "object" &&
      typeof entry.id === "string" &&
      Boolean(entry.id),
  );
}

export function normalizeLegacyOverrides(
  base: PluginRegistryConfig,
  override: Record<string, unknown>,
): void {
  const mcpOverrides = new Map(overrideEntries(override.mcps).map((entry) => [entry.id, entry]));
  const referencedMcps = new Set<string>();
  const images = new Map<string, RegistryEntry>();
  for (const provider of [
    ...overrideEntries(override.diffusionProviders),
    ...overrideEntries(override.imageProviders),
  ]) {
    images.set(provider.id, { ...images.get(provider.id), ...provider });
  }
  for (const [id, provider] of images) {
    const { mcpServerId, ...embedded } = provider;
    if (typeof mcpServerId !== "string") continue;
    const linked = mcpOverrides.get(mcpServerId);
    if (!linked) {
      images.set(id, embedded);
      continue;
    }
    const { id: _linkedId, name: _linkedName, $remove, enabled, ...transport } = linked;
    const previous = base.imageProviders.find((entry) => entry.id === id);
    images.set(id, {
      ...embedded,
      ...transport,
      enabled:
        (provider.enabled ?? previous?.enabled ?? true) === true &&
        $remove !== true &&
        (enabled ?? previous?.enabled ?? false) === true,
      transport: transport.transport ?? previous?.transport ?? "stdio",
    });
    referencedMcps.add(mcpServerId);
  }

  const toolsById = new Map(allDomainTools(base).map((tool) => [tool.id, tool]));
  const tools: Record<DomainToolPoolKey, RegistryEntry[]> = {
    modelingTools: [],
    browserCapture: [],
    audioTools: [],
    mediaTools: [],
    gameTools: [],
  };
  const poolById = new Map(
    DOMAIN_TOOL_POOLS.flatMap((pool) => base[pool].map((tool) => [tool.id, pool] as const)),
  );
  for (const tool of overrideEntries(override.tools)) {
    const existing = toolsById.get(tool.id);
    const category = tool.category as ToolchainPlugin["category"] | undefined;
    const pool =
      poolById.get(tool.id) ??
      domainPoolForTool({ id: tool.id, category: category ?? "custom_cli" });
    tools[pool].push(category || !existing ? tool : { category: existing.category, ...tool });
  }
  for (const mcp of mcpOverrides.values()) {
    if (referencedMcps.has(mcp.id)) continue;
    if (mcp.id === "comfy-mcp") {
      const id = base.imageProviders.some((entry) => entry.id === "comfyui-mcp")
        ? "comfyui-mcp"
        : mcp.id;
      const previous = base.imageProviders.find((entry) => entry.id === id);
      const provider = images.get(id);
      const { name, $remove, ...transport } = mcp;
      images.set(id, {
        kind: "mcp_tool",
        mcpToolName: "generate_image",
        transport: previous?.transport ?? "stdio",
        ...(previous || name === undefined ? {} : { name }),
        ...provider,
        ...transport,
        id,
        enabled:
          $remove === true
            ? false
            : provider?.enabled === false
              ? false
              : (mcp.enabled ?? provider?.enabled ?? previous?.enabled ?? false),
        ...(id === mcp.id && $remove === true ? { $remove } : {}),
      });
      continue;
    }
    const existing = toolsById.get(mcp.id);
    const category = existing?.category ?? legacyMcpCategory(mcp.id);
    const pool = poolById.get(mcp.id) ?? domainPoolForTool({ id: mcp.id, category });
    tools[pool].push({
      category,
      transport: existing?.transport ?? "stdio",
      enabled: existing?.enabled ?? false,
      ...mcp,
    });
  }
  for (const pool of DOMAIN_TOOL_POOLS) {
    if (tools[pool].length > 0)
      override[pool] = [...tools[pool], ...overrideEntries(override[pool])];
  }
  if (images.size > 0) override.imageProviders = [...images.values()];
  if (Array.isArray(override.skills)) {
    override.skills = override.skills.map((entry) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
      const rec = entry as Record<string, unknown>;
      if (typeof rec.path !== "string") return rec;
      const upgraded = upgradeLegacySkillPath(rec.path);
      return upgraded === rec.path ? rec : { ...rec, path: upgraded };
    });
  }
}

function candidateMergeKey(entry: Record<string, unknown>): string | undefined {
  if (typeof entry.candidateId === "string" && entry.candidateId.trim()) {
    return entry.candidateId.trim();
  }
  if (typeof entry.executorId === "string" && entry.executorId.trim()) {
    return entry.executorId.trim();
  }
  return undefined;
}

export function mergeSlotCandidates(base: unknown, override: unknown): unknown {
  if (override === undefined) return base;
  if (!Array.isArray(override)) return override;
  const map = new Map<string, Record<string, unknown>>();
  if (Array.isArray(base)) {
    for (const item of base) {
      if (!item || typeof item !== "object") continue;
      const entry = item as Record<string, unknown>;
      const key = candidateMergeKey(entry);
      if (key) map.set(key, { ...entry });
    }
  }
  for (const item of override) {
    if (!item || typeof item !== "object") continue;
    const entry = item as Record<string, unknown>;
    let key = candidateMergeKey(entry);
    if (!key) continue;
    // Allow patching an existing candidate with candidateId by its executorId when unambiguous
    if (
      !map.has(key) &&
      typeof entry.candidateId !== "string" &&
      typeof entry.executorId === "string"
    ) {
      const matchingKeys = [...map.entries()]
        .filter(([, existing]) => existing.executorId === entry.executorId)
        .map(([k]) => k);
      if (matchingKeys.length === 1) key = matchingKeys[0]!;
    }
    if (entry.$remove === true) {
      map.delete(key);
      continue;
    }
    const { $remove: _ignore, ...clean } = entry;
    map.set(key, { ...(map.get(key) ?? {}), ...clean });
  }
  return [...map.values()];
}

function mergeSingleRoleBinding(
  baseSlot: Record<string, unknown> | undefined,
  patchSlot: unknown,
  replace = false,
): unknown {
  if (patchSlot === undefined) return baseSlot;
  if (
    replace ||
    !baseSlot ||
    !patchSlot ||
    typeof patchSlot !== "object" ||
    Array.isArray(patchSlot)
  ) {
    return patchSlot;
  }
  const patchObj = patchSlot as Record<string, unknown>;
  const candidatesExplicitlyChanged =
    patchObj.candidates !== undefined &&
    (patchObj.adapters === undefined ||
      JSON.stringify(patchObj.adapters) === JSON.stringify(baseSlot.adapters));
  const adaptersExplicitlyChanged =
    patchObj.adapters !== undefined &&
    (patchObj.candidates === undefined ||
      JSON.stringify(patchObj.candidates) === JSON.stringify(baseSlot.candidates));
  const mergedCandidates =
    baseSlot.candidates !== undefined || patchObj.candidates !== undefined
      ? mergeSlotCandidates(baseSlot.candidates, patchObj.candidates)
      : undefined;
  const mergedAdapters =
    baseSlot.adapters !== undefined || patchObj.adapters !== undefined
      ? mergeSlotCandidates(baseSlot.adapters ?? baseSlot.candidates, patchObj.adapters)
      : undefined;
  const canonicalList = candidatesExplicitlyChanged
    ? mergedCandidates
    : adaptersExplicitlyChanged
      ? mergedAdapters
      : (mergedCandidates ?? mergedAdapters);
  return {
    ...baseSlot,
    ...patchObj,
    ...(canonicalList !== undefined ? { candidates: canonicalList } : {}),
    ...(baseSlot.adapters !== undefined || patchObj.adapters !== undefined
      ? { adapters: canonicalList }
      : {}),
  };
}

function mergeExecutorsRecord(
  base: Record<string, RegistryExecutorDefinition>,
  override: unknown,
  replace = false,
): Record<string, unknown> {
  if (!override || typeof override !== "object" || Array.isArray(override)) return base;
  const patchMap = override as Record<string, unknown>;
  if (replace) return patchMap;
  const out: Record<string, unknown> = { ...base };
  for (const [id, def] of Object.entries(patchMap)) {
    if (def && typeof def === "object" && !Array.isArray(def)) {
      if ((def as Record<string, unknown>).$remove === true) {
        delete out[id];
        continue;
      }
      out[id] = { ...(base[id] ?? {}), ...(def as Record<string, unknown>) };
    } else {
      out[id] = def;
    }
  }
  return out;
}

function mergeRolesSection(
  base: RolesPluginSection | undefined,
  raw: unknown,
  replace = false,
): unknown {
  if (raw === undefined) return base;
  if (replace || !raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const override = raw as Record<string, unknown>;
  const baseObj = base ?? {};
  const baseWorkers = baseObj.workers;
  const patchWorkers =
    override.workers && typeof override.workers === "object" && !Array.isArray(override.workers)
      ? (override.workers as Record<string, unknown>)
      : undefined;
  const mergedWorkerSlots =
    patchWorkers?.slots === undefined
      ? baseWorkers?.slots
      : Object.fromEntries(
          Object.entries({
            ...(baseWorkers?.slots ?? {}),
            ...(patchWorkers.slots as Record<string, unknown>),
          }).map(([role, def]) => [
            role,
            mergeSingleRoleBinding(
              (baseWorkers?.slots as Record<string, Record<string, unknown>> | undefined)?.[role],
              def,
              false,
            ),
          ]),
        );
  const patchBrain =
    override.brain && typeof override.brain === "object" && !Array.isArray(override.brain)
      ? (override.brain as Record<string, unknown>)
      : undefined;
  return {
    ...baseObj,
    ...(patchBrain
      ? {
          brain: {
            ...(baseObj.brain ?? { enabled: true, entries: [] }),
            ...patchBrain,
            ...(patchBrain.entries !== undefined
              ? { entries: mergeArrayById(baseObj.brain?.entries ?? [], patchBrain.entries) }
              : {}),
          },
        }
      : {}),
    ...(override.director !== undefined
      ? {
          director: mergeSingleRoleBinding(
            baseObj.director as Record<string, unknown> | undefined,
            override.director,
            false,
          ),
        }
      : {}),
    ...(override.visualReviewer !== undefined
      ? {
          visualReviewer: mergeSingleRoleBinding(
            baseObj.visualReviewer as Record<string, unknown> | undefined,
            override.visualReviewer,
            false,
          ),
        }
      : {}),
    ...(patchWorkers
      ? {
          workers: {
            ...(baseWorkers ?? { enabled: false }),
            ...patchWorkers,
            ...(baseWorkers?.adapters !== undefined || patchWorkers.adapters !== undefined
              ? {
                  adapters: mergeSlotCandidates(baseWorkers?.adapters, patchWorkers.adapters),
                }
              : {}),
            ...(mergedWorkerSlots ? { slots: mergedWorkerSlots } : {}),
          },
        }
      : {}),
  };
}

export function mergeWorkersSection(
  base: PluginRegistryConfig["workers"],
  raw: unknown,
  replace = false,
): unknown {
  const override = raw as Record<string, unknown> | undefined;
  if (!override) return base;
  const executors = override.executors as Record<string, unknown> | undefined;
  const slots = override.slots as Record<string, unknown> | undefined;
  const mergedSlots =
    slots === undefined
      ? base.slots
      : replace
        ? slots
        : Object.fromEntries(
            Object.entries({ ...(base.slots ?? {}), ...slots }).map(([role, def]) => {
              const baseSlot = (
                base.slots as Record<string, Record<string, unknown>> | undefined
              )?.[role];
              if (
                !Object.hasOwn(slots, role) ||
                !def ||
                typeof def !== "object" ||
                Array.isArray(def) ||
                !baseSlot
              ) {
                return [role, def];
              }
              return [role, mergeSingleRoleBinding(baseSlot, def, false)];
            }),
          );
  return {
    ...base,
    ...override,
    executors:
      executors === undefined
        ? base.executors
        : replace || override.replaceExecutors === true
          ? executors
          : Object.fromEntries(
              Object.entries({ ...base.executors, ...executors }).map(([id, def]) => [
                id,
                Object.hasOwn(executors, id) && def && typeof def === "object"
                  ? { ...base.executors[id], ...def }
                  : def,
              ]),
            ),
    slots: mergedSlots,
  };
}

export function mergePluginRegistryConfigs(
  base: PluginRegistryConfig,
  overrideRaw: unknown,
  options: ValidateRegistryKernelOptions = {},
): PluginRegistryConfig {
  if (!overrideRaw || typeof overrideRaw !== "object" || Array.isArray(overrideRaw)) {
    throw new PluginRegistryError("Local plugin override must be a JSON object.");
  }
  const override = { ...overrideRaw } as Record<string, unknown>;
  if (override.mergeStrategy === "replace") {
    const replacement =
      prefersTopLevelRoles(base.schemaVersion) &&
      (override.schemaVersion === undefined ||
        override.schemaVersion === 2 ||
        override.schemaVersion === 3)
        ? { ...override, schemaVersion: base.schemaVersion }
        : override;
    const replaced = validatePluginRegistryConfig(replacement, options);
    return {
      ...replaced,
      videoProviders:
        !Object.hasOwn(override, "videoProviders") && base.videoProviders.length > 0
          ? base.videoProviders
          : replaced.videoProviders,
    };
  }
  const canonical = migratePluginRegistryV2ToV3(base, options);

  let v2Base = canonical;
  if (base.mcps?.length || base.diffusionProviders?.length || base.tools?.length) {
    const legacyMcps = overrideEntries(override.mcps).filter((entry) =>
      base.mcps?.some((mcp) => mcp.id === entry.id),
    );
    const legacyProviders = overrideEntries(override.diffusionProviders).filter((entry) =>
      base.diffusionProviders?.some((provider) => provider.id === entry.id),
    );
    const mcps = mergeArrayById(
      base.mcps ?? [],
      legacyMcps.map((entry) =>
        entry.$remove === true &&
        base.diffusionProviders?.some((provider) => provider.mcpServerId === entry.id)
          ? { id: entry.id, enabled: false }
          : entry,
      ),
    );
    const diffusionProviders = mergeArrayById(base.diffusionProviders ?? [], legacyProviders);
    v2Base = migratePluginRegistryV2ToV3({ ...base, mcps, diffusionProviders }, options);
    override.mcps = overrideEntries(override.mcps).filter(
      (entry) => !legacyMcps.some((mcp) => mcp.id === entry.id),
    );
    override.diffusionProviders = overrideEntries(override.diffusionProviders).filter(
      (entry) => !legacyProviders.some((provider) => provider.id === entry.id),
    );
  }
  normalizeLegacyOverrides(v2Base, override);
  const pools = Object.fromEntries(
    RESOURCE_POOLS.map((pool) => [pool, mergeArrayById(v2Base[pool], override[pool])]),
  );
  const mergedWorkersBase = mergeWorkersSection(v2Base.workers, override.workers);
  const mergedExecutors =
    override.executors !== undefined
      ? mergeExecutorsRecord(
          v2Base.executors ?? v2Base.workers.executors,
          override.executors,
          false,
        )
      : (mergedWorkersBase as { executors?: unknown }).executors;
  const mergedRoles =
    override.roles !== undefined
      ? mergeRolesSection(v2Base.roles, override.roles, false)
      : override.brains !== undefined
        ? { ...v2Base.roles, brain: { ...v2Base.roles?.brain, entries: pools.brains } }
        : v2Base.roles;
  let mergedWorkers =
    !prefersTopLevelRoles(v2Base.schemaVersion) && override.roles !== undefined
      ? applyRolesOverlayToWorkers(
          mergedWorkersBase,
          mergedRoles,
          override.workers as PluginRegistryPatch["workers"],
        )
      : mergedWorkersBase;
  if (override.executors !== undefined && mergedExecutors !== undefined) {
    mergedWorkers = {
      ...(mergedWorkers as Record<string, unknown>),
      executors: mergedExecutors,
    };
  }
  return validatePluginRegistryConfig(
    {
      ...v2Base,
      ...pools,
      ...(mergedExecutors !== undefined ? { executors: mergedExecutors } : {}),
      ...(mergedRoles !== undefined ? { roles: mergedRoles } : { roles: undefined }),
      workers: mergedWorkers,
    },
    options,
  );
}

export function detectEnableChanges(
  current: PluginRegistryConfig,
  next: PluginRegistryConfig,
): PendingEnableApproval[] {
  const changes: PendingEnableApproval[] = [];
  const compare = (
    category: string,
    id: string,
    previousEnabled: boolean | null,
    requestedEnabled: boolean | null,
  ) => {
    if (
      previousEnabled === requestedEnabled ||
      (previousEnabled === null && requestedEnabled === false)
    )
      return;
    changes.push({
      category,
      id,
      previousEnabled,
      requestedEnabled,
      action:
        requestedEnabled === null
          ? "removed"
          : previousEnabled === null
            ? "added_enabled"
            : "toggled",
    });
  };
  const comparePool = (
    category: string,
    previous: ReadonlyArray<{ id: string; enabled: boolean }>,
    requested: ReadonlyArray<{ id: string; enabled: boolean }>,
  ) => {
    const before = new Map(previous.map(({ id, enabled }) => [id, enabled]));
    const after = new Map(requested.map(({ id, enabled }) => [id, enabled]));
    for (const id of new Set([...before.keys(), ...after.keys()])) {
      compare(category, id, before.get(id) ?? null, after.get(id) ?? null);
    }
  };
  for (const pool of RESOURCE_POOLS) comparePool(pool, current[pool], next[pool]);
  compare("workers", "enabled", current.workers.enabled, next.workers.enabled);
  const executors = (config: PluginRegistryConfig) =>
    Object.entries(config.workers.executors).map(([id, def]) => ({ id, enabled: def.enabled }));
  comparePool("workers.executors", executors(current), executors(next));
  const allRoles = new Set([
    ...Object.keys(current.workers.slots ?? {}),
    ...Object.keys(next.workers.slots ?? {}),
  ]);
  for (const role of allRoles) {
    const prevSlot = (
      current.workers.slots as
        | Record<
            string,
            { enabled?: boolean; candidates?: Array<{ executorId: string; enabled: boolean }> }
          >
        | undefined
    )?.[role];
    const nextSlot = (
      next.workers.slots as
        | Record<
            string,
            { enabled?: boolean; candidates?: Array<{ executorId: string; enabled: boolean }> }
          >
        | undefined
    )?.[role];
    if (prevSlot || nextSlot) {
      compare(
        "workers.slots",
        role,
        prevSlot ? (prevSlot.enabled ?? true) : null,
        nextSlot ? (nextSlot.enabled ?? true) : null,
      );
      const prevCandidates = (prevSlot?.candidates ?? []).map((c) => ({
        id: (c as { candidateId?: string }).candidateId ?? c.executorId,
        enabled: c.enabled,
      }));
      const nextCandidates = (nextSlot?.candidates ?? []).map((c) => ({
        id: (c as { candidateId?: string }).candidateId ?? c.executorId,
        enabled: c.enabled,
      }));
      if (prevCandidates.length > 0 || nextCandidates.length > 0) {
        comparePool(`workers.slots.${role}.candidates`, prevCandidates, nextCandidates);
      }
    }
  }
  const prevWorkerAdapters = (current.roles?.workers?.adapters ?? []).map((c) => ({
    id: c.candidateId ?? c.executorId,
    enabled: c.enabled,
  }));
  const nextWorkerAdapters = (next.roles?.workers?.adapters ?? []).map((c) => ({
    id: c.candidateId ?? c.executorId,
    enabled: c.enabled,
  }));
  if (prevWorkerAdapters.length > 0 || nextWorkerAdapters.length > 0) {
    comparePool("roles.workers.adapters", prevWorkerAdapters, nextWorkerAdapters);
  }
  for (const [roleKey, label] of [
    ["director", "director"],
    ["visualReviewer", "visual_reviewer"],
  ] as const) {
    if (allRoles.has(label)) continue;
    const prevRole = current.roles?.[roleKey];
    const nextRole = next.roles?.[roleKey];
    if (!prevRole && !nextRole) continue;
    compare(
      "roles",
      label,
      prevRole ? (prevRole.enabled ?? true) : null,
      nextRole ? (nextRole.enabled ?? true) : null,
    );
    const prevAdapters = (prevRole?.adapters ?? prevRole?.candidates ?? []).map((c) => ({
      id: c.candidateId ?? c.executorId,
      enabled: c.enabled,
    }));
    const nextAdapters = (nextRole?.adapters ?? nextRole?.candidates ?? []).map((c) => ({
      id: c.candidateId ?? c.executorId,
      enabled: c.enabled,
    }));
    if (prevAdapters.length > 0 || nextAdapters.length > 0) {
      comparePool(`roles.${label}.adapters`, prevAdapters, nextAdapters);
    }
  }
  return changes;
}

export interface LoadedRootRegistry {
  config: PluginRegistryConfig;
  unified?: UnifiedResourceRegistryFile;
  configPath: string;
  localOverridePath: string;
  hasLocalOverride: boolean;
  effectiveWritePath: string;
}

export interface RegistryViewMetadata {
  sourceSchemaVersion: number;
  viewSchemaVersion: number;
  sourceMode:
    | "unified_v5"
    | "domain_v1"
    | "legacy_v2"
    | "legacy_v3"
    | "legacy_v4"
    | "default_built";
}

type RegistryDocument =
  | PluginRegistryConfig
  | UnifiedResourceRegistryFile
  | DomainPluginRegistryFile;

function registrySourceMode(
  schemaVersion: RegistryDocument["schemaVersion"],
): RegistryViewMetadata["sourceMode"] {
  if (schemaVersion === 5) return "unified_v5";
  if (schemaVersion === 1) return "domain_v1";
  return `legacy_v${schemaVersion}`;
}

export function loadRootPluginRegistry(
  repoRoot: string,
  options: ValidateRegistryKernelOptions & {
    configPath?: string;
    createMissing?: boolean;
    defaultConfig?: (repoRoot: string) => PluginRegistryConfig;
    hydrateContext?: boolean;
    context?: PlatformConfigContext;
  } = {},
): LoadedRootRegistry & RegistryViewMetadata {
  loadProjectEnv(repoRoot);
  const filename = resolveRootPluginConfigPath(repoRoot, options.configPath);
  const localOverridePath = resolveLocalOverridePath(filename);
  const hasLocalOverride =
    localOverridePath !== filename &&
    !isIgnoredRepoLocalOverridePath(localOverridePath) &&
    (fs.statSync(localOverridePath, { throwIfNoEntry: false })?.isFile() ?? false);
  const exists = fs.existsSync(filename);
  if (!exists && !options.defaultConfig) {
    throw new PluginRegistryError(`Root plugin registry file not found: '${filename}'.`);
  }
  let config: PluginRegistryConfig;
  let unified: UnifiedResourceRegistryFile | undefined;
  let sourceSchemaVersion: PluginRegistryConfig["schemaVersion"] | 5;
  try {
    const baseRaw: unknown = exists
      ? JSON.parse(fs.readFileSync(filename, "utf8").replace(/^\uFEFF/, ""))
      : options.defaultConfig!(repoRoot);
    config = validatePluginRegistryConfig(baseRaw, options);
    sourceSchemaVersion = isV5RegistryDocument(baseRaw)
      ? 5
      : ((baseRaw as { schemaVersion?: PluginRegistryConfig["schemaVersion"] }).schemaVersion ?? 3);
    const raw =
      !exists &&
      filename === resolveRootPluginConfigPath(repoRoot) &&
      !isV5RegistryDocument(baseRaw)
        ? pluginRegistryToUnifiedResources(config)
        : baseRaw;
    if (isV5RegistryDocument(raw)) {
      unified = UnifiedResourceRegistryFileSchema.parse(raw);
    }
    if (!exists && options.createMissing) {
      atomicWritePlatformFile(
        path.dirname(filename),
        filename,
        `${JSON.stringify(isV5RegistryDocument(raw) ? raw : config, null, 2)}\n`,
      );
    }
    if (hasLocalOverride) {
      const localRaw: unknown = JSON.parse(
        fs.readFileSync(localOverridePath, "utf8").replace(/^\uFEFF/, ""),
      );
      if (isV5RegistryDocument(raw)) {
        assertNoPlaintextSecrets(localRaw, "unifiedResources.local");
        const baseUnified = UnifiedResourceRegistryFileSchema.parse(raw);
        if (isUnifiedResourceRegistryOverride(localRaw)) {
          const mergedUnified = mergeUnifiedResourceRegistries(baseUnified, localRaw);
          unified = mergedUnified;
          config = validatePluginRegistryConfig(mergedUnified, options);
        } else {
          config = mergePluginRegistryConfigs(config, localRaw, options);
        }
      } else {
        const parsedBase = PluginRegistryConfigSchema.parse(raw);
        const rawWorkers = (raw as { workers?: object }).workers;
        config = mergePluginRegistryConfigs(
          {
            ...parsedBase,
            assetPacks: config.assetPacks,
            workers: {
              ...parsedBase.workers,
              ...(!rawWorkers || !Object.hasOwn(rawWorkers, "enabled")
                ? { enabled: config.workers.enabled }
                : {}),
              ...(!rawWorkers || !Object.hasOwn(rawWorkers, "notes")
                ? { notes: config.workers.notes }
                : {}),
            },
          },
          localRaw,
          options,
        );
      }
    }
  } catch (error) {
    if (error instanceof PluginRegistryError) throw error;
    throw new PluginRegistryError(
      `Could not load plugin registry '${filename}': ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  if (options.hydrateContext !== false) {
    hydratePlatformConfigContext(repoRoot, config, options.context);
  }
  return {
    config,
    ...(unified ? { unified } : {}),
    sourceSchemaVersion,
    viewSchemaVersion: config.schemaVersion,
    sourceMode: exists ? registrySourceMode(sourceSchemaVersion) : "default_built",
    configPath: filename,
    localOverridePath,
    hasLocalOverride,
    effectiveWritePath: hasLocalOverride ? localOverridePath : filename,
  };
}

function readV5RegistryForWrite(
  baseFilename: string,
  localFilename?: string,
): UnifiedResourceRegistryFile | undefined {
  if (!fs.existsSync(baseFilename)) return undefined;
  const raw: unknown = JSON.parse(fs.readFileSync(baseFilename, "utf8").replace(/^\uFEFF/, ""));
  if (!isV5RegistryDocument(raw)) return undefined;
  assertNoPlaintextSecrets(raw, "unifiedResources");
  const base = UnifiedResourceRegistryFileSchema.parse(raw);
  if (!localFilename) return base;
  const local: unknown = JSON.parse(fs.readFileSync(localFilename, "utf8").replace(/^\uFEFF/, ""));
  assertNoPlaintextSecrets(local, "unifiedResources.local");
  return isUnifiedResourceRegistryOverride(local)
    ? mergeUnifiedResourceRegistries(base, local)
    : base;
}

export function saveRootPluginRegistry(
  repoRoot: string,
  configPath: string,
  rawConfig: unknown,
  options: ValidateRegistryKernelOptions & {
    target?: PluginSaveTarget;
    hydrateContext?: boolean;
    context?: PlatformConfigContext;
    afterWrite?: () => void;
  } = {},
): LoadedRootRegistry {
  loadProjectEnv(repoRoot);
  const validated = validatePluginRegistryConfig(rawConfig, options);
  const baseFilename = path.resolve(repoRoot, configPath);
  const localOverridePath = resolveLocalOverridePath(baseFilename);
  const localExists =
    localOverridePath !== baseFilename &&
    (fs.statSync(localOverridePath, { throwIfNoEntry: false })?.isFile() ?? false);
  const target = options.target ?? "auto";
  const writeToLocal =
    localOverridePath !== baseFilename &&
    (target === "local" || (target === "auto" && localExists));
  const writePath = writeToLocal ? localOverridePath : baseFilename;
  const native = isV5RegistryDocument(rawConfig)
    ? UnifiedResourceRegistryFileSchema.parse(rawConfig)
    : readV5RegistryForWrite(
        baseFilename,
        writeToLocal && localExists ? localOverridePath : undefined,
      );
  const persisted = native
    ? updateUnifiedResourceRegistryFromProjection(
        native,
        validatePluginRegistryConfig(native, options),
        validated,
      )
    : baseFilename === resolveRootPluginConfigPath(repoRoot)
      ? pluginRegistryToUnifiedResources(validated)
      : prefersTopLevelRoles(validated.schemaVersion)
        ? { ...validated, workers: { ...validated.workers, slots: undefined } }
        : validated;
  const payload = writeToLocal ? { mergeStrategy: "replace", ...persisted } : persisted;
  assertNoPlaintextSecrets(payload);
  atomicWritePlatformFile(
    path.dirname(writePath),
    writePath,
    `${JSON.stringify(payload, null, 2)}\n`,
  );
  options.afterWrite?.();
  if (options.hydrateContext !== false) {
    hydratePlatformConfigContext(repoRoot, validated, options.context);
  }
  const hasLocalOverride =
    localOverridePath !== baseFilename &&
    (fs.statSync(localOverridePath, { throwIfNoEntry: false })?.isFile() ?? false);
  return {
    config: validated,
    configPath: baseFilename,
    localOverridePath,
    hasLocalOverride,
    effectiveWritePath: hasLocalOverride ? localOverridePath : baseFilename,
  };
}

export function patchRootPluginRegistry(
  repoRoot: string,
  configPath: string | undefined,
  patch: PluginRegistryPatch,
  options: ValidateRegistryKernelOptions & {
    defaultConfig?: (repoRoot: string) => PluginRegistryConfig;
    defaultAuditRoot?: string;
    hydrateContext?: boolean;
    context?: PlatformConfigContext;
  } = {},
): LoadedRootRegistry & { changes: PendingEnableApproval[] } {
  const current = loadRootPluginRegistry(repoRoot, {
    ...options,
    configPath,
    createMissing: false,
    hydrateContext: false,
  });
  const isMerge = patch.mergeMode === "merge";
  const override = { ...patch } as Record<string, unknown>;
  normalizeLegacyOverrides(current.config, override);
  const pools = Object.fromEntries(
    RESOURCE_POOLS.map((pool) => {
      let entries: readonly { id: string }[] = current.config[pool];
      if (!isMerge) {
        if (
          patch[pool] !== undefined ||
          (pool === "imageProviders" && patch.diffusionProviders !== undefined)
        ) {
          entries = [];
        } else if (pool === "imageProviders" && patch.mcps !== undefined) {
          entries = current.config.imageProviders.filter(
            (provider) => provider.id !== "comfy-mcp" && provider.id !== "comfyui-mcp",
          );
        } else if (DOMAIN_TOOL_POOLS.some((key) => key === pool)) {
          entries = current.config[pool as DomainToolPoolKey].filter((tool) =>
            tool.transport ? patch.mcps === undefined : patch.tools === undefined,
          );
        }
      }
      return [pool, mergeArrayById(entries, override[pool])];
    }),
  );
  const mergedWorkersBase = mergeWorkersSection(current.config.workers, patch.workers, !isMerge);
  const mergedExecutors =
    patch.executors !== undefined
      ? mergeExecutorsRecord(
          current.config.executors ?? current.config.workers.executors,
          patch.executors,
          !isMerge,
        )
      : patch.workers?.executors !== undefined
        ? (mergedWorkersBase as { executors?: unknown }).executors
        : current.config.executors;
  const preservedWorkerRoleMeta =
    current.config.roles?.workers?.adapters || current.config.roles?.workers?.lastUsed
      ? {
          workers: {
            enabled:
              typeof (mergedWorkersBase as { enabled?: unknown }).enabled === "boolean"
                ? (mergedWorkersBase as { enabled: boolean }).enabled
                : current.config.workers.enabled,
            notes: current.config.roles.workers.notes,
            ...(current.config.roles.workers.adapters
              ? { adapters: current.config.roles.workers.adapters }
              : {}),
            ...(current.config.roles.workers.lastUsed
              ? { lastUsed: current.config.roles.workers.lastUsed }
              : {}),
          },
        }
      : undefined;
  const preferTopLevelRoles = prefersTopLevelRoles(current.config.schemaVersion);
  const replacesLegacyWorkersAndSlots =
    !isMerge &&
    patch.roles === undefined &&
    patch.workers?.executors !== undefined &&
    patch.workers?.slots !== undefined;
  const mergedRoles =
    patch.roles !== undefined
      ? mergeRolesSection(current.config.roles, patch.roles, !isMerge)
      : replacesLegacyWorkersAndSlots ||
          (!preferTopLevelRoles && (patch.workers !== undefined || patch.brains !== undefined))
        ? preservedWorkerRoleMeta
        : patch.brains !== undefined
          ? {
              ...current.config.roles,
              brain: { ...current.config.roles?.brain, entries: pools.brains },
            }
          : current.config.roles;
  let mergedWorkers =
    !preferTopLevelRoles && patch.roles !== undefined
      ? applyRolesOverlayToWorkers(mergedWorkersBase, mergedRoles, patch.workers)
      : mergedWorkersBase;
  if (patch.executors !== undefined && mergedExecutors !== undefined) {
    mergedWorkers = {
      ...(mergedWorkers as Record<string, unknown>),
      executors: mergedExecutors,
    };
  }
  const next = validatePluginRegistryConfig(
    {
      ...current.config,
      ...pools,
      ...(mergedExecutors !== undefined ? { executors: mergedExecutors } : {}),
      ...(mergedRoles !== undefined ? { roles: mergedRoles } : { roles: undefined }),
      workers: mergedWorkers,
    },
    options,
  );
  const changes = detectEnableChanges(current.config, next);
  const target = patch.target ?? "auto";
  if (!changes.length) {
    const saved = saveRootPluginRegistry(repoRoot, current.configPath, next, {
      ...options,
      target,
    });
    return { ...saved, changes };
  }

  const approvalNote = patch.approvalNote?.trim();
  if (patch.userApprovedEnableToggle !== true || !approvalNote) {
    throw new ResourceEnableApprovalError(changes);
  }
  const timestamp = new Date().toISOString();
  const lines = changes
    .map(({ requestedEnabled, ...change }) =>
      JSON.stringify(
        EnableAuditRecordSchema.parse({
          ...change,
          timestamp,
          nextEnabled: requestedEnabled,
          approvalNote,
        }),
      ),
    )
    .join("\n");
  const auditDir = patch.auditRoot ?? options.defaultAuditRoot ?? path.join(repoRoot, ".local");
  const auditPath = path.join(auditDir, "registry-audit.jsonl");
  fs.mkdirSync(path.dirname(auditPath), { recursive: true });
  const audit = fs.openSync(auditPath, "a");
  try {
    const saved = saveRootPluginRegistry(repoRoot, current.configPath, next, {
      ...options,
      target,
      afterWrite: () => fs.appendFileSync(audit, `${lines}\n`),
    });
    return { ...saved, changes };
  } finally {
    fs.closeSync(audit);
  }
}

function assetPackMatchesDomain(pack: AssetPackPlugin, domain: PluginDomainId): boolean {
  const modelingCats = new Set(["models", "materials", "hdri", "blender-rigs"]);
  const imageCats = new Set(["image-templates", "style-anchors", "fonts", "vectors", "workflows"]);
  if (domain === "modeling") {
    return pack.id.includes("modeling") || pack.categories.some((cat) => modelingCats.has(cat));
  }
  if (domain === "game") {
    const normalizedRoot = pack.rootPath.replaceAll("\\", "/").toLowerCase();
    return pack.id.includes("game") || normalizedRoot.includes("/game/");
  }
  if (domain === "image") {
    return (
      pack.id.includes("image") || pack.categories.some((cat) => cat === "*" || imageCats.has(cat))
    );
  }
  // Video uses packs with wildcard or non-modeling categories, excluding modeling packs.
  return (
    !pack.id.includes("modeling") &&
    pack.categories.some((cat) => cat === "*" || !modelingCats.has(cat))
  );
}

const CATEGORY_TAG_TO_POOL_KEY: Record<string, string> = {
  [RESOURCE_CATEGORY_TAGS.image_provider]: "imageProviders",
  [RESOURCE_CATEGORY_TAGS.video_provider]: "videoProviders",
  [RESOURCE_CATEGORY_TAGS.modeling_tool]: "modelingTools",
  [RESOURCE_CATEGORY_TAGS.browser_capture]: "browserCapture",
  [RESOURCE_CATEGORY_TAGS.audio_tool]: "audioTools",
  [RESOURCE_CATEGORY_TAGS.media_tool]: "mediaTools",
  [RESOURCE_CATEGORY_TAGS.game_tool]: "gameTools",
  [RESOURCE_CATEGORY_TAGS.code_engine]: "engines",
};

/** Summarizes the Layer-2 resources visible to a domain. Pass the loader result to retain source metadata. */
export function summarizeRegistryForDomain(
  registry:
    | RegistryDocument
    | (LoadedRootRegistry & Partial<RegistryViewMetadata>)
    | DomainSliceLoadResult,
  domain: PluginDomainId,
  subscribedIds?: Iterable<string>,
) {
  const config = "config" in registry ? registry.config : registry;
  const source =
    "registryView" in registry
      ? registry.registryView
      : "sourceSchemaVersion" in registry
        ? registry
        : undefined;

  const ids = subscribedIds === undefined ? undefined : new Set(subscribedIds);
  const resources: Array<{ id: string; enabled: boolean; pool: string }> = [];
  if (config.schemaVersion === 1) {
    if (config.domain === domain) {
      for (const [pool, items] of Object.entries({
        ...config.pools,
        assetPacks: config.assetPacks,
      })) {
        for (const { id, enabled } of items) {
          if (!ids || ids.has(id)) resources.push({ id, enabled, pool });
        }
      }
    }
  } else {
    const unified =
      ("unified" in registry && registry.unified) ||
      (config.schemaVersion === 5 ? config : pluginRegistryToUnifiedResources(config));
    const subscription = defaultDomainSubscriptionRegistry.get(domain);
    const resolved = subscription
      ? defaultResourcePluginRegistry.resolveDomainResources(unified.resources, subscription)
      : undefined;
    const resolvedById = resolved
      ? new Map(resolved.map((item) => [item.entry.id, item]))
      : undefined;
    const selected = ids ?? (resolvedById ? new Set(resolvedById.keys()) : undefined);
    for (const entry of unified.resources) {
      const tags = defaultResourcePluginRegistry.resolveEffectiveTags(entry);
      const pool = tags.includes(RESOURCE_CATEGORY_TAGS.asset_pack)
        ? "assetPacks"
        : (tags.map((tag) => CATEGORY_TAG_TO_POOL_KEY[tag]).find(Boolean) ?? "resources");
      const visible = selected
        ? selected.has(entry.id)
        : pool === "assetPacks"
          ? tags.includes(`domain:${domain}`) || tags.includes("domain:shared")
          : DOMAIN_POOL_SLICES[domain].includes(pool);
      if (visible) {
        resources.push({
          id: entry.id,
          enabled: resolvedById?.get(entry.id)?.effectivelyEnabled ?? entry.enabled,
          pool,
        });
      }
    }
  }

  return {
    domain,
    sourceSchemaVersion: source?.sourceSchemaVersion ?? config.schemaVersion,
    viewSchemaVersion: config.schemaVersion,
    sourceMode: source?.sourceMode ?? registrySourceMode(config.schemaVersion),
    resources,
    resourceCount: resources.length,
    enabledResourceCount: resources.filter(({ enabled }) => enabled).length,
  };
}

function ownedPoolKeysForDomain(domain: PluginDomainId): string[] {
  const subscription = defaultDomainSubscriptionRegistry.get(domain);
  if (!subscription) {
    return [...DOMAIN_POOL_SLICES[domain]];
  }
  const poolKeys: string[] = [];
  for (const selector of subscription.selectors) {
    for (const tag of selector.allTags ?? []) {
      const mapped = CATEGORY_TAG_TO_POOL_KEY[tag];
      if (mapped && !poolKeys.includes(mapped)) {
        poolKeys.push(mapped);
      }
    }
  }
  // Preserve domain slice pool ownership (e.g. image browserCapture/mediaTools via capability selectors)
  for (const fallback of DOMAIN_POOL_SLICES[domain]) {
    if (!poolKeys.includes(fallback)) poolKeys.push(fallback);
  }
  return poolKeys;
}

/** Projects a domain-scoped view from the single-source root registry via DomainResourceSubscription (Plan A). */
export function projectDomainSliceFromRoot(
  rootConfig: PluginRegistryConfig,
  domain: PluginDomainId,
  unified?: UnifiedResourceRegistryFile,
): DomainPluginRegistryFile {
  const subscription = defaultDomainSubscriptionRegistry.get(domain);
  const poolKeys = ownedPoolKeysForDomain(domain);
  const pools: Record<string, DomainPluginPoolItem[]> = {};

  if (subscription) {
    const sourceResources =
      unified?.resources ?? pluginRegistryToUnifiedResources(rootConfig).resources;
    const resolved = defaultResourcePluginRegistry.resolveDomainResources(
      sourceResources,
      subscription,
    );
    const resolvedById = new Map(resolved.map((item) => [item.entry.id, item]));
    const projected = projectLegacyResourcePools(resolved.map((item) => item.entry));
    const projectedRecord = projected as unknown as Record<string, unknown[]>;
    for (const key of poolKeys) {
      const items = projectedRecord[key];
      pools[key] = Array.isArray(items)
        ? items.map((item) => {
            const copy = { ...(item as Record<string, unknown>) } as DomainPluginPoolItem;
            const entryEnabled = resolvedById.get(copy.id)?.effectivelyEnabled ?? true;
            return { ...copy, enabled: Boolean(copy.enabled) && entryEnabled };
          })
        : [];
    }
    return DomainPluginRegistryFileSchema.parse({
      schemaVersion: 1,
      domain,
      pools,
      assetPacks: projected.assetPacks.map((pack) => {
        const entryEnabled = resolvedById.get(pack.id)?.effectivelyEnabled ?? true;
        return { ...pack, enabled: Boolean(pack.enabled) && entryEnabled };
      }),
    });
  }

  for (const key of poolKeys) {
    const items = (rootConfig as Record<string, unknown>)[key];
    pools[key] = Array.isArray(items)
      ? items.map((item) => ({ ...(item as Record<string, unknown>) }) as DomainPluginPoolItem)
      : [];
  }
  return DomainPluginRegistryFileSchema.parse({
    schemaVersion: 1,
    domain,
    pools,
    assetPacks: rootConfig.assetPacks
      .filter((pack) => assetPackMatchesDomain(pack, domain))
      .map((pack) => ({ ...pack })),
  });
}

export function hydrateDomainFallbackContext(
  repoRoot: string,
  slice: DomainPluginRegistryFile,
  context: PlatformConfigContext = defaultPlatformConfigContext,
): void {
  const slots: RuntimeToolSlot[] = [];
  for (const poolName of DOMAIN_TOOL_POOLS) {
    const items = slice.pools[poolName];
    if (!Array.isArray(items)) continue;
    for (const item of items) {
      const parentId =
        typeof (item as Record<string, unknown>).parentToolId === "string"
          ? ((item as Record<string, unknown>).parentToolId as string)
          : undefined;
      const parentDisabled =
        parentId !== undefined && items.find((p) => p.id === parentId)?.enabled !== true;
      slots.push({
        id: item.id,
        enabled: item.enabled === true && !parentDisabled,
        category:
          typeof (item as Record<string, unknown>).category === "string"
            ? ((item as Record<string, unknown>).category as string)
            : undefined,
        command: resolveToolCommandPath(repoRoot, { command: item.command }),
        args: item.args,
      });
    }
  }
  if (slots.length > 0) {
    context.setConfiguredTools(slots);
  }
  if (Array.isArray(slice.assetPacks) && slice.assetPacks.length > 0) {
    context.setActiveAssetPacks(
      repoRoot,
      slice.assetPacks.map((pack) => ({
        id: pack.id,
        name: pack.name ?? pack.id,
        enabled: pack.enabled === true,
        source:
          pack.source === "builtin_library" || pack.source === "external_pack"
            ? pack.source
            : "builtin_presets",
        rootPath: pack.rootPath,
        categories: [...pack.categories],
        priority: pack.priority ?? 100,
        licenseNote: pack.licenseNote,
        notes: pack.notes ?? "",
      })),
    );
  }
}

export interface DomainSliceLoadResult {
  config: DomainPluginRegistryFile;
  sourceMode: "root_single_source" | "standalone_domain_fallback";
  configPath: string;
  localOverridePath: string;
  hasLocalOverride: boolean;
  rootConfig?: PluginRegistryConfig;
  subscribedResources?: ResolvedResourceEntry[];
  registryView?: RegistryViewMetadata;
}

/**
 * Plan A single-source domain loader:
 * Reads `resources/registry/agentforge.resources.json` and its sibling `.local.json` override,
 * hydrates `PlatformConfigContext`, and projects only the caller's authorized domain pools.
 * Falls back to standalone `<domain>.plugins.json` only when no root registry file exists.
 */
export function loadDomainSliceRegistry(options: {
  repoRoot: string;
  domain: PluginDomainId;
  rootConfigPath?: string;
  fallbackDomainConfigPath?: string;
  hydrateContext?: boolean;
  context?: PlatformConfigContext;
}): DomainSliceLoadResult & { registryView: RegistryViewMetadata } {
  const rootPath = resolveRootPluginConfigPath(options.repoRoot, options.rootConfigPath);
  if (fs.existsSync(rootPath)) {
    const loaded = loadRootPluginRegistry(options.repoRoot, {
      configPath: rootPath,
      hydrateContext: options.hydrateContext,
      context: options.context,
    });
    const subscription = defaultDomainSubscriptionRegistry.get(options.domain);
    const sourceResources =
      loaded.unified?.resources ?? pluginRegistryToUnifiedResources(loaded.config).resources;
    const subscribedResources = subscription
      ? defaultResourcePluginRegistry.resolveDomainResources(sourceResources, subscription)
      : undefined;
    const config = projectDomainSliceFromRoot(loaded.config, options.domain, loaded.unified);
    return {
      config,
      sourceMode: "root_single_source",
      registryView: {
        sourceSchemaVersion: loaded.sourceSchemaVersion,
        viewSchemaVersion: config.schemaVersion,
        sourceMode: loaded.sourceMode,
      },
      configPath: loaded.configPath,
      localOverridePath: loaded.localOverridePath,
      hasLocalOverride: loaded.hasLocalOverride,
      rootConfig: loaded.config,
      ...(subscribedResources ? { subscribedResources } : {}),
    };
  }
  if (!options.fallbackDomainConfigPath || !fs.existsSync(options.fallbackDomainConfigPath)) {
    throw new PluginRegistryError(
      `Neither root registry '${rootPath}' nor fallback domain config '${options.fallbackDomainConfigPath ?? "(none)"}' exists.`,
    );
  }
  const standalone = loadDomainPluginConfig(options.fallbackDomainConfigPath);
  if (options.hydrateContext !== false) {
    hydrateDomainFallbackContext(options.repoRoot, standalone.config, options.context);
  }
  return {
    ...standalone,
    sourceMode: "standalone_domain_fallback",
    registryView: {
      sourceSchemaVersion: standalone.config.schemaVersion,
      viewSchemaVersion: standalone.config.schemaVersion,
      sourceMode: "domain_v1",
    },
  };
}

/**
 * Loads an explicit per-domain config file, accepting either a standalone v1 domain slice
 * (`{ schemaVersion: 1, domain, pools: {...} }`) or a full root registry (`schemaVersion: 3/4/5`).
 */
export function loadExplicitDomainConfig(options: {
  repoRoot: string;
  domain: PluginDomainId;
  configPath: string;
  fallbackDomainConfigPath?: string;
  hydrateContext?: boolean;
  context?: PlatformConfigContext;
}): DomainSliceLoadResult {
  const raw = JSON.parse(
    fs.readFileSync(options.configPath, "utf8").replace(/^\uFEFF/, ""),
  ) as Record<string, unknown>;
  const isDomainSliceV1 =
    (raw.schemaVersion === 1 &&
      typeof raw.pools === "object" &&
      raw.pools !== null &&
      !Array.isArray(raw.pools)) ||
    (typeof raw.domain === "string" && raw.schemaVersion !== 5 && !Array.isArray(raw.resources));
  if (isDomainSliceV1) {
    const loaded = loadDomainPluginConfig(options.configPath);
    if (options.hydrateContext !== false) {
      hydrateDomainFallbackContext(options.repoRoot, loaded.config, options.context);
    }
    return {
      ...loaded,
      sourceMode: "standalone_domain_fallback",
      registryView: {
        sourceSchemaVersion: loaded.config.schemaVersion,
        viewSchemaVersion: loaded.config.schemaVersion,
        sourceMode: "domain_v1",
      },
    };
  }
  return loadDomainSliceRegistry({
    repoRoot: options.repoRoot,
    domain: options.domain,
    rootConfigPath: options.configPath,
    fallbackDomainConfigPath: options.fallbackDomainConfigPath,
    hydrateContext: options.hydrateContext,
    context: options.context,
  });
}

function normalizePoolItemForRoot(
  poolKey: string,
  item: DomainPluginPoolItem,
  existing: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const merged = { ...(existing ?? {}), ...item, id: item.id } as Record<string, unknown>;
  if (poolKey === "imageProviders") {
    return DiffusionProviderPluginSchema.parse({
      kind: existing?.kind ?? (item.transport ? "mcp_tool" : "cli_agent"),
      name: item.name ?? existing?.name ?? item.id,
      ...merged,
    });
  }
  if (poolKey === "videoProviders") {
    return VideoProviderPluginSchema.parse({
      kind: existing?.kind ?? (item.transport ? "mcp_tool" : "cli_agent"),
      name: item.name ?? existing?.name ?? item.id,
      ...merged,
    });
  }
  if (DOMAIN_TOOL_POOLS.includes(poolKey as DomainToolPoolKey)) {
    const defaultCategory: ToolchainPlugin["category"] =
      poolKey === "modelingTools"
        ? "modeling_3d"
        : poolKey === "gameTools"
          ? item.id.includes("template")
            ? "game_engine_addon"
            : "game_engine"
          : poolKey === "browserCapture"
            ? item.transport
              ? "browser_capture"
              : "browser_runtime"
            : poolKey === "audioTools"
              ? "tts"
              : "media_processor";
    return ToolchainPluginSchema.parse({
      category: existing?.category ?? defaultCategory,
      name: item.name ?? existing?.name ?? item.id,
      ...merged,
    });
  }
  return merged;
}

/**
 * Plan A single-source domain saver:
 * Persists domain slice edits into `resources/registry/agentforge.resources.local.json` or the base file
 * with full bidirectional Option B lock, plaintext secret scanning, unified audit log, and
 * immediate `PlatformConfigContext` hydration.
 */
export function saveDomainSliceRegistry(options: {
  repoRoot: string;
  domain: PluginDomainId;
  nextConfig: DomainPluginRegistryFile;
  rootConfigPath?: string;
  fallbackDomainConfigPath?: string;
  target?: "local" | "base";
  approveEnable?: boolean;
  userApprovedEnableToggle?: boolean;
  approvalNote?: string;
  reason?: string;
  actor?: string;
  auditDir?: string;
  context?: PlatformConfigContext;
}): {
  savedPath: string;
  sourceMode: "root_single_source" | "standalone_domain_fallback";
  config: DomainPluginRegistryFile;
  changes: PendingEnableApproval[];
} {
  assertNoPlaintextSecrets(options.nextConfig, options.domain);
  const rootPath = resolveRootPluginConfigPath(options.repoRoot, options.rootConfigPath);
  if (fs.existsSync(rootPath)) {
    const loaded = loadRootPluginRegistry(options.repoRoot, {
      configPath: rootPath,
      hydrateContext: false,
    });
    const parsedSlice = DomainPluginRegistryFileSchema.parse(options.nextConfig);
    const currentSlice = projectDomainSliceFromRoot(loaded.config, options.domain);
    const allowedPools = ownedPoolKeysForDomain(options.domain);
    const patch: PluginRegistryPatch = {
      target: options.target === "base" ? "base" : "local",
      mergeMode: "replace",
      userApprovedEnableToggle:
        options.userApprovedEnableToggle === true || options.approveEnable === true,
      approvalNote:
        options.approvalNote?.trim() ||
        options.reason?.trim() ||
        (options.approveEnable === true
          ? `Approved ${options.domain} domain configuration update`
          : undefined),
      auditRoot: options.auditDir,
    };
    const rootAsRecord = loaded.config as unknown as Record<string, Array<{ id: string }>>;
    for (const poolKey of allowedPools) {
      if (!Object.hasOwn(parsedSlice.pools, poolKey)) continue;
      const existingEntries = rootAsRecord[poolKey] ?? [];
      const existingById = new Map(
        existingEntries.map((entry) => [entry.id, entry as unknown as Record<string, unknown>]),
      );
      const ownedIds = new Set((currentSlice.pools[poolKey] ?? []).map((item) => item.id));
      const preservedOtherEntries = existingEntries.filter((entry) => !ownedIds.has(entry.id));
      const nextItems = (parsedSlice.pools[poolKey] ?? []).map((item) =>
        normalizePoolItemForRoot(poolKey, item, existingById.get(item.id)),
      );
      const nextIds = new Set(
        nextItems
          .map((item) => (item as { id?: string }).id)
          .filter((id): id is string => typeof id === "string"),
      );
      (patch as Record<string, unknown>)[poolKey] = [
        ...preservedOtherEntries.filter((entry) => !nextIds.has(entry.id)),
        ...nextItems,
      ];
    }
    if (Array.isArray(parsedSlice.assetPacks)) {
      const otherDomainPacks = loaded.config.assetPacks.filter(
        (pack) => !assetPackMatchesDomain(pack, options.domain),
      );
      const existingPacksById = new Map(loaded.config.assetPacks.map((pack) => [pack.id, pack]));
      const normalizedDomainPacks = parsedSlice.assetPacks.map((pack) => {
        const prev = existingPacksById.get(pack.id);
        return AssetPackPluginSchema.parse({
          ...(prev ?? {}),
          id: pack.id,
          name: pack.name ?? prev?.name ?? pack.id,
          enabled: pack.enabled === true,
          source:
            pack.source === "builtin_library" || pack.source === "external_pack"
              ? pack.source
              : (prev?.source ?? "builtin_presets"),
          rootPath: pack.rootPath,
          categories: [...pack.categories],
          priority: pack.priority ?? prev?.priority ?? 100,
          licenseNote: pack.licenseNote ?? prev?.licenseNote,
          notes: pack.notes ?? prev?.notes ?? "",
        });
      });
      patch.assetPacks = [...otherDomainPacks, ...normalizedDomainPacks];
    }
    const saved = patchRootPluginRegistry(options.repoRoot, rootPath, patch, {
      defaultAuditRoot: options.auditDir,
      context: options.context,
    });
    return {
      savedPath: saved.effectiveWritePath,
      sourceMode: "root_single_source",
      config: projectDomainSliceFromRoot(saved.config, options.domain),
      changes: saved.changes,
    };
  }
  if (!options.fallbackDomainConfigPath) {
    throw new PluginRegistryError(
      `Root registry '${rootPath}' does not exist and no fallbackDomainConfigPath was provided.`,
    );
  }
  const saved = saveDomainPluginConfig({
    configPath: options.fallbackDomainConfigPath,
    nextConfig: options.nextConfig,
    target: options.target,
    approveEnable: options.approveEnable === true || options.userApprovedEnableToggle === true,
    actor: options.actor,
    reason: options.approvalNote ?? options.reason,
    auditDir: options.auditDir,
  });
  hydrateDomainFallbackContext(options.repoRoot, saved.config, options.context);
  return {
    savedPath: saved.savedPath,
    sourceMode: "standalone_domain_fallback",
    config: saved.config,
    changes: saved.enabledResources.map((r) => ({
      category: r.pool,
      id: r.id,
      action: r.action ?? "toggled",
      previousEnabled: r.previousEnabled ?? false,
      requestedEnabled: r.requestedEnabled ?? true,
    })),
  };
}

export type { VideoProviderPlugin };
