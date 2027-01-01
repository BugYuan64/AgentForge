import path from "node:path";
import {
  type AssetPackPlugin,
  DiffusionProviderPluginSchema,
  DOMAIN_TOOL_POOLS,
  domainPoolForTool,
  type PluginRegistryConfig,
  PluginRegistryConfigSchema,
  type RegistryExecutorDefinition,
  type RegistryRoleBinding,
  type RolesPluginSection,
  type ToolchainPlugin,
  ToolchainPluginSchema,
} from "../contracts/pluginRegistry.js";
import { UnifiedResourceRegistryFileSchema } from "../resources/contracts.js";
import { unifiedResourcesToPluginRegistryConfig } from "../resources/migration.js";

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
  // Match the standalone registry's override convention.
  if (/\.local\.json$/i.test(configPath)) return configPath;
  if (/\.json$/i.test(configPath)) return configPath.replace(/\.json$/i, ".local.json");
  return `${configPath}.local.json`;
}

export function isV5RegistryDocument(raw: unknown): boolean {
  return (
    typeof raw === "object" &&
    raw !== null &&
    !Array.isArray(raw) &&
    (raw as Record<string, unknown>).schemaVersion === 5
  );
}

export function upgradeLegacySkillPath(rawPath: string): string {
  const norm = rawPath.replaceAll("\\", "/").trim();
  const nestedLegacy = /^(.+\/skills)\/(?:builtin|workflows)\/([^/]+)\/SKILL\.md$/.exec(norm);
  if (nestedLegacy?.[1] && nestedLegacy[2]) {
    return `${nestedLegacy[1]}/domain/${nestedLegacy[2]}/SKILL.md`;
  }
  return rawPath;
}

export function legacyMcpCategory(id: string): ToolchainPlugin["category"] {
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
      ...(config.roles?.workers?.slotPreferences
        ? { slotPreferences: config.roles.workers.slotPreferences }
        : {}),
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
