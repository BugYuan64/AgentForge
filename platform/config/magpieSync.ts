import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  type DomainPluginPoolItem,
  loadDomainPluginConfig,
  saveDomainPluginConfig,
} from "./registryCore.js";

export const MagpieMcpEntrySchema = z
  .object({
    name: z.string().min(1),
    transport: z.enum(["stdio", "http"]).optional(),
    command: z.string().optional(),
    args: z.array(z.string()).optional(),
    url: z.string().optional(),
    env: z.record(z.string(), z.string()).optional(),
    agents: z.array(z.string()).optional(),
    hidden: z.boolean().optional(),
    local: z.boolean().optional(),
    startupTimeout: z.number().optional(),
    callTimeout: z.number().optional(),
    idleTimeout: z.number().optional(),
  })
  .passthrough();
export type MagpieMcpEntry = z.infer<typeof MagpieMcpEntrySchema>;

export interface MagpieSyncTarget {
  domain: string;
  configPath: string;
  pool: string;
  resourceId: string;
  magpieName: string;
}

export interface MagpieReadOptions {
  /** Injectable test hook returning raw JSON string from `magpie library mcp show <name>`. */
  execShow?: (magpieName: string) => {
    ok: boolean;
    magpieAvailable: boolean;
    stdout?: string;
    error?: string;
  };
  timeoutMs?: number;
}

export interface MagpieEntryLookup {
  found: boolean;
  magpieAvailable: boolean;
  entry?: MagpieMcpEntry;
  reason?: string;
}

export type MagpieAlignmentStatus =
  | "aligned"
  | "aligned_disabled"
  | "command_mismatch"
  | "magpie_hidden"
  | "magpie_missing"
  | "config_missing"
  | "resource_missing";

export interface MagpieAlignmentItem {
  domain: string;
  pool: string;
  resourceId: string;
  magpieName: string;
  status: MagpieAlignmentStatus;
  domainEnabled: boolean;
  hasLocalOverride: boolean;
  domainTransport?: string;
  domainCommand?: string;
  domainArgs?: string[];
  magpieFound: boolean;
  magpieHidden: boolean;
  magpieAgents: string[];
  magpieTransport?: string;
  magpieCommand?: string;
  magpieArgs?: string[];
  magpieEnvKeys: string[];
  note: string;
}

export interface MagpieAlignmentReport {
  checkedAt: string;
  magpieAvailable: boolean;
  totalCount: number;
  alignedCount: number;
  items: MagpieAlignmentItem[];
}

function defaultExecShow(
  magpieName: string,
  timeoutMs: number,
): { ok: boolean; magpieAvailable: boolean; stdout?: string; error?: string } {
  try {
    const stdout = execFileSync("magpie", ["library", "mcp", "show", magpieName], {
      encoding: "utf8",
      timeout: timeoutMs,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { ok: true, magpieAvailable: true, stdout };
  } catch (error) {
    const err = error as NodeJS.ErrnoException & { stderr?: string | Buffer };
    if (err?.code === "ENOENT") {
      return { ok: false, magpieAvailable: false, error: "magpie CLI not found on PATH" };
    }
    const stderr = typeof err?.stderr === "string" ? err.stderr : err?.stderr?.toString("utf8");
    return {
      ok: false,
      magpieAvailable: true,
      error: (stderr || err?.message || "Unknown magpie error").trim(),
    };
  }
}

export function readMagpieMcpEntry(
  magpieName: string,
  options: MagpieReadOptions = {},
): MagpieEntryLookup {
  const res = options.execShow
    ? options.execShow(magpieName)
    : defaultExecShow(magpieName, options.timeoutMs ?? 5_000);
  if (!res.ok || !res.stdout) {
    return {
      found: false,
      magpieAvailable: res.magpieAvailable,
      reason: res.error ?? `Magpie MCP '${magpieName}' not found`,
    };
  }
  try {
    const parsed = MagpieMcpEntrySchema.parse(JSON.parse(res.stdout));
    return { found: true, magpieAvailable: true, entry: parsed };
  } catch (error) {
    return {
      found: false,
      magpieAvailable: true,
      reason: `Invalid Magpie MCP JSON for '${magpieName}': ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

function normalizeArgToken(value: string): string {
  const trimmed = value.trim();
  if (/^[A-Za-z]:[\\/]/.test(trimmed) || trimmed.includes("\\")) {
    return path.normalize(trimmed).toLowerCase();
  }
  return trimmed;
}

function sameEndpointSpec(item: DomainPluginPoolItem, entry: MagpieMcpEntry): boolean {
  const entryTransport = entry.transport ?? (entry.url ? "http" : "stdio");
  const itemTransport = item.transport ?? (item.url ? "http" : "stdio");
  if (entryTransport !== itemTransport) return false;
  if (entryTransport === "http") {
    return (item.url ?? "").trim() === (entry.url ?? "").trim();
  }
  const itemCmd = normalizeArgToken(item.command ?? "");
  const entryCmd = normalizeArgToken(entry.command ?? "");
  if (itemCmd !== entryCmd) return false;
  const itemArgs = (item.args ?? []).map(normalizeArgToken);
  const entryArgs = (entry.args ?? []).map(normalizeArgToken);
  if (itemArgs.length !== entryArgs.length) return false;
  return itemArgs.every((arg, i) => arg === entryArgs[i]);
}

export function checkMagpieAlignment(
  targets: readonly MagpieSyncTarget[],
  options: MagpieReadOptions = {},
): MagpieAlignmentReport {
  const lookupCache = new Map<string, MagpieEntryLookup>();
  const lookup = (name: string): MagpieEntryLookup => {
    const cached = lookupCache.get(name);
    if (cached) return cached;
    const fresh = readMagpieMcpEntry(name, options);
    lookupCache.set(name, fresh);
    return fresh;
  };

  let magpieAvailable = true;
  const items: MagpieAlignmentItem[] = [];

  for (const target of targets) {
    const magpie = lookup(target.magpieName);
    if (!magpie.magpieAvailable) magpieAvailable = false;

    const magpieEntry = magpie.entry;
    const magpieHidden = magpieEntry?.hidden === true;
    const magpieAgents = magpieEntry?.agents ?? [];
    const magpieEnvKeys = Object.keys(magpieEntry?.env ?? {}).sort();

    const absConfig = path.resolve(target.configPath);
    if (!fs.existsSync(absConfig)) {
      items.push({
        domain: target.domain,
        pool: target.pool,
        resourceId: target.resourceId,
        magpieName: target.magpieName,
        status: "config_missing",
        domainEnabled: false,
        hasLocalOverride: false,
        magpieFound: magpie.found,
        magpieHidden,
        magpieAgents,
        magpieTransport: magpieEntry?.transport,
        magpieCommand: magpieEntry?.command,
        magpieArgs: magpieEntry?.args,
        magpieEnvKeys,
        note: `Domain plugin config not found: ${absConfig}`,
      });
      continue;
    }

    const loaded = loadDomainPluginConfig(absConfig);
    const poolItems = loaded.config.pools[target.pool] ?? [];
    const item = poolItems.find((entry) => entry.id === target.resourceId);
    if (!item) {
      items.push({
        domain: target.domain,
        pool: target.pool,
        resourceId: target.resourceId,
        magpieName: target.magpieName,
        status: "resource_missing",
        domainEnabled: false,
        hasLocalOverride: loaded.hasLocalOverride,
        magpieFound: magpie.found,
        magpieHidden,
        magpieAgents,
        magpieTransport: magpieEntry?.transport,
        magpieCommand: magpieEntry?.command,
        magpieArgs: magpieEntry?.args,
        magpieEnvKeys,
        note: `Resource '${target.pool}:${target.resourceId}' not declared in ${path.basename(absConfig)}`,
      });
      continue;
    }

    let status: MagpieAlignmentStatus;
    let note: string;
    if (!magpie.found || !magpieEntry) {
      status = "magpie_missing";
      note = magpie.reason ?? `Not registered in Magpie library as '${target.magpieName}'`;
    } else if (magpieHidden) {
      status = "magpie_hidden";
      note = `Magpie entry '${target.magpieName}' is turned off (hidden: true); run 'magpie library mcp on ${target.magpieName}'`;
    } else if (!sameEndpointSpec(item, magpieEntry)) {
      status = "command_mismatch";
      note = `Domain command/args differ from Magpie '${target.magpieName}'; run 'npm run sync:magpie'`;
    } else if (!item.enabled) {
      status = "aligned_disabled";
      note = `Command matches Magpie '${target.magpieName}'; resource remains disabled by Option B gate`;
    } else {
      status = "aligned";
      note = `Aligned with Magpie '${target.magpieName}' and enabled`;
    }

    items.push({
      domain: target.domain,
      pool: target.pool,
      resourceId: target.resourceId,
      magpieName: target.magpieName,
      status,
      domainEnabled: item.enabled === true,
      hasLocalOverride: loaded.hasLocalOverride,
      domainTransport: item.transport,
      domainCommand: item.command,
      domainArgs: item.args,
      magpieFound: magpie.found,
      magpieHidden,
      magpieAgents,
      magpieTransport: magpieEntry?.transport,
      magpieCommand: magpieEntry?.command,
      magpieArgs: magpieEntry?.args,
      magpieEnvKeys,
      note,
    });
  }

  const alignedCount = items.filter(
    (item) => item.status === "aligned" || item.status === "aligned_disabled",
  ).length;

  return {
    checkedAt: new Date().toISOString(),
    magpieAvailable,
    totalCount: items.length,
    alignedCount,
    items,
  };
}

export interface SyncMagpieOptions extends MagpieReadOptions {
  dryRun?: boolean;
  /** Resource IDs (e.g. `sculta-mcp` or `modelingTools:sculta-mcp`) explicitly approved by the user to enable. */
  approveEnableIds?: string[];
  actor?: string;
  reason?: string;
  auditDir?: string;
}

export interface SyncMagpieFileResult {
  domain: string;
  configPath: string;
  savedPath: string;
  dryRun: boolean;
  updatedResourceIds: string[];
  enabledResourceIds: string[];
  skipped: Array<{ resourceId: string; reason: string }>;
}

export function syncMagpieTargetsToLocalConfigs(
  targets: readonly MagpieSyncTarget[],
  options: SyncMagpieOptions = {},
): {
  dryRun: boolean;
  results: SyncMagpieFileResult[];
} {
  const dryRun = options.dryRun === true;
  const approvedSet = new Set((options.approveEnableIds ?? []).map((id) => id.trim()));
  const byConfig = new Map<string, MagpieSyncTarget[]>();
  for (const target of targets) {
    const abs = path.resolve(target.configPath);
    const list = byConfig.get(abs) ?? [];
    list.push(target);
    byConfig.set(abs, list);
  }

  const lookupCache = new Map<string, MagpieEntryLookup>();
  const lookup = (name: string): MagpieEntryLookup => {
    const cached = lookupCache.get(name);
    if (cached) return cached;
    const fresh = readMagpieMcpEntry(name, options);
    lookupCache.set(name, fresh);
    return fresh;
  };

  const results: SyncMagpieFileResult[] = [];

  for (const [absConfig, group] of byConfig.entries()) {
    const loaded = loadDomainPluginConfig(absConfig);
    const nextConfig = structuredClone(loaded.config);
    const updatedResourceIds: string[] = [];
    const enabledResourceIds: string[] = [];
    const skipped: Array<{ resourceId: string; reason: string }> = [];

    for (const target of group) {
      const poolList = nextConfig.pools[target.pool];
      const idx = poolList?.findIndex((entry) => entry.id === target.resourceId) ?? -1;
      if (!poolList || idx === -1) {
        skipped.push({
          resourceId: target.resourceId,
          reason: `Resource '${target.pool}:${target.resourceId}' not found in config`,
        });
        continue;
      }

      const magpie = lookup(target.magpieName);
      if (!magpie.found || !magpie.entry) {
        skipped.push({
          resourceId: target.resourceId,
          reason: magpie.reason ?? `Magpie entry '${target.magpieName}' missing`,
        });
        continue;
      }

      const existing = poolList[idx]!;
      const entry = magpie.entry;
      const transport = entry.transport ?? (entry.url ? "http" : "stdio");
      const wantsApproveEnable =
        approvedSet.has(target.resourceId) ||
        approvedSet.has(`${target.pool}:${target.resourceId}`);
      const nextEnabled = wantsApproveEnable ? true : existing.enabled === true;

      const updated: DomainPluginPoolItem = {
        ...existing,
        transport,
        ...(transport === "http"
          ? { url: entry.url, command: undefined, args: undefined }
          : { command: entry.command, args: entry.args ?? [], url: undefined }),
        ...(entry.env ? { env: { ...(existing.env ?? {}), ...entry.env } } : {}),
        enabled: nextEnabled,
      };

      const endpointChanged = !sameEndpointSpec(existing, entry);
      const enabledChanged = nextEnabled !== (existing.enabled === true);
      if (endpointChanged || enabledChanged) {
        poolList[idx] = updated;
        updatedResourceIds.push(target.resourceId);
        if (enabledChanged && nextEnabled) {
          enabledResourceIds.push(target.resourceId);
        }
      }
    }

    let savedPath = loaded.localOverridePath;
    if (!dryRun && (updatedResourceIds.length > 0 || !loaded.hasLocalOverride)) {
      const saved = saveDomainPluginConfig({
        configPath: absConfig,
        nextConfig,
        target: "local",
        approveEnable: enabledResourceIds.length > 0,
        actor: options.actor ?? "magpie-sync",
        reason:
          options.reason ??
          (enabledResourceIds.length > 0
            ? `User approved enabling via Magpie sync: ${enabledResourceIds.join(", ")}`
            : "Synced MCP launch commands from Magpie library"),
        auditDir: options.auditDir,
      });
      savedPath = saved.savedPath;
    }

    results.push({
      domain: nextConfig.domain,
      configPath: absConfig,
      savedPath,
      dryRun,
      updatedResourceIds,
      enabledResourceIds,
      skipped,
    });
  }

  return { dryRun, results };
}
