import fs from "node:fs";
import path from "node:path";
import {
  type Artifact,
  type CheckResult,
  type CheckScope,
  type DomainPatchResult,
  type PlanTaskRecord,
  type StagedOutputFile,
  type TaskAttempt,
  type WorkerSubmission,
  WorkerSubmissionSchema,
} from "../contracts/index.js";
import type { ArtifactRegistry } from "../core/artifactRegistry.js";
import type { CheckRegistry } from "../core/checkRegistry.js";
import {
  normalizePlatformRelativePath,
  PlatformPathError,
  resolveContainedPlatformPath,
} from "../core/paths.js";
import {
  PlatformLeaseLostError,
  PlatformNotFoundError,
  type PlatformStore,
} from "../core/store.js";
import type { WorkspaceRegistry } from "../core/workspaceRegistry.js";
import type { AdapterRegistry } from "./adapterRegistry.js";
import {
  buildTaskAttemptBundle,
  type TaskAttemptBundle,
  TaskInputIntegrityError,
} from "./bundleBuilder.js";
import type { PlanService } from "./planService.js";
import type { ResourceClaimManager } from "./resourceClaims.js";
import type { ScheduledWorkUnit } from "./scheduler.js";

export type ExternalWorkerExecutor = (input: {
  unit: ScheduledWorkUnit;
  bundle: TaskAttemptBundle;
  signal: AbortSignal;
}) => Promise<{ submission: WorkerSubmission; logs?: string }>;

export interface TaskRunOutcome {
  attempt: TaskAttempt;
  task: PlanTaskRecord;
  artifacts: Artifact[];
  checks: CheckResult[];
  patchResults: DomainPatchResult[];
  superseded: boolean;
  error?: string;
}

type ValidatedOutput = StagedOutputFile & { sourcePath: string };
type TaskState = { latestTask: PlanTaskRecord | undefined; superseded: boolean; stale: boolean };

class InvalidSubmissionError extends Error {}
class TaskPatchConflictError extends Error {}
class TaskCheckFailedError extends Error {}
class TaskTimeoutError extends Error {}
class TaskLeaseLostError extends Error {}

function runUntilAborted<T>(
  signal: AbortSignal,
  run: () => Promise<T>,
  hasRunningProcess: () => boolean,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => {
      // The CLI executor owns process shutdown and clears the recorded PID on close.
      if (!hasRunningProcess()) reject(signal.reason);
    };
    signal.addEventListener("abort", abort, { once: true });
    void Promise.resolve()
      .then(() => {
        signal.throwIfAborted();
        return run();
      })
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", abort));
  });
}

function checkFailed(check: CheckResult): boolean {
  return check.verdict === "failed" || check.verdict === "unavailable";
}

export class TaskRunner {
  constructor(
    private readonly deps: {
      repoRoot: string;
      store: PlatformStore;
      artifacts: ArtifactRegistry;
      checks: CheckRegistry;
      workspaces: WorkspaceRegistry;
      adapters: AdapterRegistry;
      claims: ResourceClaimManager;
      planService: PlanService;
      workerExecutor?: ExternalWorkerExecutor;
      heartbeatIntervalMs?: number;
      leaseTtlSec?: number;
    },
  ) {}

  async executeUnit(
    unit: ScheduledWorkUnit,
    externalSignal?: AbortSignal,
  ): Promise<TaskRunOutcome> {
    const { project, plan, task, attempt } = unit;
    const { repoRoot, store, claims, artifacts, workspaces, planService } = this.deps;
    const controller = new AbortController();
    const signal = externalSignal
      ? AbortSignal.any([controller.signal, externalSignal])
      : controller.signal;
    let timeout: NodeJS.Timeout | undefined;
    let heartbeat: NodeJS.Timeout | undefined;
    const outcome: TaskRunOutcome = {
      attempt,
      task,
      artifacts: [],
      checks: [],
      patchResults: [],
      superseded: false,
    };

    try {
      const leaseTtlSec = this.deps.leaseTtlSec ?? 60;
      const heartbeatMs =
        this.deps.heartbeatIntervalMs ?? Math.max(1, Math.floor((leaseTtlSec * 1000) / 3));
      timeout = setTimeout(
        () =>
          controller.abort(
            new TaskTimeoutError(
              `Task '${task.id}' exceeded its ${task.budget.timeoutSec}s timeout`,
            ),
          ),
        task.budget.timeoutSec * 1000,
      );
      heartbeat = setInterval(() => {
        try {
          const renewed = store.transaction(() => {
            const state = this.readTaskState(unit);
            if (state.superseded || state.stale) return undefined;
            return claims.renewAttempt(attempt.attemptId, attempt.ownerId, leaseTtlSec);
          });
          if (!renewed) {
            controller.abort(
              new TaskLeaseLostError("Task cancelled or superseded in another process"),
            );
            return;
          }
          if (
            renewed.renewedExecutorLeases === 0 ||
            renewed.renewedClaims < new Set(unit.claimKeys).size
          ) {
            controller.abort(
              new TaskLeaseLostError(`Execution leases lost for attempt '${attempt.attemptId}'`),
            );
          }
        } catch (error) {
          controller.abort(
            new TaskLeaseLostError(`Could not renew leases for attempt '${attempt.attemptId}'`, {
              cause: error,
            }),
          );
        }
      }, heartbeatMs);
      this.requireLiveAttempt(this.readTaskState(unit), signal);
      const bundle = buildTaskAttemptBundle({
        repoRoot,
        dataRoot: store.dataRoot,
        project,
        plan,
        task,
        attempt,
        resolvedInputs: unit.resolvedInputs,
        artifactRegistry: artifacts,
      });
      const executionWait = new AbortController();
      const cancelWait = () => {
        try {
          // A replaced worker can still return an auditable submission within its original budget.
          if (!this.readTaskState(unit).superseded) executionWait.abort(externalSignal?.reason);
        } catch (error) {
          executionWait.abort(error);
        }
      };
      externalSignal?.addEventListener("abort", cancelWait, { once: true });
      let execution: Awaited<ReturnType<TaskRunner["execute"]>>;
      try {
        const waitSignal = AbortSignal.any([controller.signal, executionWait.signal]);
        execution = await runUntilAborted(
          waitSignal,
          () => {
            signal.throwIfAborted();
            return this.execute(unit, bundle, signal);
          },
          () =>
            unit.executionMode === "worker" &&
            store.getAttempt(attempt.attemptId)?.workerPid !== undefined,
        );
      } finally {
        externalSignal?.removeEventListener("abort", cancelWait);
      }
      const submission = this.parseSubmission(execution.submission, attempt);
      if (execution.logs !== undefined) {
        const workDir = this.resolveWorkDir(unit);
        const logPath = resolveContainedPlatformPath(workDir, path.basename(bundle.logPath));
        fs.writeFileSync(logPath, execution.logs, { flag: "wx" });
        outcome.attempt = { ...attempt, logPath };
      }
      this.verifyInputIntegrity(attempt);
      const outputs = this.validateOutputs(unit, bundle, submission);

      const assertFence = (state = this.readTaskState(unit)) => {
        this.requireLiveAttempt(state, signal);
        store.assertAttemptLeaseHeld(attempt.attemptId, attempt.ownerId, unit.claimKeys);
      };
      const finished = store.transaction(() => {
        const state = this.readTaskState(unit);
        if (state.superseded) {
          // Keep a late submission for audit while this attempt still owns its leases.
          if (store.getAttempt(attempt.attemptId)?.status === "running") {
            try {
              store.assertAttemptLeaseHeld(attempt.attemptId, attempt.ownerId, unit.claimKeys);
              this.commitOutputs(unit, outputs, "superseded", outcome);
            } catch (error) {
              if (!(error instanceof PlatformLeaseLostError)) throw error;
            }
          }
          return this.finishSuperseded(unit, state, outcome, submission.summary);
        }
        assertFence(state);
        this.commitOutputs(unit, outputs, "staged", outcome);
        return undefined;
      });
      if (finished) return finished;

      const primary =
        outcome.artifacts.find(({ kind }) => kind === task.outputSpec.kind) ?? outcome.artifacts[0];
      await this.runChecks(unit, outcome, primary, signal, "artifact");
      assertFence();
      const finalizedPatches = unit.adapter?.finalizeSubmissionPatches
        ? await unit.adapter.finalizeSubmissionPatches({
            repoRoot,
            dataRoot: store.dataRoot,
            project,
            task,
            attempt,
            artifacts: outcome.artifacts.map((artifact) => ({
              id: artifact.id,
              kind: artifact.kind,
              filename: artifact.filename,
              relativePath: artifact.relativePath,
              casRelativePath: artifact.casRelativePath,
              sha256: artifact.sha256,
              size: artifact.size,
              mimeType: artifact.mimeType,
              metadata: artifact.metadata,
            })),
          })
        : [];
      assertFence();
      const patches = [...submission.patches, ...finalizedPatches];
      const checkWorkspace = async (candidateRoots?: Record<string, string>) => {
        await this.runChecks(unit, outcome, primary, signal, "workspace", candidateRoots);
        assertFence();
      };
      if (patches.length > 0) {
        const batch = await workspaces.applyDomainPatchBatch({
          projectId: project.id,
          patches,
          attemptId: attempt.attemptId,
          ownerId: attempt.ownerId,
          verifyAttemptClaims: true,
          preCommitCheck: checkWorkspace,
          resolveArtifact:
            unit.executionMode === "adapter"
              ? (artifactId) => outcome.artifacts.find(({ id }) => id === artifactId)
              : undefined,
        });
        if (!batch.ok) {
          const error = new TaskPatchConflictError(
            `Domain patch conflict: ${JSON.stringify(batch.conflict)}`,
          );
          outcome.patchResults.push({ ok: false, conflict: batch.conflict });
          store.transaction(() => {
            outcome.artifacts = outcome.artifacts.map(({ id }) =>
              artifacts.markConflict(id, error.message),
            );
            this.emit(unit, "task.patch_conflict", {
              conflict: batch.conflict,
              failedPatchIndex: batch.failedPatchIndex,
              rolledBack: batch.rolledBack,
              candidateArtifactIds: outcome.artifacts.map(({ id }) => id),
            });
          });
          throw error;
        }
        outcome.patchResults.push(...batch.results);
      } else {
        await checkWorkspace();
      }

      return store.transaction(() => {
        const state = this.readTaskState(unit);
        if (state.superseded)
          return this.finishSuperseded(unit, state, outcome, submission.summary);
        assertFence(state);
        outcome.artifacts = outcome.artifacts.map(({ id }) => artifacts.markVerified(id));
        if (task.outputSpec.autoAccept && primary) {
          const accepted = artifacts.acceptArtifact(primary.id, {
            expectedPlanRevision: attempt.planRevision,
            expectedInputHashes: attempt.inputHashes,
            deliverableId: task.outputSpec.deliverableId,
          }).artifact;
          outcome.artifacts = outcome.artifacts.map((artifact) =>
            artifact.id === accepted.id ? accepted : artifact,
          );
        }
        const finishedAt = new Date().toISOString();
        outcome.attempt = store.saveAttempt({
          ...outcome.attempt,
          ...this.resultIds(outcome),
          status: "succeeded",
          summary: submission.summary,
          finishedAt,
        });
        outcome.task = store.saveTask({
          ...(state.latestTask ?? task),
          status: "succeeded",
          activeAttemptId: undefined,
          outputArtifactIds: outcome.attempt.outputArtifactIds,
          lastError: undefined,
          updatedAt: finishedAt,
        });
        this.emit(unit, "task.succeeded", {
          ...this.resultIds(outcome),
          summary: submission.summary,
        });
        planService.recomputePlanStatus(plan.id);
        return outcome;
      });
    } catch (error) {
      return this.finishError(unit, outcome, signal, error);
    } finally {
      clearInterval(heartbeat);
      clearTimeout(timeout);
      claims.releaseAttempt(attempt.attemptId, attempt.ownerId);
    }
  }

  private execute(
    unit: ScheduledWorkUnit,
    bundle: TaskAttemptBundle,
    signal: AbortSignal,
  ): ReturnType<ExternalWorkerExecutor> {
    const { repoRoot, store, workerExecutor } = this.deps;
    if (unit.executionMode === "adapter" && unit.adapter) {
      return unit.adapter.executeTask({
        repoRoot,
        dataRoot: store.dataRoot,
        project: unit.project,
        task: unit.task,
        attempt: unit.attempt,
        workDir: bundle.workDir,
        inputsDir: bundle.inputsDir,
        stagingDir: bundle.stagingDir,
        inputArtifacts: bundle.stagedInputs,
        signal,
      });
    }
    if (workerExecutor) return workerExecutor({ unit, bundle, signal });
    throw new Error(
      `No adapter or worker executor available for capability '${unit.task.capability}'`,
    );
  }

  private parseSubmission(value: unknown, attempt: TaskAttempt): WorkerSubmission {
    try {
      const submission = WorkerSubmissionSchema.parse(value);
      if (submission.attemptId !== attempt.attemptId || submission.taskId !== attempt.taskId) {
        throw new Error("Submission task or attempt ID does not match the active attempt");
      }
      return submission;
    } catch (error) {
      throw new InvalidSubmissionError(`Invalid worker submission: ${String(error)}`, {
        cause: error,
      });
    }
  }

  private verifyInputIntegrity(attempt: TaskAttempt): void {
    for (const [artifactId, expected] of Object.entries(attempt.inputHashes)) {
      try {
        const result = this.deps.artifacts.verifyIntegrity(artifactId);
        if (!result.ok || result.expectedSha256 !== expected || result.actualSha256 !== expected) {
          throw new TaskInputIntegrityError(
            result.reason ?? "CAS SHA-256 differs from the attempt input hash",
          );
        }
      } catch (error) {
        throw new TaskInputIntegrityError(
          `Input integrity check failed for '${artifactId}': ${String(error)}`,
          { cause: error },
        );
      }
    }
  }

  private resolveWorkDir({ plan, task, attempt }: ScheduledWorkUnit): string {
    return resolveContainedPlatformPath(
      this.deps.store.dataRoot,
      `task-runs/${plan.id}/${task.id}/${attempt.attemptId}`,
    );
  }

  private validateOutputs(
    unit: ScheduledWorkUnit,
    bundle: TaskAttemptBundle,
    submission: WorkerSubmission,
  ): ValidatedOutput[] {
    const { task } = unit;
    const stagingDir = resolveContainedPlatformPath(this.resolveWorkDir(unit), "staging");
    if (
      stagingDir !== bundle.stagingDir ||
      !fs.lstatSync(stagingDir, { throwIfNoEntry: false })?.isDirectory()
    ) {
      throw new InvalidSubmissionError("Attempt staging directory is missing or was replaced");
    }
    let bytes = 0;
    return submission.outputs.map((output) => {
      // A colon in a relative path can address an alternate data stream on Windows.
      if (output.stagedRelativePath.includes(":")) {
        throw new PlatformPathError(`Invalid staged output path '${output.stagedRelativePath}'`);
      }
      const sourcePath = resolveContainedPlatformPath(stagingDir, output.stagedRelativePath);
      const stat = fs.lstatSync(sourcePath, { throwIfNoEntry: false });
      if (!stat?.isFile())
        throw new InvalidSubmissionError(
          `Expected a staged regular file at '${output.stagedRelativePath}'`,
        );
      bytes += stat.size;
      if (task.budget.maxOutputBytes !== undefined && bytes > task.budget.maxOutputBytes) {
        throw new InvalidSubmissionError(
          `Staged output exceeds the ${task.budget.maxOutputBytes}-byte limit`,
        );
      }
      const target =
        output.targetRelativePath ??
        (output.kind === task.outputSpec.kind ? task.outputSpec.targetRelativePath : undefined);
      const targetRelativePath =
        target === undefined ? undefined : normalizePlatformRelativePath(target);
      return { ...output, sourcePath, targetRelativePath };
    });
  }

  private commitOutputs(
    unit: ScheduledWorkUnit,
    outputs: ValidatedOutput[],
    status: "staged" | "superseded",
    outcome: TaskRunOutcome,
  ): void {
    const { artifacts } = this.deps;
    const { project, plan, task, attempt } = unit;
    for (const output of outputs) {
      outcome.artifacts.push(
        artifacts.commitFile({
          sourcePath: output.sourcePath,
          kind: output.kind,
          filename: output.filename,
          targetRelativePath: output.targetRelativePath,
          mimeType: output.mimeType,
          metadata: output.metadata,
          projectId: project.id,
          status,
          verified: false,
          bumpProjectRevision: false,
          producerTaskId: task.id,
          producerAttemptId: attempt.attemptId,
          planId: plan.id,
          planRevision: attempt.planRevision,
          inputArtifactHashes: attempt.inputHashes,
          sourceMode: "planned",
        }),
      );
    }
  }

  private async runChecks(
    unit: ScheduledWorkUnit,
    outcome: TaskRunOutcome,
    primary: Artifact | undefined,
    signal: AbortSignal,
    scope: CheckScope,
    candidateWorkspaceRoots?: Record<string, string>,
  ): Promise<void> {
    const { task, adapter } = unit;
    const { adapters, artifacts, checks, store } = this.deps;
    const project =
      scope === "workspace" ? store.requireCreationProject(unit.project.id) : unit.project;
    const targetWsId =
      task.workspaceId ??
      project.workspaceRefs.find((ref) => ref.kind === task.workspaceKind)?.workspaceId ??
      task.workspaceKind;
    const workspaceRootOverride =
      candidateWorkspaceRoots?.[`${task.workspaceKind}:${targetWsId}`] ??
      Object.values(candidateWorkspaceRoots ?? {})[0];
    const blocking: CheckResult[] = [];
    const run = async (
      checkerId: string,
      artifact: Artifact | undefined,
      required: boolean,
      params?: Record<string, unknown>,
    ) => {
      const state = this.readTaskState(unit);
      this.requireLiveAttempt(state, signal);
      const artifactAbsolutePath = artifact && artifacts.resolveCasAbsolutePath(artifact);
      const result = await checks.runAutomaticCheck({
        checkerId,
        project,
        task,
        attempt: outcome.attempt,
        artifact,
        artifactAbsolutePath,
        workspaceRootOverride,
        candidateWorkspaceRoots,
        params,
        fallbackAdapterCheck: async (id) =>
          adapter?.runCheck?.({
            checkerId: id,
            project,
            task,
            attempt: outcome.attempt,
            artifactPath: artifactAbsolutePath,
            artifactMetadata: artifact?.metadata,
            workspaceRootOverride,
            candidateWorkspaceRoots,
            params,
          }),
      });
      outcome.checks.push(result);
      if (required && checkFailed(result)) blocking.push(result);
    };
    if (scope === "artifact") {
      for (const artifact of outcome.artifacts)
        await run("core.artifact_integrity", artifact, true);
    }
    for (const binding of task.checks) {
      const bindingScope =
        binding.checkerId === "core.artifact_integrity"
          ? "artifact"
          : adapters.getCheckScope(binding.checkerId, adapter);
      if (bindingScope === scope)
        await run(binding.checkerId, primary, binding.required, binding.params);
    }
    if (blocking.length > 0) {
      throw new TaskCheckFailedError(
        `Required checks failed: ${blocking.map((check) => `${check.checkerId} (${check.verdict}): ${check.summary}`).join("; ")}`,
      );
    }
  }

  private readTaskState({ plan, task, attempt }: ScheduledWorkUnit): TaskState {
    const { store } = this.deps;
    const latestTask = store.getTask(plan.id, task.id);
    const latestPlan = store.getPlan(plan.id);
    const superseded =
      !latestTask ||
      latestTask.status === "superseded" ||
      latestTask.status === "cancelled" ||
      latestPlan?.status === "superseded" ||
      latestPlan?.status === "cancelled" ||
      (latestPlan !== undefined &&
        latestPlan.revision !== attempt.planRevision &&
        latestTask.planRevision !== attempt.planRevision);
    const currentAttempt = store.getAttempt(attempt.attemptId);
    const stale =
      latestTask?.status !== "running" ||
      latestTask.activeAttemptId !== attempt.attemptId ||
      currentAttempt?.status !== "running" ||
      currentAttempt.ownerId !== attempt.ownerId;
    return { latestTask, superseded, stale };
  }

  private requireLiveAttempt(state: TaskState, signal: AbortSignal): void {
    signal.throwIfAborted();
    if (state.stale || state.superseded)
      throw new TaskLeaseLostError("Task attempt is no longer active");
  }

  private resultIds(outcome: TaskRunOutcome) {
    return {
      outputArtifactIds: outcome.artifacts.map(({ id }) => id),
      checkIds: outcome.checks.map(({ id }) => id),
    };
  }

  private finishSuperseded(
    unit: ScheduledWorkUnit,
    state: TaskState,
    outcome: TaskRunOutcome,
    summary: string,
    error?: string,
  ): TaskRunOutcome {
    const { store, artifacts, planService } = this.deps;
    return store.transaction(() => {
      outcome.artifacts = outcome.artifacts.flatMap(({ id }) => {
        const artifact = store.getArtifact(id);
        if (!artifact) return [];
        return [
          artifact.status === "superseded" || artifact.status === "conflict"
            ? artifact
            : artifacts.supersedeArtifact(id, "Task was replaced or cancelled"),
        ];
      });
      const currentAttempt = store.getAttempt(unit.attempt.attemptId);
      outcome.attempt =
        currentAttempt?.status === "running" && currentAttempt.ownerId === unit.attempt.ownerId
          ? store.saveAttempt({
              ...outcome.attempt,
              ...this.resultIds(outcome),
              status: state.latestTask?.status === "cancelled" ? "cancelled" : "superseded",
              summary,
              error,
              finishedAt: new Date().toISOString(),
              workerPid: currentAttempt.workerPid,
            })
          : (currentAttempt ?? outcome.attempt);
      outcome.task = state.latestTask ?? unit.task;
      if (
        (outcome.task.status === "superseded" || outcome.task.status === "cancelled") &&
        outcome.task.activeAttemptId === unit.attempt.attemptId
      ) {
        outcome.task = store.saveTask({
          ...outcome.task,
          activeAttemptId: undefined,
          updatedAt: outcome.attempt.finishedAt ?? outcome.task.updatedAt,
        });
      }
      outcome.superseded = true;
      outcome.error = error;
      this.emit(unit, "attempt.superseded_result_discarded", this.resultIds(outcome));
      if (store.getPlan(unit.plan.id)) planService.recomputePlanStatus(unit.plan.id);
      return outcome;
    });
  }

  private finishError(
    unit: ScheduledWorkUnit,
    outcome: TaskRunOutcome,
    signal: AbortSignal,
    error: unknown,
  ): TaskRunOutcome {
    const { store, artifacts, planService } = this.deps;
    const message = error instanceof Error ? error.message : String(error);
    return store.transaction(() => {
      const state = this.readTaskState(unit);
      if (state.superseded)
        return this.finishSuperseded(unit, state, outcome, outcome.attempt.summary, message);
      outcome.artifacts = outcome.artifacts.flatMap(({ id }) => {
        const artifact = store.getArtifact(id);
        if (!artifact) return [];
        return [
          artifact.status === "staged" || artifact.status === "candidate"
            ? artifacts.rejectArtifact(id, message.slice(0, 400))
            : artifact,
        ];
      });
      outcome.error = message;
      outcome.task = state.latestTask ?? unit.task;
      const currentAttempt = store.getAttempt(unit.attempt.attemptId);
      if (state.stale) {
        outcome.attempt = currentAttempt ?? outcome.attempt;
        return outcome;
      }
      const hardFailure =
        error instanceof InvalidSubmissionError ||
        error instanceof PlatformPathError ||
        error instanceof TaskInputIntegrityError ||
        error instanceof TaskPatchConflictError ||
        error instanceof PlatformNotFoundError;
      const timedOut = !hardFailure && signal.reason instanceof TaskTimeoutError;
      const cancelled =
        !hardFailure &&
        signal.aborted &&
        !timedOut &&
        !(signal.reason instanceof TaskLeaseLostError) &&
        !(error instanceof PlatformLeaseLostError);
      const finishedAt = new Date().toISOString();
      outcome.attempt = store.saveAttempt({
        ...outcome.attempt,
        ...this.resultIds(outcome),
        status: timedOut ? "timed_out" : cancelled ? "cancelled" : "failed",
        error: message,
        finishedAt,
      });
      const retry = !hardFailure && outcome.task.attemptCount < outcome.task.budget.maxAttempts;
      outcome.task = store.saveTask({
        ...outcome.task,
        status: retry ? "queued" : "failed",
        activeAttemptId: undefined,
        lastError: message,
        updatedAt: finishedAt,
      });
      this.emit(unit, retry ? "task.retry_queued" : "task.failed", {
        error: message,
        attemptStatus: outcome.attempt.status,
      });
      planService.recomputePlanStatus(unit.plan.id);
      return outcome;
    });
  }

  private emit(
    { project, plan, task, attempt }: ScheduledWorkUnit,
    type: string,
    payload: Record<string, unknown>,
  ): void {
    this.deps.store.appendPlatformEvent({
      projectId: project.id,
      planId: plan.id,
      taskId: task.id,
      attemptId: attempt.attemptId,
      type,
      payload,
    });
  }
}
