import fs from "node:fs";
import path from "node:path";
import { loadProjectEnv } from "../config/envLoader.js";
import { isIgnoredRepoLocalOverridePath } from "../config/registryCore.js";
import {
  assertNoPlaintextSecrets,
  hydratePlatformConfigContext,
  loadRootPluginRegistry,
  openRegistryAudit,
  type PluginSaveTarget,
  readV5RegistryBase,
  resolveLocalOverridePath,
  resolveRegistryWritePath,
  resolveRootPluginConfigPath,
} from "../config/registryKernel.js";
import {
  defaultPlatformConfigContext,
  type PlatformConfigContext,
} from "../config/runtimeContext.js";
import {
  EnableAuditRecordSchema,
  type PendingEnableApproval,
  ResourceEnableApprovalError,
} from "../contracts/pluginRegistry.js";
import { withPidFileLock } from "../core/fileLock.js";
import { atomicWritePlatformFile } from "../core/paths.js";
import {
  type UnifiedResourceRegistryFile,
  UnifiedResourceRegistryFileSchema,
} from "./contracts.js";
import {
  computeSparseUnifiedOverride,
  detectUnifiedResourceEnableChanges,
  hydrateConfiguredComputeFromUnified,
  isUnifiedResourceRegistryOverride,
  mergeUnifiedResourceRegistries,
  pluginRegistryToUnifiedResources,
  unifiedResourcesToPluginRegistryConfig,
} from "./migration.js";
import { defaultResourcePluginRegistry, type ResourcePluginRegistry } from "./registry.js";

export interface LoadedUnifiedResourceRegistry {
  unified: UnifiedResourceRegistryFile;
  configPath: string;
  localOverridePath: string;
  hasLocalOverride: boolean;
  sourceSchemaVersion: 3 | 5;
}

/**
 * Loads a resource registry as a `schemaVersion: 5` document with resource, executor, and compute pools.
 * Defaults to `resources/registry/agentforge.resources.json`. An explicit `configPath` can
 * also point to a v2/v3/v4 registry, which is converted in memory.
 */
export function loadUnifiedResourceRegistry(
  repoRoot: string,
  options: {
    configPath?: string;
    hydrateContext?: boolean;
    context?: PlatformConfigContext;
    registry?: ResourcePluginRegistry;
  } = {},
): LoadedUnifiedResourceRegistry {
  loadProjectEnv(repoRoot);
  const filename = resolveRootPluginConfigPath(repoRoot, options.configPath);
  const localOverridePath = resolveLocalOverridePath(filename);
  const hasLocalOverride =
    localOverridePath !== filename &&
    !isIgnoredRepoLocalOverridePath(localOverridePath) &&
    (fs.statSync(localOverridePath, { throwIfNoEntry: false })?.isFile() ?? false);

  const raw = JSON.parse(fs.readFileSync(filename, "utf8").replace(/^\uFEFF/, "")) as Record<
    string,
    unknown
  >;

  if (raw.schemaVersion === 5) {
    assertNoPlaintextSecrets(raw, "unifiedResources");
    let unified = UnifiedResourceRegistryFileSchema.parse(raw);
    if (hasLocalOverride) {
      const localRaw: unknown = JSON.parse(
        fs.readFileSync(localOverridePath, "utf8").replace(/^\uFEFF/, ""),
      );
      assertNoPlaintextSecrets(localRaw, "unifiedResources.local");
      if (isUnifiedResourceRegistryOverride(localRaw)) {
        unified = mergeUnifiedResourceRegistries(unified, localRaw);
      }
    }
    if (options.hydrateContext !== false) {
      const projected = unifiedResourcesToPluginRegistryConfig(unified, {
        registry: options.registry,
      });
      hydratePlatformConfigContext(repoRoot, projected, options.context);
      hydrateConfiguredComputeFromUnified(unified, options.context ?? defaultPlatformConfigContext);
    }
    return {
      unified,
      configPath: filename,
      localOverridePath,
      hasLocalOverride,
      sourceSchemaVersion: 5,
    };
  }

  const root = loadRootPluginRegistry(repoRoot, {
    configPath: filename,
    hydrateContext: options.hydrateContext,
    context: options.context,
  });
  const unified = root.unified ?? pluginRegistryToUnifiedResources(root.config);
  if (!root.unified && options.hydrateContext !== false) {
    hydrateConfiguredComputeFromUnified(unified, options.context ?? defaultPlatformConfigContext);
  }
  return {
    unified,
    configPath: root.configPath,
    localOverridePath: root.localOverridePath,
    hasLocalOverride: root.hasLocalOverride,
    sourceSchemaVersion: 3,
  };
}

/**
 * Persists a `schemaVersion: 5` unified resource registry with full Option B enable-toggle
 * approval lock, plaintext secret rejection, `registry-audit.jsonl` audit trail, and
 * `PlatformConfigContext` hydration.
 */
export function saveUnifiedResourceRegistry(options: {
  repoRoot: string;
  configPath: string;
  nextUnified: UnifiedResourceRegistryFile;
  target?: PluginSaveTarget;
  userApprovedEnableToggle?: boolean;
  approvalNote?: string;
  auditDir?: string;
  hydrateContext?: boolean;
  context?: PlatformConfigContext;
  registry?: ResourcePluginRegistry;
}): {
  savedPath: string;
  unified: UnifiedResourceRegistryFile;
  changes: PendingEnableApproval[];
} {
  const { repoRoot } = options;
  const registry = options.registry ?? defaultResourcePluginRegistry;
  const validated = UnifiedResourceRegistryFileSchema.parse(options.nextUnified);
  assertNoPlaintextSecrets(validated, "unifiedResources");

  const basePath = path.resolve(repoRoot, options.configPath);
  const localOverridePath = resolveLocalOverridePath(basePath);
  const savedPath = resolveRegistryWritePath(
    basePath,
    localOverridePath,
    options.target ?? "local",
  );
  return withPidFileLock(
    `${savedPath}.lock`,
    () => {
      const baseExists = fs.existsSync(basePath);
      const previous = baseExists
        ? loadUnifiedResourceRegistry(repoRoot, {
            configPath: basePath,
            hydrateContext: false,
            registry,
          }).unified
        : undefined;
      const changes = previous
        ? detectUnifiedResourceEnableChanges(previous, validated, registry)
        : [];
      const approvalNote = options.approvalNote?.trim();
      if (changes.length && (options.userApprovedEnableToggle !== true || !approvalNote)) {
        throw new ResourceEnableApprovalError(changes);
      }

      const base = savedPath !== basePath ? readV5RegistryBase(basePath) : undefined;
      const payload = base
        ? computeSparseUnifiedOverride(base, validated)
        : savedPath !== basePath && baseExists
          ? { ...validated, mergeStrategy: "replace" }
          : validated;
      const timestamp = new Date().toISOString();
      const lines = changes.map(({ requestedEnabled, ...change }) =>
        JSON.stringify(
          EnableAuditRecordSchema.parse({
            ...change,
            timestamp,
            nextEnabled: requestedEnabled,
            approvalNote,
          }),
        ),
      );
      const auditRoot = path.resolve(options.auditDir ?? path.join(repoRoot, ".local"));
      const audit = lines.length ? openRegistryAudit(auditRoot) : undefined;
      try {
        atomicWritePlatformFile(
          path.dirname(savedPath),
          savedPath,
          `${JSON.stringify(payload, null, 2)}\n`,
        );
        if (audit !== undefined) fs.appendFileSync(audit, `${lines.join("\n")}\n`);
      } finally {
        if (audit !== undefined) fs.closeSync(audit);
      }

      if (options.hydrateContext !== false) {
        const projected = unifiedResourcesToPluginRegistryConfig(validated, { registry });
        const context = options.context ?? defaultPlatformConfigContext;
        hydratePlatformConfigContext(repoRoot, projected, context);
        hydrateConfiguredComputeFromUnified(validated, context);
      }
      return { savedPath, unified: validated, changes };
    },
    { reentrant: true, label: "registry" },
  );
}
