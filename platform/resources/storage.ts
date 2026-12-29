import fs from "node:fs";
import path from "node:path";
import { loadProjectEnv } from "../config/envLoader.js";
import { isIgnoredRepoLocalOverridePath } from "../config/registryCore.js";
import {
  assertNoPlaintextSecrets,
  hydratePlatformConfigContext,
  loadRootPluginRegistry,
  type PluginSaveTarget,
  resolveLocalOverridePath,
  resolveRootPluginConfigPath,
} from "../config/registryKernel.js";
import type { PlatformConfigContext } from "../config/runtimeContext.js";
import {
  EnableAuditRecordSchema,
  type PendingEnableApproval,
  ResourceEnableApprovalError,
} from "../contracts/pluginRegistry.js";
import { atomicWritePlatformFile, resolveContainedPlatformPath } from "../core/paths.js";
import {
  type UnifiedResourceRegistryFile,
  UnifiedResourceRegistryFileSchema,
} from "./contracts.js";
import {
  detectUnifiedResourceEnableChanges,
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
 * Loads a resource registry as a `schemaVersion: 5` document with resource and executor pools.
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
  return {
    unified: pluginRegistryToUnifiedResources(root.config),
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
  const localExists =
    localOverridePath !== basePath &&
    (fs.statSync(localOverridePath, { throwIfNoEntry: false })?.isFile() ?? false);

  let changes: PendingEnableApproval[] = [];
  if (fs.existsSync(basePath)) {
    const previous = loadUnifiedResourceRegistry(repoRoot, {
      configPath: basePath,
      hydrateContext: false,
      registry,
    }).unified;
    changes = detectUnifiedResourceEnableChanges(previous, validated, registry);
    if (changes.length > 0 && options.userApprovedEnableToggle !== true) {
      throw new ResourceEnableApprovalError(changes);
    }
  }

  const target = options.target ?? "local";
  const writeToLocal =
    localOverridePath !== basePath && (target === "local" || (target === "auto" && localExists));
  const savedPath = writeToLocal ? localOverridePath : basePath;
  atomicWritePlatformFile(
    path.dirname(savedPath),
    savedPath,
    `${JSON.stringify(validated, null, 2)}\n`,
  );

  if (changes.length > 0 && options.auditDir) {
    const auditRoot = path.resolve(options.auditDir);
    fs.mkdirSync(auditRoot, { recursive: true });
    const auditPath = resolveContainedPlatformPath(auditRoot, "registry-audit.jsonl");
    const timestamp = new Date().toISOString();
    const approvalNote = options.approvalNote?.trim() || "Approved unified resource toggle";
    for (const change of changes) {
      const record = EnableAuditRecordSchema.parse({
        timestamp,
        category: change.category,
        id: change.id,
        action: change.action,
        previousEnabled: change.previousEnabled,
        nextEnabled: change.requestedEnabled,
        approvalNote,
      });
      fs.appendFileSync(auditPath, `${JSON.stringify(record)}\n`, "utf8");
    }
  }

  if (options.hydrateContext !== false) {
    const projected = unifiedResourcesToPluginRegistryConfig(validated, { registry });
    hydratePlatformConfigContext(repoRoot, projected, options.context);
  }

  return { savedPath, unified: validated, changes };
}
