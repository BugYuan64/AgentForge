import fs from "node:fs";
import path from "node:path";
import type { WorkerCircuitBreaker } from "../../../../platform/executors/index.js";
import { defaultExpertSlotLock } from "../../../../platform/roles/shared/index.js";
import {
  DynamicOrchestrationSchema,
  type ExecutorEffort,
  type ExternalMcpPlugin,
  type WorkerAttemptRecord,
  type WorkerRole,
} from "../shared/contracts/index.js";
import { shortId } from "../shared/hash.js";
import type { IVideoWorkspace } from "../shared/interfaces.js";
import { CliAdapter } from "./executors/cliAdapters.js";
import type {
  IRoleExecutor,
  RoleExecutionRequest,
  RoleExecutionResult,
} from "./executors/types.js";
import { prepareIsolatedWorkerBundle } from "./injector.js";
import { executorGate } from "./locks.js";
import { circuitModel, type RoleRoutingDeps, resolveRoleExecutionPlan } from "./roleRouting.js";
import {
  errorMessage,
  openCircuitMessage,
  PipelineStop,
  type RunContext,
  WorkerTimeout,
} from "./runContext.js";

export type WorkerInput = Pick<
  RoleExecutionRequest,
  | "brief"
  | "directorMode"
  | "project"
  | "shotId"
  | "qcReport"
  | "previousIssues"
  | "contactSheetPath"
  | "attachments"
  | "onPid"
  | "onActivity"
> & {
  includeVideoCreatorMcp?: boolean;
};

export type ApplyResult = (result: RoleExecutionResult) => void | Promise<void>;

export type WorkerInvocationDeps = RoleRoutingDeps & {
  workspace: IVideoWorkspace;
  repoRoot: string;
  circuitBreaker: WorkerCircuitBreaker;
};

export function requireAttemptSuccess(attempt: WorkerAttemptRecord): void {
  if (attempt.status !== "succeeded") throw new Error(`${attempt.role} failed: ${attempt.summary}`);
}

export async function invokeRoleWithFallback(
  deps: WorkerInvocationDeps,
  run: RunContext,
  role: WorkerRole,
  input: WorkerInput,
  apply: ApplyResult,
): Promise<WorkerAttemptRecord> {
  if (role === "director" || role === "visual_reviewer") {
    return defaultExpertSlotLock.withExclusiveSlot(
      run.options.projectId,
      role,
      () => invokeRoleWithFallbackLocked(deps, run, role, input, apply),
      { domain: "video", dataRoot: deps.workspace.dataRoot },
    );
  }
  return invokeRoleWithFallbackLocked(deps, run, role, input, apply);
}

export async function invokeRoleWithFallbackLocked(
  deps: WorkerInvocationDeps,
  run: RunContext,
  role: WorkerRole,
  input: WorkerInput,
  apply: ApplyResult,
): Promise<WorkerAttemptRecord> {
  const parsedOrchestration = run.options.orchestration
    ? DynamicOrchestrationSchema.parse(run.options.orchestration)
    : undefined;
  const plan = resolveRoleExecutionPlan(deps, role, parsedOrchestration?.[role]);
  const workerInput =
    role === "director" ? { ...input, directorMode: input.directorMode ?? "storyboard" } : input;
  run.checkpoint();
  const checkPrimary = () =>
    deps.circuitBreaker.check(
      plan.primary.id,
      circuitModel(deps, plan.primary, plan.modelOverride, plan.effortOverride),
    );
  let lastAttempt: WorkerAttemptRecord | undefined;
  let primaryCircuit = checkPrimary();
  let retryInput = workerInput;
  for (let retry = 0; retry <= plan.maxRetries && !primaryCircuit.open; retry++) {
    const { attempt, retryable } = await invokeWorker(
      deps,
      run,
      role,
      retryInput,
      apply,
      plan.primary,
      false,
      plan.timeoutSec,
      plan.skills,
      plan.companionMcps,
      plan.primaryMaxConcurrency,
      plan.modelOverride,
      plan.effortOverride,
      plan.idleTimeoutSec,
    );
    if (attempt.status === "succeeded") return attempt;
    lastAttempt = attempt;
    primaryCircuit = checkPrimary();
    if (!retryable) break;
    if (attempt.summary) {
      retryInput = {
        ...workerInput,
        previousIssues: [
          ...(workerInput.previousIssues ?? []),
          {
            shotId: workerInput.shotId ?? "project",
            severity: "blocking",
            category: "content",
            message: attempt.summary.slice(0, 300),
            suggestedFix: "Fix the reported error from the previous attempt and regenerate output.",
          },
        ],
      };
    }
  }

  const primaryFailure = primaryCircuit.open
    ? openCircuitMessage(plan.primary.id, primaryCircuit)
    : lastAttempt?.summary;
  const secondary = plan.fallback && plan.fallback !== plan.primary ? plan.fallback : undefined;
  if (secondary) {
    const fallbackModel = circuitModel(
      deps,
      secondary,
      plan.fallbackModelOverride,
      plan.fallbackEffortOverride,
    );
    const fallbackCircuit = deps.circuitBreaker.check(secondary.id, fallbackModel);
    if (fallbackCircuit.open) {
      throw new Error(`${primaryFailure}. ${openCircuitMessage(secondary.id, fallbackCircuit)}`);
    }
    const { attempt } = await invokeWorker(
      deps,
      run,
      role,
      workerInput,
      apply,
      secondary,
      true,
      plan.timeoutSec,
      plan.skills,
      plan.companionMcps,
      plan.fallbackMaxConcurrency,
      plan.fallbackModelOverride,
      plan.fallbackEffortOverride,
      plan.idleTimeoutSec,
    );
    return attempt;
  }
  if (primaryCircuit.open) throw new Error(`${primaryFailure} No fallback executor is configured.`);
  if (lastAttempt) return lastAttempt;
  throw new Error(`Executor '${plan.primary.id}' became unavailable without a worker attempt.`);
}

export async function invokeWorker(
  deps: WorkerInvocationDeps,
  run: RunContext,
  role: WorkerRole,
  input: WorkerInput,
  apply: ApplyResult,
  executor: IRoleExecutor,
  usedFallback: boolean,
  timeoutSec: number,
  skills: string[],
  companionMcps: ExternalMcpPlugin[] = [],
  maxConcurrency?: number,
  modelOverride?: string,
  effortOverride?: ExecutorEffort,
  idleTimeoutSec?: number,
): Promise<{ attempt: WorkerAttemptRecord; retryable: boolean }> {
  run.checkpoint();
  const { projectId, runId, revisionRound } = run.state;
  const attemptId = shortId("attempt");
  const bundle = prepareIsolatedWorkerBundle({
    repoRoot: deps.repoRoot,
    dataRoot: deps.workspace.dataRoot,
    runId,
    workerId: attemptId,
    role,
    directorMode: input.directorMode,
    projectId,
    shotId: input.shotId,
    project: input.project,
    projectDir: deps.workspace.getProjectPaths(projectId).projectDir,
    skills,
    skillCatalog: deps.pluginRegistry?.skills,
    companionMcps,
    attachments: input.attachments,
    includeVideoCreatorMcp: input.includeVideoCreatorMcp === true,
    taskBrief: [
      input.brief,
      ...(input.previousIssues ?? []).map(
        ({ message, suggestedFix }) => `- ${message}\n  ${suggestedFix}`,
      ),
    ].join("\n\n"),
  });
  let contactSheetPath: string | undefined;
  if (input.contactSheetPath) {
    contactSheetPath = path.join(bundle.workerDir, "contact-sheet.png");
    fs.copyFileSync(input.contactSheetPath, contactSheetPath, fs.constants.COPYFILE_EXCL);
  }
  const round = revisionRound + 1;
  const attempt: WorkerAttemptRecord = {
    attemptId,
    executorId: executor.id,
    usedFallback,
    role,
    shotId: input.shotId,
    round,
    status: "running",
    durationMs: 0,
    summary: "",
    isolatedWorkDir: bundle.workerDir,
    startedAt: new Date().toISOString(),
  };
  const started = performance.now();
  run.state.attempts.push(attempt);
  run.emit("worker_started", { ...attempt });
  let retryable = false;
  try {
    if (!executor.isAvailable()) throw new Error(`Executor '${executor.id}' is unavailable`);
    run.checkWorkerBudget();
    const releaseSlot = await executorGate.acquire(executor.id, maxConcurrency);
    let result: RoleExecutionResult;
    try {
      const effectiveModel = circuitModel(deps, executor, modelOverride, effortOverride);
      const circuit = deps.circuitBreaker.check(executor.id, effectiveModel);
      if (circuit.open) throw new Error(openCircuitMessage(executor.id, circuit));
      run.checkWorkerBudget();
      const effectiveTimeout = Math.min(timeoutSec, (run.deadline - performance.now()) / 1_000);
      run.state.workerCallsUsed++;
      try {
        result = await executeWorker(run, executor, {
          ...input,
          contactSheetPath,
          role,
          projectId,
          round,
          bundle,
          modelOverride,
          effortOverride,
          timeoutSec: effectiveTimeout,
          idleTimeoutSec,
        });
      } catch (error) {
        if (error instanceof PipelineStop) throw error;
        retryable = !deps.circuitBreaker.recordFailure(
          executor.id,
          errorMessage(error),
          effectiveModel,
        ).tripped;
        throw error;
      }
      if (result.ok) {
        deps.circuitBreaker.recordSuccess(executor.id, effectiveModel);
      } else {
        retryable = !deps.circuitBreaker.recordFailure(
          executor.id,
          result.error ?? result.summary,
          effectiveModel,
        ).tripped;
      }
    } finally {
      releaseSlot();
    }
    attempt.logPath = result.logPath;
    attempt.audit = result.audit;
    run.checkpoint();
    if (!result.ok) {
      const failure = result.error ?? (result.summary || "Worker execution failed");
      if (/\b(?:timed out|timeout)\b/i.test(failure)) throw new WorkerTimeout(failure);
      throw new Error(failure);
    }
    await apply({ ...result, executorId: executor.id });
    run.checkpoint();
    attempt.status = "succeeded";
    attempt.summary = result.summary;
  } catch (error) {
    attempt.status =
      error instanceof PipelineStop && error.status === "cancelled"
        ? "cancelled"
        : error instanceof WorkerTimeout
          ? "timed_out"
          : "failed";
    attempt.summary = errorMessage(error);
    if (error instanceof PipelineStop) throw error;
  } finally {
    attempt.durationMs = performance.now() - started;
    attempt.finishedAt = new Date().toISOString();
    run.emit("worker_finished", { ...attempt });
  }
  return { attempt, retryable };
}

export async function executeWorker(
  run: RunContext,
  executor: IRoleExecutor,
  req: RoleExecutionRequest,
): Promise<RoleExecutionResult> {
  const controller = new AbortController();
  const isCli = executor instanceof CliAdapter;
  let rejectStopped: (error: Error) => void = () => {};
  const stopped = new Promise<never>((_, reject) => {
    rejectStopped = reject;
  });
  const abort = (error: Error) => {
    controller.abort(error);
    if (!isCli) rejectStopped(error);
  };
  const timer = setTimeout(
    () => abort(new WorkerTimeout(`Worker '${executor.id}' timed out`)),
    Math.max(1, req.timeoutSec * 1_000),
  );
  const cancellation = run.options.isCancelled
    ? setInterval(() => {
        try {
          run.checkpoint();
        } catch (error) {
          abort(error instanceof Error ? error : new Error(errorMessage(error)));
        }
      }, 100)
    : undefined;
  try {
    const execution = Promise.resolve().then(() =>
      executor.execute({ ...req, signal: controller.signal }),
    );
    // Let a CLI finish terminating its subprocesses and flush its log before retrying or releasing the shot.
    return await (isCli ? execution : Promise.race([execution, stopped]));
  } catch (error) {
    run.checkpoint();
    throw error;
  } finally {
    clearTimeout(timer);
    clearInterval(cancellation);
  }
}
