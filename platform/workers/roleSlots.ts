import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { resolveLocalPluginOverridePath } from "../config/registryCore.js";
import { ResourceDisabledError } from "../config/runtimeContext.js";
import {
  type PlatformExecutorKind,
  PlatformExecutorKindSchema,
  type PlatformExpertRole,
  type PlatformExpertSlotCandidate,
  PlatformExpertSlotCandidateSchema,
  PlatformExpertSlotConfigSchema,
  type PlatformSlotRole,
} from "../contracts/expertSlots.js";
import type { RoleExecutorRegistry } from "./executorPlugin.js";
import { defaultRoleExecutorRegistry } from "./executors/index.js";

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
  kind: PlatformExecutorKind;
  executorEnabled: boolean;
  effectiveEnabled: boolean;
  multimodalSupported: boolean;
}

export interface ResolvedPlatformExpertSlot {
  role: PlatformExpertRole;
  enabled: boolean;
  workersEnabled: boolean;
  primary: string;
  primaryKind: PlatformExecutorKind;
  primaryEnabled: boolean;
  primaryBinary?: string;
  primaryExtraArgs: string[];
  primaryPassEnv?: string[];
  primaryApiBaseUrl?: string;
  primaryApiKeyEnv?: string;
  effectiveModel?: string;
  effectiveEffort?: string;
  fallback?: string;
  fallbackKind?: PlatformExecutorKind;
  candidates: ResolvedPlatformExpertCandidate[];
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
  primaryKind: PlatformExecutorKind;
  primaryEnabled: boolean;
  primaryBinary?: string;
  primaryExtraArgs: string[];
  primaryPassEnv?: string[];
  primaryApiBaseUrl?: string;
  primaryApiKeyEnv?: string;
  effectiveModel?: string;
  effectiveEffort?: string;
  fallback?: string;
  fallbackKind?: PlatformExecutorKind;
  candidates: ResolvedPlatformExpertCandidate[];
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
  workers: z
    .object({
      enabled: z.boolean().optional(),
      executors: z.record(z.unknown()).default({}),
      slots: z.record(z.unknown()).default({}),
    })
    .default({}),
});

const RegistryEntrySchema = z.record(z.unknown());

function readExpertRegistry(filename: string, optional: boolean) {
  let content: string;
  try {
    content = fs.readFileSync(filename, "utf8");
  } catch (error) {
    if (optional && (error as NodeJS.ErrnoException).code === "ENOENT") {
      return { executors: {}, slots: {} } as z.infer<typeof ExpertRegistrySchema>["workers"];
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
  return parsed.data.workers;
}

function registryEntry(entries: Record<string, unknown>, id: string) {
  if (!Object.hasOwn(entries, id)) return {};
  const entry = RegistryEntrySchema.safeParse(entries[id]);
  if (!entry.success) throw new Error("Expert worker registry entries must be JSON objects.");
  return entry.data;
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
      if (entry.$remove === true) {
        map.delete(id);
        continue;
      }
      const { $remove: _ignore, ...clean } = entry;
      map.set(id, { ...(map.get(id) ?? {}), ...clean, executorId: id });
    }
  }
  return [...map.values()];
}

export function loadPlatformRoleSlotConfig(options: {
  repoRoot: string;
  role: PlatformSlotRole;
  configPath?: string;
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
  const workersEnabled = local.enabled ?? base.enabled ?? false;
  const baseBinding = registryEntry(base.slots, role);
  const localBinding = registryEntry(local.slots, role);
  const localReplace = localBinding.mergeStrategy === "replace";
  const mergedCandidates =
    localReplace && Array.isArray(localBinding.candidates)
      ? mergeSlotCandidates([], localBinding.candidates)
      : mergeSlotCandidates(baseBinding.candidates, localBinding.candidates);
  const binding: Record<string, unknown> = {
    ...(localReplace ? {} : baseBinding),
    ...localBinding,
    ...(mergedCandidates.length > 0 ? { candidates: mergedCandidates } : {}),
  };
  const isSingleInstance = role === "director" || role === "visual_reviewer";
  const requiresMultimodal = role === "visual_reviewer";

  const slotEnabled = typeof binding.enabled === "boolean" ? binding.enabled : true;
  const parsedCandidates = z
    .array(PlatformExpertSlotCandidateSchema)
    .safeParse(binding.candidates ?? []);
  if (!parsedCandidates.success) {
    throw new Error(`Invalid candidate entries for the '${role}' slot.`);
  }
  const rawPrimary =
    options.executorOverride ??
    (typeof binding.primary === "string" && binding.primary.trim()
      ? binding.primary.trim()
      : undefined) ??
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
      : []);
  const rawMcps = Array.isArray(binding.mcps)
    ? binding.mcps.filter((s): s is string => typeof s === "string" && s.trim().length > 0)
    : [];
  const timeoutSec =
    options.timeoutSecOverride ??
    (typeof binding.timeoutSec === "number" && Number.isFinite(binding.timeoutSec)
      ? Math.max(10, Math.min(900, Math.round(binding.timeoutSec)))
      : 180);
  const maxRetries =
    typeof binding.maxRetries === "number" && Number.isFinite(binding.maxRetries)
      ? Math.max(0, Math.min(3, Math.round(binding.maxRetries)))
      : 1;
  const maxConcurrency = isSingleInstance
    ? 1
    : typeof binding.maxConcurrency === "number" && Number.isFinite(binding.maxConcurrency)
      ? Math.max(1, Math.min(16, Math.round(binding.maxConcurrency)))
      : (options.defaultMaxConcurrency ?? 4);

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
        !/^(?:codex|claude|gemini|agy)_cli$|^builtin_api$|^deterministic_local$/.test(kind.data))
    ) {
      throw new Error(
        `No valid executor kind configured for executor '${id}' ('${candidateKind}').`,
      );
    }
    return {
      kind: kind.data,
      enabled: entry.enabled !== false,
      binary: typeof entry.binary === "string" ? entry.binary : undefined,
      model: typeof entry.model === "string" ? entry.model : undefined,
      effort: typeof entry.effort === "string" ? entry.effort : undefined,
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

  const resolvedCandidates: ResolvedPlatformExpertCandidate[] = parsedCandidates.data
    .map((candidate) => {
      const exec = resolveExecutorEntry(candidate.executorId);
      const effectiveEnabled = slotEnabled && candidate.enabled && exec.enabled;
      return {
        ...candidate,
        kind: exec.kind,
        executorEnabled: exec.enabled,
        effectiveEnabled,
        multimodalSupported: executorSupportsMultimodal(exec.kind, registry),
      };
    })
    .sort((a, b) => b.priority - a.priority);

  const availableExecutorIds = resolvedCandidates
    .filter((c) => c.effectiveEnabled)
    .map((c) => c.executorId);

  const isEffectiveForSlot = (id: string): boolean => {
    const exec = resolveExecutorEntry(id);
    if (!exec.enabled) return false;
    const candidate = resolvedCandidates.find((c) => c.executorId === id);
    return candidate ? candidate.enabled : true;
  };

  let primary = rawPrimary;
  let fallback = rawFallback;
  if (!options.executorOverride && resolvedCandidates.length > 0 && !isEffectiveForSlot(primary)) {
    if (availableExecutorIds.length > 0) {
      primary = availableExecutorIds[0]!;
      fallback =
        options.fallbackOverride === null
          ? undefined
          : (availableExecutorIds[1] ??
            (fallback && isEffectiveForSlot(fallback) ? fallback : undefined));
    }
  }

  const primaryInfo = resolveExecutorEntry(primary);
  const primaryCandidate = resolvedCandidates.find((c) => c.executorId === primary);
  const primaryEnabled =
    slotEnabled && primaryInfo.enabled && (primaryCandidate ? primaryCandidate.enabled : true);
  const fallbackInfo = fallback ? resolveExecutorEntry(fallback) : undefined;

  return {
    role,
    enabled: slotEnabled,
    workersEnabled,
    primary,
    primaryKind: primaryInfo.kind,
    primaryEnabled,
    primaryBinary: primaryInfo.binary,
    primaryExtraArgs: primaryInfo.extraArgs,
    primaryPassEnv: primaryInfo.passEnv,
    primaryApiBaseUrl: primaryInfo.apiBaseUrl,
    primaryApiKeyEnv: primaryInfo.apiKeyEnv,
    effectiveModel: primaryCandidate?.model ?? primaryInfo.model,
    effectiveEffort: primaryCandidate?.effort ?? primaryInfo.effort,
    ...(fallback === undefined ? {} : { fallback, fallbackKind: fallbackInfo!.kind }),
    candidates: resolvedCandidates,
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
    for (const role of ["director", "coder"] as const) {
      const author = input[role];
      if (
        author &&
        (author.executorId === visualReviewer.executorId ||
          (reviewerModel !== undefined && reviewerModel === knownModel(author.effectiveModel)))
      ) {
        homogeneousConflict = true;
        warnings.push(
          `The visual reviewer shares an executor or model with the ${role}. Use a heterogeneous VLM to avoid author blindness.`,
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
