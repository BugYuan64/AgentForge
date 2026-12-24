import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { resolveLocalPluginOverridePath } from "../config/registryCore.js";
import {
  loadRootPluginRegistry,
  type PluginSaveTarget,
  saveRootPluginRegistry,
} from "../config/registryKernel.js";
import { ResourceDisabledError } from "../config/runtimeContext.js";
import {
  inferModelFamily,
  type PlatformExecutorEffort,
  type PlatformExecutorKind,
  PlatformExecutorKindSchema,
  type PlatformExecutorModelCatalog,
  type PlatformExpertRole,
  type PlatformExpertSlotCandidate,
  PlatformExpertSlotCandidateSchema,
  PlatformExpertSlotConfigSchema,
  type PlatformSlotRole,
  type RoleAdapterSelection,
  RoleAdapterSelectionSchema,
  type RoleModelSwitchRequest,
  RoleModelSwitchRequestSchema,
  type RoleModelSwitchResult,
  RoleModelSwitchResultSchema,
  type WorkerAllocationSlot,
  WorkerAllocationSlotSchema,
  type WorkerLastUsedSelection,
  WorkerLastUsedSelectionSchema,
  type WorkerRoleSlotDescriptor,
  WorkerRoleSlotDescriptorSchema,
} from "../contracts/expertSlots.js";
import type { RegistryRoleBinding } from "../contracts/pluginRegistry.js";
import {
  type ExecutorPluginProbeContext,
  normalizeExecutorEffort,
  normalizeExecutorModel,
  type RoleExecutorRegistry,
  type RoleExecutorRuntimeDef,
  resolveEffectiveAdapterEffort,
  resolveEffectiveAdapterModel,
} from "./executorPlugin.js";
import { defaultRoleExecutorRegistry } from "./executors/index.js";

export const BUILTIN_WORKER_ROLE_SLOTS: readonly WorkerRoleSlotDescriptor[] = [
  {
    role: "shot_coder",
    domain: "media",
    description: "Parallel Remotion TSX shot coding worker slot.",
    defaultSkills: ["ui-demo", "data-viz"],
    defaultMaxConcurrency: 4,
    defaultTimeoutSec: 180,
  },
  {
    role: "template_filler",
    domain: "media",
    description: "Parallel template props filling worker slot.",
    defaultSkills: ["marketing-batch", "motion-poster"],
    defaultMaxConcurrency: 4,
    defaultTimeoutSec: 180,
  },
  {
    role: "blender_scene_coder",
    domain: "modeling",
    description: "Parallel Blender 5.x Python scene script coding worker slot.",
    defaultSkills: ["3d-blender-modeling"],
    defaultMaxConcurrency: 4,
    defaultTimeoutSec: 240,
  },
];

/**
 * Open, domain-registrable registry for parallel worker role slots.
 * Domains register their own worker slots (e.g. `game_script_coder`, `game_scene_coder`)
 * at boot without modifying `platform/`.
 */
export class WorkerRoleSlotRegistry {
  private readonly slots = new Map<string, WorkerRoleSlotDescriptor>();

  constructor(initial: readonly WorkerRoleSlotDescriptor[] = []) {
    for (const desc of initial) {
      this.register(desc);
    }
  }

  register(
    descriptor: WorkerRoleSlotDescriptor,
    options: { replace?: boolean } = {},
  ): WorkerRoleSlotDescriptor {
    const parsed = WorkerRoleSlotDescriptorSchema.parse(descriptor);
    if (parsed.role === "director" || parsed.role === "visual_reviewer") {
      throw new Error(
        `Role '${parsed.role}' is a reserved single-instance platform expert role and cannot be registered as a parallel worker slot.`,
      );
    }
    if (!options.replace && this.slots.has(parsed.role)) {
      throw new Error(`Worker role slot '${parsed.role}' is already registered.`);
    }
    this.slots.set(parsed.role, parsed);
    return parsed;
  }

  get(role: string): WorkerRoleSlotDescriptor | undefined {
    const found = this.slots.get(role);
    return found ? structuredClone(found) : undefined;
  }

  has(role: string): boolean {
    return this.slots.has(role);
  }

  list(domain?: WorkerRoleSlotDescriptor["domain"]): WorkerRoleSlotDescriptor[] {
    return [...this.slots.values()]
      .filter((entry) => !domain || entry.domain === domain)
      .map((entry) => structuredClone(entry));
  }

  listRoleIds(domain?: WorkerRoleSlotDescriptor["domain"]): string[] {
    return this.list(domain).map((entry) => entry.role);
  }
}

export const defaultWorkerRoleSlotRegistry = new WorkerRoleSlotRegistry(BUILTIN_WORKER_ROLE_SLOTS);

export function collectWorkerSlotIds(
  configSlots?: Readonly<Record<string, unknown>>,
  legacySlots?: Readonly<Record<string, unknown>>,
  slotRegistry: WorkerRoleSlotRegistry = defaultWorkerRoleSlotRegistry,
): string[] {
  const ids = new Set<string>(slotRegistry.listRoleIds());
  for (const source of [configSlots, legacySlots]) {
    if (!source) continue;
    for (const key of Object.keys(source)) {
      if (key === "director" || key === "visual_reviewer") continue;
      if (source[key] !== undefined) ids.add(key);
    }
  }
  return [...ids];
}

export class ExpertSlotConcurrencyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ExpertSlotConcurrencyError";
  }
}

export class SingleInstanceSlotLock {
  private readonly active = new Map<string, symbol>();
  private readonly queues = new Map<string, Promise<void>>();

  acquire(projectId: string, role: PlatformExpertRole): () => void {
    const key = `${projectId}:${role}`;
    if (this.active.has(key)) {
      throw new ExpertSlotConcurrencyError(
        `Expert slot '${role}' is already locked for project '${projectId}'.`,
      );
    }
    const owner = Symbol(key);
    this.active.set(key, owner);
    return () => {
      if (this.active.get(key) === owner) this.active.delete(key);
    };
  }

  /**
   * Serializes async work on a single-instance expert slot (strict maxConcurrency=1)
   * while holding the same active slot key so overlapping direct calls still observe it locked.
   */
  async withExclusiveSlot<T>(
    projectId: string,
    role: PlatformExpertRole,
    fn: () => Promise<T>,
  ): Promise<T> {
    const key = `${projectId}:${role}`;
    const prev = this.queues.get(key) ?? Promise.resolve();
    let releaseQueue!: () => void;
    const current = new Promise<void>((resolve) => {
      releaseQueue = resolve;
    });
    const tail = prev.then(() => current);
    this.queues.set(key, tail);
    await prev;
    const releaseActive = this.acquire(projectId, role);
    try {
      return await fn();
    } finally {
      releaseActive();
      releaseQueue();
      if (this.queues.get(key) === tail) {
        this.queues.delete(key);
      }
    }
  }

  isLocked(projectId: string, role: PlatformExpertRole): boolean {
    return this.active.has(`${projectId}:${role}`);
  }

  activeKeys(): string[] {
    return [...this.active.keys()];
  }
}

export const defaultExpertSlotLock = new SingleInstanceSlotLock();

export function executorSupportsMultimodal(
  kind: PlatformExecutorKind,
  registry: RoleExecutorRegistry = defaultRoleExecutorRegistry,
): boolean {
  return registry.supportsMultimodal(kind);
}

export interface ResolvedPlatformExpertCandidate extends PlatformExpertSlotCandidate {
  candidateId: string;
  kind: PlatformExecutorKind;
  executorEnabled: boolean;
  effectiveEnabled: boolean;
  effectiveModel?: string;
  effectiveEffort?: string;
  modelFamily?: string;
  multimodalSupported: boolean;
}

export type RoleSelectionSource =
  | "call_override"
  | "role_last_used"
  | "explicit_primary"
  | "explicit_fallback"
  | "last_used_unavailable";

export interface ResolvedPlatformExpertSlot {
  role: PlatformExpertRole;
  enabled: boolean;
  workersEnabled: boolean;
  primary: string;
  primaryCandidateId?: string;
  primaryKind: PlatformExecutorKind;
  primaryEnabled: boolean;
  primaryBinary?: string;
  primaryExtraArgs: string[];
  primaryPassEnv?: string[];
  primaryApiBaseUrl?: string;
  primaryApiKeyEnv?: string;
  effectiveModel?: string;
  effectiveEffort?: string;
  modelFamily?: string;
  lastUsed?: RoleAdapterSelection;
  selectionSource: RoleSelectionSource;
  selectionWarning?: string;
  fallback?: string;
  fallbackCandidateId?: string;
  fallbackKind?: PlatformExecutorKind;
  adapters: ResolvedPlatformExpertCandidate[];
  candidates: ResolvedPlatformExpertCandidate[];
  availableCandidateIds: string[];
  availableExecutorIds: string[];
  timeoutSec: number;
  maxRetries: number;
  skills: string[];
  mcps: string[];
  maxConcurrency: 1;
  zeroMcpDefault: true;
  requiresMultimodal: boolean;
  multimodalSupported: boolean;
}

export interface ResolvedPlatformRoleSlot {
  role: PlatformSlotRole;
  enabled: boolean;
  workersEnabled: boolean;
  primary: string;
  primaryCandidateId?: string;
  primaryKind: PlatformExecutorKind;
  primaryEnabled: boolean;
  primaryBinary?: string;
  primaryExtraArgs: string[];
  primaryPassEnv?: string[];
  primaryApiBaseUrl?: string;
  primaryApiKeyEnv?: string;
  effectiveModel?: string;
  effectiveEffort?: string;
  modelFamily?: string;
  lastUsed?: RoleAdapterSelection;
  selectionSource: RoleSelectionSource;
  selectionWarning?: string;
  fallback?: string;
  fallbackCandidateId?: string;
  fallbackKind?: PlatformExecutorKind;
  adapters: ResolvedPlatformExpertCandidate[];
  candidates: ResolvedPlatformExpertCandidate[];
  availableCandidateIds: string[];
  availableExecutorIds: string[];
  timeoutSec: number;
  maxRetries: number;
  skills: string[];
  mcps: string[];
  maxConcurrency: number;
  zeroMcpDefault: boolean;
  requiresMultimodal: boolean;
  multimodalSupported: boolean;
}

const ExpertRegistrySchema = z.object({
  schemaVersion: z.number().optional(),
  executors: z.record(z.unknown()).optional(),
  roles: z
    .object({
      director: z.record(z.unknown()).optional(),
      visualReviewer: z.record(z.unknown()).optional(),
      workers: z
        .object({
          enabled: z.boolean().optional(),
          adapters: z.array(z.unknown()).optional(),
          lastUsed: z.unknown().optional(),
          slots: z.record(z.unknown()).optional(),
        })
        .optional(),
    })
    .optional(),
  workers: z
    .object({
      enabled: z.boolean().optional(),
      executors: z.record(z.unknown()).default({}),
      slots: z.record(z.unknown()).default({}),
    })
    .default({}),
});

const RegistryEntrySchema = z.record(z.unknown());

interface NormalizedRoleRegistryView {
  workersEnabled?: boolean;
  workersAdapters?: unknown[];
  workersLastUsed?: WorkerLastUsedSelection;
  executors: Record<string, unknown>;
  slots: Record<string, unknown>;
}

function readExpertRegistry(filename: string, optional: boolean): NormalizedRoleRegistryView {
  let content: string;
  try {
    content = fs.readFileSync(filename, "utf8");
  } catch (error) {
    if (optional && (error as NodeJS.ErrnoException).code === "ENOENT") {
      return { executors: {}, slots: {} };
    }
    throw error;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(content.replace(/^\uFEFF/, ""));
  } catch {
    throw new Error(`Invalid JSON in expert worker registry ${filename}.`);
  }
  const parsed = ExpertRegistrySchema.safeParse(raw);
  if (!parsed.success) throw new Error(`Invalid expert worker registry structure in ${filename}.`);
  const data = parsed.data;
  const preferTopLevelRoles = data.schemaVersion === 4;
  const executors: Record<string, unknown> = preferTopLevelRoles
    ? {
        ...(data.workers.executors ?? {}),
        ...(data.executors ?? {}),
      }
    : {
        ...(data.executors ?? {}),
        ...(data.workers.executors ?? {}),
      };
  const topLevelSlots: Record<string, unknown> = {
    ...(data.roles?.workers?.slots ?? {}),
    ...(data.roles?.director ? { director: data.roles.director } : {}),
    ...(data.roles?.visualReviewer ? { visual_reviewer: data.roles.visualReviewer } : {}),
  };
  const slots: Record<string, unknown> = preferTopLevelRoles
    ? {
        ...(data.workers.slots ?? {}),
        ...topLevelSlots,
      }
    : {
        ...topLevelSlots,
        ...(data.workers.slots ?? {}),
      };
  const workersEnabled = preferTopLevelRoles
    ? (data.roles?.workers?.enabled ?? data.workers.enabled)
    : (data.workers.enabled ?? data.roles?.workers?.enabled);
  const parsedWorkersLastUsed =
    data.roles?.workers?.lastUsed !== undefined
      ? WorkerLastUsedSelectionSchema.safeParse(data.roles.workers.lastUsed)
      : undefined;
  return {
    workersEnabled,
    workersAdapters: data.roles?.workers?.adapters,
    workersLastUsed: parsedWorkersLastUsed?.success ? parsedWorkersLastUsed.data : undefined,
    executors,
    slots,
  };
}

function registryEntry(entries: Record<string, unknown>, id: string) {
  if (!Object.hasOwn(entries, id)) return {};
  const entry = RegistryEntrySchema.safeParse(entries[id]);
  if (!entry.success) throw new Error("Expert worker registry entries must be JSON objects.");
  return entry.data;
}

function candidateKey(entry: Record<string, unknown>): string {
  const cid = typeof entry.candidateId === "string" ? entry.candidateId.trim() : "";
  if (cid) return cid;
  return typeof entry.executorId === "string" ? entry.executorId.trim() : "";
}

function mergeSlotCandidates(base: unknown, local: unknown): unknown[] {
  const map = new Map<string, Record<string, unknown>>();
  for (const source of [base, local]) {
    if (!Array.isArray(source)) continue;
    for (const item of source) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const entry = item as Record<string, unknown>;
      const id = typeof entry.executorId === "string" ? entry.executorId.trim() : "";
      if (!id) continue;
      let key = candidateKey(entry);
      if (!key) continue;
      if (!map.has(key) && typeof entry.candidateId !== "string") {
        const matches = [...map.entries()].filter(([, v]) => v.executorId === id).map(([k]) => k);
        if (matches.length === 1) key = matches[0]!;
      }
      if (entry.$remove === true) {
        map.delete(key);
        continue;
      }
      const { $remove: _ignore, ...clean } = entry;
      map.set(key, { ...(map.get(key) ?? {}), ...clean, executorId: id });
    }
  }
  return [...map.values()];
}

export function loadPlatformRoleSlotConfig(options: {
  repoRoot: string;
  role: PlatformSlotRole;
  configPath?: string;
  candidateIdOverride?: string;
  executorOverride?: string;
  fallbackOverride?: string | null;
  skillsOverride?: string[];
  timeoutSecOverride?: number;
  defaultPrimary?: string;
  defaultMaxConcurrency?: number;
  registry?: RoleExecutorRegistry;
}): ResolvedPlatformRoleSlot {
  const { role } = options;
  const registry = options.registry ?? defaultRoleExecutorRegistry;
  const filename = path.resolve(options.repoRoot, options.configPath ?? "agentforge.plugins.json");
  const base = readExpertRegistry(filename, options.configPath === undefined);
  const localPath = resolveLocalPluginOverridePath(filename);
  const local =
    localPath === filename ? { executors: {}, slots: {} } : readExpertRegistry(localPath, true);
  const workersEnabled = local.workersEnabled ?? base.workersEnabled ?? false;
  const isSingleInstance = role === "director" || role === "visual_reviewer";
  const requiresMultimodal = role === "visual_reviewer";
  const baseBinding = registryEntry(base.slots, role);
  const localBinding = registryEntry(local.slots, role);
  const localReplace = localBinding.mergeStrategy === "replace";
  const baseAdapterSource = Array.isArray(baseBinding.adapters)
    ? baseBinding.adapters
    : baseBinding.candidates;
  const localAdapterSource = Array.isArray(localBinding.adapters)
    ? localBinding.adapters
    : localBinding.candidates;
  const registeredDesc = isSingleInstance ? undefined : defaultWorkerRoleSlotRegistry.get(role);
  const workerFallbackAdapters =
    !isSingleInstance &&
    !Array.isArray(baseBinding.adapters) &&
    !Array.isArray(baseBinding.candidates)
      ? mergeSlotCandidates(base.workersAdapters, local.workersAdapters)
      : [];
  const mergedCandidates =
    localReplace && Array.isArray(localAdapterSource)
      ? mergeSlotCandidates([], localAdapterSource)
      : mergeSlotCandidates(
          Array.isArray(baseAdapterSource) && baseAdapterSource.length > 0
            ? baseAdapterSource
            : workerFallbackAdapters,
          localAdapterSource,
        );
  const binding: Record<string, unknown> = {
    ...(localReplace ? {} : baseBinding),
    ...localBinding,
    ...(mergedCandidates.length > 0 ? { candidates: mergedCandidates } : {}),
  };

  const slotEnabled = typeof binding.enabled === "boolean" ? binding.enabled : true;
  const parsedCandidates = z
    .array(PlatformExpertSlotCandidateSchema)
    .safeParse(binding.candidates ?? []);
  if (!parsedCandidates.success) {
    throw new Error(`Invalid candidate entries for the '${role}' slot.`);
  }
  const parsedBindingLastUsed =
    binding.lastUsed !== undefined
      ? RoleAdapterSelectionSchema.safeParse(binding.lastUsed)
      : undefined;
  const workersLastUsed = local.workersLastUsed ?? base.workersLastUsed;
  const workerFirstSlot = !isSingleInstance ? workersLastUsed?.allocationSet?.[0] : undefined;
  const bindingExplicitPrimary =
    typeof binding.primary === "string" && binding.primary.trim()
      ? binding.primary.trim()
      : undefined;
  const effectiveLastUsed: RoleAdapterSelection | undefined = parsedBindingLastUsed?.success
    ? parsedBindingLastUsed.data
    : workerFirstSlot &&
        (!bindingExplicitPrimary || bindingExplicitPrimary === workerFirstSlot.adapterId)
      ? {
          adapterId: workerFirstSlot.adapterId,
          candidateId: workerFirstSlot.candidateId,
          model: workerFirstSlot.model,
          effort: workerFirstSlot.effort,
          updatedAt: workersLastUsed?.updatedAt,
        }
      : undefined;
  const rawPrimary =
    options.executorOverride ??
    effectiveLastUsed?.adapterId ??
    bindingExplicitPrimary ??
    options.defaultPrimary ??
    "deterministic-local";
  const rawFallback =
    options.fallbackOverride === null
      ? undefined
      : (options.fallbackOverride ??
        (typeof binding.fallback === "string" && binding.fallback.trim()
          ? binding.fallback.trim()
          : undefined));
  const rawSkills =
    options.skillsOverride ??
    (Array.isArray(binding.skills)
      ? binding.skills.filter((s): s is string => typeof s === "string" && s.trim().length > 0)
      : [...(registeredDesc?.defaultSkills ?? [])]);
  const rawMcps = Array.isArray(binding.mcps)
    ? binding.mcps.filter((s): s is string => typeof s === "string" && s.trim().length > 0)
    : [];
  const timeoutSec =
    options.timeoutSecOverride ??
    (typeof binding.timeoutSec === "number" && Number.isFinite(binding.timeoutSec)
      ? Math.max(10, Math.min(900, Math.round(binding.timeoutSec)))
      : (registeredDesc?.defaultTimeoutSec ?? 180));
  const maxRetries =
    typeof binding.maxRetries === "number" && Number.isFinite(binding.maxRetries)
      ? Math.max(0, Math.min(3, Math.round(binding.maxRetries)))
      : 1;
  const maxConcurrency = isSingleInstance
    ? 1
    : typeof binding.maxConcurrency === "number" && Number.isFinite(binding.maxConcurrency)
      ? Math.max(1, Math.min(16, Math.round(binding.maxConcurrency)))
      : (options.defaultMaxConcurrency ?? registeredDesc?.defaultMaxConcurrency ?? 4);

  if (isSingleInstance) {
    const validated = PlatformExpertSlotConfigSchema.safeParse({
      ...binding,
      role,
      enabled: slotEnabled,
      primary: rawPrimary,
      fallback: rawFallback,
      candidates: parsedCandidates.data,
      skills: rawSkills,
      mcps: rawMcps,
      timeoutSec,
      maxRetries,
      maxConcurrency: 1,
      zeroMcpDefault: true,
      requiresMultimodal,
    });
    if (!validated.success) throw new Error(`Invalid settings for the '${role}' expert slot.`);
  }

  function resolveExecutorEntry(id: string): {
    kind: PlatformExecutorKind;
    enabled: boolean;
    binary?: string;
    model?: string;
    effort?: string;
    extraArgs: string[];
    passEnv?: string[];
    apiBaseUrl?: string;
    apiKeyEnv?: string;
  } {
    const entry = { ...registryEntry(base.executors, id), ...registryEntry(local.executors, id) };
    const candidateKind = typeof entry.kind === "string" ? entry.kind : id.replaceAll("-", "_");
    const kind = PlatformExecutorKindSchema.safeParse(candidateKind);
    if (
      !kind.success ||
      (!registry.has(kind.data) &&
        !/^(?:codex|claude|agy)_cli$|^builtin_api$|^deterministic_local$/.test(kind.data))
    ) {
      throw new Error(
        `No valid executor kind configured for executor '${id}' ('${candidateKind}').`,
      );
    }
    return {
      kind: kind.data,
      enabled: entry.enabled !== false,
      binary: typeof entry.binary === "string" ? entry.binary : undefined,
      model: normalizeExecutorModel(
        typeof entry.currentModel === "string"
          ? entry.currentModel
          : typeof entry.model === "string"
            ? entry.model
            : undefined,
      ),
      effort: normalizeExecutorEffort(
        typeof entry.currentEffort === "string"
          ? entry.currentEffort
          : typeof entry.effort === "string"
            ? entry.effort
            : undefined,
      ),
      extraArgs: Array.isArray(entry.extraArgs)
        ? entry.extraArgs.filter((a): a is string => typeof a === "string")
        : [],
      passEnv: Array.isArray(entry.passEnv)
        ? entry.passEnv.filter((a): a is string => typeof a === "string")
        : undefined,
      apiBaseUrl: typeof entry.apiBaseUrl === "string" ? entry.apiBaseUrl : undefined,
      apiKeyEnv: typeof entry.apiKeyEnv === "string" ? entry.apiKeyEnv : undefined,
    };
  }

  // Keep adapters and candidates strictly in declared registration order (no invented priority weights).
  const resolvedCandidates: ResolvedPlatformExpertCandidate[] = parsedCandidates.data.map(
    (candidate) => {
      const exec = resolveExecutorEntry(candidate.executorId);
      const effectiveEnabled = slotEnabled && candidate.enabled && exec.enabled;
      const candidateModel = normalizeExecutorModel(candidate.currentModel ?? candidate.model);
      const candidateEffort = normalizeExecutorEffort(candidate.currentEffort ?? candidate.effort);
      const effectiveModel = resolveEffectiveAdapterModel({
        candidateCurrentModel: candidateModel,
        executorCurrentModel: exec.model,
      }).model;
      const effectiveEffort = resolveEffectiveAdapterEffort({
        candidateCurrentEffort: candidateEffort,
        executorCurrentEffort: exec.effort,
      }).effort;
      const cid = candidate.candidateId?.trim() || candidate.executorId;
      return {
        ...candidate,
        candidateId: cid,
        currentModel: candidateModel ?? candidate.currentModel,
        currentEffort: candidateEffort ?? candidate.currentEffort,
        model: candidateModel,
        effort: candidateEffort,
        kind: exec.kind,
        executorEnabled: exec.enabled,
        effectiveEnabled,
        effectiveModel,
        effectiveEffort,
        modelFamily: inferModelFamily(effectiveModel, exec.kind),
        multimodalSupported: executorSupportsMultimodal(exec.kind, registry),
      };
    },
  );

  const enabledCandidates = resolvedCandidates.filter((c) => c.effectiveEnabled);
  const availableCandidateIds = enabledCandidates.map((c) => c.candidateId);
  const availableExecutorIds = [...new Set(enabledCandidates.map((c) => c.executorId))];

  const findCandidateByIdOrExecutor = (
    cid?: string,
    execId?: string,
  ): ResolvedPlatformExpertCandidate | undefined => {
    if (cid) {
      const exact = resolvedCandidates.find((c) => c.candidateId === cid);
      if (exact) return exact;
    }
    if (execId) {
      return (
        resolvedCandidates.find((c) => c.executorId === execId && c.effectiveEnabled) ??
        resolvedCandidates.find((c) => c.executorId === execId)
      );
    }
    return undefined;
  };

  const rawPrimaryCandidateId =
    options.candidateIdOverride ??
    effectiveLastUsed?.candidateId ??
    (typeof binding.primaryCandidateId === "string" && binding.primaryCandidateId.trim()
      ? binding.primaryCandidateId.trim()
      : undefined);
  const rawFallbackCandidateId =
    options.fallbackOverride === null
      ? undefined
      : typeof binding.fallbackCandidateId === "string" && binding.fallbackCandidateId.trim()
        ? binding.fallbackCandidateId.trim()
        : undefined;

  let selectionSource: RoleSelectionSource =
    options.executorOverride || options.candidateIdOverride
      ? "call_override"
      : effectiveLastUsed
        ? "role_last_used"
        : "explicit_primary";
  let selectionWarning: string | undefined;

  let primaryCandidate = options.executorOverride
    ? findCandidateByIdOrExecutor(options.candidateIdOverride, options.executorOverride)
    : findCandidateByIdOrExecutor(rawPrimaryCandidateId, rawPrimary);
  let primary = options.executorOverride ?? primaryCandidate?.executorId ?? rawPrimary;
  let primaryCandidateId = primaryCandidate?.candidateId;
  let fallbackCandidate = findCandidateByIdOrExecutor(rawFallbackCandidateId, rawFallback);
  let fallback =
    options.fallbackOverride === null
      ? undefined
      : (options.fallbackOverride ?? fallbackCandidate?.executorId ?? rawFallback);
  let fallbackCandidateId = fallbackCandidate?.candidateId;

  const isEffectiveForSlot = (id: string, cid?: string): boolean => {
    const exec = resolveExecutorEntry(id);
    if (!exec.enabled) return false;
    const candidate = findCandidateByIdOrExecutor(cid, id);
    return candidate ? candidate.enabled : true;
  };

  if (
    !options.executorOverride &&
    !options.candidateIdOverride &&
    resolvedCandidates.length > 0 &&
    !isEffectiveForSlot(primary, primaryCandidateId)
  ) {
    // Never invent priority weights when the active/lastUsed adapter is disabled:
    // only step to an explicitly configured enabled fallback; otherwise surface available choices clearly.
    if (fallback && isEffectiveForSlot(fallback, fallbackCandidateId)) {
      selectionWarning = `Active selection '${primaryCandidateId ?? primary}' is disabled; using explicit fallback '${fallbackCandidateId ?? fallback}'.`;
      selectionSource = "explicit_fallback";
      primaryCandidate =
        fallbackCandidate ?? findCandidateByIdOrExecutor(fallbackCandidateId, fallback);
      primary = primaryCandidate?.executorId ?? fallback;
      primaryCandidateId = primaryCandidate?.candidateId;
      fallbackCandidate = undefined;
      fallback = undefined;
      fallbackCandidateId = undefined;
    } else {
      selectionSource = "last_used_unavailable";
      selectionWarning =
        enabledCandidates.length > 0
          ? `Last-used adapter '${primaryCandidateId ?? primary}' is disabled for '${role}'. Enabled choices available: ${availableCandidateIds.join(", ")}. Switch explicitly instead of relying on implicit weights.`
          : `No enabled adapters remain for role '${role}'.`;
    }
  }

  const primaryInfo = resolveExecutorEntry(primary);
  const primaryEnabled =
    slotEnabled && primaryInfo.enabled && (primaryCandidate ? primaryCandidate.enabled : true);
  const fallbackInfo = fallback ? resolveExecutorEntry(fallback) : undefined;
  const lastUsedMatchesPrimary =
    selectionSource === "role_last_used" &&
    effectiveLastUsed !== undefined &&
    effectiveLastUsed.adapterId === primary;
  const effectiveModel = resolveEffectiveAdapterModel({
    callModel: lastUsedMatchesPrimary ? effectiveLastUsed.model : undefined,
    candidateCurrentModel: primaryCandidate?.currentModel ?? primaryCandidate?.model,
    executorCurrentModel: primaryInfo.model,
  }).model;
  const effectiveEffort = resolveEffectiveAdapterEffort({
    callEffort: lastUsedMatchesPrimary ? effectiveLastUsed.effort : undefined,
    candidateCurrentEffort: primaryCandidate?.currentEffort ?? primaryCandidate?.effort,
    executorCurrentEffort: primaryInfo.effort,
  }).effort;

  return {
    role,
    enabled: slotEnabled,
    workersEnabled,
    primary,
    ...(primaryCandidateId ? { primaryCandidateId } : {}),
    primaryKind: primaryInfo.kind,
    primaryEnabled,
    primaryBinary: primaryInfo.binary,
    primaryExtraArgs: primaryInfo.extraArgs,
    primaryPassEnv: primaryInfo.passEnv,
    primaryApiBaseUrl: primaryInfo.apiBaseUrl,
    primaryApiKeyEnv: primaryInfo.apiKeyEnv,
    effectiveModel,
    effectiveEffort,
    modelFamily: inferModelFamily(effectiveModel, primaryInfo.kind),
    ...(effectiveLastUsed ? { lastUsed: effectiveLastUsed } : {}),
    selectionSource,
    ...(selectionWarning ? { selectionWarning } : {}),
    ...(fallback === undefined
      ? {}
      : {
          fallback,
          ...(fallbackCandidateId ? { fallbackCandidateId } : {}),
          fallbackKind: fallbackInfo!.kind,
        }),
    adapters: resolvedCandidates,
    candidates: resolvedCandidates,
    availableCandidateIds,
    availableExecutorIds,
    timeoutSec,
    maxRetries,
    skills: rawSkills,
    mcps: rawMcps,
    maxConcurrency,
    zeroMcpDefault: true,
    requiresMultimodal,
    multimodalSupported: executorSupportsMultimodal(primaryInfo.kind, registry),
  };
}

export function loadPlatformExpertSlotConfig(options: {
  repoRoot: string;
  role: PlatformExpertRole;
  configPath?: string;
  candidateIdOverride?: string;
  executorOverride?: string;
  fallbackOverride?: string | null;
  skillsOverride?: string[];
  timeoutSecOverride?: number;
  registry?: RoleExecutorRegistry;
}): ResolvedPlatformExpertSlot {
  const resolved = loadPlatformRoleSlotConfig(options);
  return {
    ...resolved,
    role: options.role,
    maxConcurrency: 1,
    zeroMcpDefault: true,
  };
}

export interface ResolvedWorkerAllocationSlot {
  slotIndex: number;
  adapterId: string;
  candidateId?: string;
  kind: PlatformExecutorKind;
  enabled: boolean;
  binary?: string;
  model?: string;
  effort?: string;
  modelFamily?: string;
  extraArgs: string[];
  passEnv?: string[];
  apiBaseUrl?: string;
  apiKeyEnv?: string;
}

export interface RoleRosterAdapterSummary {
  adapterId: string;
  candidateId: string;
  kind: PlatformExecutorKind;
  enabled: boolean;
  model?: string | null;
  effort?: string | null;
  modelFamily?: string;
  supportsMultimodal: boolean;
}

export interface RoleExecutionRoster {
  selectionPolicy: "last_used_default_no_weights";
  director: {
    enabled: boolean;
    registeredAdapters: RoleRosterAdapterSummary[];
    lastUsed: RoleAdapterSelection;
    selectionSource: RoleSelectionSource;
    selectionWarning?: string;
  };
  visualReviewer: {
    enabled: boolean;
    requiresMultimodal: true;
    registeredAdapters: RoleRosterAdapterSummary[];
    lastUsed: RoleAdapterSelection;
    selectionSource: RoleSelectionSource;
    selectionWarning?: string;
  };
  workers: {
    enabled: boolean;
    registeredAdapters: RoleRosterAdapterSummary[];
    lastUsed: WorkerLastUsedSelection;
    allocationSummary: string;
  };
  userPromptHint: string;
}

export interface RoleModelCatalogReport {
  executors: Record<
    string,
    PlatformExecutorModelCatalog & {
      enabled: boolean;
      currentModel?: string | null;
      currentEffort?: string | null;
      effectiveModel?: string;
      effectiveEffort?: string;
      modelFamily?: string;
    }
  >;
  roles: {
    brain: { enabled: boolean; count: number; ids: string[] };
    director: ResolvedPlatformRoleSlot;
    visualReviewer: ResolvedPlatformRoleSlot;
    workers: {
      enabled: boolean;
      adapters: ResolvedPlatformExpertCandidate[];
      lastUsed: WorkerLastUsedSelection;
      slots: Record<string, ResolvedPlatformRoleSlot>;
    };
  };
  roster: RoleExecutionRoster;
}

/**
 * Resolves the concrete Worker concurrent allocation set (each slot bound to a specific
 * adapter + annotated model + reasoning effort) from the Worker role interface's `lastUsed`
 * or an explicit per-run override.
 */
export function resolveWorkerAllocationSet(options: {
  repoRoot: string;
  configPath?: string;
  role?: PlatformSlotRole;
  allocationOverride?: WorkerAllocationSlot[];
  maxConcurrencyOverride?: number;
  requireWorkersEnabled?: boolean;
  registry?: RoleExecutorRegistry;
}): {
  workersEnabled: boolean;
  concurrency: number;
  source: "call_override" | "role_last_used" | "slot_default";
  allocationSet: ResolvedWorkerAllocationSlot[];
} {
  const registry = options.registry ?? defaultRoleExecutorRegistry;
  const role = options.role ?? "shot_coder";
  const filename = path.resolve(options.repoRoot, options.configPath ?? "agentforge.plugins.json");
  const base = readExpertRegistry(filename, options.configPath === undefined);
  const localPath = resolveLocalPluginOverridePath(filename);
  const local =
    localPath === filename ? { executors: {}, slots: {} } : readExpertRegistry(localPath, true);
  const workersEnabled = local.workersEnabled ?? base.workersEnabled ?? false;
  if (options.requireWorkersEnabled && !workersEnabled) {
    throw new ResourceDisabledError("roles.workers", "enabled");
  }
  const slot = loadPlatformRoleSlotConfig({
    repoRoot: options.repoRoot,
    role,
    configPath: options.configPath,
    registry,
  });
  const workersLastUsed = local.workersLastUsed ?? base.workersLastUsed;
  const rawAdapters = mergeSlotCandidates(base.workersAdapters, local.workersAdapters);
  const parsedRoleAdapters = z.array(PlatformExpertSlotCandidateSchema).safeParse(rawAdapters);
  const roleAdapters = parsedRoleAdapters.success ? parsedRoleAdapters.data : [];

  let source: "call_override" | "role_last_used" | "slot_default" = "slot_default";
  let rawSet: WorkerAllocationSlot[];
  if (options.allocationOverride && options.allocationOverride.length > 0) {
    source = "call_override";
    rawSet = options.allocationOverride.map((entry, idx) =>
      WorkerAllocationSlotSchema.parse({ ...entry, slotIndex: idx }),
    );
  } else if (workersLastUsed?.allocationSet?.length) {
    source = "role_last_used";
    rawSet = workersLastUsed.allocationSet;
  } else {
    const count = Math.max(1, Math.min(16, options.maxConcurrencyOverride ?? slot.maxConcurrency));
    rawSet = Array.from({ length: count }, (_, idx) => ({
      slotIndex: idx,
      adapterId: slot.primary,
      candidateId: slot.primaryCandidateId,
      model: slot.effectiveModel ?? null,
      effort: (slot.effectiveEffort as PlatformExecutorEffort | undefined) ?? null,
    }));
  }

  const effectiveLimit =
    options.maxConcurrencyOverride !== undefined
      ? Math.max(1, Math.min(16, Math.round(options.maxConcurrencyOverride)))
      : rawSet.length;
  const sliced = rawSet.slice(0, effectiveLimit);

  const resolved: ResolvedWorkerAllocationSlot[] = sliced.map((entry, idx) => {
    const execRaw = {
      ...registryEntry(base.executors, entry.adapterId),
      ...registryEntry(local.executors, entry.adapterId),
    };
    const kindParsed = PlatformExecutorKindSchema.safeParse(
      typeof execRaw.kind === "string" ? execRaw.kind : entry.adapterId.replaceAll("-", "_"),
    );
    if (!kindParsed.success) {
      throw new Error(`Unknown executor kind for worker allocation adapter '${entry.adapterId}'.`);
    }
    const execEnabled = execRaw.enabled !== false;
    const roleAdapter =
      roleAdapters.find(
        (a) =>
          (entry.candidateId && (a.candidateId ?? a.executorId) === entry.candidateId) ||
          a.executorId === entry.adapterId,
      ) ??
      slot.candidates.find(
        (c) =>
          (entry.candidateId && c.candidateId === entry.candidateId) ||
          c.executorId === entry.adapterId,
      );
    const adapterEnabled = roleAdapter ? roleAdapter.enabled !== false : true;
    const enabled = execEnabled && adapterEnabled;
    if (!enabled) {
      throw new ResourceDisabledError("roles.workers.allocationSet", entry.adapterId);
    }
    const execModel = normalizeExecutorModel(
      typeof execRaw.currentModel === "string"
        ? execRaw.currentModel
        : typeof execRaw.model === "string"
          ? execRaw.model
          : undefined,
    );
    const execEffort = normalizeExecutorEffort(
      typeof execRaw.currentEffort === "string"
        ? execRaw.currentEffort
        : typeof execRaw.effort === "string"
          ? execRaw.effort
          : undefined,
    );
    const model = resolveEffectiveAdapterModel({
      callModel: entry.model,
      candidateCurrentModel: roleAdapter?.currentModel ?? roleAdapter?.model,
      executorCurrentModel: execModel,
    }).model;
    const effort = resolveEffectiveAdapterEffort({
      callEffort: entry.effort,
      candidateCurrentEffort: roleAdapter?.currentEffort ?? roleAdapter?.effort,
      executorCurrentEffort: execEffort,
    }).effort;
    return {
      slotIndex: idx,
      adapterId: entry.adapterId,
      candidateId: entry.candidateId ?? roleAdapter?.candidateId ?? entry.adapterId,
      kind: kindParsed.data,
      enabled,
      binary: typeof execRaw.binary === "string" ? execRaw.binary : undefined,
      model,
      effort,
      modelFamily: inferModelFamily(model, kindParsed.data),
      extraArgs: Array.isArray(execRaw.extraArgs)
        ? execRaw.extraArgs.filter((a): a is string => typeof a === "string")
        : [],
      passEnv: Array.isArray(execRaw.passEnv)
        ? execRaw.passEnv.filter((a): a is string => typeof a === "string")
        : undefined,
      apiBaseUrl: typeof execRaw.apiBaseUrl === "string" ? execRaw.apiBaseUrl : undefined,
      apiKeyEnv: typeof execRaw.apiKeyEnv === "string" ? execRaw.apiKeyEnv : undefined,
    };
  });

  return {
    workersEnabled,
    concurrency: resolved.length,
    source,
    allocationSet: resolved,
  };
}

/**
 * Builds the transparent 3-built-in-role execution roster shown to users alongside Phase-1
 * proposals so users always see enabled adapters, annotated model/effort, and last-used defaults.
 */
export function buildRoleExecutionRoster(options: {
  repoRoot: string;
  configPath?: string;
  registry?: RoleExecutorRegistry;
}): RoleExecutionRoster {
  const registry = options.registry ?? defaultRoleExecutorRegistry;
  const filename = path.resolve(options.repoRoot, options.configPath ?? "agentforge.plugins.json");
  const base = readExpertRegistry(filename, options.configPath === undefined);
  const localPath = resolveLocalPluginOverridePath(filename);
  const local =
    localPath === filename ? { executors: {}, slots: {} } : readExpertRegistry(localPath, true);

  const directorSlot = loadPlatformRoleSlotConfig({
    repoRoot: options.repoRoot,
    role: "director",
    configPath: options.configPath,
    registry,
  });
  const reviewerSlot = loadPlatformRoleSlotConfig({
    repoRoot: options.repoRoot,
    role: "visual_reviewer",
    configPath: options.configPath,
    registry,
  });
  const shotSlot = loadPlatformRoleSlotConfig({
    repoRoot: options.repoRoot,
    role: "shot_coder",
    configPath: options.configPath,
    registry,
  });

  const toAdapterSummary = (c: ResolvedPlatformExpertCandidate): RoleRosterAdapterSummary => ({
    adapterId: c.executorId,
    candidateId: c.candidateId,
    kind: c.kind,
    enabled: c.effectiveEnabled,
    model: c.effectiveModel ?? c.currentModel ?? null,
    effort: c.effectiveEffort ?? c.currentEffort ?? null,
    modelFamily: c.modelFamily,
    supportsMultimodal: c.multimodalSupported,
  });

  // Resolve top-level workers.adapters if configured, falling back to shot_coder candidates
  const rawWorkerAdapters = mergeSlotCandidates(base.workersAdapters, local.workersAdapters);
  const parsedWorkerAdapters = z
    .array(PlatformExpertSlotCandidateSchema)
    .safeParse(rawWorkerAdapters);
  const workerAdapterSummaries: RoleRosterAdapterSummary[] =
    parsedWorkerAdapters.success && parsedWorkerAdapters.data.length > 0
      ? parsedWorkerAdapters.data.map((entry) => {
          const execRaw = {
            ...registryEntry(base.executors, entry.executorId),
            ...registryEntry(local.executors, entry.executorId),
          };
          const kind =
            typeof execRaw.kind === "string"
              ? (execRaw.kind as PlatformExecutorKind)
              : (entry.executorId.replaceAll("-", "_") as PlatformExecutorKind);
          const model = resolveEffectiveAdapterModel({
            candidateCurrentModel: entry.currentModel ?? entry.model,
            executorCurrentModel:
              typeof execRaw.currentModel === "string"
                ? execRaw.currentModel
                : typeof execRaw.model === "string"
                  ? execRaw.model
                  : undefined,
          }).model;
          const effort = resolveEffectiveAdapterEffort({
            candidateCurrentEffort: entry.currentEffort ?? entry.effort,
            executorCurrentEffort:
              typeof execRaw.currentEffort === "string"
                ? execRaw.currentEffort
                : typeof execRaw.effort === "string"
                  ? execRaw.effort
                  : undefined,
          }).effort;
          return {
            adapterId: entry.executorId,
            candidateId: entry.candidateId?.trim() || entry.executorId,
            kind,
            enabled: entry.enabled !== false && execRaw.enabled !== false,
            model: model ?? null,
            effort: effort ?? null,
            modelFamily: inferModelFamily(model, kind),
            supportsMultimodal: executorSupportsMultimodal(kind, registry),
          };
        })
      : shotSlot.candidates.map(toAdapterSummary);

  const workersLastUsedRaw = local.workersLastUsed ?? base.workersLastUsed;
  const workerLastUsed: WorkerLastUsedSelection = workersLastUsedRaw ?? {
    concurrency: shotSlot.maxConcurrency,
    allocationSet: Array.from({ length: shotSlot.maxConcurrency }, (_, idx) => ({
      slotIndex: idx,
      adapterId: shotSlot.primary,
      candidateId: shotSlot.primaryCandidateId,
      model: shotSlot.effectiveModel ?? null,
      effort: (shotSlot.effectiveEffort as PlatformExecutorEffort | undefined) ?? null,
    })),
  };

  const countBySpec = new Map<string, number>();
  for (const s of workerLastUsed.allocationSet) {
    const label = `${s.adapterId} (${s.model ?? "adapter-default"} / ${s.effort ?? "default"})`;
    countBySpec.set(label, (countBySpec.get(label) ?? 0) + 1);
  }
  const allocationSummary = [...countBySpec.entries()]
    .map(([label, n]) => `${n} × ${label}`)
    .join(" + ");

  const directorLastUsed: RoleAdapterSelection = directorSlot.lastUsed ?? {
    adapterId: directorSlot.primary,
    candidateId: directorSlot.primaryCandidateId,
    model: directorSlot.effectiveModel ?? null,
    effort: (directorSlot.effectiveEffort as PlatformExecutorEffort | undefined) ?? null,
  };
  const reviewerLastUsed: RoleAdapterSelection = reviewerSlot.lastUsed ?? {
    adapterId: reviewerSlot.primary,
    candidateId: reviewerSlot.primaryCandidateId,
    model: reviewerSlot.effectiveModel ?? null,
    effort: (reviewerSlot.effectiveEffort as PlatformExecutorEffort | undefined) ?? null,
  };

  return {
    selectionPolicy: "last_used_default_no_weights",
    director: {
      enabled: directorSlot.enabled,
      registeredAdapters: directorSlot.candidates.map(toAdapterSummary),
      lastUsed: directorLastUsed,
      selectionSource: directorSlot.selectionSource,
      ...(directorSlot.selectionWarning ? { selectionWarning: directorSlot.selectionWarning } : {}),
    },
    visualReviewer: {
      enabled: reviewerSlot.enabled,
      requiresMultimodal: true,
      registeredAdapters: reviewerSlot.candidates.map(toAdapterSummary),
      lastUsed: reviewerLastUsed,
      selectionSource: reviewerSlot.selectionSource,
      ...(reviewerSlot.selectionWarning ? { selectionWarning: reviewerSlot.selectionWarning } : {}),
    },
    workers: {
      enabled: local.workersEnabled ?? base.workersEnabled ?? false,
      registeredAdapters: workerAdapterSummaries,
      lastUsed: workerLastUsed,
      allocationSummary,
    },
    userPromptHint:
      "当前内置三角色默认沿用上次使用选择（不按平台比重重选）：Director / Visual Reviewer 沿用各自 lastUsed，Worker 按 lastUsed.allocationSet 并发分配集执行；如需本次切换任意角色适配器、模型、思考强度或并发分配集，请直接指定。",
  };
}

/**
 * Inspects live model catalogs from all configured Layer-1 executor plugins and resolves
 * current annotated models & available model choices across all four top-level roles.
 */
export async function listRoleModelCatalog(options: {
  repoRoot: string;
  configPath?: string;
  probeContext?: ExecutorPluginProbeContext;
  registry?: RoleExecutorRegistry;
}): Promise<RoleModelCatalogReport> {
  const registry = options.registry ?? defaultRoleExecutorRegistry;
  const loaded = loadRootPluginRegistry(options.repoRoot, {
    configPath: options.configPath,
    hydrateContext: false,
  });
  const config = loaded.config;
  const allExecutors = config.executors ?? config.workers.executors;
  const executors: RoleModelCatalogReport["executors"] = {};
  for (const [id, def] of Object.entries(allExecutors)) {
    const runtimeDef: RoleExecutorRuntimeDef = {
      id,
      kind: def.kind,
      enabled: def.enabled,
      binary: def.binary,
      currentModel: def.currentModel ?? def.model ?? null,
      currentEffort: def.currentEffort ?? def.effort ?? null,
      model: def.currentModel ?? def.model,
      effort: def.currentEffort ?? def.effort,
      modelFamily: def.modelFamily,
      apiBaseUrl: def.apiBaseUrl,
      apiKeyEnv: def.apiKeyEnv,
      passEnv: def.passEnv,
      extraArgs: def.extraArgs,
      tier: def.tier,
      maxConcurrency: def.maxConcurrency,
    };
    const catalog = await registry.listModels(runtimeDef, options.probeContext);
    const resolved = resolveEffectiveAdapterModel({
      executorCurrentModel: def.currentModel ?? def.model,
      probedDefaultModel: catalog.defaultModel,
    });
    const resolvedEffort = resolveEffectiveAdapterEffort({
      executorCurrentEffort: def.currentEffort ?? def.effort,
      probedDefaultEffort: catalog.defaultEffort,
    });
    executors[id] = {
      ...catalog,
      enabled: def.enabled,
      currentModel: def.currentModel ?? def.model ?? null,
      currentEffort: def.currentEffort ?? def.effort ?? null,
      effectiveModel: resolved.model,
      effectiveEffort: resolvedEffort.effort,
      modelFamily: def.modelFamily ?? inferModelFamily(resolved.model, def.kind),
    };
  }
  const loadSlot = (role: PlatformSlotRole) =>
    loadPlatformRoleSlotConfig({
      repoRoot: options.repoRoot,
      role,
      configPath: options.configPath,
      registry,
    });
  const brainEntries = config.roles?.brain?.entries ?? config.brains;
  const dynamicWorkerSlotIds = collectWorkerSlotIds(
    config.roles?.workers?.slots,
    config.workers.slots,
  );
  const workerSlots: Record<string, ResolvedPlatformRoleSlot> = Object.fromEntries(
    dynamicWorkerSlotIds.map((roleId) => [roleId, loadSlot(roleId)]),
  );
  const roster = buildRoleExecutionRoster({
    repoRoot: options.repoRoot,
    configPath: options.configPath,
    registry,
  });
  return {
    executors,
    roles: {
      brain: {
        enabled: config.roles?.brain?.enabled ?? true,
        count: brainEntries.length,
        ids: brainEntries.map((b) => b.id),
      },
      director: loadSlot("director"),
      visualReviewer: loadSlot("visual_reviewer"),
      workers: {
        enabled: config.roles?.workers?.enabled ?? config.workers.enabled,
        adapters: workerSlots.shot_coder?.adapters ?? [],
        lastUsed: roster.workers.lastUsed,
        slots: workerSlots,
      },
    },
    roster,
  };
}

/**
 * Explicit model switching API (probe-on-switch, persist-on-success):
 * Validates the target model via the Layer-1 executor plugin's probe/catalog first;
 * ONLY when validation succeeds does it atomically write `currentModel` (and optional
 * `currentEffort`) into the registry override so all subsequent launches default to it.
 */
export async function switchRoleModel(options: {
  repoRoot: string;
  configPath?: string;
  target?: PluginSaveTarget;
  request: RoleModelSwitchRequest;
  probeContext?: ExecutorPluginProbeContext;
  registry?: RoleExecutorRegistry;
}): Promise<RoleModelSwitchResult> {
  const req = RoleModelSwitchRequestSchema.parse(options.request);
  const registry = options.registry ?? defaultRoleExecutorRegistry;
  const loaded = loadRootPluginRegistry(options.repoRoot, {
    configPath: options.configPath,
    hydrateContext: false,
  });
  const config = structuredClone(loaded.config);
  const allExecutors = config.executors ?? config.workers.executors;

  const getRoleBinding = (role: PlatformSlotRole): RegistryRoleBinding | undefined => {
    if (role === "director") return config.roles?.director ?? config.workers.slots?.director;
    if (role === "visual_reviewer") {
      return config.roles?.visualReviewer ?? config.workers.slots?.visual_reviewer;
    }
    return config.roles?.workers?.slots?.[role] ?? config.workers.slots?.[role];
  };

  // Scope: worker_allocation_set — probe EVERY slot's adapter + model + effort before writing!
  if (req.scope === "worker_allocation_set") {
    const rawSlots = req.allocationSet ?? [];
    const validatedSlots: WorkerAllocationSlot[] = [];
    const probeDetails: string[] = [];
    let firstExecutorId = rawSlots[0]?.adapterId ?? "codex-cli";
    let firstKind: PlatformExecutorKind = "codex_cli";
    let firstModel = "unresolved";
    let firstEffort: PlatformExecutorEffort | undefined;
    let firstAvailableModels: string[] = [];

    for (let i = 0; i < rawSlots.length; i++) {
      const slotReq = rawSlots[i]!;
      const adapterId = slotReq.adapterId.trim();
      if (!Object.hasOwn(allExecutors, adapterId)) {
        return RoleModelSwitchResultSchema.parse({
          ok: false,
          scope: req.scope,
          executorId: adapterId,
          kind: "codex_cli",
          currentModel: slotReq.model ?? "unresolved",
          supportsMultimodal: false,
          probeDetail: `Allocation slot #${i}: unknown executor adapter '${adapterId}'.`,
          availableModels: [],
        });
      }
      const execDef = allExecutors[adapterId]!;
      if (execDef.enabled === false) {
        throw new ResourceDisabledError("executors", adapterId);
      }
      const workerAdapterEntry = config.roles?.workers?.adapters?.find(
        (a) => a.executorId === adapterId,
      );
      if (workerAdapterEntry && workerAdapterEntry.enabled === false) {
        throw new ResourceDisabledError("roles.workers.adapters", adapterId);
      }
      const targetModel = normalizeExecutorModel(
        slotReq.model ??
          workerAdapterEntry?.currentModel ??
          workerAdapterEntry?.model ??
          execDef.currentModel ??
          execDef.model,
      );
      const targetEffort = normalizeExecutorEffort(
        slotReq.effort ??
          workerAdapterEntry?.currentEffort ??
          workerAdapterEntry?.effort ??
          execDef.currentEffort ??
          execDef.effort,
      );
      const runtimeDef: RoleExecutorRuntimeDef = {
        id: adapterId,
        kind: execDef.kind,
        enabled: execDef.enabled,
        binary: execDef.binary,
        currentModel: targetModel ?? execDef.currentModel ?? execDef.model ?? null,
        currentEffort: targetEffort ?? execDef.currentEffort ?? execDef.effort ?? null,
        model: targetModel ?? execDef.currentModel ?? execDef.model,
        effort: targetEffort ?? execDef.currentEffort ?? execDef.effort,
        modelFamily: execDef.modelFamily,
        apiBaseUrl: execDef.apiBaseUrl,
        apiKeyEnv: execDef.apiKeyEnv,
        passEnv: execDef.passEnv,
        extraArgs: execDef.extraArgs,
        tier: execDef.tier,
        maxConcurrency: execDef.maxConcurrency,
      };
      const catalog = await registry.listModels(runtimeDef, {
        probeAgyCatalog: true,
        forceRefresh: true,
        ...options.probeContext,
      });
      const resolvedModelToProbe = targetModel ?? catalog.defaultModel;
      if (!resolvedModelToProbe) {
        return RoleModelSwitchResultSchema.parse({
          ok: false,
          scope: req.scope,
          executorId: adapterId,
          kind: execDef.kind,
          currentModel: "unresolved",
          supportsMultimodal: registry.supportsMultimodal(execDef.kind),
          probeDetail: `Allocation slot #${i} (${adapterId}): no model specified and no default model reported by adapter probe.`,
          availableModels: catalog.models.map((m) => m.id),
        });
      }
      const validation = await registry.validateModel(runtimeDef, resolvedModelToProbe, {
        probeAgyCatalog: true,
        forceRefresh: true,
        ...options.probeContext,
      });
      if (!validation.ok) {
        return RoleModelSwitchResultSchema.parse({
          ok: false,
          scope: req.scope,
          executorId: adapterId,
          kind: execDef.kind,
          currentModel: resolvedModelToProbe,
          supportsMultimodal: validation.supportsMultimodal,
          probeDetail: `Allocation slot #${i} (${adapterId}:${resolvedModelToProbe}) probe failed: ${validation.detail}`,
          availableModels: validation.availableModels,
        });
      }
      const resolvedEffort = normalizeExecutorEffort(targetEffort ?? validation.normalizedEffort);
      if (
        targetEffort &&
        validation.supportedEfforts?.length &&
        !validation.supportedEfforts.includes(targetEffort)
      ) {
        return RoleModelSwitchResultSchema.parse({
          ok: false,
          scope: req.scope,
          executorId: adapterId,
          kind: execDef.kind,
          currentModel: validation.normalizedModel ?? resolvedModelToProbe,
          supportsMultimodal: validation.supportsMultimodal,
          probeDetail: `Allocation slot #${i} (${adapterId}:${resolvedModelToProbe}): effort '${targetEffort}' not in supported efforts [${validation.supportedEfforts.join(", ")}].`,
          availableModels: validation.availableModels,
        });
      }
      const finalModel = validation.normalizedModel ?? resolvedModelToProbe;
      validatedSlots.push({
        slotIndex: i,
        adapterId,
        ...(slotReq.candidateId ? { candidateId: slotReq.candidateId } : {}),
        model: finalModel,
        ...(resolvedEffort ? { effort: resolvedEffort } : {}),
      });
      probeDetails.push(`slot#${i}=${adapterId}:${finalModel}(${resolvedEffort ?? "default"})`);
      if (i === 0) {
        firstExecutorId = adapterId;
        firstKind = execDef.kind;
        firstModel = finalModel;
        firstEffort = resolvedEffort;
        firstAvailableModels = validation.availableModels;
      }
    }

    const updatedAt = new Date().toISOString();
    const nextWorkerLastUsed: WorkerLastUsedSelection = {
      concurrency: validatedSlots.length,
      allocationSet: validatedSlots,
      updatedAt,
    };
    if (!config.roles) {
      config.roles = {
        brain: { enabled: true, entries: config.brains },
        workers: { enabled: config.workers.enabled, notes: config.workers.notes },
      };
    }
    if (!config.roles.workers) {
      config.roles.workers = { enabled: config.workers.enabled, notes: config.workers.notes };
    }
    config.roles.workers.lastUsed = nextWorkerLastUsed;
    // Mirror primary & concurrency onto all registered and configured worker sub-slots cleanly
    const subRoleIds = collectWorkerSlotIds(config.roles.workers.slots, config.workers.slots);
    for (const subRole of subRoleIds) {
      const subSlot = config.roles.workers.slots?.[subRole] ?? config.workers.slots?.[subRole];
      if (!subSlot) continue;
      subSlot.primary = firstExecutorId;
      subSlot.primaryCandidateId = validatedSlots[0]?.candidateId ?? firstExecutorId;
      subSlot.maxConcurrency = validatedSlots.length;
      if (config.roles.workers.slots) config.roles.workers.slots[subRole] = subSlot;
      if (config.workers.slots) config.workers.slots[subRole] = subSlot;
    }

    const saved = saveRootPluginRegistry(options.repoRoot, loaded.configPath, config, {
      target: options.target ?? "local",
    });
    return RoleModelSwitchResultSchema.parse({
      ok: true,
      scope: req.scope,
      executorId: firstExecutorId,
      kind: firstKind,
      currentModel: firstModel,
      ...(firstEffort ? { currentEffort: firstEffort } : {}),
      modelFamily: inferModelFamily(firstModel, firstKind),
      supportsMultimodal: registry.supportsMultimodal(firstKind),
      probeDetail: `Verified and persisted worker allocationSet (${validatedSlots.length} slots): ${probeDetails.join(", ")}`,
      persistedPath: saved.effectiveWritePath,
      availableModels: firstAvailableModels,
      lastUsedUpdated: true,
      allocationSet: validatedSlots,
    });
  }

  let targetExecutorId = req.executorId?.trim();
  let targetCandidateId = req.candidateId?.trim();
  let targetRole = req.role;
  let targetBinding: RegistryRoleBinding | undefined;
  let targetCandidateIndex = -1;

  if (req.scope === "role_candidate" || req.scope === "role_last_used") {
    if (!targetRole) {
      throw new Error(`role is required when scope='${req.scope}'.`);
    }
    targetBinding = getRoleBinding(targetRole);
    if (!targetBinding) {
      throw new Error(`Role slot '${targetRole}' is not configured in registry.`);
    }
    const candidates = targetBinding.candidates ?? [];
    if (targetCandidateId) {
      targetCandidateIndex = candidates.findIndex(
        (c) => (c.candidateId?.trim() || c.executorId) === targetCandidateId,
      );
      if (targetCandidateIndex >= 0) {
        targetExecutorId ??= candidates[targetCandidateIndex]!.executorId;
      }
    }
    if (targetCandidateIndex < 0 && targetExecutorId) {
      targetCandidateIndex = candidates.findIndex((c) => c.executorId === targetExecutorId);
    }
    if (targetCandidateIndex < 0 && !targetExecutorId) {
      targetExecutorId = targetBinding.lastUsed?.adapterId ?? targetBinding.primary;
      targetCandidateIndex = candidates.findIndex(
        (c) =>
          (targetBinding!.primaryCandidateId &&
            (c.candidateId?.trim() || c.executorId) === targetBinding!.primaryCandidateId) ||
          c.executorId === targetExecutorId,
      );
    }
    if (targetCandidateIndex >= 0) {
      const cand = candidates[targetCandidateIndex]!;
      targetCandidateId = cand.candidateId?.trim() || cand.executorId;
      targetExecutorId = cand.executorId;
    }
  } else {
    targetRole = undefined;
    if (!targetExecutorId) {
      throw new Error("executorId is required when scope='executor'.");
    }
  }

  if (!targetExecutorId || !Object.hasOwn(allExecutors, targetExecutorId)) {
    throw new Error(`Unknown executor '${targetExecutorId ?? ""}' in plugin registry.`);
  }
  const execDef = allExecutors[targetExecutorId]!;
  if (execDef.enabled === false) {
    throw new ResourceDisabledError("executors", targetExecutorId);
  }
  const requestedModel = req.model!.trim();

  const runtimeDef: RoleExecutorRuntimeDef = {
    id: targetExecutorId,
    kind: execDef.kind,
    enabled: execDef.enabled,
    binary: execDef.binary,
    currentModel: execDef.currentModel ?? execDef.model ?? null,
    currentEffort: req.effort ?? execDef.currentEffort ?? execDef.effort ?? null,
    model: execDef.currentModel ?? execDef.model,
    effort: req.effort ?? execDef.currentEffort ?? execDef.effort,
    modelFamily: execDef.modelFamily,
    apiBaseUrl: execDef.apiBaseUrl,
    apiKeyEnv: execDef.apiKeyEnv,
    passEnv: execDef.passEnv,
    extraArgs: execDef.extraArgs,
    tier: execDef.tier,
    maxConcurrency: execDef.maxConcurrency,
  };

  const validation = await registry.validateModel(runtimeDef, requestedModel, {
    probeAgyCatalog: true,
    forceRefresh: true,
    ...options.probeContext,
  });

  const previousModel =
    (req.scope === "role_candidate" || req.scope === "role_last_used") &&
    targetCandidateIndex >= 0 &&
    targetBinding?.candidates
      ? (targetBinding.candidates[targetCandidateIndex]!.currentModel ??
        targetBinding.candidates[targetCandidateIndex]!.model ??
        execDef.currentModel ??
        execDef.model ??
        null)
      : (execDef.currentModel ?? execDef.model ?? null);
  const previousEffort =
    (req.scope === "role_candidate" || req.scope === "role_last_used") &&
    targetCandidateIndex >= 0 &&
    targetBinding?.candidates
      ? (targetBinding.candidates[targetCandidateIndex]!.currentEffort ??
        targetBinding.candidates[targetCandidateIndex]!.effort ??
        execDef.currentEffort ??
        execDef.effort ??
        null)
      : (execDef.currentEffort ?? execDef.effort ?? null);

  if (!validation.ok) {
    return RoleModelSwitchResultSchema.parse({
      ok: false,
      scope: req.scope,
      ...(targetRole ? { role: targetRole } : {}),
      ...(targetCandidateId ? { candidateId: targetCandidateId } : {}),
      executorId: targetExecutorId,
      kind: execDef.kind,
      previousModel,
      currentModel: previousModel ?? requestedModel,
      previousEffort,
      currentEffort: previousEffort,
      modelFamily: inferModelFamily(previousModel ?? undefined, execDef.kind),
      supportsMultimodal: validation.supportsMultimodal,
      probeDetail: validation.detail,
      availableModels: validation.availableModels,
    });
  }

  if (
    req.effort &&
    validation.supportedEfforts?.length &&
    !validation.supportedEfforts.includes(req.effort)
  ) {
    return RoleModelSwitchResultSchema.parse({
      ok: false,
      scope: req.scope,
      ...(targetRole ? { role: targetRole } : {}),
      ...(targetCandidateId ? { candidateId: targetCandidateId } : {}),
      executorId: targetExecutorId,
      kind: execDef.kind,
      previousModel,
      currentModel: previousModel ?? requestedModel,
      previousEffort,
      currentEffort: previousEffort,
      modelFamily: inferModelFamily(previousModel ?? undefined, execDef.kind),
      supportsMultimodal: validation.supportsMultimodal,
      probeDetail: `Effort '${req.effort}' is not supported for '${targetExecutorId}:${validation.normalizedModel ?? requestedModel}' (supported: ${validation.supportedEfforts.join(", ")}).`,
      availableModels: validation.availableModels,
    });
  }

  if (targetRole === "visual_reviewer" && !validation.supportsMultimodal) {
    return RoleModelSwitchResultSchema.parse({
      ok: false,
      scope: req.scope,
      role: targetRole,
      ...(targetCandidateId ? { candidateId: targetCandidateId } : {}),
      executorId: targetExecutorId,
      kind: execDef.kind,
      previousModel,
      currentModel: previousModel ?? requestedModel,
      previousEffort,
      currentEffort: previousEffort,
      modelFamily: inferModelFamily(previousModel ?? undefined, execDef.kind),
      supportsMultimodal: false,
      probeDetail: `Refused switching visual_reviewer to non-multimodal executor/model '${targetExecutorId}:${requestedModel}'.`,
      availableModels: validation.availableModels,
    });
  }

  const nextModel = validation.normalizedModel ?? requestedModel;
  const nextEffort = normalizeExecutorEffort(req.effort ?? validation.normalizedEffort);
  const nextFamily = validation.modelFamily ?? inferModelFamily(nextModel, execDef.kind);
  let lastUsedUpdated = false;

  if (req.scope === "executor") {
    execDef.currentModel = nextModel;
    execDef.model = nextModel;
    if (nextEffort) {
      execDef.currentEffort = nextEffort;
      execDef.effort = nextEffort;
    }
    if (nextFamily) execDef.modelFamily = nextFamily;
    config.workers.executors[targetExecutorId] = { ...execDef };
    if (config.executors) config.executors[targetExecutorId] = { ...execDef };
  } else if (targetBinding) {
    if (!targetBinding.candidates) targetBinding.candidates = [];
    if (targetCandidateIndex >= 0) {
      const cand = targetBinding.candidates[targetCandidateIndex]!;
      cand.currentModel = nextModel;
      cand.model = nextModel;
      if (nextEffort) {
        cand.currentEffort = nextEffort;
        cand.effort = nextEffort;
      }
      if (!cand.candidateId && targetCandidateId) {
        cand.candidateId = targetCandidateId;
      }
    } else {
      const newCid = targetCandidateId ?? targetExecutorId;
      targetBinding.candidates.push({
        candidateId: newCid,
        executorId: targetExecutorId,
        enabled: true,
        currentModel: nextModel,
        model: nextModel,
        ...(nextEffort ? { currentEffort: nextEffort, effort: nextEffort } : {}),
        priority: 100,
      });
      targetCandidateId = newCid;
    }
    if (targetBinding.adapters) {
      targetBinding.adapters = structuredClone(targetBinding.candidates);
    }
    const isActiveSelection =
      req.scope === "role_last_used" ||
      req.setAsLastUsed === true ||
      (req.setAsLastUsed !== false &&
        (targetBinding.lastUsed?.adapterId === targetExecutorId ||
          targetBinding.primary === targetExecutorId));
    if (isActiveSelection) {
      targetBinding.primary = targetExecutorId;
      targetBinding.primaryCandidateId = targetCandidateId ?? targetExecutorId;
      targetBinding.lastUsed = {
        adapterId: targetExecutorId,
        ...(targetCandidateId ? { candidateId: targetCandidateId } : {}),
        model: nextModel,
        ...(nextEffort ? { effort: nextEffort } : {}),
        updatedAt: new Date().toISOString(),
      };
      lastUsedUpdated = true;
    }
    // Mirror back onto both top-level roles and legacy workers.slots before saving
    if (targetRole === "director") {
      if (config.roles) config.roles.director = targetBinding;
      if (config.workers.slots) config.workers.slots.director = targetBinding;
    } else if (targetRole === "visual_reviewer") {
      if (config.roles) config.roles.visualReviewer = targetBinding;
      if (config.workers.slots) config.workers.slots.visual_reviewer = targetBinding;
    } else if (targetRole) {
      if (config.roles?.workers?.slots) config.roles.workers.slots[targetRole] = targetBinding;
      if (config.workers.slots) config.workers.slots[targetRole] = targetBinding;
    }
  }

  const saved = saveRootPluginRegistry(options.repoRoot, loaded.configPath, config, {
    target: options.target ?? "local",
  });

  return RoleModelSwitchResultSchema.parse({
    ok: true,
    scope: req.scope,
    ...(targetRole ? { role: targetRole } : {}),
    ...(targetCandidateId ? { candidateId: targetCandidateId } : {}),
    executorId: targetExecutorId,
    kind: execDef.kind,
    previousModel,
    currentModel: nextModel,
    previousEffort,
    currentEffort: nextEffort ?? previousEffort,
    modelFamily: nextFamily,
    supportsMultimodal: validation.supportsMultimodal,
    probeDetail: validation.detail,
    persistedPath: saved.effectiveWritePath,
    availableModels: validation.availableModels,
    lastUsedUpdated,
  });
}

/**
 * Records the last-used selection on a built-in role interface (`director`, `visual_reviewer`,
 * or `workers` allocationSet) so subsequent sessions default to it without priority weights.
 */
export function recordRoleLastUsed(options: {
  repoRoot: string;
  configPath?: string;
  target?: PluginSaveTarget;
  role: "director" | "visual_reviewer" | "workers";
  selection?: RoleAdapterSelection;
  workerSelection?: WorkerLastUsedSelection;
}): string {
  const loaded = loadRootPluginRegistry(options.repoRoot, {
    configPath: options.configPath,
    hydrateContext: false,
  });
  const config = structuredClone(loaded.config);
  const now = new Date().toISOString();
  if (options.role === "workers" && options.workerSelection) {
    const parsed = WorkerLastUsedSelectionSchema.parse({
      ...options.workerSelection,
      concurrency: options.workerSelection.allocationSet.length,
      updatedAt: options.workerSelection.updatedAt ?? now,
    });
    if (config.roles?.workers) {
      config.roles.workers.lastUsed = parsed;
    }
  } else if (options.selection) {
    const parsed = RoleAdapterSelectionSchema.parse({
      ...options.selection,
      updatedAt: options.selection.updatedAt ?? now,
    });
    const binding =
      options.role === "director"
        ? (config.roles?.director ?? config.workers.slots?.director)
        : (config.roles?.visualReviewer ?? config.workers.slots?.visual_reviewer);
    if (binding) {
      binding.primary = parsed.adapterId;
      binding.primaryCandidateId = parsed.candidateId ?? parsed.adapterId;
      binding.lastUsed = parsed;
      if (options.role === "director") {
        if (config.roles) config.roles.director = binding;
        if (config.workers.slots) config.workers.slots.director = binding;
      } else {
        if (config.roles) config.roles.visualReviewer = binding;
        if (config.workers.slots) config.workers.slots.visual_reviewer = binding;
      }
    }
  }
  const saved = saveRootPluginRegistry(options.repoRoot, loaded.configPath, config, {
    target: options.target ?? "local",
  });
  return saved.effectiveWritePath;
}

export function assertExpertSlotEnabled(
  slot: Pick<
    ResolvedPlatformRoleSlot,
    "role" | "enabled" | "primary" | "primaryEnabled" | "candidates" | "availableExecutorIds"
  >,
  explicitExecutorId?: string,
): void {
  if (!slot.enabled) {
    throw new ResourceDisabledError("workers.slots", slot.role);
  }
  if (explicitExecutorId) {
    if (!slot.primaryEnabled) {
      throw new ResourceDisabledError(`workers.slots.${slot.role}`, explicitExecutorId);
    }
    return;
  }
  if (slot.candidates.length > 0 && slot.availableExecutorIds.length === 0) {
    throw new ResourceDisabledError("workers.slots", slot.role);
  }
  if (!slot.primaryEnabled) {
    throw new ResourceDisabledError(`workers.slots.${slot.role}`, slot.primary);
  }
}

type RoutingExecutor = { executorId: string; kind: PlatformExecutorKind; effectiveModel?: string };

export interface HeterogeneousRoutingAdvisory {
  visualReviewerMultimodalOk: boolean;
  homogeneousConflict: boolean;
  warnings: string[];
  summary: string;
}

function knownModel(model?: string): string | undefined {
  const normalized = model?.trim().toLowerCase();
  return normalized && normalized !== "cli-default" && normalized !== "unknown"
    ? normalized
    : undefined;
}

export function buildHeterogeneousRoutingAdvisory(input: {
  director?: RoutingExecutor;
  visualReviewer?: RoutingExecutor;
  coder?: RoutingExecutor;
}): HeterogeneousRoutingAdvisory {
  const { visualReviewer } = input;
  const visualReviewerMultimodalOk =
    !visualReviewer || executorSupportsMultimodal(visualReviewer.kind);
  const warnings: string[] = [];
  if (!visualReviewerMultimodalOk) {
    warnings.push("The deterministic_local visual reviewer cannot inspect rendered pixels.");
  }
  let homogeneousConflict = false;
  if (visualReviewer) {
    const reviewerModel = knownModel(visualReviewer.effectiveModel);
    const reviewerFamily = inferModelFamily(reviewerModel, visualReviewer.kind);
    for (const role of ["director", "coder"] as const) {
      const author = input[role];
      if (!author) continue;
      const authorModel = knownModel(author.effectiveModel);
      const authorFamily = inferModelFamily(authorModel, author.kind);
      const sameResolvedModel = reviewerModel !== undefined && reviewerModel === authorModel;
      const sameResolvedFamily =
        reviewerFamily !== undefined &&
        authorFamily !== undefined &&
        reviewerFamily === authorFamily;
      const sameUnresolvedExecutor =
        author.executorId === visualReviewer.executorId &&
        (!reviewerModel || !authorModel || sameResolvedModel || sameResolvedFamily);
      if (sameResolvedModel || sameResolvedFamily || sameUnresolvedExecutor) {
        homogeneousConflict = true;
        warnings.push(
          `The visual reviewer shares a model family (${reviewerFamily ?? visualReviewer.executorId}) with the ${role}. Use a heterogeneous VLM family to avoid author blindness.`,
        );
      }
    }
  }
  return {
    visualReviewerMultimodalOk,
    homogeneousConflict,
    warnings,
    summary:
      warnings.join(" ") ||
      (visualReviewer
        ? "The visual reviewer is multimodal and shares no known executor or model with the authors."
        : "No visual reviewer is configured."),
  };
}
