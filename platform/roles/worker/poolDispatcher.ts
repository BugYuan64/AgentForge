import fs from "node:fs";
import path from "node:path";
import type {
  PlatformExpertDomain,
  WorkerRoleSlotDescriptor,
} from "../../contracts/expertSlots.js";
import {
  ROLE_NEEDS_INPUT_FILENAME,
  type RoleAttemptTraceEntry,
  type WorkerBatchItemResult,
  type WorkerBatchRunOutcome,
  type WorkerBatchRunRequest,
  type WorkerBatchTaskInput,
  type WorkerPoolRolePort,
} from "../../contracts/roles.js";
import { platformShortId } from "../../core/hash.js";
import { resolveContainedPlatformPath } from "../../core/paths.js";
import { defaultRoleExecutorRegistry } from "../../executors/builtin/index.js";
import type { RoleExecutorRegistry } from "../../executors/plugin.js";
import { runRoleExecutor } from "../../executors/runner.js";
import {
  PersistedWorkerJobManager,
  type WorkerJobRecord,
  type WorkerJobStatus,
} from "../shared/asyncJobs.js";
import { assembleWorkerBundle, refreshWorkspaceIndex } from "../shared/bundleAssembler.js";
import { executePlatformRoleTask, type RoleAttemptExecutionResult } from "../shared/roleKernel.js";
import {
  buildRoleStreamLogPath,
  emitRoleProgress,
  startRoleHeartbeat,
} from "../shared/roleProgress.js";
import {
  loadPlatformRoleSlotConfig,
  type ResolvedWorkerAllocationSlot,
  resolveWorkerAllocationSet,
} from "../shared/slotConfig.js";
import { defaultWorkerRoleSlotRegistry, type WorkerRoleSlotRegistry } from "./slotRegistry.js";

const DEFAULT_WORKER_AGENTS_MD = [
  "# Worker instructions",
  "Work on the assigned task inside this workspace. Read the task brief and any designated skills.",
  "Use the provided context and attachments. Keep writes within the task's allowed paths.",
].join("\n\n");

interface WorkerPoolDependencies {
  executorRegistry?: RoleExecutorRegistry;
  slotRegistry?: WorkerRoleSlotRegistry;
}

export interface WorkerAsyncBatchRequest<TArtifact = unknown>
  extends WorkerBatchRunRequest<TArtifact> {
  projectId: string;
  batchId?: string;
  jobManager?: PersistedWorkerJobManager;
  onTaskComplete?(ctx: {
    task: WorkerBatchTaskInput;
    result: WorkerBatchItemResult<TArtifact>;
    job: WorkerJobRecord;
  }): Promise<Partial<WorkerJobRecord> | undefined> | Partial<WorkerJobRecord> | undefined;
  onBatchComplete?(outcome: WorkerBatchRunOutcome<TArtifact>): Promise<void> | void;
}

export interface WorkerAsyncBatchStartResult<TArtifact = unknown> {
  async: true;
  batchId: string;
  domain: PlatformExpertDomain;
  slotRole: string;
  concurrency: number;
  total: number;
  jobIds: string[];
  jobs: WorkerJobRecord[];
  waitForCompletion(): Promise<WorkerBatchRunOutcome<TArtifact>>;
}

interface ExecuteTaskRuntimeHooks {
  signal?: AbortSignal;
  onSpawn?: (pid: number | undefined) => void;
  onActivity?: () => void;
}

function mergeAbortSignals(
  a?: AbortSignal,
  b?: AbortSignal,
): { signal?: AbortSignal; cleanup: () => void } {
  if (!a && !b) return { signal: undefined, cleanup: () => {} };
  if (!a) return { signal: b, cleanup: () => {} };
  if (!b || a === b) return { signal: a, cleanup: () => {} };
  const controller = new AbortController();
  const abort = () => {
    if (!controller.signal.aborted) controller.abort();
  };
  if (a.aborted || b.aborted) {
    controller.abort();
    return { signal: controller.signal, cleanup: () => {} };
  }
  a.addEventListener("abort", abort, { once: true });
  b.addEventListener("abort", abort, { once: true });
  return {
    signal: controller.signal,
    cleanup: () => {
      a.removeEventListener("abort", abort);
      b.removeEventListener("abort", abort);
    },
  };
}

function describeTask<TArtifact>(
  task: WorkerBatchTaskInput,
  workerDir: string,
  slot: ResolvedWorkerAllocationSlot,
  mode: WorkerBatchItemResult["mode"],
): WorkerBatchItemResult<TArtifact> {
  return {
    taskId: task.id,
    slotIndex: slot.slotIndex,
    ok: mode === "dry_run",
    mode,
    executorId: slot.adapterId,
    executorKind: slot.kind,
    model: slot.model,
    effort: slot.effort,
    workerDir,
    stagedSkillPaths: [],
    attempts: 0,
    durationMs: 0,
  };
}

export async function dispatchWorkerPoolBatch<TArtifact = unknown>(
  request: WorkerBatchRunRequest<TArtifact>,
  deps: WorkerPoolDependencies = {},
): Promise<WorkerBatchRunOutcome<TArtifact>> {
  const registry = deps.executorRegistry ?? defaultRoleExecutorRegistry;
  const slotRegistry = deps.slotRegistry ?? defaultWorkerRoleSlotRegistry;
  const { allocationSet } = resolveWorkerAllocationSet({
    repoRoot: request.repoRoot,
    configPath: request.configPath,
    role: request.slotRole,
    allocationOverride: request.allocationOverride,
    maxConcurrencyOverride: request.maxConcurrencyOverride,
    taskCount: request.tasks.length,
    requireWorkersEnabled: request.requireWorkersEnabled,
    registry,
  });
  const concurrency = Math.min(allocationSet.length, request.tasks.length);
  if (request.tasks.length && concurrency === 0) {
    throw new Error("A worker batch with tasks requires at least one allocation slot.");
  }

  const mode = request.dryRun === true ? "dry_run" : "executed";
  const rawRunId = request.runId
    ?.trim()
    .replace(/[^A-Za-z0-9_-]+/g, "_")
    .slice(0, 48);
  const runId = rawRunId || platformShortId("batch");
  const planned = request.tasks.map((task, index) => {
    // The index keeps duplicate and sanitized task IDs isolated, including on Windows.
    const taskIdSegment = task.id
      .trim()
      .replace(/[^A-Za-z0-9_-]+/g, "_")
      .slice(0, 64);
    const safeTaskId = `${index + 1}-${taskIdSegment || "task"}`;
    const workerDir = resolveContainedPlatformPath(
      request.dataRoot,
      `worker-runs/${request.domain}/${runId}/${safeTaskId}`,
    );
    return { task, workerDir };
  });

  const results: WorkerBatchItemResult<TArtifact>[] = [];
  if (mode === "dry_run") {
    for (const [index, { task, workerDir }] of planned.entries()) {
      const slot = allocationSet[index % allocationSet.length]!;
      const item = describeTask<TArtifact>(task, workerDir, slot, mode);
      if (request.stageOnDryRun === true) {
        const effectiveStyleSkills =
          task.styleSkills !== undefined
            ? task.styleSkills
            : request.defaultStyleSkills !== undefined
              ? [...request.defaultStyleSkills]
              : undefined;
        const roleInstance = task.roleInstance ?? request.slotRole;
        const bundle = assembleWorkerBundle({
          repoRoot: request.repoRoot,
          workerDir,
          domain: request.domain,
          role: `worker:${roleInstance}`,
          taskMode: task.taskMode,
          ...(task.agentsMd || request.defaultAgentsMd
            ? {}
            : {
                agentsMdSourcePath: path.join(
                  request.repoRoot,
                  "host",
                  "roles",
                  "worker.AGENTS.md",
                ),
              }),
          agentsMd: task.agentsMd ?? request.defaultAgentsMd ?? DEFAULT_WORKER_AGENTS_MD,
          taskBrief: task.brief,
          userStyleNotes: task.userStyleNotes,
          briefFilename: task.briefFilename,
          contextFiles: task.contextFiles,
          attachments: task.attachments,
          designatedSkills: [
            ...new Set([...(request.defaultSkills ?? []), ...(task.designatedSkills ?? [])]),
          ],
          styleSkills: effectiveStyleSkills,
          autoMatchStyles:
            task.autoMatchStyles ?? request.autoMatchStyles ?? effectiveStyleSkills === undefined,
          toolDriverIds: [
            ...new Set([...(request.defaultToolDriverIds ?? []), ...(task.toolDriverIds ?? [])]),
          ],
          skillSearchRoots: [
            ...new Set([
              ...(request.defaultSkillSearchRoots ?? []),
              ...(task.skillSearchRoots ?? []),
            ]),
          ],
          configPath: request.configPath,
          resumeFromWorkDir: task.resumeFromWorkDir,
          resolvedAnswers: task.resolvedAnswers,
        });
        await request.prepareTaskWorkspace?.({
          task,
          workerDir: bundle.workerDir,
          outputDir: bundle.outputDir,
          contextDir: bundle.contextDir,
        });
        refreshWorkspaceIndex(bundle.workerDir, {
          briefFile: task.briefFilename ?? "TASK_BRIEF.md",
        });
        item.stagedSkillPaths = bundle.stagedSkillPaths;
        item.styleMode = bundle.styleMode;
        item.matchedStyleSkillIds = bundle.matchedStyleSkillIds;
      }
      results.push(item);
    }
  } else {
    const resolvedSlot = (() => {
      try {
        return loadPlatformRoleSlotConfig({
          repoRoot: request.repoRoot,
          role: request.slotRole,
          configPath: request.configPath,
          registry,
        });
      } catch {
        return undefined;
      }
    })();
    const defaultTimeoutSec =
      resolvedSlot?.timeoutSec ?? slotRegistry.get(request.slotRole)?.defaultTimeoutSec;
    const defaultIdleTimeoutSec = resolvedSlot?.idleTimeoutSec;
    let cursor = 0;
    await Promise.all(
      allocationSet.slice(0, concurrency).map(async (slot) => {
        while (cursor < planned.length) {
          const index = cursor++;
          const { task, workerDir } = planned[index]!;
          results[index] = await executeTask(
            request,
            task,
            workerDir,
            slot,
            registry,
            slotRegistry,
            defaultTimeoutSec,
            { signal: request.signal, onSpawn: request.onSpawn, onActivity: request.onActivity },
            defaultIdleTimeoutSec,
          );
        }
      }),
    );
  }

  const succeeded = results.filter((result) => result.ok).length;
  const failed = results.length - succeeded;
  const needsInputCount = results.filter((result) => result.status === "needs_input").length;
  return {
    ok: failed === 0,
    domain: request.domain,
    slotRole: request.slotRole,
    mode,
    concurrency,
    total: results.length,
    succeeded,
    failed,
    ...(needsInputCount > 0 ? { needsInputCount } : {}),
    results,
  };
}

async function executeTask<TArtifact>(
  request: WorkerBatchRunRequest<TArtifact>,
  task: WorkerBatchTaskInput,
  workerDir: string,
  slot: ResolvedWorkerAllocationSlot,
  registry: RoleExecutorRegistry,
  slotRegistry: WorkerRoleSlotRegistry,
  defaultTimeoutSec?: number,
  hooks: ExecuteTaskRuntimeHooks = {},
  defaultIdleTimeoutSec?: number,
): Promise<WorkerBatchItemResult<TArtifact>> {
  const started = performance.now();
  const result = describeTask<TArtifact>(task, workerDir, slot, "executed");
  const { signal: effectiveSignal, cleanup: cleanupSignal } = mergeAbortSignals(
    request.signal,
    hooks.signal,
  );

  const maxFallbackHops = Math.max(0, Math.floor(request.maxFallbackHops ?? 2));
  const attemptTargets: ResolvedWorkerAllocationSlot[] = [slot];
  if (maxFallbackHops > 0) {
    const seen = new Set<string>([`${slot.candidateId ?? ""}|${slot.adapterId}`]);
    const pushTarget = (candidateId: string | undefined, executorId: string | undefined) => {
      const execId = executorId?.trim();
      if (!execId || execId === "deterministic-local") return;
      const key = `${candidateId ?? ""}|${execId}`;
      if (seen.has(key) || seen.has(`|${execId}`)) return;
      try {
        const resolved = loadPlatformRoleSlotConfig({
          repoRoot: request.repoRoot,
          role: request.slotRole,
          configPath: request.configPath,
          candidateIdOverride: candidateId,
          executorOverride: execId,
          registry,
        });
        if (!resolved.primaryEnabled || resolved.primaryKind === "deterministic_local") return;
        const resolvedKey = `${resolved.primaryCandidateId ?? ""}|${resolved.primary}`;
        if (seen.has(resolvedKey)) return;
        seen.add(key);
        seen.add(resolvedKey);
        attemptTargets.push({
          slotIndex: slot.slotIndex,
          adapterId: resolved.primary,
          candidateId: resolved.primaryCandidateId ?? candidateId ?? resolved.primary,
          kind: resolved.primaryKind,
          enabled: resolved.primaryEnabled,
          binary: resolved.primaryBinary,
          model: resolved.effectiveModel,
          effort: resolved.effectiveEffort,
          modelFamily: resolved.modelFamily,
          extraArgs: resolved.primaryExtraArgs,
          passEnv: resolved.primaryPassEnv,
          apiBaseUrl: resolved.primaryApiBaseUrl,
          apiKeyEnv: resolved.primaryApiKeyEnv,
        });
      } catch {
        // Ignore unresolvable fallback candidates so the primary slot can still execute.
      }
    };
    try {
      const roleSlot = loadPlatformRoleSlotConfig({
        repoRoot: request.repoRoot,
        role: request.slotRole,
        configPath: request.configPath,
        registry,
      });
      if (roleSlot.fallback) {
        pushTarget(roleSlot.fallbackCandidateId, roleSlot.fallback);
      }
      for (const cand of roleSlot.candidates) {
        if (!cand.effectiveEnabled || cand.kind === "deterministic_local") continue;
        pushTarget(cand.candidateId, cand.executorId);
      }
    } catch {
      // No role-level fallback configuration available.
    }
  }
  const preferShell = slotRegistry.get(request.slotRole)?.preferShellCapable === true;
  if (preferShell && attemptTargets.length > 1) {
    const fallbacks = attemptTargets
      .slice(1)
      .sort(
        (a, b) =>
          Number(registry.get(a.kind)?.supportsShell === false) -
          Number(registry.get(b.kind)?.supportsShell === false),
      );
    attemptTargets.splice(1, fallbacks.length, ...fallbacks);
  }

  let stickyTarget: ResolvedWorkerAllocationSlot | undefined;
  const attemptTrace: RoleAttemptTraceEntry[] = [];
  const baseTimeoutSec = task.timeoutSec ?? defaultTimeoutSec ?? 1800;
  const minHopSec = 90;
  const effectiveTargetCount = Math.max(1, attemptTargets.slice(0, 1 + maxFallbackHops).length);
  const failoverBudgetMs =
    Math.max(
      baseTimeoutSec,
      request.failoverBudgetSec ??
        Math.min(Math.round(baseTimeoutSec * effectiveTargetCount), 7200),
    ) * 1_000;
  const taskStartedMs = performance.now();

  try {
    const effectiveStyleSkills =
      task.styleSkills !== undefined
        ? task.styleSkills
        : request.defaultStyleSkills !== undefined
          ? [...request.defaultStyleSkills]
          : undefined;
    const roleInstance = task.roleInstance ?? request.slotRole;
    const bundle = assembleWorkerBundle({
      repoRoot: request.repoRoot,
      workerDir,
      domain: request.domain,
      role: `worker:${roleInstance}`,
      taskMode: task.taskMode,
      ...(task.agentsMd || request.defaultAgentsMd
        ? {}
        : { agentsMdSourcePath: path.join(request.repoRoot, "host", "roles", "worker.AGENTS.md") }),
      agentsMd: task.agentsMd ?? request.defaultAgentsMd ?? DEFAULT_WORKER_AGENTS_MD,
      taskBrief: task.brief,
      userStyleNotes: task.userStyleNotes,
      briefFilename: task.briefFilename,
      contextFiles: task.contextFiles,
      attachments: task.attachments,
      designatedSkills: [
        ...new Set([...(request.defaultSkills ?? []), ...(task.designatedSkills ?? [])]),
      ],
      styleSkills: effectiveStyleSkills,
      autoMatchStyles:
        task.autoMatchStyles ?? request.autoMatchStyles ?? effectiveStyleSkills === undefined,
      toolDriverIds: [
        ...new Set([...(request.defaultToolDriverIds ?? []), ...(task.toolDriverIds ?? [])]),
      ],
      skillSearchRoots: [
        ...new Set([...(request.defaultSkillSearchRoots ?? []), ...(task.skillSearchRoots ?? [])]),
      ],
      configPath: request.configPath,
      resumeFromWorkDir: task.resumeFromWorkDir,
      resolvedAnswers: task.resolvedAnswers,
    });
    await request.prepareTaskWorkspace?.({
      task,
      workerDir: bundle.workerDir,
      outputDir: bundle.outputDir,
      contextDir: bundle.contextDir,
    });
    refreshWorkspaceIndex(bundle.workerDir, { briefFile: task.briefFilename ?? "TASK_BRIEF.md" });
    result.stagedSkillPaths = bundle.stagedSkillPaths;
    result.styleMode = bundle.styleMode;
    result.matchedStyleSkillIds = bundle.matchedStyleSkillIds;

    const allowedWritePrefixes = [...(request.allowedWritePrefixes ?? ["output"])];
    const basePrompt = [
      `Read AGENTS.md and ${path.relative(workerDir, bundle.briefPath)} before completing the task.`,
      `Allowed write paths: ${JSON.stringify(allowedWritePrefixes)}`,
      `Headless mode: never invoke interactive prompt tools or ask questions in prose. For genuine blocking ambiguities only, write \`output/${ROLE_NEEDS_INPUT_FILENAME}\` with \`{"status":"needs_input","summary":"...","blockingQuestions":[{"id":"...","question":"...","options":["..."],"defaultOption":"..."}]}\` (preserving any completed partial files in \`output/\`) and stop.`,
      task.brief,
      bundle.skillSection,
    ]
      .filter(Boolean)
      .join("\n\n");

    const streamLogPaths: string[] = [];
    const kernelOutcome = await executePlatformRoleTask<WorkerBatchTaskInput, TArtifact>({
      task,
      workerDir: bundle.workerDir,
      outputDir: bundle.outputDir,
      basePrompt,
      initialAttachments: bundle.stagedAttachmentPaths,
      maxRepairAttempts: request.maxRepairAttempts,
      async executeAttempt({ attempt, prompt, attachments }) {
        const orderedTargets = stickyTarget
          ? [stickyTarget, ...attemptTargets.filter((t) => t !== stickyTarget)]
          : attemptTargets;
        const targetsForAttempt = orderedTargets.slice(0, 1 + maxFallbackHops);
        let lastExec: RoleAttemptExecutionResult = {
          ok: false,
          error: "No runnable worker executor available.",
        };
        const attemptErrors: string[] = [];

        for (let targetIndex = 0; targetIndex < targetsForAttempt.length; targetIndex++) {
          if (effectiveSignal?.aborted) {
            attemptErrors.push("aborted before next fallback executor");
            break;
          }
          const target = targetsForAttempt[targetIndex]!;
          const remainingBudgetSec = Math.floor(
            (failoverBudgetMs - (performance.now() - taskStartedMs)) / 1_000,
          );
          if (targetIndex > 0 && remainingBudgetSec < 15) {
            attemptErrors.push(
              `skipped fallback '${target.adapterId}' (failover budget exhausted: ${Math.round(failoverBudgetMs / 1000)}s)`,
            );
            break;
          }
          const remainingHops = targetsForAttempt.length - 1 - targetIndex;
          const reserveForRemaining =
            remainingHops > 0
              ? Math.min(remainingHops * minHopSec, Math.floor(remainingBudgetSec / 2))
              : 0;
          const hopBudgetSec = Math.max(15, remainingBudgetSec - reserveForRemaining);
          const attemptTimeoutSec =
            targetIndex === 0
              ? Math.min(
                  baseTimeoutSec,
                  remainingBudgetSec > 0 ? remainingBudgetSec : baseTimeoutSec,
                )
              : Math.min(baseTimeoutSec, hopBudgetSec);
          const streamLogPath = buildRoleStreamLogPath(
            bundle.workerDir,
            attempt,
            `${target.adapterId}${targetIndex > 0 ? `-fb${targetIndex}` : ""}`,
          );
          streamLogPaths.push(streamLogPath);
          result.executorId = target.adapterId;
          result.executorKind = target.kind;
          result.model = target.model;
          result.effort = target.effort;
          emitRoleProgress("worker", targetIndex === 0 ? "start" : "fallback", {
            domain: request.domain,
            slot: request.slotRole,
            taskId: task.id,
            attempt,
            executor: target.adapterId,
            model: target.model,
            effort: target.effort,
            timeoutSec: attemptTimeoutSec,
            log: streamLogPath,
          });
          const stopHeartbeat = startRoleHeartbeat("worker", {
            domain: request.domain,
            slot: request.slotRole,
            taskId: task.id,
            attempt,
            executor: target.adapterId,
            log: streamLogPath,
          });
          let execRes: RoleAttemptExecutionResult & {
            timedOut?: boolean;
            idleTimedOut?: boolean;
          };
          try {
            const supportsShell = registry.get(target.kind)?.supportsShell !== false;
            const attemptPrompt = supportsShell
              ? prompt
              : `${prompt}\n\n[Sandbox notice] Shell/command execution is disabled for this executor. Use file tools strictly on the exact paths listed in context/workspace-index.json.`;
            const run = await runRoleExecutor({
              registry,
              request: {
                executorId: target.adapterId,
                def: { ...target, id: target.adapterId },
                workDir: bundle.workerDir,
                prompt: attemptPrompt,
                sandbox: "workspace-write",
                model: target.model,
                effort: target.effort,
                attachments,
                allowedMcps: [],
              },
              timeoutSec: attemptTimeoutSec,
              idleTimeoutSec: task.idleTimeoutSec ?? defaultIdleTimeoutSec,
              streamLogPath,
              allowedWritePrefixes,
              signal: effectiveSignal,
              onSpawn: hooks.onSpawn,
              onActivity: hooks.onActivity,
              useCircuitBreaker: request.useCircuitBreaker ?? true,
              directMetadata: task.metadata,
            });
            execRes = {
              ok: run.ok,
              rawText: run.parsed.text ?? run.parsed.rawStdout,
              parsedJson: run.parsed.json,
              error: run.error,
              errorCode: run.errorCode,
              audit: run.audit,
              durationMs: run.durationMs,
              timedOut: run.timedOut,
              idleTimedOut: run.idleTimedOut,
            };
          } catch (error) {
            effectiveSignal?.throwIfAborted();
            const message = error instanceof Error ? error.message : String(error);
            execRes = {
              ok: false,
              error: message,
              errorCode: /circuit-open/i.test(message) ? "CIRCUIT_OPEN" : "EXECUTOR_ERROR",
            };
          } finally {
            stopHeartbeat();
          }
          attemptTrace.push({
            attempt,
            executorId: target.adapterId,
            candidateId: target.candidateId,
            model: target.model,
            effort: target.effort,
            ok: execRes.ok,
            durationMs: execRes.durationMs ?? 0,
            timedOut: execRes.timedOut,
            idleTimedOut: execRes.idleTimedOut,
            streamLogPath,
            error: execRes.error,
            ...(execRes.errorCode ? { errorCode: execRes.errorCode } : {}),
          });
          lastExec = {
            ...execRes,
            error:
              execRes.error ??
              (execRes.ok
                ? undefined
                : `Executor '${target.adapterId}' failed (log: ${streamLogPath}).`),
          };
          emitRoleProgress("worker", execRes.ok ? "done" : "failed", {
            domain: request.domain,
            slot: request.slotRole,
            taskId: task.id,
            attempt,
            executor: target.adapterId,
            durationMs: execRes.durationMs,
            error: execRes.error,
            log: streamLogPath,
          });
          if (execRes.ok) {
            stickyTarget = target;
            return lastExec;
          }
          attemptErrors.push(
            `${target.candidateId ?? target.adapterId}: ${execRes.error ?? "failed"} (log: ${streamLogPath})`,
          );
          if (effectiveSignal?.aborted) break;
        }
        return attemptErrors.length > 0
          ? {
              ...lastExec,
              ok: false,
              error: `Worker attempts failed (${attemptErrors.join(" | ")})`,
            }
          : lastExec;
      },
      validator: request.validator,
    });

    result.attempts = kernelOutcome.attempts;
    result.audit = kernelOutcome.audit;
    if (streamLogPaths.length > 0) {
      result.streamLogPaths = streamLogPaths;
    }
    if (attemptTrace.length > 0) {
      result.attemptTrace = attemptTrace;
    }
    if (kernelOutcome.validationIssues.length > 0) {
      result.validationIssues = kernelOutcome.validationIssues;
    }
    if (kernelOutcome.status === "needs_input" && kernelOutcome.needsInput) {
      result.ok = false;
      result.status = "needs_input";
      result.needsInput = kernelOutcome.needsInput;
      result.blockingQuestions = kernelOutcome.needsInput.blockingQuestions;
      result.resumeWorkDir = bundle.workerDir;
      result.error = kernelOutcome.needsInput.summary;
    } else if (kernelOutcome.ok) {
      result.ok = true;
      result.status = "completed";
      result.artifact = kernelOutcome.artifact;
    } else {
      result.status = "failed";
      result.error = kernelOutcome.error ?? "Worker output failed validation.";
    }
  } catch (error) {
    result.status = "failed";
    result.error = error instanceof Error ? error.message : String(error);
  } finally {
    cleanupSignal();
    if (request.cleanupWorkerDir === true && result.status !== "needs_input") {
      fs.rmSync(workerDir, { recursive: true, force: true });
    }
  }

  result.durationMs = Math.round(performance.now() - started);
  return result;
}

/**
 * Starts a domain-agnostic parallel worker batch in the background backed by
 * `PersistedWorkerJobManager`, returning persisted job IDs immediately so
 * `worker_status` / `worker_wait` / `worker_cancel` observe every slot cleanly.
 */
export function startWorkerPoolBatchAsync<TArtifact = unknown>(
  request: WorkerAsyncBatchRequest<TArtifact>,
  deps: WorkerPoolDependencies = {},
): WorkerAsyncBatchStartResult<TArtifact> {
  const registry = deps.executorRegistry ?? defaultRoleExecutorRegistry;
  const slotRegistry = deps.slotRegistry ?? defaultWorkerRoleSlotRegistry;
  const { allocationSet } = resolveWorkerAllocationSet({
    repoRoot: request.repoRoot,
    configPath: request.configPath,
    role: request.slotRole,
    allocationOverride: request.allocationOverride,
    maxConcurrencyOverride: request.maxConcurrencyOverride,
    taskCount: request.tasks.length,
    requireWorkersEnabled: request.requireWorkersEnabled,
    registry,
  });
  const concurrency = Math.min(allocationSet.length, request.tasks.length);
  if (request.tasks.length && concurrency === 0) {
    throw new Error("A worker batch with tasks requires at least one allocation slot.");
  }

  const jobManager = request.jobManager ?? new PersistedWorkerJobManager(request.dataRoot);
  const rawRunId = (request.batchId ?? request.runId)
    ?.trim()
    .replace(/[^A-Za-z0-9_-]+/g, "_")
    .slice(0, 48);
  const batchId = rawRunId || platformShortId("wbatch");
  const defaultTimeoutSec = (() => {
    try {
      return loadPlatformRoleSlotConfig({
        repoRoot: request.repoRoot,
        role: request.slotRole,
        configPath: request.configPath,
        registry,
      }).timeoutSec;
    } catch {
      return slotRegistry.get(request.slotRole)?.defaultTimeoutSec;
    }
  })();

  const planned = request.tasks.map((task, index) => {
    const taskIdSegment = task.id
      .trim()
      .replace(/[^A-Za-z0-9_-]+/g, "_")
      .slice(0, 64);
    const safeTaskId = `${index + 1}-${taskIdSegment || "task"}`;
    const workerDir = resolveContainedPlatformPath(
      request.dataRoot,
      `worker-runs/${request.domain}/${batchId}/${safeTaskId}`,
    );
    const plannedSlot = allocationSet[index % allocationSet.length]!;
    const shotId =
      typeof task.metadata?.shotId === "string" && task.metadata.shotId.trim()
        ? task.metadata.shotId.trim()
        : undefined;
    const job = jobManager.createJob({
      batchId,
      projectId: request.projectId,
      domain: request.domain,
      role: task.roleInstance ?? request.slotRole,
      taskId: task.id,
      ...(shotId ? { shotId } : {}),
      executorId: plannedSlot.adapterId,
      effectiveModel: plannedSlot.model,
      effectiveEffort: plannedSlot.effort,
      isolatedWorkDir: workerDir,
    });
    return { index, task, workerDir, job };
  });

  const results: WorkerBatchItemResult<TArtifact>[] = new Array(planned.length);
  let cursor = 0;

  const poolPromise = Promise.all(
    allocationSet.slice(0, concurrency).map(async (slot) => {
      while (cursor < planned.length) {
        const currentIndex = cursor++;
        const entry = planned[currentIndex]!;
        const latest = jobManager.getJob(entry.job.jobId);
        if (latest?.status !== "queued") {
          const cancelled = describeTask<TArtifact>(entry.task, entry.workerDir, slot, "executed");
          cancelled.ok = false;
          cancelled.error =
            latest?.status === "cancelled"
              ? "Worker job was cancelled before starting."
              : `Worker job '${entry.job.jobId}' was no longer queued (status: ${latest?.status ?? "missing"}).`;
          results[currentIndex] = cancelled;
          continue;
        }

        if (latest.executorId !== slot.adapterId || latest.effectiveModel !== slot.model) {
          jobManager.updateJob(entry.job.jobId, {
            executorId: slot.adapterId,
            effectiveModel: slot.model,
            effectiveEffort: slot.effort,
          });
        }

        await new Promise<void>((resolveJobDone) => {
          jobManager.startJob(entry.job, async (signal, updatePid, touchActivity) => {
            try {
              const itemResult = await executeTask(
                request,
                entry.task,
                entry.workerDir,
                slot,
                registry,
                slotRegistry,
                defaultTimeoutSec,
                {
                  signal,
                  onSpawn: updatePid,
                  onActivity: touchActivity,
                },
              );
              results[currentIndex] = itemResult;

              const currentJob = jobManager.getJob(entry.job.jobId) ?? entry.job;
              const extraPatch = request.onTaskComplete
                ? await request.onTaskComplete({
                    task: entry.task,
                    result: itemResult,
                    job: currentJob,
                  })
                : undefined;

              const timedOut =
                !itemResult.ok &&
                typeof itemResult.error === "string" &&
                /timed out/i.test(itemResult.error);
              const derivedStatus: WorkerJobStatus = signal.aborted
                ? "cancelled"
                : itemResult.ok
                  ? "succeeded"
                  : itemResult.status === "needs_input"
                    ? "needs_input"
                    : timedOut
                      ? "timed_out"
                      : "failed";
              const logPath = itemResult.streamLogPaths?.at(-1);
              const needsInputPatch =
                itemResult.status === "needs_input" && itemResult.needsInput
                  ? {
                      summary: itemResult.needsInput.summary,
                      isolatedWorkDir: itemResult.resumeWorkDir ?? itemResult.workerDir,
                      outputMeta: {
                        ...(currentJob.outputMeta ?? {}),
                        ...(extraPatch?.outputMeta ?? {}),
                        needsInput: itemResult.needsInput,
                        resumeWorkDir: itemResult.resumeWorkDir ?? itemResult.workerDir,
                      },
                    }
                  : {};

              return {
                executorId: itemResult.executorId,
                effectiveModel: itemResult.model,
                effectiveEffort: itemResult.effort,
                durationMs: itemResult.durationMs,
                audit: itemResult.audit,
                ...(logPath ? { logPath } : {}),
                ...(itemResult.error ? { error: itemResult.error } : {}),
                ...(extraPatch ?? {}),
                ...needsInputPatch,
                status: extraPatch?.status ?? derivedStatus,
              };
            } finally {
              resolveJobDone();
            }
          });
        });
      }
    }),
  ).then(async () => {
    const jobIds = planned.map((entry) => entry.job.jobId);
    if (jobIds.length > 0) {
      await jobManager.waitForJobs(jobIds);
    }
    const succeeded = results.filter((item) => item?.ok).length;
    const failed = results.length - succeeded;
    const needsInputCount = results.filter((item) => item?.status === "needs_input").length;
    const outcome: WorkerBatchRunOutcome<TArtifact> = {
      ok: failed === 0,
      domain: request.domain,
      slotRole: request.slotRole,
      mode: "executed",
      concurrency,
      total: results.length,
      succeeded,
      failed,
      ...(needsInputCount > 0 ? { needsInputCount } : {}),
      results,
    };
    await request.onBatchComplete?.(outcome);
    return outcome;
  });

  // Prevent unhandled rejection crashes when callers only poll via worker_status/worker_wait.
  void poolPromise.catch(() => {});

  const initialJobs = planned.map((entry) => jobManager.getJob(entry.job.jobId) ?? entry.job);
  return {
    async: true,
    batchId,
    domain: request.domain,
    slotRole: request.slotRole,
    concurrency,
    total: planned.length,
    jobIds: planned.map((entry) => entry.job.jobId),
    jobs: initialJobs,
    waitForCompletion: () => poolPromise,
  };
}

export class DefaultWorkerPoolRolePort implements WorkerPoolRolePort {
  readonly role = "worker";
  private readonly slotRegistry: WorkerRoleSlotRegistry;

  constructor(private readonly deps: WorkerPoolDependencies = {}) {
    this.slotRegistry = deps.slotRegistry ?? defaultWorkerRoleSlotRegistry;
  }

  registerSlot(descriptor: WorkerRoleSlotDescriptor, options?: { replace?: boolean }): void {
    this.slotRegistry.register(descriptor, options);
  }

  getSlot(role: string): WorkerRoleSlotDescriptor | undefined {
    return this.slotRegistry.get(role);
  }

  listSlots(domain?: PlatformExpertDomain): WorkerRoleSlotDescriptor[] {
    return this.slotRegistry.list(domain);
  }

  runBatch<TArtifact = unknown>(
    request: WorkerBatchRunRequest<TArtifact>,
  ): Promise<WorkerBatchRunOutcome<TArtifact>> {
    return dispatchWorkerPoolBatch(request, this.deps);
  }

  startBatchAsync<TArtifact = unknown>(
    request: WorkerAsyncBatchRequest<TArtifact>,
  ): WorkerAsyncBatchStartResult<TArtifact> {
    return startWorkerPoolBatchAsync(request, this.deps);
  }
}

export const defaultWorkerPoolRolePort = new DefaultWorkerPoolRolePort();
