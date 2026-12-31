import fs from "node:fs";
import {
  type AssetPackPlugin,
  AssetPackPluginSchema,
  DiffusionProviderPluginSchema,
  DOMAIN_POOL_SLICES,
  DOMAIN_TOOL_POOLS,
  type DomainToolPoolKey,
  type PendingEnableApproval,
  type PluginDomainId,
  type PluginRegistryConfig,
  type ToolchainPlugin,
  ToolchainPluginSchema,
  VideoProviderPluginSchema,
} from "../contracts/pluginRegistry.js";
import {
  RESOURCE_CATEGORY_TAGS,
  type UnifiedResourceRegistryFile,
} from "../resources/contracts.js";
import {
  pluginRegistryToUnifiedResources,
  projectLegacyResourcePools,
} from "../resources/migration.js";
import {
  defaultDomainSubscriptionRegistry,
  defaultResourcePluginRegistry,
  type ResolvedComputeBackend,
  type ResolvedResourceEntry,
  resolveDomainComputeBackends,
} from "../resources/registry.js";
import type {
  DomainPluginPoolItem,
  DomainPluginRegistryFile,
  DomainPluginRegistryFileSchema,
  loadDomainPluginConfig,
  saveDomainPluginConfig,
} from "./registryCore.js";
import type {
  LoadedRootRegistry,
  loadRootPluginRegistry,
  patchRootPluginRegistry,
  RegistryViewMetadata,
  resolveToolCommandPath,
} from "./registryKernel.js";
import {
  assertNoPlaintextSecrets,
  PluginRegistryError,
  type PluginRegistryPatch,
  resolveRootPluginConfigPath,
} from "./registryValidation.js";
import {
  defaultPlatformConfigContext,
  type PlatformConfigContext,
  type RuntimeToolSlot,
} from "./runtimeContext.js";

interface DomainSliceRootIo {
  loadRoot: typeof loadRootPluginRegistry;
  patchRoot: typeof patchRootPluginRegistry;
  loadStandalone: typeof loadDomainPluginConfig;
  saveStandalone: typeof saveDomainPluginConfig;
  parseSlice: typeof DomainPluginRegistryFileSchema.parse;
  resolveToolCommand: typeof resolveToolCommandPath;
}

type RegistryDocument =
  | PluginRegistryConfig
  | UnifiedResourceRegistryFile
  | DomainPluginRegistryFile;

export function registrySourceMode(
  schemaVersion: RegistryDocument["schemaVersion"],
): RegistryViewMetadata["sourceMode"] {
  if (schemaVersion === 5) return "unified_v5";
  if (schemaVersion === 1) return "domain_v1";
  return `legacy_v${schemaVersion}`;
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
  const compute = "subscribedCompute" in registry ? registry.subscribedCompute : undefined;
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

  const subscription = defaultDomainSubscriptionRegistry.get(domain);
  const computeBackends =
    compute ??
    (subscription && "unified" in registry && registry.unified
      ? resolveDomainComputeBackends(registry.unified, subscription)
      : subscription && config.schemaVersion === 5
        ? resolveDomainComputeBackends(config, subscription)
        : []);
  for (const backend of computeBackends) {
    if (!ids || ids.has(backend.id)) {
      resources.push({ id: backend.id, enabled: backend.effectivelyEnabled, pool: "compute" });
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
  unified: UnifiedResourceRegistryFile | undefined,
  parseSlice: DomainSliceRootIo["parseSlice"],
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
    return parseSlice({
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
  return parseSlice({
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
  context: PlatformConfigContext | undefined,
  resolveToolCommand: DomainSliceRootIo["resolveToolCommand"],
): void {
  context ??= defaultPlatformConfigContext;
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
        command: resolveToolCommand(repoRoot, { command: item.command }),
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
  subscribedCompute?: ResolvedComputeBackend[];
  registryView?: RegistryViewMetadata;
}

/**
 * Plan A single-source domain loader:
 * Reads `resources/registry/agentforge.resources.json` and its sibling `.local.json` override,
 * hydrates `PlatformConfigContext`, and projects only the caller's authorized domain pools.
 * Falls back to standalone `<domain>.plugins.json` only when no root registry file exists.
 */
export function loadDomainSliceRegistry(
  rootIo: DomainSliceRootIo,
  options: {
    repoRoot: string;
    domain: PluginDomainId;
    rootConfigPath?: string;
    fallbackDomainConfigPath?: string;
    hydrateContext?: boolean;
    context?: PlatformConfigContext;
  },
): DomainSliceLoadResult & { registryView: RegistryViewMetadata } {
  const rootPath = resolveRootPluginConfigPath(options.repoRoot, options.rootConfigPath);
  if (fs.existsSync(rootPath)) {
    const loaded = rootIo.loadRoot(options.repoRoot, {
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
    const subscribedCompute =
      subscription?.computeSelectors && loaded.unified
        ? resolveDomainComputeBackends(loaded.unified, subscription)
        : undefined;
    const config = projectDomainSliceFromRoot(
      loaded.config,
      options.domain,
      loaded.unified,
      rootIo.parseSlice,
    );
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
      ...(subscribedCompute ? { subscribedCompute } : {}),
    };
  }
  if (!options.fallbackDomainConfigPath || !fs.existsSync(options.fallbackDomainConfigPath)) {
    throw new PluginRegistryError(
      `Neither root registry '${rootPath}' nor fallback domain config '${options.fallbackDomainConfigPath ?? "(none)"}' exists.`,
    );
  }
  const standalone = rootIo.loadStandalone(options.fallbackDomainConfigPath);
  if (options.hydrateContext !== false) {
    hydrateDomainFallbackContext(
      options.repoRoot,
      standalone.config,
      options.context,
      rootIo.resolveToolCommand,
    );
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
export function loadExplicitDomainConfig(
  rootIo: DomainSliceRootIo,
  options: {
    repoRoot: string;
    domain: PluginDomainId;
    configPath: string;
    fallbackDomainConfigPath?: string;
    hydrateContext?: boolean;
    context?: PlatformConfigContext;
  },
): DomainSliceLoadResult {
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
    const loaded = rootIo.loadStandalone(options.configPath);
    if (options.hydrateContext !== false) {
      hydrateDomainFallbackContext(
        options.repoRoot,
        loaded.config,
        options.context,
        rootIo.resolveToolCommand,
      );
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
  return loadDomainSliceRegistry(rootIo, {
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
export function saveDomainSliceRegistry(
  rootIo: DomainSliceRootIo,
  options: {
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
  },
): {
  savedPath: string;
  sourceMode: "root_single_source" | "standalone_domain_fallback";
  config: DomainPluginRegistryFile;
  changes: PendingEnableApproval[];
} {
  assertNoPlaintextSecrets(options.nextConfig, options.domain);
  const rootPath = resolveRootPluginConfigPath(options.repoRoot, options.rootConfigPath);
  if (fs.existsSync(rootPath)) {
    const loaded = rootIo.loadRoot(options.repoRoot, {
      configPath: rootPath,
      hydrateContext: false,
    });
    const parsedSlice = rootIo.parseSlice(options.nextConfig);
    const currentSlice = projectDomainSliceFromRoot(
      loaded.config,
      options.domain,
      undefined,
      rootIo.parseSlice,
    );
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
    const saved = rootIo.patchRoot(options.repoRoot, rootPath, patch, {
      defaultAuditRoot: options.auditDir,
      context: options.context,
    });
    return {
      savedPath: saved.effectiveWritePath,
      sourceMode: "root_single_source",
      config: projectDomainSliceFromRoot(
        saved.config,
        options.domain,
        undefined,
        rootIo.parseSlice,
      ),
      changes: saved.changes,
    };
  }
  if (!options.fallbackDomainConfigPath) {
    throw new PluginRegistryError(
      `Root registry '${rootPath}' does not exist and no fallbackDomainConfigPath was provided.`,
    );
  }
  const saved = rootIo.saveStandalone({
    configPath: options.fallbackDomainConfigPath,
    nextConfig: options.nextConfig,
    target: options.target,
    approveEnable: options.approveEnable === true || options.userApprovedEnableToggle === true,
    actor: options.actor,
    reason: options.approvalNote ?? options.reason,
    auditDir: options.auditDir,
  });
  hydrateDomainFallbackContext(
    options.repoRoot,
    saved.config,
    options.context,
    rootIo.resolveToolCommand,
  );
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
