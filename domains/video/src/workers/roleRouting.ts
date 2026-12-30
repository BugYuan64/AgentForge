import { ResourceDisabledError } from "../../../../platform/config/runtimeContext.js";
import {
  type WorkerAllocationSlot,
  WorkerAllocationSlotSchema,
} from "../../../../platform/contracts/expertSlots.js";
import {
  normalizeExecutorModel,
  type WorkerAuditSummary,
} from "../../../../platform/executors/index.js";
import {
  type AgentsConfig,
  type CreativeProposalBundle,
  collectMcpCapableResources,
  type DirectorMode,
  type DynamicRoleOverride,
  type ExecutorEffort,
  type ExecutorTier,
  type ExternalMcpPlugin,
  type PipelineRunState,
  type PlanDraft,
  type PluginRegistryConfig,
  type ProjectState,
  type VisualReviewReport,
  type WorkerAttemptRecord,
  type WorkerRole,
} from "../shared/contracts/index.js";
import type { PreviewStripReport } from "../video-code/previewInspect.js";
import { resolveExecutorRuntime } from "../video-code/workerRuntime.js";
import type { ExecutorFactory } from "./executors/factory.js";
import type { IRoleExecutor } from "./executors/types.js";
import type { OrchestratorEventHandler } from "./runContext.js";

export type DispatchWorkerOptions = {
  projectId: string;
  role: WorkerRole;
  directorMode?: DirectorMode;
  brief: string;
  shotId?: string;
  triggeredBy: PipelineRunState["triggeredBy"];
  executorId?: string;
  fallbackExecutorId?: string | null;
  model?: string;
  effort?: ExecutorEffort;
  skills?: string[];
  mcps?: string[];
  attachments?: string[];
  includeVideoCreatorMcp?: boolean;
  autoApply?: boolean;
  smokePreview?: boolean;
  maxSelfRepairs?: number;
  timeoutSec?: number;
  idleTimeoutSec?: number;
  dryRun?: boolean;
  signal?: AbortSignal;
  onPid?: (pid: number | undefined) => void;
  onActivity?: () => void;
  onEvent?: OrchestratorEventHandler;
};

export type DispatchWorkerResult = {
  mode: "dry_run" | "executed";
  role: WorkerRole;
  projectId: string;
  shotId?: string;
  selectedExecutorId: string;
  selectedTier: ExecutorTier;
  effectiveModel: string;
  effectiveModelSource: string;
  effectiveEffort: string;
  effectiveEffortSource: string;
  maxConcurrency?: number;
  fallbackExecutorId?: string;
  selectedSkills: string[];
  selectedMcps: string[];
  isolatedWorkDir: string;
  stagedSkillPaths: string[];
  mcpConfigPath: string;
  profileName?: string;
  outputFilePath?: string;
  audit?: WorkerAuditSummary;
  applied?: boolean;
  selfRepairCount?: number;
  previewStrip?: PreviewStripReport;
  attempt?: WorkerAttemptRecord;
  project?: ProjectState;
  review?: VisualReviewReport;
  proposals?: CreativeProposalBundle;
  refinedSpec?: Record<string, unknown>;
  planDraft?: PlanDraft;
};

export type WorkerBatchTask = Omit<
  DispatchWorkerOptions,
  "projectId" | "triggeredBy" | "dryRun" | "signal" | "onPid" | "onActivity" | "onEvent"
> & { taskId?: string };

export type WorkerBatchOptions = {
  projectId: string;
  triggeredBy: PipelineRunState["triggeredBy"];
  tasks: WorkerBatchTask[];
  allocationSet?: WorkerAllocationSlot[];
  maxConcurrency?: number;
  dryRun?: boolean;
  onEvent?: OrchestratorEventHandler;
};

export type WorkerBatchSlot = Pick<
  WorkerAllocationSlot,
  "slotIndex" | "adapterId" | "model" | "effort"
>;

export type DispatchWorkerBatchItemResult = {
  taskId: string;
  ok: boolean;
  role: WorkerRole;
  shotId?: string;
  allocationSlotIndex?: number;
  selectedExecutorId?: string;
  selectedTier?: ExecutorTier;
  effectiveModel?: string;
  effectiveModelSource?: string;
  effectiveEffort?: string;
  effectiveEffortSource?: string;
  maxConcurrency?: number;
  selectedSkills?: string[];
  selectedMcps?: string[];
  isolatedWorkDir?: string;
  mcpConfigPath?: string;
  profileName?: string;
  outputFilePath?: string;
  audit?: WorkerAuditSummary;
  applied?: boolean;
  attemptId?: string;
  proposals?: CreativeProposalBundle;
  refinedSpec?: Record<string, unknown>;
  planDraft?: PlanDraft;
  error?: string;
};

export type DispatchWorkerBatchResult = {
  mode: "dry_run" | "executed";
  projectId: string;
  total: number;
  succeeded: number;
  failed: number;
  allocationSet?: WorkerBatchSlot[];
  results: DispatchWorkerBatchItemResult[];
};

export type RoleRoutingDeps = {
  factory: ExecutorFactory;
  config: AgentsConfig;
  pluginRegistry?: PluginRegistryConfig;
};

export type RoleExecutionPlan = {
  primary: IRoleExecutor;
  primaryTier: ExecutorTier;
  primaryModel?: string;
  primaryEffort?: ExecutorEffort;
  primaryMaxConcurrency?: number;
  fallback?: IRoleExecutor;
  fallbackMaxConcurrency?: number;
  fallbackModelOverride?: string;
  fallbackEffortOverride?: ExecutorEffort;
  maxRetries: number;
  modelOverride?: string;
  effortOverride?: ExecutorEffort;
  timeoutSec: number;
  idleTimeoutSec?: number;
  skills: string[];
  companionMcps: ExternalMcpPlugin[];
};

export function isParallelWorkerRole(role: WorkerRole): role is "shot_coder" | "template_filler" {
  return role === "shot_coder" || role === "template_filler";
}

export function assignWorkerBatchSlot(
  task: WorkerBatchTask,
  slot?: WorkerBatchSlot,
): WorkerBatchTask {
  if (!slot || !isParallelWorkerRole(task.role)) return task;
  return {
    ...task,
    executorId: task.executorId ?? slot.adapterId,
    model: task.model ?? slot.model ?? undefined,
    effort: task.effort ?? slot.effort ?? undefined,
  };
}

export function validateBatchTasks(tasks: WorkerBatchTask[], caller = "dispatchWorkers"): void {
  if (tasks.length === 0) {
    throw new Error(`${caller} requires at least one task.`);
  }
  const seenShots = new Set<string>();
  let directorTasks = 0;
  let reviewerTasks = 0;
  for (const task of tasks) {
    if (task.role === "director") {
      directorTasks++;
      if (directorTasks > 1) {
        throw new Error("Cannot dispatch multiple 'director' tasks concurrently on one project.");
      }
    }
    if (task.role === "visual_reviewer") {
      reviewerTasks++;
      if (reviewerTasks > 1) {
        throw new Error(
          "Cannot dispatch multiple 'visual_reviewer' tasks concurrently on one project.",
        );
      }
    }
    if (task.shotId) {
      if (seenShots.has(task.shotId)) {
        throw new Error(
          `Duplicate shotId '${task.shotId}' in parallel batch: assign disjoint shots to concurrent worker instances.`,
        );
      }
      seenShots.add(task.shotId);
    }
  }
}

export function isExecutorDisabled(
  deps: Pick<RoleRoutingDeps, "config" | "pluginRegistry">,
  id: string,
): boolean {
  return (
    deps.pluginRegistry?.workers.executors[id]?.enabled === false ||
    deps.config.executors[id]?.enabled === false
  );
}

export function circuitModel(
  deps: Pick<RoleRoutingDeps, "factory">,
  executor: IRoleExecutor,
  modelOverride?: string,
  effortOverride?: ExecutorEffort,
): string | undefined {
  const def = deps.factory.getDefinition(executor.id);
  const runtime = resolveExecutorRuntime(executor.id, def, { modelOverride, effortOverride });
  return runtime.effectiveModelSource === "cli_default" ? undefined : runtime.effectiveModel;
}

export function resolveBatchAllocationSet(
  deps: RoleRoutingDeps,
  tasks: WorkerBatchTask[],
  allocationOverride?: WorkerAllocationSlot[],
  maxConcurrency?: number,
): WorkerBatchSlot[] {
  const hasParallelTask = tasks.some((t) => isParallelWorkerRole(t.role));
  if (!hasParallelTask) return [];

  const parallelTaskCount = tasks.filter((t) => isParallelWorkerRole(t.role)).length;

  const isWorkerAdapterEnabled = (adapterId: string): boolean => {
    if (isExecutorDisabled(deps, adapterId)) return false;
    const workerAdapter = deps.pluginRegistry?.roles?.workers?.adapters?.find(
      (a) => a.executorId === adapterId,
    );
    return !(workerAdapter && workerAdapter.enabled === false);
  };

  const normalizeSlot = (raw: WorkerAllocationSlot, idx: number): WorkerBatchSlot => {
    const parsed = WorkerAllocationSlotSchema.parse({ ...raw, slotIndex: idx });
    if (!isWorkerAdapterEnabled(parsed.adapterId)) {
      if (isExecutorDisabled(deps, parsed.adapterId)) {
        throw new ResourceDisabledError("roles.workers.allocationSet", parsed.adapterId);
      }
      throw new ResourceDisabledError("roles.workers.adapters", parsed.adapterId);
    }
    const workerAdapter = deps.pluginRegistry?.roles?.workers?.adapters?.find(
      (a) => a.executorId === parsed.adapterId,
    );
    const def = deps.config.executors[parsed.adapterId];
    return {
      slotIndex: idx,
      adapterId: parsed.adapterId,
      model:
        normalizeExecutorModel(
          parsed.model ?? workerAdapter?.currentModel ?? workerAdapter?.model ?? def?.model,
        ) ?? null,
      effort: parsed.effort ?? workerAdapter?.currentEffort ?? def?.effort ?? null,
    };
  };

  const pickEnabledDefaultSlot = (preferred: WorkerAllocationSlot): WorkerAllocationSlot => {
    if (isWorkerAdapterEnabled(preferred.adapterId)) return preferred;
    const fallbackId = deps.pluginRegistry?.roles?.workers?.fallback;
    if (fallbackId && fallbackId !== "deterministic-local" && isWorkerAdapterEnabled(fallbackId)) {
      return { slotIndex: 0, adapterId: fallbackId };
    }
    const enabledAdapter = deps.pluginRegistry?.roles?.workers?.adapters?.find(
      (a) => a.executorId !== "deterministic-local" && isWorkerAdapterEnabled(a.executorId),
    );
    if (enabledAdapter) {
      return { slotIndex: 0, adapterId: enabledAdapter.executorId };
    }
    return preferred;
  };

  const validateAndNormalize = (rawSlots: WorkerAllocationSlot[]): WorkerBatchSlot[] => {
    const limit =
      maxConcurrency !== undefined ? Math.max(1, Math.round(maxConcurrency)) : rawSlots.length;
    return rawSlots.slice(0, limit).map((raw, idx) => normalizeSlot(raw, idx));
  };

  if (allocationOverride && allocationOverride.length > 0) {
    return validateAndNormalize(allocationOverride);
  }
  const lastUsed = deps.pluginRegistry?.roles?.workers?.lastUsed;
  const configuredLastUsed = lastUsed?.allocationSet;
  if (configuredLastUsed && configuredLastUsed.length > 0) {
    const first = configuredLastUsed[0]!;
    const homogeneous = configuredLastUsed.every(
      (s) =>
        s.adapterId === first.adapterId &&
        (s.candidateId ?? "") === (first.candidateId ?? "") &&
        (s.model ?? null) === (first.model ?? null) &&
        (s.effort ?? null) === (first.effort ?? null),
    );
    if (homogeneous && maxConcurrency !== undefined) {
      const count = Math.max(1, Math.round(maxConcurrency));
      const chosen = pickEnabledDefaultSlot(first);
      return Array.from({ length: count }, (_, idx) => normalizeSlot(chosen, idx));
    }
    return validateAndNormalize(configuredLastUsed);
  }
  const singleAdapterId = lastUsed?.adapterId ?? deps.pluginRegistry?.roles?.workers?.primary;
  if (singleAdapterId) {
    const chosen = pickEnabledDefaultSlot({
      slotIndex: 0,
      adapterId: singleAdapterId,
      candidateId: lastUsed?.candidateId ?? deps.pluginRegistry?.roles?.workers?.primaryCandidateId,
      model: lastUsed?.model ?? null,
      effort: lastUsed?.effort ?? null,
    });
    const count = Math.max(
      1,
      Math.round(
        maxConcurrency ??
          lastUsed?.concurrency ??
          deps.pluginRegistry?.roles?.workers?.maxConcurrency ??
          parallelTaskCount,
      ),
    );
    return Array.from({ length: count }, (_, idx) => normalizeSlot(chosen, idx));
  }
  return [];
}

export function resolveRoleExecutionPlan(
  deps: RoleRoutingDeps,
  role: WorkerRole,
  override?: DynamicRoleOverride,
): RoleExecutionPlan {
  const registrySlot = deps.pluginRegistry?.workers.slots?.[role];
  const workersLastUsed = deps.pluginRegistry?.roles?.workers?.lastUsed;
  const workerPoolPrimary =
    workersLastUsed?.adapterId ??
    workersLastUsed?.allocationSet?.[0]?.adapterId ??
    deps.pluginRegistry?.roles?.workers?.primary ??
    deps.pluginRegistry?.roles?.workers?.adapters?.find((a) => a.enabled !== false)?.executorId;
  const binding = deps.config.workers[role] ?? {
    enabled: true,
    primary: workerPoolPrimary ?? deps.config.workers.director.primary,
    timeoutSec: 1800,
    maxRetries: 1,
    skills: [],
    mcps: [],
    candidates: deps.pluginRegistry?.roles?.workers?.adapters,
  };
  const slotEnabled = registrySlot?.enabled ?? binding.enabled ?? true;
  if (!slotEnabled) {
    throw new ResourceDisabledError("workers.slots", role);
  }
  // Keep adapters/candidates in declared registration order (no invented priority weights).
  const candidates = registrySlot?.adapters ?? registrySlot?.candidates ?? binding.candidates ?? [];
  const enabledCandidates = candidates.filter(
    (c) => c.enabled && !isExecutorDisabled(deps, c.executorId),
  );
  const isCandidateDisabled = (id: string): boolean => {
    const entry = candidates.find((c) => c.executorId === id);
    return entry !== undefined && entry.enabled === false;
  };

  const roleLastUsed =
    registrySlot?.lastUsed ??
    (isParallelWorkerRole(role) && workersLastUsed
      ? workersLastUsed.adapterId
        ? {
            adapterId: workersLastUsed.adapterId,
            model: workersLastUsed.model,
            effort: workersLastUsed.effort,
          }
        : workersLastUsed.allocationSet?.[0]
          ? {
              adapterId: workersLastUsed.allocationSet[0].adapterId,
              model: workersLastUsed.allocationSet[0].model,
              effort: workersLastUsed.allocationSet[0].effort,
            }
          : undefined
      : undefined);

  let primaryId = override?.executorId ?? roleLastUsed?.adapterId ?? binding.primary;
  if (override?.executorId) {
    if (isExecutorDisabled(deps, primaryId) || isCandidateDisabled(primaryId)) {
      throw new ResourceDisabledError("workers.executors", primaryId);
    }
  } else if (isExecutorDisabled(deps, primaryId) || isCandidateDisabled(primaryId)) {
    if (
      binding.fallback &&
      binding.fallback !== primaryId &&
      !isExecutorDisabled(deps, binding.fallback) &&
      !isCandidateDisabled(binding.fallback)
    ) {
      primaryId = binding.fallback;
    } else if (enabledCandidates.length > 0 && !roleLastUsed) {
      primaryId = enabledCandidates[0]!.executorId;
    } else {
      throw new ResourceDisabledError("workers.executors", primaryId);
    }
  }
  const primary = deps.factory.getExecutor(primaryId);
  const primaryDef = deps.factory.getDefinition(primaryId);
  const fallbackCandidateId =
    override?.fallbackExecutorId === null
      ? undefined
      : (override?.fallbackExecutorId ??
        (binding.fallback &&
        binding.fallback !== primaryId &&
        !isExecutorDisabled(deps, binding.fallback) &&
        !isCandidateDisabled(binding.fallback)
          ? binding.fallback
          : undefined));
  const fallback =
    fallbackCandidateId &&
    !isExecutorDisabled(deps, fallbackCandidateId) &&
    !isCandidateDisabled(fallbackCandidateId)
      ? deps.factory.getExecutor(fallbackCandidateId)
      : undefined;
  const fallbackDef = fallback ? deps.factory.getDefinition(fallback.id) : undefined;
  const timeoutSec = override?.timeoutSec ?? binding.timeoutSec;
  const idleTimeoutSec = override?.idleTimeoutSec;
  const skills = override?.skills !== undefined ? [...new Set(override.skills)] : binding.skills;
  const mcpIds = override?.mcps !== undefined ? [...new Set(override.mcps)] : (binding.mcps ?? []);

  if (deps.pluginRegistry && override?.skills !== undefined) {
    const enabledSkills = new Set(
      deps.pluginRegistry.skills.filter((s) => s.enabled).map((s) => s.id),
    );
    for (const skillId of skills) {
      if (!enabledSkills.has(skillId)) {
        throw new Error(
          `Skill '${skillId}' is not enabled in the configured skill pool (resources/registry/agentforge.resources.json).`,
        );
      }
    }
  }

  const companionMcps: ExternalMcpPlugin[] = [];
  if (mcpIds.length > 0) {
    const pool = deps.pluginRegistry
      ? collectMcpCapableResources(deps.pluginRegistry, { enabledOnly: true })
      : [];
    for (const mcpId of mcpIds) {
      const entry = pool.find((m) => m.id === mcpId);
      if (!entry?.enabled) {
        throw new Error(
          `Companion MCP '${mcpId}' is not configured or enabled in resources/registry/agentforge.resources.json.`,
        );
      }
      companionMcps.push(entry);
    }
  }

  const primaryCandidate = candidates.find((c) => c.executorId === primaryId);
  const fallbackCandidate = fallback
    ? candidates.find((c) => c.executorId === fallback.id)
    : undefined;
  const lastUsedApplies = !override?.executorId && roleLastUsed?.adapterId === primaryId;
  const resolvedCandidateModel = normalizeExecutorModel(
    (lastUsedApplies ? roleLastUsed?.model : undefined) ??
      primaryCandidate?.currentModel ??
      primaryCandidate?.model,
  );
  const resolvedCandidateEffort =
    (lastUsedApplies ? (roleLastUsed?.effort ?? undefined) : undefined) ??
    primaryCandidate?.currentEffort ??
    primaryCandidate?.effort;

  return {
    primary,
    primaryTier: primaryDef.tier,
    primaryModel: resolvedCandidateModel ?? primaryDef.model,
    primaryEffort: (resolvedCandidateEffort ?? primaryDef.effort) as ExecutorEffort | undefined,
    primaryMaxConcurrency: primaryDef.maxConcurrency,
    fallback,
    fallbackMaxConcurrency: fallbackDef?.maxConcurrency,
    fallbackModelOverride: normalizeExecutorModel(
      fallbackCandidate?.currentModel ?? fallbackCandidate?.model,
    ),
    fallbackEffortOverride: (fallbackCandidate?.currentEffort ?? fallbackCandidate?.effort) as
      | ExecutorEffort
      | undefined,
    maxRetries: binding.maxRetries,
    modelOverride: override?.model ?? resolvedCandidateModel,
    effortOverride: (override?.effort ?? resolvedCandidateEffort) as ExecutorEffort | undefined,
    timeoutSec,
    idleTimeoutSec,
    skills,
    companionMcps,
  };
}
