import fs from "node:fs";
import { z } from "zod";
import { resolveLocalPluginOverridePath } from "../../config/registryCore.js";
import {
  loadRootPluginRegistry,
  prefersTopLevelRoles,
  resolveRootPluginConfigPath,
} from "../../config/registryKernel.js";
import { ResourceDisabledError } from "../../config/runtimeContext.js";
import {
  inferModelFamily,
  type PlatformExecutorEffort,
  type PlatformExecutorKind,
  PlatformExecutorKindSchema,
  type PlatformExpertRole,
  type PlatformExpertSlotCandidate,
  PlatformExpertSlotCandidateSchema,
  PlatformExpertSlotConfigSchema,
  type PlatformSlotRole,
  type RoleAdapterSelection,
  RoleAdapterSelectionSchema,
  type WorkerAllocationSlot,
  WorkerAllocationSlotSchema,
  type WorkerLastUsedSelection,
  WorkerLastUsedSelectionSchema,
} from "../../contracts/expertSlots.js";
import { PluginRegistryConfigSchema } from "../../contracts/pluginRegistry.js";
import { defaultRoleExecutorRegistry } from "../../executors/builtin/index.js";
import {
  normalizeExecutorEffort,
  normalizeExecutorModel,
  type RoleExecutorRegistry,
  resolveEffectiveAdapterEffort,
  resolveEffectiveAdapterModel,
} from "../../executors/plugin.js";
import { collectWorkerSlotIds, defaultWorkerRoleSlotRegistry } from "../worker/slotRegistry.js";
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
  idleTimeoutSec?: number;
  maxRetries: number;
  skills: string[];
  mcps: string[];
  maxConcurrency: 1;
  zeroMcpDefault: true;
  requiresMultimodal: boolean;
  multimodalSupported: boolean;
  heterogeneousPolicy?: "warn_same_family" | "prefer_heterogeneous" | "strict_heterogeneous";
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
  idleTimeoutSec?: number;
  maxRetries: number;
  skills: string[];
  mcps: string[];
  maxConcurrency: number;
  zeroMcpDefault: boolean;
  requiresMultimodal: boolean;
  multimodalSupported: boolean;
  heterogeneousPolicy?: "warn_same_family" | "prefer_heterogeneous" | "strict_heterogeneous";
}

const ExpertRegistrySchema = z.object({
  schemaVersion: z.number().optional(),
  mergeStrategy: z.string().optional(),
  executors: z.record(z.unknown()).optional(),
  roles: z
    .object({
      director: z.record(z.unknown()).optional(),
      visualReviewer: z.record(z.unknown()).optional(),
      workers: z
        .object({
          enabled: z.boolean().optional(),
          primary: z.string().min(1).optional(),
          primaryCandidateId: z.string().min(1).max(96).optional(),
          fallback: z.string().min(1).optional(),
          fallbackCandidateId: z.string().min(1).max(96).optional(),
          maxConcurrency: z.number().int().min(1).optional(),
          timeoutSec: z.number().int().min(10).max(7200).optional(),
          idleTimeoutSec: z.number().int().min(0).max(3600).optional(),
          adapters: z.array(z.unknown()).optional(),
          lastUsed: z.unknown().optional(),
          slotPreferences: z.record(z.string(), z.array(z.unknown())).optional(),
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
  workersPrimary?: string;
  workersPrimaryCandidateId?: string;
  workersFallback?: string;
  workersFallbackCandidateId?: string;
  workersMaxConcurrency?: number;
  workersTimeoutSec?: number;
  workersIdleTimeoutSec?: number;
  workersAdapters?: unknown[];
  workersLastUsed?: WorkerLastUsedSelection;
  workersSlotPreferences?: Record<string, WorkerAllocationSlot[]>;
  executors: Record<string, unknown>;
  slots: Record<string, unknown>;
}

function readExpertRegistry(
  filename: string,
  optional: boolean,
): { raw: unknown; data: z.infer<typeof ExpertRegistrySchema> } | undefined {
  let content: string;
  try {
    content = fs.readFileSync(filename, "utf8");
  } catch (error) {
    if (optional && (error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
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
  return { raw, data: parsed.data };
}

function normalizeExpertRegistry(
  data: z.input<typeof ExpertRegistrySchema>,
  baseSchemaVersion?: number,
): NormalizedRoleRegistryView {
  const preferTopLevelRoles = prefersTopLevelRoles(data.schemaVersion ?? baseSchemaVersion);
  const executors: Record<string, unknown> = preferTopLevelRoles
    ? {
        ...(data.workers?.executors ?? {}),
        ...(data.executors ?? {}),
      }
    : {
        ...(data.executors ?? {}),
        ...(data.workers?.executors ?? {}),
      };
  const topLevelSlots: Record<string, unknown> = {
    ...(data.roles?.workers?.slots ?? {}),
    ...(data.roles?.director ? { director: data.roles.director } : {}),
    ...(data.roles?.visualReviewer ? { visual_reviewer: data.roles.visualReviewer } : {}),
  };
  const slots: Record<string, unknown> = preferTopLevelRoles
    ? {
        ...(data.workers?.slots ?? {}),
        ...topLevelSlots,
      }
    : {
        ...topLevelSlots,
        ...(data.workers?.slots ?? {}),
      };
  const workersEnabled = preferTopLevelRoles
    ? (data.roles?.workers?.enabled ?? data.workers?.enabled)
    : (data.workers?.enabled ?? data.roles?.workers?.enabled);
  const parsedWorkersLastUsed =
    data.roles?.workers?.lastUsed !== undefined
      ? WorkerLastUsedSelectionSchema.safeParse(data.roles.workers.lastUsed)
      : undefined;
  const workersSlotPreferences: Record<string, WorkerAllocationSlot[]> = {};
  if (data.roles?.workers?.slotPreferences) {
    for (const [slotId, entries] of Object.entries(data.roles.workers.slotPreferences)) {
      const parsed = z.array(WorkerAllocationSlotSchema).min(1).safeParse(entries);
      if (parsed.success) workersSlotPreferences[slotId] = parsed.data;
    }
  }
  return {
    workersEnabled,
    workersPrimary: data.roles?.workers?.primary,
    workersPrimaryCandidateId: data.roles?.workers?.primaryCandidateId,
    workersFallback: data.roles?.workers?.fallback,
    workersFallbackCandidateId: data.roles?.workers?.fallbackCandidateId,
    workersMaxConcurrency: data.roles?.workers?.maxConcurrency,
    workersTimeoutSec: data.roles?.workers?.timeoutSec,
    workersIdleTimeoutSec: data.roles?.workers?.idleTimeoutSec,
    workersAdapters: data.roles?.workers?.adapters,
    workersLastUsed: parsedWorkersLastUsed?.success ? parsedWorkersLastUsed.data : undefined,
    ...(Object.keys(workersSlotPreferences).length > 0 ? { workersSlotPreferences } : {}),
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

interface ExpertRegistryPair {
  filename: string;
  base: NormalizedRoleRegistryView;
  local: NormalizedRoleRegistryView;
}

function loadExpertRegistryPair(repoRoot: string, configPath?: string): ExpertRegistryPair {
  const filename = resolveRootPluginConfigPath(repoRoot, configPath);
  const localPath = resolveLocalPluginOverridePath(filename);
  const base = readExpertRegistry(filename, configPath === undefined);
  const local = localPath === filename ? undefined : readExpertRegistry(localPath, true);
  const empty = { executors: {}, slots: {} };
  if (
    base?.data.schemaVersion === 5 ||
    local?.data.schemaVersion === 5 ||
    (base && PluginRegistryConfigSchema.safeParse(base.raw).success)
  ) {
    const config = loadRootPluginRegistry(repoRoot, {
      configPath: filename,
      hydrateContext: false,
    }).config;
    return { filename, base: normalizeExpertRegistry(config), local: empty };
  }
  const baseVersion = base?.data.schemaVersion;
  const localView = local ? normalizeExpertRegistry(local.data, baseVersion) : empty;
  if (local?.data.mergeStrategy === "replace") {
    return { filename, base: localView, local: empty };
  }
  return {
    filename,
    base: base ? normalizeExpertRegistry(base.data) : empty,
    local: localView,
  };
}

function resolveDefaultWorkerSlotRole(
  base: NormalizedRoleRegistryView,
  local: NormalizedRoleRegistryView,
): string {
  const ids = collectWorkerSlotIds(base.slots, local.slots);
  return ids[0] ?? "default_worker";
}

function loadPlatformRoleSlotConfigFromPair(
  pair: ExpertRegistryPair,
  options: {
    role: PlatformSlotRole;
    candidateIdOverride?: string;
    executorOverride?: string;
    fallbackOverride?: string | null;
    skillsOverride?: string[];
    timeoutSecOverride?: number;
    idleTimeoutSecOverride?: number;
    defaultPrimary?: string;
    defaultMaxConcurrency?: number;
    registry?: RoleExecutorRegistry;
  },
): ResolvedPlatformRoleSlot {
  const { role } = options;
  const registry = options.registry ?? defaultRoleExecutorRegistry;
  const { base, local } = pair;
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
  const workerDefaultSlot = !isSingleInstance
    ? workersLastUsed?.adapterId
      ? {
          adapterId: workersLastUsed.adapterId,
          candidateId: workersLastUsed.candidateId,
          model: workersLastUsed.model,
          effort: workersLastUsed.effort,
        }
      : workersLastUsed?.allocationSet?.[0]
    : undefined;
  const bindingExplicitPrimary =
    typeof binding.primary === "string" && binding.primary.trim()
      ? binding.primary.trim()
      : !isSingleInstance
        ? (local.workersPrimary ?? base.workersPrimary)
        : undefined;
  const effectiveLastUsed: RoleAdapterSelection | undefined = parsedBindingLastUsed?.success
    ? parsedBindingLastUsed.data
    : workerDefaultSlot &&
        (!bindingExplicitPrimary || bindingExplicitPrimary === workerDefaultSlot.adapterId)
      ? {
          adapterId: workerDefaultSlot.adapterId,
          candidateId: workerDefaultSlot.candidateId,
          model: workerDefaultSlot.model,
          effort: workerDefaultSlot.effort,
          updatedAt: workersLastUsed?.updatedAt,
        }
      : undefined;
  const rawPrimary =
    options.executorOverride ??
    effectiveLastUsed?.adapterId ??
    bindingExplicitPrimary ??
    options.defaultPrimary ??
    "deterministic-local";
  const inheritedWorkerFallback = !isSingleInstance
    ? (local.workersFallback ?? base.workersFallback)
    : undefined;
  const inheritedWorkerFallbackCandidateId = !isSingleInstance
    ? (local.workersFallbackCandidateId ?? base.workersFallbackCandidateId)
    : undefined;
  const rawFallback =
    options.fallbackOverride === null
      ? undefined
      : (options.fallbackOverride ??
        (typeof binding.fallback === "string" && binding.fallback.trim()
          ? binding.fallback.trim()
          : inheritedWorkerFallback));
  const rawSkills =
    options.skillsOverride ??
    (Array.isArray(binding.skills)
      ? binding.skills.filter((s): s is string => typeof s === "string" && s.trim().length > 0)
      : [...(registeredDesc?.defaultSkills ?? [])]);
  const rawMcps = Array.isArray(binding.mcps)
    ? binding.mcps.filter((s): s is string => typeof s === "string" && s.trim().length > 0)
    : [];
  const inheritedWorkerTimeoutSec = !isSingleInstance
    ? (local.workersTimeoutSec ?? base.workersTimeoutSec)
    : undefined;
  const inheritedWorkerIdleTimeoutSec = !isSingleInstance
    ? (local.workersIdleTimeoutSec ?? base.workersIdleTimeoutSec)
    : undefined;
  const timeoutSec =
    options.timeoutSecOverride ??
    (typeof binding.timeoutSec === "number" && Number.isFinite(binding.timeoutSec)
      ? Math.max(10, Math.min(7200, Math.round(binding.timeoutSec)))
      : inheritedWorkerTimeoutSec !== undefined
        ? Math.max(10, Math.min(7200, Math.round(inheritedWorkerTimeoutSec)))
        : isSingleInstance
          ? 1800
          : (registeredDesc?.defaultTimeoutSec ?? 1800));
  const idleTimeoutSec =
    options.idleTimeoutSecOverride ??
    (typeof binding.idleTimeoutSec === "number" && Number.isFinite(binding.idleTimeoutSec)
      ? Math.max(0, Math.min(3600, Math.round(binding.idleTimeoutSec)))
      : inheritedWorkerIdleTimeoutSec !== undefined
        ? Math.max(0, Math.min(3600, Math.round(inheritedWorkerIdleTimeoutSec)))
        : undefined);
  const maxRetries =
    typeof binding.maxRetries === "number" && Number.isFinite(binding.maxRetries)
      ? Math.max(0, Math.min(3, Math.round(binding.maxRetries)))
      : 1;
  const inheritedWorkerMaxConcurrency = !isSingleInstance
    ? (local.workersMaxConcurrency ?? base.workersMaxConcurrency)
    : undefined;
  const maxConcurrency = isSingleInstance
    ? 1
    : typeof binding.maxConcurrency === "number" && Number.isFinite(binding.maxConcurrency)
      ? Math.max(1, Math.round(binding.maxConcurrency))
      : inheritedWorkerMaxConcurrency !== undefined
        ? Math.max(1, Math.round(inheritedWorkerMaxConcurrency))
        : (options.defaultMaxConcurrency ?? registeredDesc?.defaultMaxConcurrency ?? 4);

  let heterogeneousPolicy: ResolvedPlatformRoleSlot["heterogeneousPolicy"];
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
      ...(idleTimeoutSec !== undefined ? { idleTimeoutSec } : {}),
      maxRetries,
      maxConcurrency: 1,
      zeroMcpDefault: true,
      requiresMultimodal,
    });
    if (!validated.success) throw new Error(`Invalid settings for the '${role}' expert slot.`);
    heterogeneousPolicy = validated.data.heterogeneousPolicy;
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
      : !isSingleInstance && !(typeof binding.primary === "string" && binding.primary.trim())
        ? (local.workersPrimaryCandidateId ?? base.workersPrimaryCandidateId)
        : undefined);
  const rawFallbackCandidateId =
    options.fallbackOverride === null
      ? undefined
      : typeof binding.fallbackCandidateId === "string" && binding.fallbackCandidateId.trim()
        ? binding.fallbackCandidateId.trim()
        : typeof binding.fallback === "string" && binding.fallback.trim()
          ? undefined
          : inheritedWorkerFallbackCandidateId;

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
    ...(idleTimeoutSec !== undefined ? { idleTimeoutSec } : {}),
    maxRetries,
    skills: rawSkills,
    mcps: rawMcps,
    maxConcurrency,
    zeroMcpDefault: true,
    requiresMultimodal,
    multimodalSupported: executorSupportsMultimodal(primaryInfo.kind, registry),
    ...(heterogeneousPolicy ? { heterogeneousPolicy } : {}),
  };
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
  idleTimeoutSecOverride?: number;
  defaultPrimary?: string;
  defaultMaxConcurrency?: number;
  registry?: RoleExecutorRegistry;
}): ResolvedPlatformRoleSlot {
  const pair = loadExpertRegistryPair(options.repoRoot, options.configPath);
  return loadPlatformRoleSlotConfigFromPair(pair, options);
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
  idleTimeoutSecOverride?: number;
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
    primary?: string;
    fallback?: string;
    fallbackCandidateId?: string;
    registeredAdapters: RoleRosterAdapterSummary[];
    lastUsed: WorkerLastUsedSelection;
    allocationSummary: string;
  };
  userPromptHint: string;
}

function isHomogeneousAllocationSet(slots: WorkerAllocationSlot[]): boolean {
  if (slots.length === 0) return false;
  const first = slots[0]!;
  return slots.every(
    (s) =>
      s.adapterId === first.adapterId &&
      (s.candidateId ?? "") === (first.candidateId ?? "") &&
      (s.model ?? null) === (first.model ?? null) &&
      (s.effort ?? null) === (first.effort ?? null),
  );
}

/**
 * Resolves the concrete Worker concurrent allocation set (each slot bound to a specific
 * adapter + annotated model + reasoning effort) from the Worker role interface's single-compute
 * default (scaling cleanly to `maxConcurrencyOverride` / `taskCount` without artificial caps),
 * a legacy `allocationSet`, or an explicit per-run override.
 */
export function resolveWorkerAllocationSet(options: {
  repoRoot: string;
  configPath?: string;
  role?: PlatformSlotRole;
  allocationOverride?: WorkerAllocationSlot[];
  maxConcurrencyOverride?: number;
  taskCount?: number;
  requireWorkersEnabled?: boolean;
  registry?: RoleExecutorRegistry;
}): {
  workersEnabled: boolean;
  concurrency: number;
  source: "call_override" | "slot_preference" | "role_last_used" | "slot_default";
  allocationSet: ResolvedWorkerAllocationSlot[];
} {
  const registry = options.registry ?? defaultRoleExecutorRegistry;
  const pair = loadExpertRegistryPair(options.repoRoot, options.configPath);
  const { base, local } = pair;
  const role = options.role ?? resolveDefaultWorkerSlotRole(base, local);
  const workersEnabled = local.workersEnabled ?? base.workersEnabled ?? false;
  if (options.requireWorkersEnabled && !workersEnabled) {
    throw new ResourceDisabledError("roles.workers", "enabled");
  }
  const slot = loadPlatformRoleSlotConfigFromPair(pair, {
    role,
    registry,
  });
  const baseBinding = registryEntry(base.slots, role);
  const localBinding = registryEntry(local.slots, role);
  const explicitBindingMaxConcurrency =
    typeof localBinding.maxConcurrency === "number" && Number.isFinite(localBinding.maxConcurrency)
      ? Math.max(1, Math.round(localBinding.maxConcurrency))
      : typeof baseBinding.maxConcurrency === "number" &&
          Number.isFinite(baseBinding.maxConcurrency)
        ? Math.max(1, Math.round(baseBinding.maxConcurrency))
        : (local.workersMaxConcurrency ?? base.workersMaxConcurrency);
  const workersLastUsed = local.workersLastUsed ?? base.workersLastUsed;
  const rawAdapters = mergeSlotCandidates(base.workersAdapters, local.workersAdapters);
  const parsedRoleAdapters = z.array(PlatformExpertSlotCandidateSchema).safeParse(rawAdapters);
  const roleAdapters = parsedRoleAdapters.success ? parsedRoleAdapters.data : [];

  const isAdapterEnabled = (
    adapterId: string,
    candidateId?: string,
  ): {
    enabled: boolean;
    execRaw: Record<string, unknown>;
    roleAdapter?: PlatformExpertSlotCandidate;
  } => {
    const execRaw = {
      ...registryEntry(base.executors, adapterId),
      ...registryEntry(local.executors, adapterId),
    };
    const execEnabled = execRaw.enabled !== false;
    const roleAdapter =
      roleAdapters.find(
        (a) =>
          (candidateId && (a.candidateId ?? a.executorId) === candidateId) ||
          a.executorId === adapterId,
      ) ??
      slot.candidates.find(
        (c) => (candidateId && c.candidateId === candidateId) || c.executorId === adapterId,
      );
    const adapterEnabled = roleAdapter ? roleAdapter.enabled !== false : true;
    return { enabled: execEnabled && adapterEnabled, execRaw, roleAdapter };
  };

  const resolveSingleEntry = (
    entry: WorkerAllocationSlot,
    idx: number,
  ): ResolvedWorkerAllocationSlot => {
    const { enabled, execRaw, roleAdapter } = isAdapterEnabled(entry.adapterId, entry.candidateId);
    const kindParsed = PlatformExecutorKindSchema.safeParse(
      typeof execRaw.kind === "string" ? execRaw.kind : entry.adapterId.replaceAll("-", "_"),
    );
    if (!kindParsed.success) {
      throw new Error(`Unknown executor kind for worker allocation adapter '${entry.adapterId}'.`);
    }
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
  };

  const pickEnabledDefaultEntry = (preferred: WorkerAllocationSlot): WorkerAllocationSlot => {
    if (isAdapterEnabled(preferred.adapterId, preferred.candidateId).enabled) {
      return preferred;
    }
    const candidatesToTry: Array<{ adapterId: string; candidateId?: string }> = [];
    const fallbackExec = slot.fallback ?? local.workersFallback ?? base.workersFallback;
    const fallbackCid =
      slot.fallbackCandidateId ??
      local.workersFallbackCandidateId ??
      base.workersFallbackCandidateId;
    if (fallbackExec && fallbackExec !== "deterministic-local") {
      candidatesToTry.push({ adapterId: fallbackExec, candidateId: fallbackCid });
    }
    for (const a of roleAdapters) {
      if (a.executorId === "deterministic-local") continue;
      candidatesToTry.push({ adapterId: a.executorId, candidateId: a.candidateId });
    }
    for (const c of slot.candidates) {
      if (c.executorId === "deterministic-local") continue;
      candidatesToTry.push({ adapterId: c.executorId, candidateId: c.candidateId });
    }
    for (const cand of candidatesToTry) {
      if (isAdapterEnabled(cand.adapterId, cand.candidateId).enabled) {
        return {
          slotIndex: 0,
          adapterId: cand.adapterId,
          ...(cand.candidateId ? { candidateId: cand.candidateId } : {}),
        };
      }
    }
    throw new ResourceDisabledError("roles.workers.allocationSet", preferred.adapterId);
  };

  let source: "call_override" | "slot_preference" | "role_last_used" | "slot_default" =
    "slot_default";
  let rawSet: WorkerAllocationSlot[];
  const mergedSlotPreferences: Record<string, WorkerAllocationSlot[]> = {
    ...(base.workersSlotPreferences ?? {}),
    ...(local.workersSlotPreferences ?? {}),
  };
  const preferredForRole = mergedSlotPreferences[role]?.filter(
    (entry) => isAdapterEnabled(entry.adapterId, entry.candidateId).enabled,
  );
  if (options.allocationOverride && options.allocationOverride.length > 0) {
    source = "call_override";
    const parsedOverride = options.allocationOverride.map((entry, idx) =>
      WorkerAllocationSlotSchema.parse({ ...entry, slotIndex: idx }),
    );
    const effectiveLimit =
      options.maxConcurrencyOverride !== undefined
        ? Math.max(1, Math.round(options.maxConcurrencyOverride))
        : parsedOverride.length;
    rawSet = parsedOverride.slice(0, effectiveLimit);
  } else if (preferredForRole && preferredForRole.length > 0) {
    source = "slot_preference";
    if (
      isHomogeneousAllocationSet(preferredForRole) &&
      options.maxConcurrencyOverride !== undefined
    ) {
      const targetCount = Math.max(1, Math.round(options.maxConcurrencyOverride));
      const defaultEntry = pickEnabledDefaultEntry(preferredForRole[0]!);
      rawSet = Array.from({ length: targetCount }, (_, idx) => ({
        ...defaultEntry,
        slotIndex: idx,
      }));
    } else {
      const effectiveLimit =
        options.maxConcurrencyOverride !== undefined
          ? Math.max(1, Math.round(options.maxConcurrencyOverride))
          : preferredForRole.length;
      rawSet = preferredForRole.slice(0, effectiveLimit);
    }
  } else if (workersLastUsed?.allocationSet?.length) {
    source = "role_last_used";
    if (
      isHomogeneousAllocationSet(workersLastUsed.allocationSet) &&
      options.maxConcurrencyOverride !== undefined
    ) {
      const targetCount = Math.max(1, Math.round(options.maxConcurrencyOverride));
      const defaultEntry = pickEnabledDefaultEntry(workersLastUsed.allocationSet[0]!);
      rawSet = Array.from({ length: targetCount }, (_, idx) => ({
        ...defaultEntry,
        slotIndex: idx,
      }));
    } else {
      const effectiveLimit =
        options.maxConcurrencyOverride !== undefined
          ? Math.max(1, Math.round(options.maxConcurrencyOverride))
          : workersLastUsed.allocationSet.length;
      rawSet = workersLastUsed.allocationSet.slice(0, effectiveLimit);
    }
  } else {
    const preferredAdapterId =
      workersLastUsed?.adapterId ?? local.workersPrimary ?? base.workersPrimary ?? slot.primary;
    const isFromLastUsed = Boolean(workersLastUsed?.adapterId);
    source = isFromLastUsed ? "role_last_used" : "slot_default";
    const preferredEntry: WorkerAllocationSlot = {
      slotIndex: 0,
      adapterId: preferredAdapterId,
      candidateId: isFromLastUsed
        ? workersLastUsed?.candidateId
        : (local.workersPrimaryCandidateId ??
          base.workersPrimaryCandidateId ??
          slot.primaryCandidateId),
      model: isFromLastUsed ? (workersLastUsed?.model ?? null) : (slot.effectiveModel ?? null),
      effort: isFromLastUsed
        ? ((workersLastUsed?.effort as PlatformExecutorEffort | null | undefined) ?? null)
        : ((slot.effectiveEffort as PlatformExecutorEffort | undefined) ?? null),
    };
    const defaultEntry = pickEnabledDefaultEntry(preferredEntry);
    const targetCount =
      options.maxConcurrencyOverride !== undefined
        ? Math.max(1, Math.round(options.maxConcurrencyOverride))
        : workersLastUsed?.concurrency !== undefined
          ? Math.max(1, Math.round(workersLastUsed.concurrency))
          : explicitBindingMaxConcurrency !== undefined
            ? explicitBindingMaxConcurrency
            : options.taskCount !== undefined && options.taskCount > 0
              ? Math.max(1, Math.round(options.taskCount))
              : 1;
    rawSet = Array.from({ length: targetCount }, (_, idx) => ({
      ...defaultEntry,
      slotIndex: idx,
    }));
  }

  const resolved: ResolvedWorkerAllocationSlot[] = rawSet.map((entry, idx) =>
    resolveSingleEntry(entry, idx),
  );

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
  const pair = loadExpertRegistryPair(options.repoRoot, options.configPath);
  const { base, local } = pair;

  const directorSlot = loadPlatformRoleSlotConfigFromPair(pair, {
    role: "director",
    registry,
  });
  const reviewerSlot = loadPlatformRoleSlotConfigFromPair(pair, {
    role: "visual_reviewer",
    registry,
  });
  const defaultWorkerRole = resolveDefaultWorkerSlotRole(base, local);
  const defaultWorkerSlot = loadPlatformRoleSlotConfigFromPair(pair, {
    role: defaultWorkerRole,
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

  // Resolve top-level workers.adapters if configured, falling back to the primary registered worker slot's candidates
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
      : defaultWorkerSlot.candidates.map(toAdapterSummary);

  const workersLastUsedRaw = local.workersLastUsed ?? base.workersLastUsed;
  const workerLastUsed: WorkerLastUsedSelection = workersLastUsedRaw ?? {
    adapterId: local.workersPrimary ?? base.workersPrimary ?? defaultWorkerSlot.primary,
    candidateId:
      local.workersPrimaryCandidateId ??
      base.workersPrimaryCandidateId ??
      defaultWorkerSlot.primaryCandidateId,
    model: defaultWorkerSlot.effectiveModel ?? null,
    effort: (defaultWorkerSlot.effectiveEffort as PlatformExecutorEffort | undefined) ?? null,
  };

  let allocationSummary: string;
  if (workerLastUsed.allocationSet?.length) {
    const countBySpec = new Map<string, number>();
    for (const s of workerLastUsed.allocationSet) {
      const label = `${s.adapterId} (${s.model ?? "adapter-default"} / ${s.effort ?? "default"})`;
      countBySpec.set(label, (countBySpec.get(label) ?? 0) + 1);
    }
    allocationSummary = [...countBySpec.entries()]
      .map(([label, n]) => `${n} × ${label}`)
      .join(" + ");
  } else {
    const adapterId = workerLastUsed.adapterId ?? defaultWorkerSlot.primary;
    const model = workerLastUsed.model ?? defaultWorkerSlot.effectiveModel ?? "adapter-default";
    const effort = workerLastUsed.effort ?? defaultWorkerSlot.effectiveEffort ?? "default";
    const concurrencyLabel =
      workerLastUsed.concurrency !== undefined ? `× ${workerLastUsed.concurrency}` : "× auto";
    allocationSummary = `${adapterId} (${model} / ${effort}) ${concurrencyLabel}`;
  }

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
      ...((workerLastUsed.adapterId ?? local.workersPrimary ?? base.workersPrimary)
        ? { primary: workerLastUsed.adapterId ?? local.workersPrimary ?? base.workersPrimary }
        : {}),
      ...((local.workersFallback ?? base.workersFallback)
        ? { fallback: local.workersFallback ?? base.workersFallback }
        : {}),
      ...((local.workersFallbackCandidateId ?? base.workersFallbackCandidateId)
        ? {
            fallbackCandidateId:
              local.workersFallbackCandidateId ?? base.workersFallbackCandidateId,
          }
        : {}),
      registeredAdapters: workerAdapterSummaries,
      lastUsed: workerLastUsed,
      allocationSummary,
    },
    userPromptHint:
      "当前内置三角色默认沿用上次使用选择（不按平台比重重选）：Director / Visual Reviewer 沿用各自 lastUsed，Worker 默认使用单一算力并按任务并发弹性扩展，单并发不可用时自动按已启用备选降级（若显式配置了 allocationSet 则按分配集执行）；如需本次切换任意角色适配器、模型、思考强度或并发数，请直接指定。",
  };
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
