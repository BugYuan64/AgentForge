import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { atomicWritePlatformFile, resolveContainedPlatformPath } from "../core/paths.js";
import { assertNoPlaintextSecrets } from "./registryKernel.js";

export const DomainPluginPoolItemSchema = z
  .object({
    id: z.string().min(1).max(80),
    name: z.string().min(1).max(160).optional(),
    enabled: z.boolean().default(false),
    transport: z.enum(["stdio", "http"]).optional(),
    command: z.string().max(400).optional(),
    args: z.array(z.string().max(300)).max(32).optional(),
    url: z.string().url().optional(),
    env: z.record(z.string(), z.string()).optional(),
    passEnv: z.array(z.string().min(1).max(80)).max(32).optional(),
    timeoutSec: z.number().positive().max(3600).optional(),
    notes: z.string().max(600).optional(),
  })
  .passthrough();
export type DomainPluginPoolItem = z.infer<typeof DomainPluginPoolItemSchema>;

export const DomainPluginRegistryFileSchema = z.object({
  schemaVersion: z.literal(1).default(1),
  domain: z.enum(["image", "video", "modeling", "game", "platform"]),
  pools: z.record(z.string().min(1).max(64), z.array(DomainPluginPoolItemSchema)).default({}),
  assetPacks: z
    .array(
      z
        .object({
          id: z.string().min(1).max(80),
          name: z.string().min(1).max(160),
          enabled: z.boolean().default(true),
          rootPath: z.string().min(1).max(400),
          categories: z.array(z.string().min(1).max(64)).default(["*"]),
          priority: z.number().int().default(100),
          licenseNote: z.string().max(300).optional(),
          notes: z.string().max(500).optional(),
        })
        .passthrough(),
    )
    .default([]),
});
export type DomainPluginRegistryFile = z.infer<typeof DomainPluginRegistryFileSchema>;

export interface DomainPendingEnableApproval {
  pool: string;
  id: string;
  label?: string;
  previousEnabled?: boolean | null;
  requestedEnabled?: boolean | null;
  action?: "added_enabled" | "toggled" | "removed";
}

export class DomainResourceEnableApprovalError extends Error {
  readonly code = "RESOURCE_ENABLE_APPROVAL_REQUIRED" as const;
  readonly pendingApprovals: DomainPendingEnableApproval[];

  constructor(pendingApprovals: DomainPendingEnableApproval[], message?: string) {
    const summary = pendingApprovals.map((entry) => `${entry.pool}:${entry.id}`).join(", ");
    super(
      message ??
        `Enabling disabled domain resource(s) requires explicit user approval (approveEnable: true): ${summary}`,
    );
    this.name = "DomainResourceEnableApprovalError";
    this.pendingApprovals = pendingApprovals;
  }
}

export const DomainEnableAuditRecordSchema = z.object({
  timestamp: z.string(),
  domain: z.string().min(1).max(64),
  actor: z.string().min(1).max(80),
  reason: z.string().max(400).default(""),
  targetPath: z.string().min(1).max(400),
  enabledResources: z.array(
    z.object({
      pool: z.string().min(1),
      id: z.string().min(1),
      label: z.string().optional(),
    }),
  ),
});
export type DomainEnableAuditRecord = z.infer<typeof DomainEnableAuditRecordSchema>;

export function resolveLocalPluginOverridePath(configPath: string): string {
  if (/\.local\.json$/i.test(configPath)) return configPath;
  if (/\.json$/i.test(configPath)) return configPath.replace(/\.json$/i, ".local.json");
  return `${configPath}.local.json`;
}

export function isIgnoredRepoLocalOverridePath(localOverridePath: string): boolean {
  const ignoreRoot = process.env.AGENTFORGE_IGNORE_LOCAL_OVERRIDES_UNDER?.trim();
  if (!ignoreRoot) return false;
  const rel = path
    .relative(path.resolve(ignoreRoot), path.resolve(localOverridePath))
    .replaceAll("\\", "/");
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return false;
  const norm = process.platform === "win32" ? rel.toLowerCase() : rel;
  return (
    norm === "resources/registry/agentforge.resources.local.json" ||
    norm === "agentforge.plugins.local.json" ||
    /^[^/]+\/[^/]+\/[a-z0-9_-]+\.plugins\.local\.json$/.test(norm)
  );
}

export function mergeDomainPoolById(
  base: DomainPluginPoolItem[],
  overrides: unknown,
): DomainPluginPoolItem[] {
  if (!Array.isArray(overrides)) return base.map((item) => ({ ...item }));
  const result = base.map((item) => ({ ...item }));
  const indexById = new Map(result.map((item, idx) => [item.id, idx]));
  for (const raw of overrides) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const entry = raw as Record<string, unknown>;
    const id = typeof entry.id === "string" ? entry.id.trim() : "";
    if (!id) continue;
    if (entry.$remove === true) {
      const idx = indexById.get(id);
      if (idx !== undefined) {
        result.splice(idx, 1);
        indexById.clear();
        for (let i = 0; i < result.length; i++) {
          indexById.set(result[i]!.id, i);
        }
      }
      continue;
    }
    const existingIdx = indexById.get(id);
    if (existingIdx !== undefined) {
      result[existingIdx] = DomainPluginPoolItemSchema.parse({
        ...result[existingIdx],
        ...entry,
        id,
      });
    } else {
      result.push(DomainPluginPoolItemSchema.parse({ ...entry, id }));
      indexById.set(id, result.length - 1);
    }
  }
  return result;
}

export function detectDomainEnableChanges(
  previous: DomainPluginRegistryFile,
  next: DomainPluginRegistryFile,
): DomainPendingEnableApproval[] {
  const changes: DomainPendingEnableApproval[] = [];
  const checkItems = (
    poolName: string,
    prevItems: Array<{ id: string; name?: string; enabled?: boolean }>,
    nextItems: Array<{ id: string; name?: string; enabled?: boolean }>,
  ) => {
    const prevById = new Map(prevItems.map((item) => [item.id, item]));
    const nextById = new Map(nextItems.map((item) => [item.id, item]));
    for (const item of nextItems) {
      const prev = prevById.get(item.id);
      const wasEnabled = prev?.enabled === true;
      const nowEnabled = item.enabled === true;
      if (wasEnabled !== nowEnabled) {
        changes.push({
          pool: poolName,
          id: item.id,
          label: item.name,
          previousEnabled: prev ? wasEnabled : null,
          requestedEnabled: nowEnabled,
          action: prev ? "toggled" : "added_enabled",
        });
      }
    }
    for (const prev of prevItems) {
      if (!nextById.has(prev.id) && prev.enabled === true) {
        changes.push({
          pool: poolName,
          id: prev.id,
          label: prev.name,
          previousEnabled: true,
          requestedEnabled: null,
          action: "removed",
        });
      }
    }
  };
  const poolNames = new Set([...Object.keys(previous.pools), ...Object.keys(next.pools)]);
  for (const poolName of poolNames) {
    checkItems(poolName, previous.pools[poolName] ?? [], next.pools[poolName] ?? []);
  }
  checkItems("assetPacks", previous.assetPacks, next.assetPacks);
  return changes;
}

export function loadDomainPluginConfig(configPath: string): {
  config: DomainPluginRegistryFile;
  configPath: string;
  localOverridePath: string;
  hasLocalOverride: boolean;
} {
  const resolved = path.resolve(configPath);
  const localOverridePath = resolveLocalPluginOverridePath(resolved);
  const baseRaw = JSON.parse(fs.readFileSync(resolved, "utf8"));
  const base = DomainPluginRegistryFileSchema.parse(baseRaw);
  const hasLocalOverride =
    !isIgnoredRepoLocalOverridePath(localOverridePath) && fs.existsSync(localOverridePath);
  if (!hasLocalOverride) {
    return { config: base, configPath: resolved, localOverridePath, hasLocalOverride: false };
  }
  const overrideRaw = JSON.parse(fs.readFileSync(localOverridePath, "utf8")) as Record<
    string,
    unknown
  >;
  const overridePools =
    overrideRaw.pools && typeof overrideRaw.pools === "object" && !Array.isArray(overrideRaw.pools)
      ? (overrideRaw.pools as Record<string, unknown>)
      : {};
  const mergedPools: Record<string, DomainPluginPoolItem[]> = {};
  const allPoolNames = new Set([...Object.keys(base.pools), ...Object.keys(overridePools)]);
  for (const name of allPoolNames) {
    mergedPools[name] = mergeDomainPoolById(base.pools[name] ?? [], overridePools[name]);
  }
  const config = DomainPluginRegistryFileSchema.parse({
    ...base,
    pools: mergedPools,
    assetPacks: Array.isArray(overrideRaw.assetPacks) ? overrideRaw.assetPacks : base.assetPacks,
  });
  return { config, configPath: resolved, localOverridePath, hasLocalOverride: true };
}

export function saveDomainPluginConfig(options: {
  configPath: string;
  nextConfig: DomainPluginRegistryFile;
  target?: "local" | "base";
  approveEnable?: boolean;
  actor?: string;
  reason?: string;
  auditDir?: string;
}): {
  savedPath: string;
  config: DomainPluginRegistryFile;
  enabledResources: DomainPendingEnableApproval[];
} {
  const {
    config: previous,
    configPath,
    localOverridePath,
  } = loadDomainPluginConfig(options.configPath);
  const next = DomainPluginRegistryFileSchema.parse(options.nextConfig);
  assertNoPlaintextSecrets(next, next.domain);
  const enabledResources = detectDomainEnableChanges(previous, next);
  if (enabledResources.length > 0 && options.approveEnable !== true) {
    throw new DomainResourceEnableApprovalError(enabledResources);
  }
  const targetPath = options.target === "base" ? configPath : localOverridePath;
  const rootDir = path.dirname(targetPath);
  atomicWritePlatformFile(rootDir, targetPath, `${JSON.stringify(next, null, 2)}\n`);

  if (enabledResources.length > 0 && options.auditDir) {
    const auditRoot = path.resolve(options.auditDir);
    fs.mkdirSync(auditRoot, { recursive: true });
    const auditPath = resolveContainedPlatformPath(auditRoot, "registry-audit.jsonl");
    const record = DomainEnableAuditRecordSchema.parse({
      timestamp: new Date().toISOString(),
      domain: next.domain,
      actor: options.actor ?? "external_brain",
      reason: options.reason ?? "",
      targetPath,
      enabledResources,
    });
    fs.appendFileSync(auditPath, `${JSON.stringify(record)}\n`, "utf8");
  }

  return { savedPath: targetPath, config: next, enabledResources };
}
