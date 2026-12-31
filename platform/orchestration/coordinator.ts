import { type ChildProcess, spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type {
  Artifact,
  CheckResult,
  CoordinatorLease,
  Plan,
  PlanTaskRecord,
  PlanTaskView,
  TaskAttempt,
} from "../contracts/index.js";
import type { ArtifactRegistry } from "../core/artifactRegistry.js";
import type { CheckRegistry } from "../core/checkRegistry.js";
import { platformShortId } from "../core/hash.js";
import { isProcessAlive, terminateProcessTree } from "../core/processUtils.js";
import { PlatformNotFoundError, type PlatformStore } from "../core/store.js";
import type { WorkspaceRegistry } from "../core/workspaceRegistry.js";
import type { AdapterRegistry } from "./adapterRegistry.js";
import { PlanService } from "./planService.js";
import { ResourceClaimManager } from "./resourceClaims.js";
import { ResourceSetRegistry } from "./resourceSetRegistry.js";
import { DagScheduler } from "./scheduler.js";
import { type ExternalWorkerExecutor, TaskRunner, type TaskRunOutcome } from "./taskRunner.js";
import type {
  GateOptionResolver,
  GateSelectionValidator,
  WorkflowNodeRegistry,
} from "./workflowNodeRegistry.js";

type InFlightAttempt = {
  planId: string;
  taskId: string;
  controller: AbortController;
  promise: Promise<TaskRunOutcome>;
};
type LeaseAcquisition =
  | { acquired: true; lease: CoordinatorLease }
  | { acquired: false; holder: CoordinatorLease };
type PlanResult = {
  plan: Plan;
  tasks: PlanTaskView[];
  artifacts: Artifact[];
  checks: CheckResult[];
};
type TickResult = {
  launchedAttemptIds: string[];
  activeCount: number;
  skipped: Array<{ planId: string; taskId: string; reason: string }>;
};

const DEFAULT_POLL_INTERVAL_MS = 250;
const DEFAULT_IDLE_TIMEOUT_MS = 30_000;
const RECOVERY_ERROR = "Coordinator crash/lease expiry recovery";

function isLocalAttemptOwner(attempt: TaskAttempt): boolean {
  const hostname = os.hostname();
  return attempt.ownerHostname === undefined
    ? attempt.ownerId.startsWith(`${hostname}-`)
    : attempt.ownerHostname === hostname;
}

function terminateLocalAttemptWorker(attempt: TaskAttempt | undefined): number | undefined {
  const pid = attempt?.workerPid;
  if (pid === undefined || pid === process.pid || !attempt || !isLocalAttemptOwner(attempt)) {
    return undefined;
  }
  if (!isProcessAlive(pid)) return undefined;
  terminateProcessTree(pid);
  return pid;
}

export class PlatformCoordinator {
  readonly ownerId: string;
  private readonly singletonTtlSec: number;
  private readonly planService: PlanService;
  private readonly claims: ResourceClaimManager;
  private readonly scheduler: DagScheduler;
  private readonly runner: TaskRunner;
  private readonly inFlight = new Map<string, InFlightAttempt>();
  private readonly deadLocalOwners = new Set<string>();
  private readonly foregroundRuns = new Set<Promise<PlanResult>>();
  private lifecycle = new AbortController();
  private backgroundTimer?: NodeJS.Timeout;
  private leaseHeartbeat?: NodeJS.Timeout;
  private stopping?: Promise<void>;
  private managedLease = false;

  constructor(
    private readonly options: {
      repoRoot: string;
      store: PlatformStore;
      artifacts: ArtifactRegistry;
      checks: CheckRegistry;
      workspaces: WorkspaceRegistry;
      adapters: AdapterRegistry;
      resourceSets?: ResourceSetRegistry;
      planService?: PlanService;
      workflowNodes?: WorkflowNodeRegistry;
      resolveGateOptions?: GateOptionResolver;
      validateGateSelection?: GateSelectionValidator;
      claims?: ResourceClaimManager;
      workerExecutor?: ExternalWorkerExecutor;
      ownerId?: string;
      leaseTtlSec?: number;
      coordinatorLeaseTtlSec?: number;
      idleTimeoutMs?: number;
      pollIntervalMs?: number;
      daemonScriptPath?: string;
      pluginsConfigPath?: string;
    },
  ) {
    this.ownerId = options.ownerId ?? `${os.hostname()}-${process.pid}-${platformShortId("coord")}`;
    this.singletonTtlSec = options.coordinatorLeaseTtlSec ?? 30;
    this.planService =
      options.planService ??
      new PlanService(options.store, {
        workflowNodes: options.workflowNodes,
        validateGateSelection: options.validateGateSelection,
      });
    this.claims = options.claims ?? new ResourceClaimManager(options.store);
    const deps = {
      ...options,
      resourceSets: options.resourceSets ?? new ResourceSetRegistry(() => undefined),
      planService: this.planService,
      claims: this.claims,
    };
    this.scheduler = new DagScheduler({ ...deps, ownerId: this.ownerId });
    this.runner = new TaskRunner(deps);
  }

  activateDraftPlan(planId: string): Plan {
    const { store } = this.options;
    return store.transaction(() => {
      const plan = store.getPlan(planId);
      if (!plan) throw new PlatformNotFoundError(`Plan '${planId}' was not found`);
      if (plan.status !== "draft") return plan;
      const activated = store.savePlan({
        ...plan,
        status: "active",
        updatedAt: new Date().toISOString(),
      });
      store.bumpCreationProjectRevision(plan.projectId, (project) => ({
        ...project,
        activePlanId: planId,
        status: "active",
      }));
      store.appendPlatformEvent({
        projectId: plan.projectId,
        planId,
        type: "plan.status_changed",
        payload: { previousStatus: plan.status, status: activated.status },
      });
      return activated;
    });
  }

  acquireSingletonLease(nowMs?: number): LeaseAcquisition {
    const { store } = this.options;
    return store.transaction(() => {
      const holder = store.getCoordinatorLease(nowMs);
      if (holder && this.isDeadLocalCoordinator(holder)) {
        store.releaseCoordinatorLease(holder.ownerId);
        this.deadLocalOwners.add(holder.ownerId);
      }
      const acquired = store.tryAcquireCoordinatorLease({
        ownerId: this.ownerId,
        pid: process.pid,
        hostname: os.hostname(),
        ttlSec: this.singletonTtlSec,
        nowMs,
      });
      if (
        acquired.acquired ||
        acquired.holder.ownerId !== this.ownerId ||
        acquired.holder.pid !== process.pid ||
        acquired.holder.hostname !== os.hostname()
      )
        return acquired;
      const renewed = store.renewCoordinatorLease(this.ownerId, this.singletonTtlSec, nowMs);
      return renewed ? { acquired: true, lease: renewed } : acquired;
    });
  }

  private isDeadLocalCoordinator(holder: CoordinatorLease): boolean {
    return holder.hostname === os.hostname() && !isProcessAlive(holder.pid);
  }

  releaseSingletonLease(): boolean {
    clearInterval(this.leaseHeartbeat);
    this.leaseHeartbeat = undefined;
    this.managedLease = false;
    return this.options.store.releaseCoordinatorLease(this.ownerId);
  }

  recoverOrphanedState(nowMs = Date.now()): {
    reapedExpiredAttemptIds: string[];
    recoveredTaskIds: string[];
    failedTaskIds: string[];
    rolledBackCommitIds: string[];
    terminatedWorkerPids: number[];
  } {
    const { store, workspaces } = this.options;
    const recoverCommits = () => {
      const result = workspaces.recoverPendingWorkspaceCommits();
      for (const error of result.errors) this.recordLoopError(error);
      return result.rolledBackCommitIds;
    };
    const rolledBackCommitIds = recoverCommits();
    const { recoveredAttempts, ...result } = store.transaction(() => {
      const reapedExpiredAttemptIds = this.claims.reapExpired(nowMs).expiredAttemptIds;
      const expired = new Set(reapedExpiredAttemptIds);
      const leased = new Set(
        [...store.listResourceClaims(), ...store.listExecutorLeases()].map(
          ({ attemptId }) => attemptId,
        ),
      );
      const recoveredTaskIds: string[] = [];
      const failedTaskIds: string[] = [];
      const terminatedWorkerPids: number[] = [];
      const affected = new Map<
        string,
        {
          projectId: string;
          attemptIds: string[];
          recoveredTaskIds: string[];
          failedTaskIds: string[];
        }
      >();
      const updatedAt = new Date(nowMs).toISOString();
      const holder = store.getCoordinatorLease(nowMs);
      for (const attempt of store.listAttempts({ status: "running" })) {
        const { attemptId, ownerId, planId, projectId, taskId, workerPid } = attempt;
        // Generated owner IDs have the form hostname-PID-coord_<id>.
        const owner = /^(.*)-(\d+)-coord_[a-f0-9]+$/.exec(ownerId);
        const ownerHost =
          attempt.ownerHostname ?? (holder?.ownerId === ownerId ? holder.hostname : owner?.[1]);
        const ownerPid = holder?.ownerId === ownerId ? holder.pid : Number(owner?.[2]);
        const deadOwner =
          (ownerHost === os.hostname() &&
            Number.isInteger(ownerPid) &&
            !isProcessAlive(ownerPid)) ||
          this.deadLocalOwners.has(ownerId);
        const ownerIsRemote = ownerHost !== undefined && ownerHost !== os.hostname();
        const workerIsLocal = !ownerIsRemote && workerPid !== undefined;
        const workerIsAlive = workerIsLocal && isProcessAlive(workerPid);
        if (
          !expired.has(attemptId) &&
          !deadOwner &&
          !(workerIsLocal && !workerIsAlive && !this.inFlight.has(attemptId)) &&
          (ownerId === this.ownerId || leased.has(attemptId))
        )
          continue;
        if (workerIsAlive && workerPid !== process.pid) {
          terminateProcessTree(workerPid);
          terminatedWorkerPids.push(workerPid);
        }
        store.saveAttempt({
          ...attempt,
          workerPid: undefined,
          status: "failed",
          error: RECOVERY_ERROR,
          finishedAt: updatedAt,
        });
        this.claims.releaseAttempt(attemptId, ownerId);
        const details = affected.get(planId) ?? {
          projectId,
          attemptIds: [],
          recoveredTaskIds: [],
          failedTaskIds: [],
        };
        affected.set(planId, details);
        details.attemptIds.push(attemptId);
        const task = store.getTask(planId, taskId);
        if (
          task?.status !== "running" ||
          (task.activeAttemptId && task.activeAttemptId !== attemptId)
        )
          continue;
        const retry = task.attemptCount < task.budget.maxAttempts;
        store.saveTask({
          ...task,
          status: retry ? "queued" : "failed",
          activeAttemptId: undefined,
          lastError: RECOVERY_ERROR,
          updatedAt,
        });
        if (retry) {
          recoveredTaskIds.push(taskId);
          details.recoveredTaskIds.push(taskId);
        } else {
          failedTaskIds.push(taskId);
          details.failedTaskIds.push(taskId);
        }
      }
      for (const [planId, { projectId, ...payload }] of affected) {
        if (store.getPlan(planId)) this.planService.recomputePlanStatus(planId);
        store.appendPlatformEvent({
          projectId,
          planId,
          type: "coordinator.recovered",
          payload: { ...payload, reapedExpiredAttemptIds, ownerId: this.ownerId },
        });
      }
      return {
        reapedExpiredAttemptIds,
        recoveredTaskIds,
        failedTaskIds,
        terminatedWorkerPids,
        recoveredAttempts: affected.size > 0,
      };
    });
    this.deadLocalOwners.clear();
    // Unexpired claims held by a dead owner can hide pending commits on the first pass.
    if (recoveredAttempts || result.reapedExpiredAttemptIds.length > 0) {
      rolledBackCommitIds.push(...recoverCommits());
    }
    return { ...result, rolledBackCommitIds };
  }

  tick(planId?: string, nowMs = Date.now()): TickResult {
    const result: TickResult = {
      launchedAttemptIds: [],
      activeCount: this.inFlight.size,
      skipped: [],
    };
    if (this.stopping) return result;
    const { store } = this.options;
    const holder = store.getCoordinatorLease(nowMs);
    const lease = this.acquireSingletonLease(nowMs);
    if (!lease.acquired) return result;
    if (holder?.ownerId !== this.ownerId || holder.pid !== process.pid) this.managedLease = true;
    this.recoverOrphanedState(nowMs);
    const planIds =
      planId === undefined
        ? store
            .listPlans()
            .filter(({ status }) => status === "active")
            .map(({ id }) => id)
        : [planId];
    for (const id of planIds) {
      const { scheduled, skipped } = this.scheduler.schedulePlanTick(id, nowMs);
      for (const unit of scheduled) {
        const controller = new AbortController();
        const { attemptId } = unit.attempt;
        const promise = Promise.resolve()
          .then(() => this.runner.executeUnit(unit, controller.signal))
          .finally(() => {
            this.inFlight.delete(attemptId);
            this.releaseManagedLeaseIfIdle();
          });
        this.inFlight.set(attemptId, { planId: id, taskId: unit.task.id, controller, promise });
        void promise.catch((error: unknown) => this.recordLoopError(error, id));
        result.launchedAttemptIds.push(attemptId);
      }
      result.skipped.push(...skipped.map((skip) => ({ planId: id, ...skip })));
      if (scheduled.length === 0 && store.getPlan(id)?.status === "active") {
        this.planService.recomputePlanStatus(id);
      }
    }
    result.activeCount = this.inFlight.size;
    if (result.activeCount > 0 || this.backgroundTimer) this.startLeaseHeartbeat();
    else this.releaseManagedLeaseIfIdle();
    return result;
  }

  runPlanUntilSettled(
    planId: string,
    options?: { pollMs?: number; timeoutMs?: number },
  ): Promise<PlanResult> {
    const promise = this.runPlan(planId, options).finally(() => {
      this.foregroundRuns.delete(promise);
      this.releaseManagedLeaseIfIdle();
    });
    this.foregroundRuns.add(promise);
    return promise;
  }

  private async runPlan(
    planId: string,
    options?: { pollMs?: number; timeoutMs?: number },
  ): Promise<PlanResult> {
    const { store } = this.options;
    const pollMs = options?.pollMs ?? this.options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    const timeout = new AbortController();
    const signal = AbortSignal.any([this.lifecycle.signal, timeout.signal]);
    const timer =
      options?.timeoutMs === undefined
        ? undefined
        : setTimeout(
            () => timeout.abort(new Error(`Timed out waiting for plan '${planId}' to settle`)),
            options.timeoutMs,
          );
    try {
      signal.throwIfAborted();
      this.planService.getPlanView(planId);
      while (true) {
        signal.throwIfAborted();
        const holder = store.getCoordinatorLease();
        const alreadyOwned = holder?.ownerId === this.ownerId && holder.pid === process.pid;
        const lease = this.acquireSingletonLease();
        if (lease.acquired) {
          if (!alreadyOwned) this.managedLease = true;
          break;
        }
        await delay(pollMs, undefined, { signal });
      }
      this.startLeaseHeartbeat();
      this.recoverOrphanedState();
      while (true) {
        signal.throwIfAborted();
        if (store.getCoordinatorLease()?.ownerId !== this.ownerId) {
          throw new Error(`Coordinator lease lost while running plan '${planId}'`);
        }
        this.tick(planId);
        const { plan, tasks } = this.planService.getPlanView(planId);
        const settled = [
          "completed",
          "failed",
          "cancelled",
          "paused",
          "stalled",
          "superseded",
        ].includes(plan.status);
        const attempts = [...this.inFlight.values()];
        if (settled && !attempts.some((attempt) => attempt.planId === planId)) {
          return {
            plan,
            tasks,
            artifacts: this.options.artifacts
              .listArtifacts({ projectId: plan.projectId })
              .filter((artifact) => artifact.planId === planId),
            checks: this.options.checks.listChecks({ planId }),
          };
        }
        if (attempts.length > 0) {
          await this.waitForAttempt(attempts, signal);
        } else {
          await delay(pollMs, undefined, { signal });
        }
      }
    } catch (error) {
      if (
        timeout.signal.aborted &&
        this.managedLease &&
        !this.backgroundTimer &&
        this.foregroundRuns.size === 1
      ) {
        await this.abortAttempts(
          [...this.inFlight.values()].filter((attempt) => attempt.planId === planId),
          timeout.signal.reason,
        );
      }
      signal.throwIfAborted();
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  private async waitForAttempt(attempts: InFlightAttempt[], signal: AbortSignal): Promise<void> {
    const waiter = new AbortController();
    try {
      await Promise.race([
        ...attempts.map(({ promise }) => promise),
        delay(2_147_483_647, undefined, { signal: AbortSignal.any([waiter.signal, signal]) }),
      ]);
    } finally {
      waiter.abort();
    }
  }

  async cancelTask(
    planId: string,
    taskId: string,
    reason?: string,
  ): Promise<{
    task: PlanTaskRecord;
    abortedInFlight: boolean;
    terminatedLocalWorkerPids: number[];
    remoteCancellationNote?: string;
  }> {
    const { store } = this.options;
    const { task } = this.planService.cancelTask(planId, taskId, { reason });
    const matching = [...this.inFlight.values()].filter(
      (attempt) => attempt.planId === planId && attempt.taskId === taskId,
    );
    const terminatedLocalWorkerPids: number[] = [];
    let remoteCancellationNote: string | undefined;
    for (const attempt of store.listAttempts({ planId, taskId, status: "running" })) {
      if (this.inFlight.has(attempt.attemptId)) continue;
      const pid = terminateLocalAttemptWorker(attempt);
      if (pid !== undefined) terminatedLocalWorkerPids.push(pid);
      if (!isLocalAttemptOwner(attempt)) {
        remoteCancellationNote = "Remote worker cancellation relies on heartbeat and lease expiry";
      }
    }
    await this.abortAttempts(matching, new Error(reason ?? `Task '${taskId}' was cancelled`));
    return store.transaction(() => {
      const current = this.requireTask(planId, taskId);
      const cancelled = this.finishCancelledTask(current, task.activeAttemptId, reason);
      this.planService.recomputePlanStatus(planId);
      return {
        task: cancelled,
        abortedInFlight: matching.length > 0,
        terminatedLocalWorkerPids,
        remoteCancellationNote,
      };
    });
  }

  async cancelPlan(planId: string, reason?: string): Promise<Plan> {
    const { store } = this.options;
    const { plan, cancelledTasks } = store.transaction(() => {
      const view = this.planService.getPlanView(planId);
      const cancelledTasks = view.tasks
        .filter(({ status }) => status === "queued" || status === "running")
        .map(({ id }) => this.planService.cancelTask(planId, id, { reason }).task);
      const plan = store.savePlan({
        ...view.plan,
        status: "cancelled",
        updatedAt: new Date().toISOString(),
      });
      store.appendPlatformEvent({
        projectId: plan.projectId,
        planId,
        type: "plan.cancelled",
        payload: { reason },
      });
      return { plan, cancelledTasks };
    });
    for (const attempt of store.listAttempts({ planId, status: "running" })) {
      if (!this.inFlight.has(attempt.attemptId)) terminateLocalAttemptWorker(attempt);
    }
    await this.abortAttempts(
      [...this.inFlight.values()].filter((attempt) => attempt.planId === planId),
      new Error(reason ?? `Plan '${planId}' was cancelled`),
    );
    store.transaction(() => {
      for (const { id, activeAttemptId } of cancelledTasks) {
        this.finishCancelledTask(this.requireTask(planId, id), activeAttemptId, reason);
      }
    });
    return plan;
  }

  notifyReplacedTasks(planId: string, cancelledRunningTaskIds: string[]): void {
    const taskIds = new Set(cancelledRunningTaskIds);
    for (const attempt of this.inFlight.values()) {
      if (attempt.planId === planId && taskIds.has(attempt.taskId)) {
        attempt.controller.abort(new Error(`Task '${attempt.taskId}' was replaced`));
      }
    }
  }

  hasDaemonScript(): boolean {
    return Boolean(this.options.daemonScriptPath);
  }

  async ensureBackgroundCoordinator(options?: {
    detach?: boolean;
    idleTimeoutMs?: number;
    waitForReadyMs?: number;
    maxRetries?: number;
  }): Promise<{
    mode: "existing_lease" | "in_process_loop" | "detached_daemon";
    holder?: CoordinatorLease;
    pid?: number;
    ownerId?: string;
  }> {
    const { store, repoRoot, daemonScriptPath } = this.options;
    const existing = store.getCoordinatorLease();
    if (existing && !this.isDeadLocalCoordinator(existing)) {
      return {
        mode: "existing_lease",
        holder: existing,
        pid: existing.pid,
        ownerId: existing.ownerId,
      };
    }
    if (options?.detach === true && daemonScriptPath) {
      const idleMs = options.idleTimeoutMs ?? this.options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
      const waitForReadyMs = options.waitForReadyMs ?? 15_000;
      const attempts = Math.max(1, (options.maxRetries ?? 1) + 1);
      let failure = `no live coordinator lease appeared within ${waitForReadyMs} ms`;
      for (let attempt = 0; attempt < attempts; attempt += 1) {
        let child: ChildProcess;
        try {
          child = spawn(
            process.execPath,
            [
              "--import",
              "tsx",
              path.resolve(repoRoot, daemonScriptPath),
              "--repo-root",
              repoRoot,
              "--data-root",
              store.dataRoot,
              "--idle-timeout-ms",
              String(idleMs),
              ...(this.options.pluginsConfigPath
                ? ["--plugins-config", this.options.pluginsConfigPath]
                : []),
            ],
            { cwd: repoRoot, detached: true, stdio: "ignore", windowsHide: true },
          );
        } catch (error) {
          failure = error instanceof Error ? error.message : String(error);
          continue;
        }
        let exit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
        let spawnError: Error | undefined;
        child.once("exit", (code, signal) => {
          exit = { code, signal };
        });
        child.once("error", (error) => {
          spawnError = error;
        });
        child.unref();

        const deadline = Date.now() + waitForReadyMs;
        while (true) {
          const lease = store.getCoordinatorLease();
          if (lease && !this.isDeadLocalCoordinator(lease)) {
            const mode =
              lease.pid === child.pid && lease.hostname === os.hostname()
                ? "detached_daemon"
                : "existing_lease";
            return { mode, holder: lease, pid: lease.pid, ownerId: lease.ownerId };
          }
          if (exit || spawnError) {
            if (exit?.code === 0 && !store.listPlans().some(({ status }) => status === "active")) {
              return { mode: "detached_daemon", pid: child.pid };
            }
            failure = spawnError?.message ?? `daemon exited early (${exit?.signal ?? exit?.code})`;
            break;
          }
          const remainingMs = deadline - Date.now();
          if (remainingMs <= 0) {
            if (child.pid !== undefined && !exit && isProcessAlive(child.pid)) {
              terminateProcessTree(child.pid);
            }
            failure = `no live coordinator lease appeared within ${waitForReadyMs} ms`;
            break;
          }
          await delay(Math.min(50, remainingMs));
        }
      }
      throw new Error(`Detached platform coordinator failed to become ready: ${failure}`);
    }
    const loop = this.startBackgroundLoop({ idleTimeoutMs: options?.idleTimeoutMs });
    const holder = loop.holder ?? store.getCoordinatorLease();
    return {
      mode: loop.holder ? "existing_lease" : "in_process_loop",
      holder,
      pid: holder?.pid ?? process.pid,
      ownerId: holder?.ownerId ?? this.ownerId,
    };
  }

  startBackgroundLoop(options?: { pollIntervalMs?: number; idleTimeoutMs?: number }): {
    started: boolean;
    holder?: CoordinatorLease;
  } {
    if (this.stopping || this.backgroundTimer) return { started: false };
    const { store } = this.options;
    const lease = this.acquireSingletonLease();
    if (!lease.acquired) return { started: false, holder: lease.holder };
    this.managedLease = true;
    const pollMs =
      options?.pollIntervalMs ?? this.options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    const idleMs = options?.idleTimeoutMs ?? this.options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    let idleSince = Date.now();
    const poll = () => {
      try {
        if (store.getCoordinatorLease()?.ownerId !== this.ownerId) {
          this.handleLeaseLoss(new Error("Coordinator lease expired"));
          return;
        }
        this.tick();
        if (this.inFlight.size > 0 || store.listPlans().some(({ status }) => status === "active")) {
          idleSince = Date.now();
        } else if (Date.now() - idleSince >= idleMs) {
          this.clearBackgroundTimer();
          this.releaseManagedLeaseIfIdle();
        }
      } catch (error) {
        this.recordLoopError(error);
      }
    };
    try {
      this.recoverOrphanedState();
      this.startLeaseHeartbeat();
      this.backgroundTimer = setInterval(poll, pollMs);
      return { started: true };
    } catch (error) {
      this.releaseManagedLeaseIfIdle();
      throw error;
    }
  }

  stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    this.stopping = this.stopLoop().finally(() => {
      this.stopping = undefined;
    });
    return this.stopping;
  }

  private async stopLoop(): Promise<void> {
    this.clearBackgroundTimer();
    const reason = new Error("Coordinator stopped");
    this.lifecycle.abort(reason);
    try {
      await Promise.all([
        this.abortAttempts([...this.inFlight.values()], reason),
        Promise.allSettled(this.foregroundRuns),
      ]);
    } finally {
      this.releaseSingletonLease();
      this.lifecycle = new AbortController();
    }
  }

  private async abortAttempts(attempts: InFlightAttempt[], reason: unknown): Promise<void> {
    for (const attempt of attempts) attempt.controller.abort(reason);
    await Promise.allSettled(attempts.map(({ promise }) => promise));
  }

  private finishCancelledTask(
    task: PlanTaskRecord,
    attemptId: string | undefined,
    reason?: string,
  ): PlanTaskRecord {
    if (task.status !== "cancelled" || !attemptId) return task;
    const { store } = this.options;
    const attempt = store.getAttempt(attemptId);
    const finishedAt = new Date().toISOString();
    if (attempt?.status === "running" && attempt.ownerId !== this.ownerId) {
      // The owner observes cancellation on heartbeat and releases its leases after shutdown.
      return task;
    }
    if (attempt?.status === "running") {
      store.saveAttempt({ ...attempt, status: "cancelled", error: reason, finishedAt });
    }
    this.claims.releaseAttempt(attemptId, attempt?.ownerId);
    return task.activeAttemptId === attemptId
      ? store.saveTask({ ...task, activeAttemptId: undefined, updatedAt: finishedAt })
      : task;
  }

  private startLeaseHeartbeat(): void {
    if (this.leaseHeartbeat) return;
    const interval = Math.max(1, Math.floor((this.singletonTtlSec * 1_000) / 3));
    this.leaseHeartbeat = setInterval(() => {
      try {
        if (this.options.store.renewCoordinatorLease(this.ownerId, this.singletonTtlSec)) return;
        this.handleLeaseLoss(new Error("Coordinator lease expired"));
      } catch (error) {
        this.handleLeaseLoss(error);
      }
    }, interval);
    this.leaseHeartbeat.unref();
  }

  private handleLeaseLoss(reason: unknown): void {
    this.clearBackgroundTimer();
    clearInterval(this.leaseHeartbeat);
    this.leaseHeartbeat = undefined;
    this.managedLease = false;
    this.lifecycle.abort(reason);
    this.lifecycle = new AbortController();
    for (const attempt of this.inFlight.values()) attempt.controller.abort(reason);
  }

  private clearBackgroundTimer(): void {
    clearInterval(this.backgroundTimer);
    this.backgroundTimer = undefined;
  }

  private releaseManagedLeaseIfIdle(): void {
    if (this.inFlight.size || this.backgroundTimer || this.foregroundRuns.size || this.stopping)
      return;
    if (this.managedLease) this.releaseSingletonLease();
    else {
      clearInterval(this.leaseHeartbeat);
      this.leaseHeartbeat = undefined;
    }
  }

  private requireTask(planId: string, taskId: string): PlanTaskRecord {
    const task = this.options.store.getTask(planId, taskId);
    if (!task)
      throw new PlatformNotFoundError(`Task '${taskId}' in plan '${planId}' was not found`);
    return task;
  }

  private recordLoopError(error: unknown, planId?: string): void {
    const plan = planId === undefined ? undefined : this.options.store.getPlan(planId);
    this.options.store.appendPlatformEvent({
      projectId: plan?.projectId ?? "platform",
      planId,
      type: "coordinator.error",
      payload: {
        ownerId: this.ownerId,
        error: error instanceof Error ? error.message : String(error),
      },
    });
  }
}
