import fs from "node:fs";
import path from "node:path";
import type {
  PlatformExpertDomain,
  WorkerRoleSlotDescriptor,
} from "../../contracts/expertSlots.js";
import type {
  WorkerBatchItemResult,
  WorkerBatchRunOutcome,
  WorkerBatchRunRequest,
  WorkerBatchTaskInput,
  WorkerPoolRolePort,
} from "../../contracts/roles.js";
import { platformShortId } from "../../core/hash.js";
import { resolveContainedPlatformPath } from "../../core/paths.js";
import { defaultRoleExecutorRegistry } from "../../executors/builtin/index.js";
import type { RoleExecutorRegistry } from "../../executors/plugin.js";
import { runRoleExecutor } from "../../executors/runner.js";
import { assembleWorkerBundle } from "../shared/bundleAssembler.js";
import { executePlatformRoleTask } from "../shared/roleKernel.js";
import {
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
        });
        await request.prepareTaskWorkspace?.({
          task,
          workerDir: bundle.workerDir,
          outputDir: bundle.outputDir,
          contextDir: bundle.contextDir,
        });
        item.stagedSkillPaths = bundle.stagedSkillPaths;
        item.styleMode = bundle.styleMode;
        item.matchedStyleSkillIds = bundle.matchedStyleSkillIds;
      }
      results.push(item);
    }
  } else {
    const defaultTimeoutSec = slotRegistry.get(request.slotRole)?.defaultTimeoutSec;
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
            defaultTimeoutSec,
          );
        }
      }),
    );
  }

  const succeeded = results.filter((result) => result.ok).length;
  const failed = results.length - succeeded;
  return {
    ok: failed === 0,
    domain: request.domain,
    slotRole: request.slotRole,
    mode,
    concurrency,
    total: results.length,
    succeeded,
    failed,
    results,
  };
}

async function executeTask<TArtifact>(
  request: WorkerBatchRunRequest<TArtifact>,
  task: WorkerBatchTaskInput,
  workerDir: string,
  slot: ResolvedWorkerAllocationSlot,
  registry: RoleExecutorRegistry,
  defaultTimeoutSec?: number,
): Promise<WorkerBatchItemResult<TArtifact>> {
  const started = performance.now();
  const result = describeTask<TArtifact>(task, workerDir, slot, "executed");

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
    });
    await request.prepareTaskWorkspace?.({
      task,
      workerDir: bundle.workerDir,
      outputDir: bundle.outputDir,
      contextDir: bundle.contextDir,
    });
    result.stagedSkillPaths = bundle.stagedSkillPaths;
    result.styleMode = bundle.styleMode;
    result.matchedStyleSkillIds = bundle.matchedStyleSkillIds;

    const allowedWritePrefixes = [...(request.allowedWritePrefixes ?? ["output"])];
    const basePrompt = [
      `Read AGENTS.md and ${path.relative(workerDir, bundle.briefPath)} before completing the task.`,
      `Allowed write paths: ${JSON.stringify(allowedWritePrefixes)}`,
      task.brief,
      bundle.skillSection,
    ]
      .filter(Boolean)
      .join("\n\n");

    const kernelOutcome = await executePlatformRoleTask<WorkerBatchTaskInput, TArtifact>({
      task,
      workerDir: bundle.workerDir,
      outputDir: bundle.outputDir,
      basePrompt,
      initialAttachments: bundle.stagedAttachmentPaths,
      maxRepairAttempts: request.maxRepairAttempts,
      async executeAttempt({ prompt, attachments }) {
        const run = await runRoleExecutor({
          registry,
          request: {
            executorId: slot.adapterId,
            def: { ...slot, id: slot.adapterId },
            workDir: bundle.workerDir,
            prompt,
            sandbox: "workspace-write",
            model: slot.model,
            effort: slot.effort,
            attachments,
            allowedMcps: [],
          },
          timeoutSec: task.timeoutSec ?? defaultTimeoutSec,
          allowedWritePrefixes,
          signal: request.signal,
          useCircuitBreaker: request.useCircuitBreaker ?? true,
          directMetadata: task.metadata,
        });
        return {
          ok: run.ok,
          rawText: run.parsed.text ?? run.parsed.rawStdout,
          parsedJson: run.parsed.json,
          error: run.error ?? (run.ok ? undefined : `Executor '${slot.adapterId}' failed.`),
          audit: run.audit,
          durationMs: run.durationMs,
        };
      },
      validator: request.validator,
    });

    result.attempts = kernelOutcome.attempts;
    result.audit = kernelOutcome.audit;
    if (kernelOutcome.validationIssues.length > 0) {
      result.validationIssues = kernelOutcome.validationIssues;
    }
    if (kernelOutcome.ok) {
      result.ok = true;
      result.artifact = kernelOutcome.artifact;
    } else {
      result.error = kernelOutcome.error ?? "Worker output failed validation.";
    }
  } catch (error) {
    result.error = error instanceof Error ? error.message : String(error);
  } finally {
    if (request.cleanupWorkerDir === true) {
      fs.rmSync(workerDir, { recursive: true, force: true });
    }
  }

  result.durationMs = Math.round(performance.now() - started);
  return result;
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
}

export const defaultWorkerPoolRolePort = new DefaultWorkerPoolRolePort();
