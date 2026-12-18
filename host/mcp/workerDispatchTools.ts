import { z } from "zod";
import { WorkerJobStatusSchema } from "../../platform/workers/index.js";
import {
  DirectorModeSchema,
  DynamicOrchestrationSchema,
  ExecutorEffortSchema,
  ProjectIdSchema,
  ShotIdSchema,
  WorkerRoleSchema,
} from "../../video/contracts/index.js";
import { assertScopeAccess } from "../../video/mcp/policy.js";
import { runPreflightCheck } from "../../video/orchestration/preflight.js";
import { type HostMcpContext, scaleSchema, unavailable } from "./context.js";

export function registerWorkerDispatchTools(host: HostMcpContext): void {
  const {
    register,
    ctx,
    boundProjectId,
    repoRoot,
    pluginsConfigPath,
    handlers,
    projectInput,
    shotInput,
  } = host;

  const workerRunTaskSchema = z.object({
    taskId: z.string().min(1).max(64).optional(),
    role: WorkerRoleSchema,
    brief: z.string().trim().min(1),
    shotId: ShotIdSchema.optional(),
    directorMode: DirectorModeSchema.optional(),
    executorId: z.string().min(1).optional(),
    fallbackExecutorId: z.string().min(1).nullable().optional(),
    model: z.string().min(1).optional(),
    effort: ExecutorEffortSchema.optional(),
    skills: z.array(z.string().min(1)).optional(),
    mcps: z.array(z.string().min(1)).optional(),
    attachments: z.array(z.string().min(1)).max(16).optional(),
    includeVideoCreatorMcp: z.boolean().optional(),
    autoApply: z.boolean().optional(),
    timeoutSec: z.number().int().min(10).max(900).optional(),
    idleTimeoutSec: z.number().finite().positive().max(900).optional(),
  });
  register(
    "worker_run",
    "Unified async worker engine (Codex -p vc-worker / Claude / Agy / Builtin API / Deterministic Local) with disk-persisted jobs, Zero-MCP default, controlled context snapshots, tsconfig.worker.json, file-based output/* delivery, and unified post-run audit. Actions: probe, start, batch, status, wait, cancel.",
    {
      action: z.enum(["probe", "start", "batch", "status", "wait", "cancel"]),
      projectId: ProjectIdSchema.optional(),
      role: WorkerRoleSchema.optional(),
      brief: z.string().trim().min(1).optional(),
      shotId: ShotIdSchema.optional(),
      directorMode: DirectorModeSchema.optional(),
      executorId: z.string().min(1).optional(),
      fallbackExecutorId: z.string().min(1).nullable().optional(),
      model: z.string().min(1).optional(),
      effort: ExecutorEffortSchema.optional(),
      skills: z.array(z.string().min(1)).optional(),
      mcps: z.array(z.string().min(1)).optional(),
      attachments: z.array(z.string().min(1)).max(16).optional(),
      includeVideoCreatorMcp: z.boolean().optional(),
      autoApply: z.boolean().optional(),
      timeoutSec: z.number().int().min(10).max(900).optional(),
      idleTimeoutSec: z.number().finite().positive().max(900).optional(),
      async: z.boolean().optional(),
      dryRun: z.boolean().optional(),
      tasks: z.array(workerRunTaskSchema).min(1).max(12).optional(),
      maxConcurrency: z.number().int().min(1).max(12).optional(),
      jobId: z.string().min(1).max(64).optional(),
      jobIds: z.array(z.string().min(1).max(64)).min(1).max(24).optional(),
      batchId: z.string().min(1).max(64).optional(),
      statusFilter: WorkerJobStatusSchema.optional(),
      limit: z.number().int().min(1).max(100).optional(),
      timeoutMs: z.number().int().min(0).max(600_000).optional(),
      targets: z.array(z.string().min(1).max(64)).max(24).optional(),
      probeMode: z
        .enum(["fast", "live"])
        .optional()
        .describe(
          "Used with action='probe': 'fast' (default ~1-2s) or 'live' (lightweight CLI inference handshake).",
        ),
      compact: z.boolean().optional(),
    },
    (input) => {
      if (input.action === "probe") {
        assertScopeAccess(ctx);
        return runPreflightCheck({
          repoRoot,
          pluginsConfigPath,
          targets: input.targets,
          probeMode: input.probeMode,
        });
      }
      if (input.projectId !== undefined) {
        assertScopeAccess(ctx, input.projectId, input.shotId);
      } else {
        assertScopeAccess(ctx);
      }
      if (input.tasks) {
        for (const t of input.tasks) {
          assertScopeAccess(ctx, input.projectId, t.shotId);
        }
      }
      return handlers?.workerRun
        ? handlers.workerRun(input)
        : unavailable("worker_run", "orchestrator");
    },
  );
  register(
    "dispatch_worker",
    "Legacy single-shot worker dispatch (prefer worker_run for persisted async jobs). Uses isolated vc-worker profile, Zero-MCP default unless mcps/includeVideoCreatorMcp specified, controlled snapshot, and unified audit.",
    {
      ...projectInput,
      role: WorkerRoleSchema,
      brief: z.string().trim().min(1),
      shotId: ShotIdSchema.optional(),
      directorMode: DirectorModeSchema.optional(),
      executorId: z.string().min(1).optional(),
      fallbackExecutorId: z.string().min(1).nullable().optional(),
      model: z.string().min(1).optional(),
      effort: ExecutorEffortSchema.optional(),
      skills: z.array(z.string().min(1)).optional(),
      mcps: z.array(z.string().min(1)).optional(),
      attachments: z.array(z.string().min(1)).max(16).optional(),
      includeVideoCreatorMcp: z.boolean().optional(),
      autoApply: z.boolean().optional(),
      timeoutSec: z.number().int().min(10).max(900).optional(),
      idleTimeoutSec: z.number().finite().positive().max(900).optional(),
      dryRun: z.boolean().optional(),
      compact: z.boolean().optional(),
    },
    (input) => {
      assertScopeAccess(ctx, input.projectId, input.shotId);
      return handlers?.dispatchWorker
        ? handlers.dispatchWorker(input)
        : unavailable("dispatch_worker", "orchestrator");
    },
  );
  register(
    "dispatch_workers",
    "Legacy parallel multi-instance worker fan-out (prefer worker_run with action='batch' for persisted async jobs).",
    {
      ...projectInput,
      tasks: z.array(workerRunTaskSchema).min(1).max(12),
      maxConcurrency: z.number().int().min(1).max(12).optional(),
      dryRun: z.boolean().optional(),
    },
    (input) => {
      assertScopeAccess(ctx, input.projectId);
      for (const t of input.tasks) {
        assertScopeAccess(ctx, input.projectId, t.shotId);
      }
      return handlers?.dispatchWorkers
        ? handlers.dispatchWorkers(input)
        : unavailable("dispatch_workers", "orchestrator");
    },
  );
  register(
    "dispatch_pipeline",
    "OPTIONAL: Dispatch configured pluggable worker pipeline (requires workers.enabled=true in videocreator.plugins.json). Supports real-time per-role orchestration overrides selecting executorId, skills, and companion MCPs from the configured resource pools.",
    {
      ...projectInput,
      brief: z.string().trim().min(1),
      orchestration: DynamicOrchestrationSchema.optional(),
      skipDirector: z.boolean().optional(),
      skipRender: z.boolean().optional(),
      renderScale: scaleSchema.optional(),
    },
    (input) => {
      assertScopeAccess(ctx, input.projectId);
      return handlers?.dispatchPipeline
        ? handlers.dispatchPipeline({
            ...input,
            triggeredBy: "external_brain",
          })
        : unavailable("dispatch_pipeline", "orchestrator");
    },
  );
  register(
    "rerun_shot",
    "OPTIONAL: Dispatch a configured pluggable worker to revise and rerun a single shot, with optional real-time selection of executorId, skills, and companion MCPs from the configured resource pools.",
    {
      ...shotInput,
      instruction: z.string().trim().min(1),
      executorId: z.string().min(1).optional(),
      fallbackExecutorId: z.string().min(1).nullable().optional(),
      model: z.string().min(1).optional(),
      effort: ExecutorEffortSchema.optional(),
      skills: z.array(z.string().min(1)).optional(),
      mcps: z.array(z.string().min(1)).optional(),
      timeoutSec: z.number().int().min(10).max(900).optional(),
      skipRender: z.boolean().optional(),
      renderScale: scaleSchema.optional(),
    },
    (input) => {
      assertScopeAccess(ctx, input.projectId, input.shotId);
      const hasOverride =
        input.executorId !== undefined ||
        input.fallbackExecutorId !== undefined ||
        input.model !== undefined ||
        input.effort !== undefined ||
        input.skills !== undefined ||
        input.mcps !== undefined ||
        input.timeoutSec !== undefined;
      return handlers?.rerunShot
        ? handlers.rerunShot({
            projectId: input.projectId,
            shotId: input.shotId,
            instruction: input.instruction,
            override: hasOverride
              ? {
                  executorId: input.executorId,
                  fallbackExecutorId: input.fallbackExecutorId,
                  model: input.model,
                  effort: input.effort,
                  skills: input.skills,
                  mcps: input.mcps,
                  timeoutSec: input.timeoutSec,
                }
              : undefined,
            skipRender: input.skipRender,
            renderScale: input.renderScale,
          })
        : unavailable("rerun_shot", "orchestrator");
    },
  );
  register(
    "get_run_status",
    "Read the state of an optional worker pipeline run by ID.",
    {
      runId: z.string().regex(/^[a-z0-9_-]+$/i),
    },
    async ({ runId }) => {
      if (!handlers?.getRunStatus) return unavailable("get_run_status", "orchestrator");
      assertScopeAccess(ctx, boundProjectId);
      const status = await handlers.getRunStatus(runId);
      if (boundProjectId !== undefined) {
        const projectId = z.object({ projectId: ProjectIdSchema }).safeParse(status);
        assertScopeAccess(ctx, projectId.success ? projectId.data.projectId : undefined);
      }
      return status;
    },
  );
}
