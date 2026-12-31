import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { assertNoPlaintextSecrets, resolveLocalOverridePath } from "../config/registryKernel.js";
import {
  defaultPlatformConfigContext,
  isComputeDisabled,
  type PlatformConfigContext,
  ResourceDisabledError,
} from "../config/runtimeContext.js";
import { withPidFileLock } from "../core/fileLock.js";
import { atomicWritePlatformFile } from "../core/paths.js";
import { isProcessAlive } from "../core/processUtils.js";
import type { ToolProbeContext, ToolProbeReport } from "../plugins/toolDriver.js";
import {
  type ComputeBackendAdapterPlugin,
  type ComputeBackendDefinition,
  type ComputeMode,
  type ComputeMountBinding,
  type ComputeSession,
  type ComputeSessionAcquireOptions,
  type ComputeSessionReleaseResult,
  RESOURCE_CATEGORY_TAGS,
  type ResolvedComputeMount,
  ResourceComputeLastUsedSchema,
  type ResourcePoolEntry,
  type ResourceTag,
  type UnifiedResourceRegistryFile,
} from "./contracts.js";
import { effectiveComputeMap } from "./migration.js";
import { loadUnifiedResourceRegistry } from "./storage.js";

export class ComputeCompatibilityError extends Error {
  constructor(
    readonly code:
      | "COMPUTE_NOT_FOUND"
      | "COMPUTE_INCOMPATIBLE"
      | "COMPUTE_MOUNT_MISSING"
      | "COMPUTE_MOUNT_INCOMPATIBLE",
    message: string,
  ) {
    super(message);
    this.name = "ComputeCompatibilityError";
  }
}

type ComputeProbeContext = ToolProbeContext & { probeMode?: "fast" | "live" };
const DEFAULT_INSTANCE_TAG_PREFIXES = ["domain:", "capability:", "governance:"] as const;

export class ComputeBackendRegistry {
  private readonly adapters = new Map<string, ComputeBackendAdapterPlugin>();

  register(
    adapter: ComputeBackendAdapterPlugin,
    options: { replace?: boolean } = {},
  ): ComputeBackendAdapterPlugin {
    if (!options.replace && this.has(adapter.adapterId)) {
      throw new Error(`Compute backend adapter '${adapter.adapterId}' is already registered.`);
    }
    this.adapters.set(adapter.adapterId, adapter);
    return adapter;
  }

  get(adapterId: string): ComputeBackendAdapterPlugin | undefined {
    return this.adapters.get(adapterId);
  }

  has(adapterId: string): boolean {
    return this.adapters.has(adapterId);
  }

  list(): ComputeBackendAdapterPlugin[] {
    return [...this.adapters.values()];
  }

  resolveEffectiveTags(_id: string, def: ComputeBackendDefinition): ResourceTag[] {
    const adapter = this.get(def.adapterId);
    if (!adapter) return [...new Set(def.tags)];
    const prefixes = adapter.allowedInstanceTagPrefixes ?? DEFAULT_INSTANCE_TAG_PREFIXES;
    const instanceTags = def.tags.filter((tag) =>
      prefixes.some((prefix) => tag.startsWith(prefix)),
    );
    return [...new Set([...adapter.canonicalTags, ...instanceTags])];
  }

  evaluateEnabledState(
    backendId: string,
    def: ComputeBackendDefinition,
  ): { enabled: boolean; reason?: string } {
    if (!def.enabled || isComputeDisabled(backendId)) {
      return {
        enabled: false,
        reason: `Compute backend '${backendId}' is disabled (enabled=false).`,
      };
    }
    return { enabled: true };
  }

  async probeBackend(
    backendId: string,
    def: ComputeBackendDefinition,
    ctx: ComputeProbeContext,
  ): Promise<ToolProbeReport> {
    const enabledState = this.evaluateEnabledState(backendId, def);
    if (!enabledState.enabled) {
      return {
        toolId: backendId,
        available: false,
        status: "disabled",
        detail: enabledState.reason ?? `Compute backend '${backendId}' is disabled.`,
      };
    }
    const adapter = this.get(def.adapterId);
    if (!adapter) {
      return {
        toolId: backendId,
        available: false,
        status: "unimplemented_slot",
        detail: `No compute backend adapter registered for '${def.adapterId}' (backend '${backendId}').`,
      };
    }
    return adapter.probe(backendId, def, ctx);
  }
}

export const defaultComputeBackendRegistry = new ComputeBackendRegistry();

type ComputeTargetSource = "explicit" | "last_used" | "default" | "implicit_local";

function assertAllowedComputeBackend(backendId: string, entry?: ResourcePoolEntry): void {
  const backends = entry?.compute?.backends;
  if (backends?.length && !backends.includes(backendId)) {
    throw new ComputeCompatibilityError(
      "COMPUTE_INCOMPATIBLE",
      `Compute backend '${backendId}' is not allowed for resource '${entry?.id}'.`,
    );
  }
}

export function resolveResourceComputeTarget(options: {
  entry?: ResourcePoolEntry;
  unified: UnifiedResourceRegistryFile;
  explicitTarget?: string;
  allowImplicitLocal?: boolean;
}): { backendId: string; def: ComputeBackendDefinition; source: ComputeTargetSource } {
  const explicit = options.explicitTarget?.trim();
  const lastUsed = options.entry?.compute?.lastUsed?.backendId;
  const backendId = explicit || lastUsed || options.entry?.compute?.default || "local";
  const def = effectiveComputeMap(options.unified).get(backendId);
  if (def) {
    assertAllowedComputeBackend(backendId, options.entry);
    return { backendId, def, source: explicit ? "explicit" : lastUsed ? "last_used" : "default" };
  }
  if (backendId !== "local" || options.allowImplicitLocal === false) {
    throw new ComputeCompatibilityError(
      "COMPUTE_NOT_FOUND",
      `Unknown compute backend '${backendId}'.`,
    );
  }
  assertAllowedComputeBackend(backendId, options.entry);
  return {
    backendId,
    source: "implicit_local",
    def: {
      name: "Local Host Compute",
      adapterId: "local_host",
      enabled: true,
      tags: [RESOURCE_CATEGORY_TAGS.compute_backend, "transport:local", "domain:shared"],
      supportedModes: ["local_process", "http_service", "batch_job"],
      supportedMountKinds: ["local_dir"],
      binding: { kind: "binary", args: [], probeArgs: [], env: {} },
      config: {},
      notes: "Implicit local host fallback definition.",
    },
  };
}

function getMountBinding(
  mounts: Record<string, ComputeMountBinding> | undefined,
  slot: string,
): ComputeMountBinding | undefined {
  return mounts && Object.hasOwn(mounts, slot) ? mounts[slot] : undefined;
}

export function resolveResourceComputeMounts(options: {
  entry?: ResourcePoolEntry;
  def: ComputeBackendDefinition;
  explicitMounts?: Record<string, ComputeMountBinding>;
}): ResolvedComputeMount[] {
  const { entry, def, explicitMounts } = options;
  const mounts: ResolvedComputeMount[] = [];
  for (const req of entry?.compute?.requiredMounts ?? []) {
    const binding =
      getMountBinding(explicitMounts, req.slot) ??
      getMountBinding(entry?.compute?.lastUsed?.mounts, req.slot) ??
      getMountBinding(def.defaultMounts, req.slot);
    if (!binding) {
      if (req.optional) continue;
      throw new ComputeCompatibilityError(
        "COMPUTE_MOUNT_MISSING",
        `Compute mount '${req.slot}' is required for resource '${entry?.id}'.`,
      );
    }
    if (!def.supportedMountKinds.includes(binding.kind)) {
      throw new ComputeCompatibilityError(
        "COMPUTE_MOUNT_INCOMPATIBLE",
        `Compute mount '${req.slot}' of kind '${binding.kind}' is incompatible with '${def.name}'.`,
      );
    }
    mounts.push({
      slot: req.slot,
      targetPath: req.targetPath,
      kind: binding.kind,
      source: binding.source,
      readOnly: binding.readOnly ?? req.readOnly,
      envRef: binding.envRef,
    });
  }
  return mounts;
}

function assertRequiredComputeModes(
  backendId: string,
  def: ComputeBackendDefinition,
  adapter: ComputeBackendAdapterPlugin | undefined,
  requiredModes: readonly ComputeMode[],
): void {
  const missing = requiredModes.filter(
    (mode) =>
      !def.supportedModes.includes(mode) || (adapter && !adapter.supportedModes.includes(mode)),
  );
  if (missing.length) {
    throw new ComputeCompatibilityError(
      "COMPUTE_INCOMPATIBLE",
      `Compute backend '${backendId}' does not support required modes: ${missing.join(", ")}.`,
    );
  }
}

async function releaseComputeSession(
  session: ComputeSession,
): Promise<ComputeSessionReleaseResult> {
  try {
    return await session.release();
  } catch {
    return { ok: false, warning: `Failed to release compute session for '${session.backendId}'.` };
  }
}

interface VmReservation {
  backendId: string;
  pid: number;
  id: string;
}

function updateVmReservations<T>(file: string, update: (slots: VmReservation[]) => T): T {
  return withPidFileLock(
    `${file}.lock`,
    () => {
      const stored: unknown = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : [];
      if (
        !Array.isArray(stored) ||
        !stored.every(
          (slot): slot is VmReservation =>
            typeof slot?.backendId === "string" &&
            typeof slot.id === "string" &&
            Number.isSafeInteger(slot.pid) &&
            slot.pid > 0,
        )
      ) {
        throw new Error("Invalid compute VM reservations file.");
      }
      const live = stored.filter((slot) => isProcessAlive(slot.pid));
      const result = update(live);
      atomicWritePlatformFile(path.dirname(file), file, JSON.stringify(live));
      return result;
    },
    { label: "compute VM reservations" },
  );
}

function canonicalRepoRoot(repoRoot: string): string {
  const resolved = fs.existsSync(repoRoot) ? fs.realpathSync(repoRoot) : path.resolve(repoRoot);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function reserveComputeVm(
  repoRoot: string,
  backendId: string,
  def: ComputeBackendDefinition,
  registry: ComputeBackendRegistry,
): (() => void) | undefined {
  const limit =
    def.config.maxConcurrentVms ??
    (registry.resolveEffectiveTags(backendId, def).includes("capability:remote_gpu")
      ? 1
      : undefined);
  if (limit === undefined) return undefined;
  if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1) {
    throw new Error("maxConcurrentVms must be a positive integer.");
  }
  const id = randomUUID();
  const reserve = (file: string) =>
    updateVmReservations(file, (slots) => {
      if (slots.filter((slot) => slot.backendId === backendId).length >= limit) {
        throw new Error(`Compute backend '${backendId}' has reached maxConcurrentVms (${limit}).`);
      }
      slots.push({ id, backendId, pid: process.pid });
    });
  let file = path.join(repoRoot, ".local", "agentforge-compute-vms.json");
  try {
    reserve(file);
  } catch (error) {
    if (
      !["EACCES", "EPERM", "EROFS", "ENOSPC", "EDQUOT"].includes(
        (error as NodeJS.ErrnoException).code ?? "",
      )
    )
      throw error;
    const repoKey = createHash("sha256").update(repoRoot).digest("hex");
    file = path.join(os.tmpdir(), `agentforge-compute-vms-${repoKey}.json`);
    reserve(file);
  }
  return () =>
    updateVmReservations(file, (slots) => {
      const index = slots.findIndex((slot) => slot.id === id);
      if (index >= 0) slots.splice(index, 1);
    });
}

interface ComputeLease {
  backendId: string;
  repoRoot: string;
  controller: AbortController;
  session: Promise<ComputeSession>;
  users: number;
  idleTimer?: NodeJS.Timeout;
  notifyIdle?: () => void;
  release?: Promise<ComputeSessionReleaseResult | undefined>;
}

const computeLeases = new Map<string, ComputeLease>();
const activeComputeLeases = new Set<ComputeLease>();

function releaseComputeLease(
  lease: ComputeLease,
): Promise<ComputeSessionReleaseResult | undefined> {
  clearTimeout(lease.idleTimer);
  lease.release ??= (async () => {
    if (lease.users > 0) {
      await new Promise<void>((resolve) => {
        lease.notifyIdle = resolve;
      });
    }
    const session = await lease.session.catch(() => undefined);
    return session && releaseComputeSession(session);
  })().finally(() => activeComputeLeases.delete(lease));
  return lease.release;
}

export async function evictComputeLease(
  leaseKey: string,
): Promise<ComputeSessionReleaseResult | undefined> {
  const lease = computeLeases.get(leaseKey);
  if (!lease) return undefined;
  computeLeases.delete(leaseKey);
  return releaseComputeLease(lease);
}

export async function releaseAllComputeLeases(): Promise<void> {
  const leases = [...activeComputeLeases];
  computeLeases.clear();
  for (const lease of leases) lease.controller.abort();
  await Promise.all(leases.map(releaseComputeLease));
}

export async function withComputeSession<T>(
  options: Omit<ComputeSessionAcquireOptions, "mounts"> & {
    unified: UnifiedResourceRegistryFile;
    entry?: ResourcePoolEntry;
    explicitTarget?: string;
    requiredModes?: ComputeMode[];
    explicitMounts?: Record<string, ComputeMountBinding>;
    registry?: ComputeBackendRegistry;
  },
  fn: (session: ComputeSession) => Promise<T>,
): Promise<{
  result: T;
  backendId: string;
  targetSource: ComputeTargetSource;
  mounts: ResolvedComputeMount[];
  releaseResult?: ComputeSessionReleaseResult;
}> {
  const { backendId, def, source: targetSource } = resolveResourceComputeTarget(options);
  const registry = options.registry ?? defaultComputeBackendRegistry;
  const enabledState = registry.evaluateEnabledState(backendId, def);
  if (!enabledState.enabled) {
    throw new ResourceDisabledError("compute", backendId, enabledState.reason);
  }
  const adapter = registry.get(def.adapterId);
  assertRequiredComputeModes(
    backendId,
    def,
    adapter,
    options.requiredModes ?? options.entry?.compute?.requiredModes ?? [],
  );
  const mounts = resolveResourceComputeMounts({ ...options, def });
  if (!adapter) {
    throw new ComputeCompatibilityError(
      "COMPUTE_NOT_FOUND",
      `No compute backend adapter '${def.adapterId}' is registered for '${backendId}'.`,
    );
  }

  const { repoRoot, cwd, env, timeoutMs, signal, leaseKey, serviceBlueprint } = options;
  signal?.throwIfAborted();
  const canonicalRoot = canonicalRepoRoot(repoRoot);
  let lease = leaseKey === undefined ? undefined : computeLeases.get(leaseKey);
  if (!lease || lease.backendId !== backendId || lease.repoRoot !== canonicalRoot) {
    if (lease) void releaseComputeLease(lease);
    const controller = new AbortController();
    const sessionSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const session = Promise.resolve()
      .then(async () => {
        sessionSignal.throwIfAborted();
        const releaseVm = reserveComputeVm(canonicalRoot, backendId, def, registry);
        try {
          const acquired = await adapter.acquireSession(backendId, def, {
            repoRoot,
            cwd,
            env,
            timeoutMs,
            signal: sessionSignal,
            leaseKey,
            mounts,
            serviceBlueprint,
          });
          if (!releaseVm) return acquired;
          let released: ReturnType<ComputeSession["release"]> | undefined;
          return {
            ...acquired,
            release() {
              released ??= Promise.resolve()
                .then(() => acquired.release())
                .finally(releaseVm);
              return released;
            },
          };
        } catch (error) {
          releaseVm?.();
          throw error;
        }
      })
      .catch((error: unknown) => {
        if (leaseKey !== undefined && computeLeases.get(leaseKey)?.session === session) {
          computeLeases.delete(leaseKey);
        }
        throw error;
      });
    lease = { backendId, repoRoot: canonicalRoot, controller, session, users: 0 };
    activeComputeLeases.add(lease);
    if (leaseKey !== undefined) computeLeases.set(leaseKey, lease);
  }
  clearTimeout(lease.idleTimer);
  lease.users += 1;
  let result: T;
  let releaseResult: ComputeSessionReleaseResult | undefined;
  try {
    const session = await lease.session;
    lease.controller.signal.throwIfAborted();
    signal?.throwIfAborted();
    result = await fn(session);
  } finally {
    lease.users -= 1;
    if (lease.users === 0) {
      lease.notifyIdle?.();
      if (leaseKey === undefined) {
        releaseResult = await releaseComputeLease(lease);
      } else if (computeLeases.get(leaseKey) === lease) {
        const idleShutdownSec = serviceBlueprint?.idleShutdownSec ?? def.config.idleShutdownSec;
        if (
          typeof idleShutdownSec === "number" &&
          Number.isFinite(idleShutdownSec) &&
          idleShutdownSec > 0
        ) {
          const delayMs = Math.min(idleShutdownSec * 1_000, 2_147_483_647);
          lease.idleTimer = setTimeout(() => void evictComputeLease(leaseKey), delayMs);
          lease.idleTimer.unref();
        }
      } else {
        await releaseComputeLease(lease);
      }
    }
  }
  return {
    result,
    backendId,
    targetSource,
    mounts,
    ...(leaseKey === undefined ? { releaseResult } : {}),
  };
}

function requireResourceEntry(
  unified: UnifiedResourceRegistryFile,
  resourceId: string,
): ResourcePoolEntry {
  const entry = unified.resources.find((item) => item.id === resourceId);
  if (!entry) throw new Error(`Unknown resource '${resourceId}'.`);
  return entry;
}

export async function listComputeBackends(options: {
  repoRoot: string;
  unified?: UnifiedResourceRegistryFile;
  configPath?: string;
  resourceId?: string;
  probeMode?: "fast" | "live";
  registry?: ComputeBackendRegistry;
  env?: NodeJS.ProcessEnv;
}) {
  const { repoRoot, configPath, resourceId, probeMode, env } = options;
  const unified =
    options.unified ??
    loadUnifiedResourceRegistry(repoRoot, { configPath, hydrateContext: false }).unified;
  const registry = options.registry ?? defaultComputeBackendRegistry;
  const entry = resourceId === undefined ? undefined : requireResourceEntry(unified, resourceId);
  const backends = await Promise.all(
    Array.from(effectiveComputeMap(unified), async ([id, def]) => ({
      id,
      name: def.name,
      adapterId: def.adapterId,
      enabled: registry.evaluateEnabledState(id, def).enabled,
      effectiveTags: registry.resolveEffectiveTags(id, def),
      supportedModes: def.supportedModes,
      supportedMountKinds: def.supportedMountKinds,
      defaultMounts: def.defaultMounts,
      ...(probeMode
        ? { probe: await registry.probeBackend(id, def, { repoRoot, env, probeMode }) }
        : {}),
    })),
  );
  if (!entry) return { backends };

  const defaultTarget = entry.compute?.default ?? "local";
  const lastUsed = entry.compute?.lastUsed;
  const resolvedTarget = lastUsed?.backendId ?? defaultTarget;
  let compatible = false;
  try {
    const { backendId, def } = resolveResourceComputeTarget({ entry, unified });
    const adapter = registry.get(def.adapterId);
    assertRequiredComputeModes(backendId, def, adapter, entry.compute?.requiredModes ?? []);
    resolveResourceComputeMounts({ entry, def });
    compatible = Boolean(adapter && registry.evaluateEnabledState(backendId, def).enabled);
  } catch (error) {
    if (!(error instanceof ComputeCompatibilityError)) throw error;
  }
  return {
    backends,
    resourceCompute: { default: defaultTarget, lastUsed, resolvedTarget, compatible },
  };
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readComputeLocalOverride(savedPath: string): Record<string, unknown> {
  if (!fs.existsSync(savedPath)) return {};
  const raw: unknown = JSON.parse(fs.readFileSync(savedPath, "utf8").replace(/^\uFEFF/, ""));
  if (!isObjectRecord(raw)) {
    throw new Error("The local resource registry override must be an object.");
  }
  return raw;
}

export async function switchResourceCompute(options: {
  repoRoot: string;
  configPath?: string;
  resourceId: string;
  backendId: string;
  mounts?: Record<string, ComputeMountBinding>;
  serviceProfile?: string;
  note?: string;
  probeMode?: "fast" | "live";
  env?: NodeJS.ProcessEnv;
  registry?: ComputeBackendRegistry;
  context?: PlatformConfigContext;
  skipMountCheck?: boolean;
}) {
  const { repoRoot, resourceId, mounts, serviceProfile, note, env } = options;
  const loaded = loadUnifiedResourceRegistry(repoRoot, {
    configPath: options.configPath,
    hydrateContext: false,
  });
  const entry = requireResourceEntry(loaded.unified, resourceId);
  const backendId = options.backendId.trim();
  const def = effectiveComputeMap(loaded.unified).get(backendId);
  if (!def) {
    throw new ComputeCompatibilityError(
      "COMPUTE_NOT_FOUND",
      `Unknown compute backend '${backendId}'.`,
    );
  }
  const registry = options.registry ?? defaultComputeBackendRegistry;
  const enabledState = registry.evaluateEnabledState(backendId, def);
  if (!enabledState.enabled || options.context?.isComputeDisabled(backendId)) {
    throw new ResourceDisabledError("compute", backendId, enabledState.reason);
  }
  assertAllowedComputeBackend(backendId, entry);
  assertRequiredComputeModes(
    backendId,
    def,
    registry.get(def.adapterId),
    entry.compute?.requiredModes ?? [],
  );
  if (options.skipMountCheck !== true) {
    resolveResourceComputeMounts({ entry, def, explicitMounts: mounts });
  }
  const probe = await registry.probeBackend(backendId, def, {
    repoRoot,
    env,
    probeMode: options.probeMode ?? "fast",
  });
  if (!probe.available)
    return { ok: false as const, resourceId, backendId, probe, error: probe.detail };

  const savedPath = resolveLocalOverridePath(loaded.configPath);
  const lastUsed = withPidFileLock(
    `${savedPath}.lock`,
    () => {
      const local = readComputeLocalOverride(savedPath);
      const resources = local.resources ?? [];
      if (!Array.isArray(resources) || !resources.every(isObjectRecord)) {
        throw new Error("The local resource registry override has an invalid resources array.");
      }
      // Write against the latest override after probing, preserving unrelated edits.
      const index = resources.findLastIndex((item) => item.id === resourceId);
      const resource = resources[index];
      const compute = resource?.compute;
      if (compute !== undefined && !isObjectRecord(compute)) {
        throw new Error("The resource's local compute override must be an object.");
      }
      const previousLastUsed = compute?.lastUsed;
      if (previousLastUsed !== undefined && !isObjectRecord(previousLastUsed)) {
        throw new Error("The resource's local last-used compute override must be an object.");
      }
      const previousMounts = previousLastUsed?.mounts;
      if (previousMounts !== undefined && !isObjectRecord(previousMounts)) {
        throw new Error("The resource's local last-used mounts must be an object.");
      }
      const lastUsed = ResourceComputeLastUsedSchema.parse({
        ...previousLastUsed,
        backendId,
        mounts: mounts ? { ...previousMounts, ...mounts } : previousMounts,
        ...(serviceProfile !== undefined ? { serviceProfile } : {}),
        ...(note !== undefined ? { note } : {}),
        updatedAt: new Date().toISOString(),
      });
      const updated = { ...resource, id: resourceId, compute: { ...compute, lastUsed } };
      if (index < 0) resources.push(updated);
      else resources[index] = updated;
      const payload = { ...local, resources };
      assertNoPlaintextSecrets(payload, "unifiedResources.local");
      atomicWritePlatformFile(
        path.dirname(savedPath),
        savedPath,
        `${JSON.stringify(payload, null, 2)}\n`,
      );
      const { unified } = loadUnifiedResourceRegistry(repoRoot, {
        configPath: loaded.configPath,
        hydrateContext: false,
      });
      (options.context ?? defaultPlatformConfigContext).setConfiguredCompute(
        Array.from(effectiveComputeMap(unified), ([id, def]) => ({
          id,
          enabled: def.enabled,
          adapterId: def.adapterId,
          supportedModes: def.supportedModes,
          supportedMountKinds: def.supportedMountKinds,
        })),
      );
      return lastUsed;
    },
    { reentrant: true, label: "compute switch" },
  );
  return { ok: true as const, resourceId, backendId, savedPath, lastUsed, probe };
}
