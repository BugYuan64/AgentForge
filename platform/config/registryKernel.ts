import fs from "node:fs";
import path from "node:path";
import {
  allDomainTools,
  DOMAIN_TOOL_POOLS,
  type DomainToolPoolKey,
  EnableAuditRecordSchema,
  type PendingEnableApproval,
  type PluginDomainId,
  type PluginRegistryConfig,
  PluginRegistryConfigSchema,
  RESOURCE_POOLS,
  ResourceEnableApprovalError,
  type ToolchainPlugin,
} from "../contracts/pluginRegistry.js";
import { withPidFileLock } from "../core/fileLock.js";
import { atomicWritePlatformFile, resolveContainedPlatformPath } from "../core/paths.js";
import {
  type UnifiedResourceRegistryFile,
  UnifiedResourceRegistryFileSchema,
} from "../resources/contracts.js";
import {
  computeSparseUnifiedOverride,
  hydrateConfiguredComputeFromUnified,
  isUnifiedResourceRegistryOverride,
  mergeUnifiedResourceRegistries,
  pluginRegistryToUnifiedResources,
  updateUnifiedResourceRegistryFromProjection,
} from "../resources/migration.js";
import { loadProjectEnv } from "./envLoader.js";
import {
  type DomainPluginRegistryFile,
  DomainPluginRegistryFileSchema,
  isIgnoredRepoLocalOverridePath,
  loadDomainPluginConfig,
  saveDomainPluginConfig,
} from "./registryCore.js";
import {
  hydrateDomainFallbackContext as hydrateFallbackContext,
  loadDomainSliceRegistry as loadDomainSlice,
  loadExplicitDomainConfig as loadExplicitConfig,
  projectDomainSliceFromRoot as projectDomainSlice,
  registrySourceMode,
  saveDomainSliceRegistry as saveDomainSlice,
} from "./registryDomainSlice.js";
import {
  applyRolesOverlayToWorkers,
  detectEnableChanges,
  mergeArrayById,
  mergeExecutorsRecord,
  mergePluginRegistryConfigs,
  mergeRolesSection,
  mergeWorkersSection,
  normalizeLegacyOverrides,
} from "./registryMerge.js";
import {
  assertNoPlaintextSecrets,
  isV5RegistryDocument,
  PluginRegistryError,
  type PluginRegistryPatch,
  type PluginSaveTarget,
  prefersTopLevelRoles,
  resolveLocalOverridePath,
  resolveRootPluginConfigPath,
  type ValidateRegistryKernelOptions,
  validatePluginRegistryConfig,
} from "./registryValidation.js";
import { defaultPlatformConfigContext, type PlatformConfigContext } from "./runtimeContext.js";

export type { VideoProviderPlugin } from "../contracts/pluginRegistry.js";
export { type DomainSliceLoadResult, summarizeRegistryForDomain } from "./registryDomainSlice.js";
export {
  detectEnableChanges,
  mergePluginRegistryConfigs,
  mergeSlotCandidates,
  mergeWorkersSection,
  normalizeLegacyOverrides,
} from "./registryMerge.js";
export {
  assertNoPlaintextSecrets,
  migratePluginRegistryV2ToV3,
  PluginRegistryError,
  type PluginRegistryPatch,
  type PluginSaveTarget,
  prefersTopLevelRoles,
  resolveLocalOverridePath,
  resolveRegistryRoleBinding,
  resolveRootPluginConfigPath,
  setRegistryRoleBinding,
  type ValidateRegistryKernelOptions,
  validatePluginRegistryConfig,
} from "./registryValidation.js";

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
    config.assetPacks.map((pack) => ({
      ...pack,
      categories: [...pack.categories],
      ...(pack.tags ? { tags: [...pack.tags] } : {}),
    })),
  );
  context.setDisabledSkills(
    config.skills.filter((skill) => skill.enabled === false).map((skill) => skill.id),
  );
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
      } else if (
        isUnifiedResourceRegistryOverride(localRaw) &&
        localRaw.mergeStrategy === "replace"
      ) {
        assertNoPlaintextSecrets(localRaw, "unifiedResources.local");
        unified = UnifiedResourceRegistryFileSchema.parse(localRaw);
        config = validatePluginRegistryConfig(unified, options);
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
    const context = options.context ?? defaultPlatformConfigContext;
    hydratePlatformConfigContext(repoRoot, config, context);
    if (unified) hydrateConfiguredComputeFromUnified(unified, context);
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

export function readV5RegistryBase(baseFilename: string): UnifiedResourceRegistryFile | undefined {
  if (!fs.existsSync(baseFilename)) return undefined;
  const raw: unknown = JSON.parse(fs.readFileSync(baseFilename, "utf8").replace(/^\uFEFF/, ""));
  if (!isV5RegistryDocument(raw)) return undefined;
  assertNoPlaintextSecrets(raw, "unifiedResources");
  return UnifiedResourceRegistryFileSchema.parse(raw);
}

function mergeLocalV5Registry(base: UnifiedResourceRegistryFile, localFilename: string) {
  const local: unknown = JSON.parse(fs.readFileSync(localFilename, "utf8").replace(/^\uFEFF/, ""));
  assertNoPlaintextSecrets(local, "unifiedResources.local");
  return isUnifiedResourceRegistryOverride(local)
    ? mergeUnifiedResourceRegistries(base, local)
    : base;
}

export function resolveRegistryWritePath(
  base: string,
  local: string,
  target: PluginSaveTarget,
): string {
  const localExists = () => fs.statSync(local, { throwIfNoEntry: false })?.isFile();
  return local !== base && (target === "local" || (target === "auto" && localExists()))
    ? local
    : base;
}

export function openRegistryAudit(root: string): number {
  fs.mkdirSync(root, { recursive: true });
  return fs.openSync(resolveContainedPlatformPath(root, "registry-audit.jsonl"), "a");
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
  const writePath = resolveRegistryWritePath(
    baseFilename,
    localOverridePath,
    options.target ?? "auto",
  );
  return withPidFileLock(
    `${writePath}.lock`,
    () => {
      const writeToLocal = writePath !== baseFilename;
      const base = readV5RegistryBase(baseFilename);
      const native = isV5RegistryDocument(rawConfig)
        ? UnifiedResourceRegistryFileSchema.parse(rawConfig)
        : base && writeToLocal && fs.statSync(writePath, { throwIfNoEntry: false })?.isFile()
          ? mergeLocalV5Registry(base, writePath)
          : base;
      const unified = native
        ? updateUnifiedResourceRegistryFromProjection(
            native,
            validatePluginRegistryConfig(native, options),
            validated,
          )
        : !writeToLocal && baseFilename === resolveRootPluginConfigPath(repoRoot)
          ? pluginRegistryToUnifiedResources(validated)
          : undefined;
      const persisted =
        unified ??
        (prefersTopLevelRoles(validated.schemaVersion)
          ? { ...validated, workers: { ...validated.workers, slots: undefined } }
          : validated);
      const payload = writeToLocal
        ? base && unified
          ? computeSparseUnifiedOverride(base, unified)
          : { mergeStrategy: "replace", ...persisted }
        : persisted;
      assertNoPlaintextSecrets(payload);
      atomicWritePlatformFile(
        path.dirname(writePath),
        writePath,
        `${JSON.stringify(payload, null, 2)}\n`,
      );
      options.afterWrite?.();
      if (options.hydrateContext !== false) {
        const context = options.context ?? defaultPlatformConfigContext;
        hydratePlatformConfigContext(repoRoot, validated, context);
        if (unified) hydrateConfiguredComputeFromUnified(unified, context);
      }
      const hasLocalOverride =
        localOverridePath !== baseFilename &&
        (fs.statSync(localOverridePath, { throwIfNoEntry: false })?.isFile() ?? false);
      return {
        config: validated,
        ...(unified ? { unified } : {}),
        configPath: baseFilename,
        localOverridePath,
        hasLocalOverride,
        effectiveWritePath: hasLocalOverride ? localOverridePath : baseFilename,
      };
    },
    { reentrant: true, label: "registry" },
  );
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
  const basePath = resolveRootPluginConfigPath(repoRoot, configPath);
  const writePath = resolveRegistryWritePath(
    basePath,
    resolveLocalOverridePath(basePath),
    patch.target ?? "auto",
  );
  const target = writePath === basePath ? "base" : "local";
  return withPidFileLock(
    `${writePath}.lock`,
    () => {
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
      const mergedWorkersBase = mergeWorkersSection(
        current.config.workers,
        patch.workers,
        !isMerge,
      );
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
        current.config.roles?.workers?.adapters ||
        current.config.roles?.workers?.lastUsed ||
        current.config.roles?.workers?.slotPreferences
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
                ...(current.config.roles.workers.slotPreferences
                  ? { slotPreferences: current.config.roles.workers.slotPreferences }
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
      const auditDir = path.resolve(
        patch.auditRoot ?? options.defaultAuditRoot ?? path.join(repoRoot, ".local"),
      );
      const audit = openRegistryAudit(auditDir);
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
    },
    { reentrant: true, label: "registry" },
  );
}

const domainSliceIo = {
  loadRoot: loadRootPluginRegistry,
  patchRoot: patchRootPluginRegistry,
  loadStandalone: (configPath: string) => loadDomainPluginConfig(configPath),
  saveStandalone: (options: Parameters<typeof saveDomainPluginConfig>[0]) =>
    saveDomainPluginConfig(options),
  parseSlice: (raw: unknown) => DomainPluginRegistryFileSchema.parse(raw),
  resolveToolCommand: resolveToolCommandPath,
};

export function projectDomainSliceFromRoot(
  rootConfig: PluginRegistryConfig,
  domain: PluginDomainId,
  unified?: UnifiedResourceRegistryFile,
): DomainPluginRegistryFile {
  return projectDomainSlice(rootConfig, domain, unified, domainSliceIo.parseSlice);
}

export function hydrateDomainFallbackContext(
  repoRoot: string,
  slice: DomainPluginRegistryFile,
  context: PlatformConfigContext = defaultPlatformConfigContext,
): void {
  hydrateFallbackContext(repoRoot, slice, context, resolveToolCommandPath);
}

export function loadDomainSliceRegistry(options: Parameters<typeof loadDomainSlice>[1]) {
  return loadDomainSlice(domainSliceIo, options);
}

export function loadExplicitDomainConfig(options: Parameters<typeof loadExplicitConfig>[1]) {
  return loadExplicitConfig(domainSliceIo, options);
}

export function saveDomainSliceRegistry(options: Parameters<typeof saveDomainSlice>[1]) {
  return saveDomainSlice(domainSliceIo, options);
}
