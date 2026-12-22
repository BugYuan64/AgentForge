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
  type PromptPackPlugin,
  RESOURCE_POOLS,
  ResourceEnableApprovalError,
  type ToolchainPlugin,
  ToolchainPluginSchema,
  type VideoProviderPlugin,
  VideoProviderPluginSchema,
} from "../contracts/pluginRegistry.js";
import { atomicWritePlatformFile } from "../core/paths.js";
import { loadProjectEnv } from "./envLoader.js";
import {
  type DomainPluginPoolItem,
  type DomainPluginRegistryFile,
  DomainPluginRegistryFileSchema,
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

export interface PluginRegistryPatch {
  brains?: PluginRegistryConfig["brains"];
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
  promptPacks?: PluginRegistryConfig["promptPacks"];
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
        `Refusing plaintext secret in '${label}'. Store only an env variable name in agentforge.plugins.json and keep secrets in .env.`,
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
  return path.resolve(repoRoot, configPath ?? "agentforge.plugins.json");
}

export function resolveLocalOverridePath(configPath: string): string {
  return resolveLocalPluginOverridePath(configPath);
}

function legacyMcpCategory(id: string): ToolchainPlugin["category"] {
  if (id === "sculta-mcp") return "modeling_3d";
  if (id === "playwright-mcp") return "browser_capture";
  return "custom_cli";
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
  return { ...config, schemaVersion: 3, imageProviders: [...imageProviders.values()] };
}

export function validatePluginRegistryConfig(
  raw: unknown,
  options: ValidateRegistryKernelOptions = {},
): PluginRegistryConfig {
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
  for (const pool of [
    ...DOMAIN_TOOL_POOLS,
    "imageProviders",
    "videoProviders",
    "promptPacks",
  ] as const) {
    const ids = pool === "promptPacks" ? new Set<string>() : seenToolIds;
    for (const { id } of config[pool]) {
      if (ids.has(id)) throw new PluginRegistryError(`Duplicate resource ID '${id}' in ${pool}.`);
      ids.add(id);
    }
  }
  for (const pack of config.promptPacks) {
    if (pack.source !== "builtin_prompt_pack") continue;
    const normalizedPath = pack.rootPath.replaceAll("\\", "/").trim();
    if (
      path.isAbsolute(pack.rootPath) ||
      /^[A-Za-z]:/.test(normalizedPath) ||
      normalizedPath.startsWith("/") ||
      normalizedPath.split("/").includes("..")
    ) {
      throw new PluginRegistryError(
        `External or absolute path is not allowed for builtin promptPack '${pack.id}': '${pack.rootPath}'.`,
      );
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
  if (config.workers.slots) {
    for (const [role, binding] of Object.entries(config.workers.slots)) {
      if (!binding) continue;
      if (!Object.hasOwn(config.workers.executors, binding.primary)) {
        throw new PluginRegistryError(
          `workers.slots.${role}.primary references unknown executor '${binding.primary}'`,
        );
      }
      if (binding.fallback && !Object.hasOwn(config.workers.executors, binding.fallback)) {
        throw new PluginRegistryError(
          `workers.slots.${role}.fallback references unknown executor '${binding.fallback}'`,
        );
      }
      if (binding.candidates?.length) {
        const seenCandidates = new Set<string>();
        for (const candidate of binding.candidates) {
          if (seenCandidates.has(candidate.executorId)) {
            throw new PluginRegistryError(
              `Duplicate candidate executor '${candidate.executorId}' in workers.slots.${role}.candidates`,
            );
          }
          seenCandidates.add(candidate.executorId);
          if (!Object.hasOwn(config.workers.executors, candidate.executorId)) {
            throw new PluginRegistryError(
              `workers.slots.${role}.candidates references unknown executor '${candidate.executorId}'`,
            );
          }
        }
      }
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
  context.setActivePromptPacks(
    repoRoot,
    config.promptPacks.map((pack) => ({ ...pack, tags: [...pack.tags] })),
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
}

export function mergeSlotCandidates(base: unknown, override: unknown): unknown {
  if (override === undefined) return base;
  if (!Array.isArray(override)) return override;
  const map = new Map<string, Record<string, unknown>>();
  if (Array.isArray(base)) {
    for (const item of base) {
      if (
        item &&
        typeof item === "object" &&
        typeof (item as { executorId?: unknown }).executorId === "string"
      ) {
        const entry = item as Record<string, unknown>;
        map.set(entry.executorId as string, { ...entry });
      }
    }
  }
  for (const item of override) {
    if (!item || typeof item !== "object") continue;
    const entry = item as Record<string, unknown>;
    const id = typeof entry.executorId === "string" ? entry.executorId : undefined;
    if (!id) continue;
    if (entry.$remove === true) {
      map.delete(id);
      continue;
    }
    const { $remove: _ignore, ...clean } = entry;
    map.set(id, { ...(map.get(id) ?? {}), ...clean });
  }
  return [...map.values()];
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
              const patchSlot = def as Record<string, unknown>;
              return [
                role,
                {
                  ...baseSlot,
                  ...patchSlot,
                  ...(baseSlot.candidates !== undefined || patchSlot.candidates !== undefined
                    ? {
                        candidates: mergeSlotCandidates(baseSlot.candidates, patchSlot.candidates),
                      }
                    : {}),
                },
              ];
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
    const replaced = validatePluginRegistryConfig(override, options);
    return {
      ...replaced,
      videoProviders:
        !Object.hasOwn(override, "videoProviders") && base.videoProviders.length > 0
          ? base.videoProviders
          : replaced.videoProviders,
      promptPacks:
        !Object.hasOwn(override, "promptPacks") && base.promptPacks.length > 0
          ? base.promptPacks
          : replaced.promptPacks,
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
  return validatePluginRegistryConfig(
    {
      ...v2Base,
      ...pools,
      workers: mergeWorkersSection(v2Base.workers, override.workers),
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
        id: c.executorId,
        enabled: c.enabled,
      }));
      const nextCandidates = (nextSlot?.candidates ?? []).map((c) => ({
        id: c.executorId,
        enabled: c.enabled,
      }));
      if (prevCandidates.length > 0 || nextCandidates.length > 0) {
        comparePool(`workers.slots.${role}.candidates`, prevCandidates, nextCandidates);
      }
    }
  }
  return changes;
}

export interface LoadedRootRegistry {
  config: PluginRegistryConfig;
  configPath: string;
  localOverridePath: string;
  hasLocalOverride: boolean;
  effectiveWritePath: string;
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
): LoadedRootRegistry {
  loadProjectEnv(repoRoot);
  const filename = resolveRootPluginConfigPath(repoRoot, options.configPath);
  const localOverridePath = resolveLocalOverridePath(filename);
  const hasLocalOverride =
    localOverridePath !== filename &&
    (fs.statSync(localOverridePath, { throwIfNoEntry: false })?.isFile() ?? false);
  const exists = fs.existsSync(filename);
  if (!exists && !options.defaultConfig) {
    throw new PluginRegistryError(`Root plugin registry file not found: '${filename}'.`);
  }
  let config: PluginRegistryConfig;
  try {
    const raw: unknown = exists
      ? JSON.parse(fs.readFileSync(filename, "utf8").replace(/^\uFEFF/, ""))
      : options.defaultConfig!(repoRoot);
    config = validatePluginRegistryConfig(raw, options);
    if (!exists && options.createMissing) {
      atomicWritePlatformFile(
        path.dirname(filename),
        filename,
        `${JSON.stringify(config, null, 2)}\n`,
      );
    }
    if (hasLocalOverride) {
      const localRaw: unknown = JSON.parse(
        fs.readFileSync(localOverridePath, "utf8").replace(/^\uFEFF/, ""),
      );
      const parsedBase = PluginRegistryConfigSchema.parse(raw);
      config = mergePluginRegistryConfigs(
        { ...parsedBase, assetPacks: config.assetPacks },
        localRaw,
        options,
      );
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
    configPath: filename,
    localOverridePath,
    hasLocalOverride,
    effectiveWritePath: hasLocalOverride ? localOverridePath : filename,
  };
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
  const payload = writeToLocal ? { mergeStrategy: "replace", ...validated } : validated;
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
  const next = validatePluginRegistryConfig(
    {
      ...current.config,
      ...pools,
      workers: mergeWorkersSection(current.config.workers, patch.workers, !isMerge),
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
  if (domain === "modeling") {
    return pack.id.includes("modeling") || pack.categories.some((cat) => modelingCats.has(cat));
  }
  if (domain === "game") {
    const normalizedRoot = pack.rootPath.replaceAll("\\", "/").toLowerCase();
    return pack.id.includes("game") || normalizedRoot.includes("/game/");
  }
  // media owns non-modeling packs or wildcard/media category packs
  return (
    !pack.id.includes("modeling") &&
    pack.categories.some((cat) => cat === "*" || !modelingCats.has(cat))
  );
}

/** Projects a domain-scoped view from the single-source root registry (Plan A). */
export function projectDomainSliceFromRoot(
  rootConfig: PluginRegistryConfig,
  domain: PluginDomainId,
): DomainPluginRegistryFile {
  const poolKeys = DOMAIN_POOL_SLICES[domain];
  const pools: Record<string, DomainPluginPoolItem[]> = {};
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
    promptPacks: rootConfig.promptPacks.map(
      (pack) => ({ ...pack }) as unknown as DomainPluginPoolItem,
    ),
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
  if (Array.isArray(slice.promptPacks)) {
    context.setActivePromptPacks(
      repoRoot,
      slice.promptPacks
        .filter((pack) => typeof (pack as Record<string, unknown>).rootPath === "string")
        .map((pack) => {
          const rec = pack as Record<string, unknown>;
          return {
            id: pack.id,
            name: pack.name ?? pack.id,
            enabled: pack.enabled === true,
            source: rec.source === "external_pack" ? "external_pack" : "builtin_prompt_pack",
            rootPath: String(rec.rootPath),
            category:
              rec.category === "cinematic_motion" ||
              rec.category === "static_visual" ||
              rec.category === "directing_grammar" ||
              rec.category === "mixed"
                ? rec.category
                : "style_pack",
            priority: typeof rec.priority === "number" ? rec.priority : 100,
            tags: Array.isArray(rec.tags) ? rec.tags.map(String) : [],
            notes: pack.notes ?? "",
          };
        }),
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
}

/**
 * Plan A single-source domain loader:
 * Reads root `agentforge.plugins.json` (+ `.local.json`) whenever present under `repoRoot`,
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
}): DomainSliceLoadResult {
  const rootPath = resolveRootPluginConfigPath(options.repoRoot, options.rootConfigPath);
  if (fs.existsSync(rootPath)) {
    const loaded = loadRootPluginRegistry(options.repoRoot, {
      configPath: rootPath,
      hydrateContext: options.hydrateContext,
      context: options.context,
    });
    return {
      config: projectDomainSliceFromRoot(loaded.config, options.domain),
      sourceMode: "root_single_source",
      configPath: loaded.configPath,
      localOverridePath: loaded.localOverridePath,
      hasLocalOverride: loaded.hasLocalOverride,
      rootConfig: loaded.config,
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
  };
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
 * Persists domain slice edits directly into root `agentforge.plugins.local.json` (or base)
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
    const allowedPools = DOMAIN_POOL_SLICES[options.domain];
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
      const existingById = new Map(
        (rootAsRecord[poolKey] ?? []).map((entry) => [
          entry.id,
          entry as unknown as Record<string, unknown>,
        ]),
      );
      const nextItems = (parsedSlice.pools[poolKey] ?? []).map((item) =>
        normalizePoolItemForRoot(poolKey, item, existingById.get(item.id)),
      );
      (patch as Record<string, unknown>)[poolKey] = nextItems;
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
    if (Array.isArray(parsedSlice.promptPacks)) {
      patch.promptPacks = parsedSlice.promptPacks as unknown as PromptPackPlugin[];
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
      action: "toggled" as const,
      previousEnabled: false,
      requestedEnabled: true,
    })),
  };
}

export type { VideoProviderPlugin };
