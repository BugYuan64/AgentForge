import {
  type CreationMode,
  type Plan,
  type PlanRevision,
  type PlanStatus,
  type PlanTaskDefinition,
  type PlanTaskInput,
  PlanTaskInputSchema,
  type PlanTaskRecord,
  type PlanTaskView,
  type PlanTemplate,
  PlanTemplateSchema,
  type TaskControlGate,
  TaskExecutorPolicySchema,
  type TaskReadiness,
} from "../contracts/index.js";
import { canonicalPlatformJson, platformShortId } from "../core/hash.js";
import { PlatformNotFoundError, type PlatformStore } from "../core/store.js";
import {
  type GateSelectionValidator,
  WORKFLOW_DECISION_GATE_CAPABILITY,
  type WorkflowNodeRegistry,
} from "./workflowNodeRegistry.js";

export class PlanValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PlanValidationError";
  }
}

type DagTask = { id: string; dependsOn: string[] };
type ChangeMetadata = { author?: string; reason?: string };
type GatePatch = {
  patchParameters?: Record<string, unknown>;
  patchExecutorPolicy?: Partial<PlanTaskInput["executorPolicy"]>;
};
type RevisionInput = ChangeMetadata & { tasks: PlanTaskInput[]; basedOnCheckIds?: string[] };
type PlanChange = { plan: Plan; revision: PlanRevision; tasks: PlanTaskView[] };
const reactivatablePlanStatuses: PlanStatus[] = ["stalled", "failed", "cancelled", "completed"];

export function validateTaskDag(tasks: DagTask[]): void {
  const taskById = new Map<string, DagTask>();
  for (const task of tasks) {
    if (taskById.has(task.id)) throw new PlanValidationError(`Duplicate task ID '${task.id}'`);
    taskById.set(task.id, task);
  }
  for (const task of tasks) {
    for (const dependency of task.dependsOn) {
      if (dependency === task.id) {
        throw new PlanValidationError(`Task '${task.id}' depends on itself`);
      }
      if (!taskById.has(dependency)) {
        throw new PlanValidationError(`Task '${task.id}' has missing dependency '${dependency}'`);
      }
    }
  }

  const visited = new Set<string>();
  const visiting = new Set<string>();
  for (const task of tasks) {
    if (visited.has(task.id)) continue;
    const stack = [{ id: task.id, dependencies: task.dependsOn.values() }];
    visiting.add(task.id);
    while (stack.length > 0) {
      const frame = stack[stack.length - 1]!;
      const next = frame.dependencies.next();
      if (next.done) {
        visiting.delete(frame.id);
        visited.add(frame.id);
        stack.pop();
        continue;
      }
      const dependency = next.value;
      if (visiting.has(dependency)) {
        const cycleStart = stack.findIndex(({ id }) => id === dependency);
        const cycle = [...stack.slice(cycleStart).map(({ id }) => id), dependency];
        throw new PlanValidationError(`Task dependency cycle: ${cycle.join(" -> ")}`);
      }
      if (!visited.has(dependency)) {
        visiting.add(dependency);
        stack.push({ id: dependency, dependencies: taskById.get(dependency)!.dependsOn.values() });
      }
    }
  }
}

export function deriveTaskReadiness(
  task: PlanTaskRecord,
  taskById: Map<string, PlanTaskRecord>,
): { readiness: TaskReadiness; blockedByTaskIds: string[]; waitingOnTaskIds: string[] } {
  const blockedByTaskIds: string[] = [];
  const waitingOnTaskIds: string[] = [];
  if (task.status !== "queued") {
    return {
      readiness: task.status === "running" ? "waiting" : "terminal",
      blockedByTaskIds,
      waitingOnTaskIds,
    };
  }
  for (const dependency of task.dependsOn) {
    const status = taskById.get(dependency)?.status;
    if (status === "queued" || status === "running") waitingOnTaskIds.push(dependency);
    else if (status !== "succeeded") blockedByTaskIds.push(dependency);
  }
  let readiness: TaskReadiness = "ready";
  if (blockedByTaskIds.length > 0) readiness = "blocked";
  else if (waitingOnTaskIds.length > 0) readiness = "waiting";
  return { readiness, blockedByTaskIds, waitingOnTaskIds };
}

function taskViews(tasks: PlanTaskRecord[]): PlanTaskView[] {
  const taskById = new Map(tasks.map((task) => [task.id, task]));
  return tasks.map((task) => ({ ...task, ...deriveTaskReadiness(task, taskById) }));
}

function queuedTask(
  definition: PlanTaskDefinition,
  plan: Plan,
  createdAt = plan.updatedAt,
): PlanTaskRecord {
  return {
    ...definition,
    planId: plan.id,
    projectId: plan.projectId,
    planRevision: plan.revision,
    status: "queued",
    attemptCount: 0,
    outputArtifactIds: [],
    createdAt,
    updatedAt: plan.updatedAt,
  };
}

export class PlanService {
  constructor(
    private readonly store: PlatformStore,
    private readonly options?: {
      workflowNodes?: WorkflowNodeRegistry;
      validateGateSelection?: GateSelectionValidator;
    },
  ) {}

  private taskDefinition(task: PlanTaskInput): PlanTaskDefinition {
    const definition = PlanTaskInputSchema.parse(task);
    if (this.options?.workflowNodes && (definition.nodeTypeId || definition.controlGate)) {
      // Preserve which fields the caller supplied before schema defaults were applied.
      definition.controlGate = this.options.workflowNodes.hydrateTaskControlGate(
        definition,
        task.controlGate,
      );
    }
    return definition;
  }

  createPlan(input: {
    id?: string;
    projectId: string;
    title: string;
    tasks: PlanTaskInput[];
    author?: string;
    reason?: string;
    templateId?: string;
    creationMode?: CreationMode;
    activate?: boolean;
  }): PlanChange {
    return this.store.transaction(() => {
      const project = this.store.requireCreationProject(input.projectId);
      const definitions = input.tasks.map((task) => this.taskDefinition(task));
      validateTaskDag(definitions);
      const id = input.id ?? platformShortId("plan");
      if (this.store.getPlan(id)) throw new PlanValidationError(`Plan '${id}' already exists`);
      const now = new Date().toISOString();
      const plan = this.store.savePlan({
        id,
        projectId: project.id,
        title: input.title,
        revision: 1,
        status: input.activate ? "active" : "draft",
        creationMode: input.creationMode ?? project.creationMode,
        templateId: input.templateId,
        createdBy: input.author ?? "external_brain",
        createdAt: now,
        updatedAt: now,
      });
      const revision = this.saveRevision(
        plan,
        input,
        definitions.map(({ id }) => id),
      );
      const tasks = definitions.map((definition) =>
        this.store.saveTask(queuedTask(definition, plan)),
      );
      this.store.bumpCreationProjectRevision(project.id, (current) => ({
        ...current,
        planRefs: current.planRefs.includes(plan.id)
          ? current.planRefs
          : [...current.planRefs, plan.id],
        ...(input.activate ? { activePlanId: plan.id, status: "active" } : {}),
      }));
      this.store.appendPlatformEvent({
        projectId: project.id,
        planId: plan.id,
        type: "plan.created",
        payload: { revision: plan.revision, taskIds: revision.taskIds, status: plan.status },
      });
      return { plan, revision, tasks: taskViews(tasks) };
    });
  }

  getPlanView(planId: string): { plan: Plan; revisions: PlanRevision[]; tasks: PlanTaskView[] } {
    const plan = this.requirePlan(planId);
    const revisions = this.store.listPlanRevisions(planId);
    const tasks = taskViews(this.store.listTasks(planId));
    return { plan, revisions, tasks };
  }

  appendTasks(planId: string, input: RevisionInput): PlanChange {
    return this.store.transaction(() => {
      const { plan, tasks, revisions } = this.getPlanView(planId);
      const definitions = input.tasks.map((task) => this.taskDefinition(task));
      validateTaskDag([...tasks, ...definitions]);
      const reactivate = definitions.length > 0 && reactivatablePlanStatuses.includes(plan.status);
      const updatedPlan = this.store.savePlan({
        ...plan,
        revision: plan.revision + 1,
        status: reactivate ? "active" : plan.status,
        updatedAt: new Date().toISOString(),
      });
      const added = definitions.map((definition) =>
        this.store.saveTask(queuedTask(definition, updatedPlan)),
      );
      const priorIds =
        revisions.find(({ revision }) => revision === plan.revision)?.taskIds ??
        tasks.map(({ id }) => id);
      const revision = this.saveRevision(updatedPlan, input, [
        ...priorIds,
        ...added.map(({ id }) => id),
      ]);
      this.store.appendPlatformEvent({
        projectId: plan.projectId,
        planId,
        type: "plan.tasks_appended",
        payload: { revision: updatedPlan.revision, taskIds: added.map(({ id }) => id) },
      });
      return { plan: updatedPlan, revision, tasks: taskViews(this.store.listTasks(planId)) };
    });
  }

  cancelTask(
    planId: string,
    taskId: string,
    input: ChangeMetadata = {},
  ): {
    task: PlanTaskRecord;
    wasRunning: boolean;
  } {
    return this.store.transaction(() => {
      this.requirePlan(planId);
      const current = this.requireTask(planId, taskId);
      if (current.status === "succeeded") {
        throw new PlanValidationError(`Cannot cancel succeeded task '${taskId}'`);
      }
      const wasRunning = current.status === "running";
      if (!wasRunning && current.status !== "queued") return { task: current, wasRunning };
      const task = this.store.saveTask({
        ...current,
        status: "cancelled",
        updatedAt: new Date().toISOString(),
      });
      this.store.appendPlatformEvent({
        projectId: task.projectId,
        planId,
        taskId,
        attemptId: task.activeAttemptId,
        type: "task.cancelled",
        payload: { ...input, wasRunning },
      });
      return { task, wasRunning };
    });
  }

  retryTask(
    planId: string,
    taskId: string,
    input: ChangeMetadata & { resetAttemptCount?: boolean } = {},
  ): PlanTaskView {
    return this.store.transaction(() => {
      const plan = this.requirePlan(planId);
      const task = this.requireTask(planId, taskId);
      if (task.status !== "failed" && task.status !== "cancelled") {
        throw new PlanValidationError(`Cannot retry ${task.status} task '${taskId}'`);
      }
      const attemptCount = input.resetAttemptCount ? 0 : task.attemptCount;
      let budget = task.budget;
      if (attemptCount >= budget.maxAttempts) {
        if (attemptCount >= 10) {
          throw new PlanValidationError(
            `Task '${taskId}' reached the attempt limit of 10. Retry with resetAttemptCount enabled.`,
          );
        }
        budget = { ...budget, maxAttempts: attemptCount + 1 };
      }
      const updatedAt = new Date().toISOString();
      const saved = this.store.saveTask({
        ...task,
        status: "queued",
        activeAttemptId: undefined,
        lastError: undefined,
        attemptCount,
        budget,
        updatedAt,
      });
      if (reactivatablePlanStatuses.includes(plan.status)) {
        this.store.savePlan({ ...plan, status: "active", updatedAt });
      }
      this.store.appendPlatformEvent({
        projectId: plan.projectId,
        planId,
        taskId,
        type: "task.retried",
        payload: { ...input, attemptCount, maxAttempts: budget.maxAttempts },
      });
      const taskById = new Map(this.store.listTasks(planId).map((record) => [record.id, record]));
      return { ...saved, ...deriveTaskReadiness(saved, taskById) };
    });
  }

  replacePendingPlan(
    planId: string,
    input: RevisionInput & { cancelRunningReplaced?: boolean },
  ): PlanChange & {
    cancelledRunningTaskIds: string[];
    supersededTaskIds: string[];
    invalidatedTaskIds: string[];
    supersededArtifactIds: string[];
  } {
    return this.store.transaction(() => {
      const previousPlan = this.requirePlan(planId);
      const existing = this.store.listTasks(planId);
      const definitions = input.tasks.map((task) => this.taskDefinition(task));
      const proposedIds = new Set<string>();
      for (const { id } of definitions) {
        if (proposedIds.has(id)) throw new PlanValidationError(`Duplicate task ID '${id}'`);
        proposedIds.add(id);
      }
      const plan: Plan = {
        ...previousPlan,
        revision: previousPlan.revision + 1,
        status: "active",
        updatedAt: new Date().toISOString(),
      };
      const existingById = new Map(existing.map((task) => [task.id, task]));
      const active = existing.filter(({ status }) => status === "succeeded");
      const queued: PlanTaskRecord[] = [];
      for (const definition of definitions) {
        const current = existingById.get(definition.id);
        if (current?.status === "succeeded") continue;
        if (current?.status === "superseded") {
          throw new PlanValidationError(`Task '${current.id}' was superseded. Use a new task ID.`);
        }
        if (current?.status === "running") {
          if (
            input.cancelRunningReplaced !== false ||
            canonicalPlatformJson(PlanTaskInputSchema.parse(current)) !==
              canonicalPlatformJson(definition)
          ) {
            throw new PlanValidationError(
              `Task '${current.id}' is running. Use a new task ID to replan it.`,
            );
          }
          active.push(current);
          continue;
        }
        queued.push(queuedTask(definition, plan, current?.createdAt));
      }
      active.push(...queued);
      validateTaskDag(active);

      const cancelledRunningTaskIds: string[] = [];
      const supersededTaskIds: string[] = [];
      const invalidatedTaskIds = new Set<string>();
      for (const task of existing) {
        if (proposedIds.has(task.id)) continue;
        if (task.status === "running" || task.status === "failed") {
          this.store.saveTask({ ...task, status: "superseded", updatedAt: plan.updatedAt });
          supersededTaskIds.push(task.id);
          invalidatedTaskIds.add(task.id);
          if (task.status === "running" && input.cancelRunningReplaced !== false) {
            cancelledRunningTaskIds.push(task.id);
          }
        } else if (task.status === "queued") {
          this.store.saveTask({ ...task, status: "cancelled", updatedAt: plan.updatedAt });
          invalidatedTaskIds.add(task.id);
        }
      }
      const supersededArtifactIds: string[] = [];
      if (invalidatedTaskIds.size > 0) {
        for (const artifact of this.store.listArtifacts({ projectId: plan.projectId })) {
          if (
            artifact.planId !== planId ||
            artifact.producerTaskId === undefined ||
            !invalidatedTaskIds.has(artifact.producerTaskId) ||
            artifact.status === "accepted" ||
            artifact.status === "superseded" ||
            artifact.status === "rejected"
          ) {
            continue;
          }
          this.store.saveArtifact({
            ...artifact,
            status: "superseded",
            decisionNote: `Producer task invalidated by plan revision ${plan.revision}`,
            updatedAt: plan.updatedAt,
          });
          supersededArtifactIds.push(artifact.id);
        }
      }
      this.store.savePlan(plan);
      for (const task of queued) this.store.saveTask(task);
      const revision = this.saveRevision(
        plan,
        input,
        active.map(({ id }) => id),
      );
      const invalidation = {
        cancelledRunningTaskIds,
        supersededTaskIds,
        invalidatedTaskIds: [...invalidatedTaskIds],
        supersededArtifactIds,
      };
      this.store.appendPlatformEvent({
        projectId: plan.projectId,
        planId,
        type: "plan.replaced",
        payload: { revision: plan.revision, taskIds: revision.taskIds, ...invalidation },
      });
      return { plan, revision, tasks: taskViews(this.store.listTasks(planId)), ...invalidation };
    });
  }

  resolveControlGate(
    planId: string,
    taskId: string,
    input: GatePatch & { selectedOptionIds: string[]; userNotes?: string; resolvedBy?: string },
  ): { plan: Plan; task: PlanTaskView } {
    return this.store.transaction(() => {
      let plan = this.requirePlan(planId);
      const task = this.requireTask(planId, taskId);
      const gate = task.controlGate;
      if (task.status !== "queued" || !gate?.controllable || gate.status !== "pending") {
        throw new PlanValidationError(`Task '${taskId}' has no pending controllable gate`);
      }
      const { selectedOptionIds, userNotes } = input;
      if (
        !selectedOptionIds.length ||
        (gate.selectionCardinality === "single" && selectedOptionIds.length !== 1)
      ) {
        throw new PlanValidationError(
          `Select ${gate.selectionCardinality === "single" ? "exactly" : "at least"} one option for task '${taskId}'`,
        );
      }
      const node = task.nodeTypeId ? this.options?.workflowNodes?.get(task.nodeTypeId) : undefined;
      const validate = this.options?.validateGateSelection;
      validate?.(node, task, selectedOptionIds);
      if (gate.optionSource === "resource_pool" && !validate) {
        const unknown = selectedOptionIds.find(
          (id) => !gate.options.some((option) => option.id === id),
        );
        if (unknown !== undefined)
          throw new PlanValidationError(
            `Unknown resource option '${unknown}' for task '${taskId}'`,
          );
      }
      const now = new Date().toISOString();
      this.saveGateSelection(
        task,
        {
          ...gate,
          status: "approved",
          selectedOptionIds,
          userNotes,
          resolvedAt: now,
          resolvedBy: input.resolvedBy ?? "user",
        },
        now,
        input,
      );
      if (plan.status === "paused") {
        plan = this.store.savePlan({ ...plan, status: "active", updatedAt: now });
        this.store.appendPlatformEvent({
          projectId: plan.projectId,
          planId,
          type: "plan.status_changed",
          payload: { previousStatus: "paused", status: "active" },
        });
      }
      this.store.appendPlatformEvent({
        projectId: plan.projectId,
        planId,
        taskId,
        type: "plan.decision_gate_resolved",
        payload: { taskId, nodeTypeId: task.nodeTypeId, selectedOptionIds, userNotes },
      });
      return {
        plan,
        task: taskViews(this.store.listTasks(planId)).find((entry) => entry.id === taskId)!,
      };
    });
  }

  /** Called inside the scheduling transaction with freshly resolved options. */
  autoResolveControlGate(
    task: PlanTaskRecord,
    options: TaskControlGate["options"],
    selectedId: string,
    now: string,
  ): PlanTaskRecord {
    const selectedOptionIds = [selectedId];
    const saved = this.saveGateSelection(
      task,
      {
        ...task.controlGate!,
        options,
        status: "auto_resolved",
        selectedOptionIds,
        resolvedAt: now,
        resolvedBy: "auto",
      },
      now,
    );
    this.store.appendPlatformEvent({
      projectId: task.projectId,
      planId: task.planId,
      taskId: task.id,
      type: "plan.decision_gate_auto_resolved",
      payload: { taskId: task.id, nodeTypeId: task.nodeTypeId, selectedOptionIds },
    });
    return saved;
  }

  private saveGateSelection(
    task: PlanTaskRecord,
    gate: TaskControlGate,
    now: string,
    patch: GatePatch = {},
  ): PlanTaskRecord {
    const { selectedOptionIds } = gate;
    const matched = selectedOptionIds.map((id) => gate.options.find((option) => option.id === id));
    const providerId = matched.find((option) => option?.providerId)?.providerId;
    const adapterId = matched.find((option) => option?.adapterId)?.adapterId;
    const saved = this.store.saveTask({
      ...task,
      controlGate: gate,
      status: task.capability === WORKFLOW_DECISION_GATE_CAPABILITY ? "succeeded" : "queued",
      parameters: {
        ...task.parameters,
        ...patch.patchParameters,
        selectedOptionIds,
        ...(selectedOptionIds.length === 1 && { selectedOptionId: selectedOptionIds[0] }),
      },
      executorPolicy: TaskExecutorPolicySchema.parse({
        ...task.executorPolicy,
        ...(providerId && { providerId }),
        ...(adapterId && { adapterId }),
        ...patch.patchExecutorPolicy,
      }),
      updatedAt: now,
    });
    if (task.nodeTypeId === "node.game.select_engine" && selectedOptionIds.length === 1) {
      const normalizedEngineId =
        selectedOptionIds[0] === "godot" ? "godot4" : selectedOptionIds[0]!;
      const project = this.store.requireCreationProject(task.projectId);
      const workspace = project.workspaceRefs.find((ref) => ref.kind === "game");
      if (workspace && workspace.metadata.engine !== normalizedEngineId) {
        workspace.metadata.engine = normalizedEngineId;
        this.store.bumpCreationProjectRevision(project.id, () => project);
      }
    }
    this.propagateGateSelectionDownstream(saved, gate, providerId, adapterId, now);
    return saved;
  }

  private propagateGateSelectionDownstream(
    gateTask: PlanTaskRecord,
    gate: TaskControlGate,
    providerId: string | undefined,
    adapterId: string | undefined,
    now: string,
  ): void {
    const selectedId = gate.selectedOptionIds[0];
    if (!selectedId) return;
    const allTasks = this.store.listTasks(gateTask.planId);
    const dependents = allTasks.filter(
      (candidate) =>
        candidate.status === "queued" &&
        candidate.id !== gateTask.id &&
        candidate.dependsOn.includes(gateTask.id),
    );
    for (const downstream of dependents) {
      const nextParams: Record<string, unknown> = { ...downstream.parameters };
      let nextPolicy = downstream.executorPolicy;
      let changed = false;

      if (
        gateTask.nodeTypeId === "node.modeling.select_provider" ||
        gateTask.nodeTypeId === "node.video.select_video_provider" ||
        gateTask.nodeTypeId === "node.image.select_provider"
      ) {
        if (selectedId === "plate_animated") {
          nextParams.fallbackRoute = "plate_animated";
          changed = true;
        } else {
          if (nextParams.selectedProviderId === undefined) {
            nextParams.selectedProviderId = selectedId;
            changed = true;
          }
          if (providerId && !nextPolicy.providerId) {
            nextPolicy = TaskExecutorPolicySchema.parse({
              ...nextPolicy,
              providerId,
              ...(adapterId && !nextPolicy.adapterId ? { adapterId } : {}),
            });
            changed = true;
          }
        }
      } else if (gateTask.nodeTypeId === "node.game.select_engine") {
        const normalizedEngineId = selectedId === "godot" ? "godot4" : selectedId;
        if (nextParams.selectedEngineId === undefined) {
          nextParams.selectedEngineId = normalizedEngineId;
          changed = true;
        }
        if (adapterId && !nextPolicy.adapterId) {
          nextPolicy = TaskExecutorPolicySchema.parse({
            ...nextPolicy,
            adapterId,
          });
          changed = true;
        }
      } else if (gateTask.nodeTypeId === "node.ideation.proposals") {
        if (nextParams.selectedProposalId === undefined) {
          nextParams.selectedProposalId = selectedId;
          changed = true;
        }
      }

      if (changed) {
        this.store.saveTask({
          ...downstream,
          parameters: nextParams,
          executorPolicy: nextPolicy,
          updatedAt: now,
        });
      }
    }
  }

  recomputePlanStatus(planId: string): Plan {
    return this.store.transaction(() => {
      const { plan, tasks } = this.getPlanView(planId);
      if (plan.status === "cancelled" || plan.status === "superseded") return plan;
      if (
        plan.status === "paused" &&
        tasks.some(
          ({ status, controlGate }) =>
            status === "queued" && controlGate?.controllable && controlGate.status === "pending",
        )
      )
        return plan;
      let status: PlanStatus = plan.status;
      if (tasks.some(({ readiness }) => readiness === "ready" || readiness === "waiting")) {
        if (status !== "paused") status = "active";
      } else if (tasks.some((task) => task.status === "failed" || task.readiness === "blocked")) {
        status = "stalled";
      } else if (tasks.some((task) => task.status === "succeeded")) {
        status = "completed";
      } else if (tasks.some((task) => task.status === "cancelled")) {
        status = "cancelled";
      }
      if (status === plan.status) return plan;
      const saved = this.store.savePlan({ ...plan, status, updatedAt: new Date().toISOString() });
      this.store.appendPlatformEvent({
        projectId: plan.projectId,
        planId,
        type: "plan.status_changed",
        payload: { previousStatus: plan.status, status },
      });
      return saved;
    });
  }

  savePlanAsTemplate(
    planId: string,
    input: { id?: string; name: string; description?: string; tags?: string[] },
  ): PlanTemplate {
    return this.store.transaction(() => {
      const { plan, revisions, tasks } = this.getPlanView(planId);
      const revision = revisions.find(({ revision }) => revision === plan.revision);
      const taskIds = revision && new Set(revision.taskIds);
      const definitions = tasks
        .filter((task) => taskIds?.has(task.id) ?? task.status !== "superseded")
        .map((task) => PlanTaskInputSchema.parse(task));
      validateTaskDag(definitions);
      const id = input.id ?? platformShortId("template");
      const now = new Date().toISOString();
      return this.store.savePlanTemplate(
        PlanTemplateSchema.parse({
          ...input,
          id,
          workspaceKinds: [...new Set(definitions.map(({ workspaceKind }) => workspaceKind))],
          tasks: definitions,
          createdAt: this.store.getPlanTemplate(id)?.createdAt ?? now,
          updatedAt: now,
        }),
      );
    });
  }

  instantiateTemplate(
    templateId: string,
    input: {
      projectId: string;
      title?: string;
      parameterOverrides?: Record<string, Record<string, unknown>>;
      creationMode?: CreationMode;
      author?: string;
    },
  ): PlanChange {
    const template = this.store.getPlanTemplate(templateId);
    if (!template) throw new PlatformNotFoundError(`Plan template '${templateId}' was not found`);
    return this.createPlan({
      projectId: input.projectId,
      title: input.title ?? template.name,
      creationMode: input.creationMode,
      author: input.author,
      templateId,
      tasks: template.tasks.map((task) => ({
        ...task,
        parameters: { ...task.parameters, ...input.parameterOverrides?.[task.id] },
      })),
    });
  }

  private requirePlan(planId: string): Plan {
    const plan = this.store.getPlan(planId);
    if (!plan) throw new PlatformNotFoundError(`Plan '${planId}' was not found`);
    return plan;
  }

  private requireTask(planId: string, taskId: string): PlanTaskRecord {
    const task = this.store.getTask(planId, taskId);
    if (!task)
      throw new PlatformNotFoundError(`Task '${taskId}' was not found in plan '${planId}'`);
    return task;
  }

  private saveRevision(
    plan: Plan,
    input: ChangeMetadata & { basedOnCheckIds?: string[] },
    taskIds: string[],
  ): PlanRevision {
    return this.store.savePlanRevision({
      planId: plan.id,
      revision: plan.revision,
      author: input.author ?? "external_brain",
      reason: input.reason ?? "",
      basedOnCheckIds: input.basedOnCheckIds ?? [],
      taskIds,
      createdAt: plan.updatedAt,
    });
  }
}
