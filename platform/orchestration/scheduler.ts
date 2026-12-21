import os from "node:os";
import path from "node:path";
import type {
  Artifact,
  CreationProject,
  DomainAdapter,
  Plan,
  PlanTaskRecord,
  PlanTaskView,
  TaskAttempt,
} from "../contracts/index.js";
import type { ArtifactRegistry } from "../core/artifactRegistry.js";
import { platformShortId } from "../core/hash.js";
import type { PlatformStore } from "../core/store.js";
import type { AdapterRegistry } from "./adapterRegistry.js";
import { deriveTaskReadiness, type PlanService } from "./planService.js";
import type { ResourceClaimManager } from "./resourceClaims.js";
import type { ResourceSetRegistry } from "./resourceSetRegistry.js";
import type { GateOptionResolver, WorkflowNodeRegistry } from "./workflowNodeRegistry.js";

export interface ScheduledWorkUnit {
  project: CreationProject;
  plan: Plan;
  task: PlanTaskRecord;
  attempt: TaskAttempt;
  adapter?: DomainAdapter;
  providerId?: string;
  selectionReasons?: string[];
  executionMode: "adapter" | "worker";
  executorId: string;
  claimKeys: string[];
  resolvedInputs: Record<string, Artifact>;
}

type ScheduleSkip = { taskId: string; reason: string };
type ScheduleResult = { scheduled: ScheduledWorkUnit[]; skipped: ScheduleSkip[] };
type ResolvedInputs = Pick<ScheduledWorkUnit, "resolvedInputs"> & {
  inputHashes: TaskAttempt["inputHashes"];
};

function isUsableInput(artifact: Artifact, explicitById: boolean): boolean {
  return (
    artifact.status === "verified" ||
    artifact.status === "accepted" ||
    (explicitById && artifact.status === "recorded")
  );
}

export class DagScheduler {
  constructor(
    private readonly deps: {
      store: PlatformStore;
      planService: PlanService;
      workflowNodes?: WorkflowNodeRegistry;
      resolveGateOptions?: GateOptionResolver;
      claims: ResourceClaimManager;
      adapters: AdapterRegistry;
      resourceSets: ResourceSetRegistry;
      artifacts: ArtifactRegistry;
      ownerId: string;
      leaseTtlSec?: number;
    },
  ) {}

  schedulePlanTick(planId: string, nowMs = Date.now()): ScheduleResult {
    const { store, planService } = this.deps;
    const nowIso = new Date(nowMs).toISOString();
    const result: ScheduleResult = { scheduled: [], skipped: [] };
    const view = store.transaction(() => {
      const current = planService.getPlanView(planId);
      if (current.plan.status === "draft") {
        current.plan = store.savePlan({ ...current.plan, status: "active", updatedAt: nowIso });
        store.appendPlatformEvent({
          projectId: current.plan.projectId,
          planId,
          type: "plan.status_changed",
          payload: { previousStatus: "draft", status: "active" },
        });
      }
      if (current.plan.status !== "active") return undefined;
      const ready = this.prepareReadyTasks(current.plan, current.tasks, nowIso, result.skipped);
      return { plan: current.plan, ready };
    });
    if (!view) return result;

    for (const task of view.ready) {
      const unit = store.transaction(() => this.scheduleTask(view.plan, task, nowMs, nowIso));
      if (typeof unit === "string") result.skipped.push({ taskId: task.id, reason: unit });
      else result.scheduled.push(unit);
    }
    return result;
  }

  private pickAutoGateOption(
    strategy: string | undefined,
    options: Array<{ id: string; recommended?: boolean }>,
  ): { id: string; recommended?: boolean } | undefined {
    if (!options.length) return undefined;
    if (strategy === "first_enabled") return options[0];
    if (strategy === "highest_priority_enabled") {
      return options.find((option) => option.recommended) ?? options[0];
    }
    return options.find((option) => option.recommended) ?? options[0];
  }

  private prepareReadyTasks(
    plan: Plan,
    tasks: PlanTaskView[],
    nowIso: string,
    skipped: ScheduleSkip[],
  ): PlanTaskRecord[] {
    const { store, planService, workflowNodes, resolveGateOptions } = this.deps;
    const readyTasks = (views: PlanTaskView[]) =>
      views
        .filter((task) => task.status === "queued" && task.readiness === "ready")
        .sort((a, b) => {
          if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
          if (a.id === b.id) return 0;
          return a.id < b.id ? -1 : 1;
        });
    let ready = readyTasks(tasks);
    const mode = plan.creationMode ?? store.getCreationProject(plan.projectId)?.creationMode;
    // Resolve all pending gates before taking leases, including gates unlocked in this tick.
    while (true) {
      let advanced = false;
      for (const task of ready) {
        const gate = task.controlGate;
        if (!gate?.controllable || gate.status !== "pending") continue;
        const node = task.nodeTypeId ? workflowNodes?.get(task.nodeTypeId) : undefined;
        const options =
          resolveGateOptions?.(node, task, plan) ??
          (gate.options.length ? gate.options : (node?.controlGate?.defaultOptions ?? []));
        const event = { projectId: plan.projectId, planId: plan.id, taskId: task.id };
        if (mode === "guided_debug") {
          store.saveTask({ ...task, controlGate: { ...gate, options }, updatedAt: nowIso });
          store.savePlan({ ...plan, status: "paused", updatedAt: nowIso });
          store.appendPlatformEvent({
            projectId: plan.projectId,
            planId: plan.id,
            type: "plan.status_changed",
            payload: { previousStatus: plan.status, status: "paused" },
          });
          store.appendPlatformEvent({
            ...event,
            type: "plan.decision_gate_paused",
            payload: {
              taskId: task.id,
              nodeTypeId: task.nodeTypeId,
              optionSource: gate.optionSource,
              poolKey: gate.poolKey,
              selectionCardinality: gate.selectionCardinality,
              promptHint: gate.promptHint,
              options,
            },
          });
          skipped.push({ taskId: task.id, reason: "paused_for_decision_gate" });
          return [];
        }
        const picked = this.pickAutoGateOption(gate.autoStrategy, options);
        if (!picked && gate.optionSource === "resource_pool") {
          const reason = `No enabled resources available in pool '${gate.poolKey ?? "unknown"}'`;
          store.saveTask({
            ...task,
            status: "failed",
            controlGate: { ...gate, options },
            lastError: reason,
            updatedAt: nowIso,
          });
          store.appendPlatformEvent({ ...event, type: "task.failed", payload: { reason } });
          skipped.push({ taskId: task.id, reason });
        } else {
          planService.autoResolveControlGate(task, options, picked?.id ?? "auto", nowIso);
        }
        advanced = true;
      }
      if (!advanced) return ready;
      ready = readyTasks(planService.getPlanView(plan.id).tasks);
    }
  }

  private scheduleTask(
    snapshot: Plan,
    candidate: PlanTaskRecord,
    nowMs: number,
    nowIso: string,
  ): ScheduledWorkUnit | string {
    const { store, claims, adapters, resourceSets, ownerId, leaseTtlSec } = this.deps;
    const plan = store.getPlan(snapshot.id);
    const task = store.getTask(snapshot.id, candidate.id);
    if (
      plan?.status !== "active" ||
      plan.revision !== snapshot.revision ||
      task?.status !== "queued" ||
      task.planRevision !== candidate.planRevision
    ) {
      return "task_changed";
    }
    const dependencies = new Map<string, PlanTaskRecord>();
    for (const id of task.dependsOn) {
      const upstream = store.getTask(plan.id, id);
      if (upstream) dependencies.set(id, upstream);
    }
    if (deriveTaskReadiness(task, dependencies).readiness !== "ready") return "task_not_ready";

    if (task.attemptCount >= task.budget.maxAttempts) {
      store.saveTask({
        ...task,
        status: "failed",
        lastError: "budget_exhausted",
        updatedAt: nowIso,
      });
      store.appendPlatformEvent({
        projectId: plan.projectId,
        planId: plan.id,
        taskId: task.id,
        type: "task.failed",
        payload: { reason: "budget_exhausted" },
      });
      return "budget_exhausted";
    }

    const { mode } = task.executorPolicy;
    let adapter: DomainAdapter | undefined;
    let providerId: string | undefined;
    let selectedResourceSetId: string | undefined;
    let selectionReasons: string[] = [];
    if (mode === "worker") {
      // Keep domain adapter attached for finalizeSubmissionPatches and domain checkers.
      adapter = adapters.resolveForTask(task);
    } else {
      const hasResourceSelection =
        task.executorPolicy.resourceSetId !== undefined ||
        task.executorPolicy.providerId !== undefined ||
        task.executorPolicy.requiredFeatures.length > 0 ||
        task.executorPolicy.preferredProviders.length > 0 ||
        resourceSets.list().some((set) => set.capability === task.capability);
      if (hasResourceSelection) {
        const legacyAdapter = adapters.resolveForTask(task);
        const inferredProviderId =
          task.executorPolicy.providerId ?? legacyAdapter?.inferProviderId?.(task);
        try {
          const selected = resourceSets.resolve({
            capability: task.capability,
            workspaceKind: task.workspaceKind,
            resourceSetId: task.executorPolicy.resourceSetId,
            request: {
              resourceSetId: task.executorPolicy.resourceSetId,
              requestedProviderId: inferredProviderId,
              requiredFeatures: task.executorPolicy.requiredFeatures,
              preferredProviders: task.executorPolicy.preferredProviders,
              allowFallback: task.executorPolicy.allowFallback,
            },
          });
          adapter = selected.adapter;
          providerId = selected.provider.id;
          selectedResourceSetId = selected.decision.resourceSetId;
          selectionReasons = selected.decision.reasons;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (
            task.executorPolicy.resourceSetId !== undefined ||
            task.executorPolicy.providerId !== undefined ||
            task.executorPolicy.requiredFeatures.length > 0 ||
            task.executorPolicy.preferredProviders.length > 0
          ) {
            const failedTask = store.saveTask({
              ...task,
              status: "failed",
              lastError: `resource_selection_failed: ${message}`,
              updatedAt: nowIso,
            });
            store.appendPlatformEvent({
              projectId: plan.projectId,
              planId: plan.id,
              taskId: task.id,
              type: "task.failed",
              payload: { reason: "resource_selection_failed", message },
            });
            return failedTask.id;
          }
          adapter = legacyAdapter;
        }
      } else {
        adapter = adapters.resolveForTask(task);
      }
    }
    const executionMode = mode === "auto" ? (adapter ? "adapter" : "worker") : mode;
    if (executionMode === "adapter" && !adapter) return "no_matching_adapter";
    const executorId =
      task.executorPolicy.executorId ??
      (executionMode === "worker" ? "worker" : (adapter?.id ?? "local"));

    const inputs = this.resolveInputs(task, dependencies);
    if (typeof inputs === "string") return inputs;
    const project = store.requireCreationProject(plan.projectId);
    const derivedClaims = adapters.deriveRequiredWriteClaims(project, task, adapter);
    const effectiveClaimKeys = [...new Set([...derivedClaims, ...task.writeClaims])].sort();
    const attemptId = platformShortId("att");
    const stagingDir = path.join(
      store.dataRoot,
      "task-runs",
      plan.id,
      task.id,
      attemptId,
      "staging",
    );
    const leases = claims.tryAcquireForAttempt({
      projectId: project.id,
      taskId: task.id,
      attemptId,
      ownerId,
      claimKeys: effectiveClaimKeys,
      executorId,
      ttlSec: leaseTtlSec,
      nowMs,
    });
    if (!leases.acquired) return leases.reason;

    const attemptNumber = task.attemptCount + 1;
    const runningTask = store.saveTask({
      ...task,
      planRevision: plan.revision,
      status: "running",
      attemptCount: attemptNumber,
      activeAttemptId: attemptId,
      updatedAt: nowIso,
    });
    const attempt = store.saveAttempt({
      attemptId,
      planId: plan.id,
      projectId: project.id,
      taskId: task.id,
      planRevision: plan.revision,
      attemptNumber,
      ownerId,
      ownerHostname: os.hostname(),
      executorId,
      adapterId: adapter?.id,
      resourceSetId: selectedResourceSetId,
      providerId,
      selectionReasons,
      inputHashes: inputs.inputHashes,
      stagingDir,
      status: "running",
      outputArtifactIds: [],
      checkIds: [],
      summary: "",
      startedAt: nowIso,
    });
    store.appendPlatformEvent({
      projectId: project.id,
      planId: plan.id,
      taskId: task.id,
      attemptId,
      type: "task.scheduled",
      payload: {
        attemptNumber,
        executionMode,
        executorId,
        adapterId: adapter?.id,
        resourceSetId: selectedResourceSetId,
        providerId,
        selectionReasons,
        derivedClaimKeys: derivedClaims,
        claimKeys: effectiveClaimKeys,
      },
    });
    return {
      project,
      plan,
      task: runningTask,
      attempt,
      adapter,
      providerId,
      selectionReasons,
      executionMode,
      executorId,
      claimKeys: effectiveClaimKeys,
      resolvedInputs: inputs.resolvedInputs,
    };
  }

  private resolveInputs(
    task: PlanTaskRecord,
    dependencies: Map<string, PlanTaskRecord>,
  ): ResolvedInputs | string {
    const resolved = new Map<string, Artifact>();
    const hashes = new Map<string, string>();
    for (const ref of task.inputArtifacts) {
      const upstream = dependencies.get(ref.artifactId);
      const artifact =
        this.deps.artifacts.getArtifact(ref.artifactId) ??
        this.findUpstreamOutput(ref.alias, dependencies, upstream);
      if (!artifact) {
        if (ref.required) return `input_artifact_unavailable:${ref.artifactId}`;
        continue;
      }
      if (
        artifact.projectId !== task.projectId ||
        !isUsableInput(artifact, ref.artifactId === artifact.id)
      ) {
        return `input_artifact_unavailable:${ref.artifactId}`;
      }
      const key = ref.alias ?? artifact.id;
      if (ref.sha256 !== undefined && artifact.sha256 !== ref.sha256) {
        return `input_artifact_hash_mismatch:${artifact.id}`;
      }
      const prior = resolved.get(key);
      if (prior && prior.id !== artifact.id) return `input_artifact_alias_conflict:${key}`;
      resolved.set(key, artifact);
      hashes.set(artifact.id, artifact.sha256);
    }
    return {
      resolvedInputs: Object.fromEntries(resolved),
      inputHashes: Object.fromEntries(hashes),
    };
  }

  private findUpstreamOutput(
    alias: string | undefined,
    dependencies: Map<string, PlanTaskRecord>,
    producer?: PlanTaskRecord,
  ): Artifact | undefined {
    if (!producer && alias === undefined) return undefined;
    const matches: Artifact[] = [];
    for (const upstream of producer ? [producer] : dependencies.values()) {
      for (const artifactId of upstream.outputArtifactIds) {
        const artifact = this.deps.artifacts.getArtifact(artifactId);
        if (
          !artifact ||
          artifact.projectId !== upstream.projectId ||
          !isUsableInput(artifact, false)
        ) {
          continue;
        }
        if (
          producer ||
          (alias !== undefined &&
            (alias === upstream.id ||
              alias === artifact.id ||
              alias === artifact.kind ||
              alias === artifact.filename ||
              alias === artifact.metadata.alias))
        ) {
          matches.push(artifact);
        }
      }
    }
    return matches.sort((a, b) => {
      if (a.status !== b.status) return a.status === "accepted" ? -1 : 1;
      return b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id);
    })[0];
  }
}
