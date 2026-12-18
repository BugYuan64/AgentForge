import { z } from "zod";
import {
  AspectPresetSchema,
  PipelineBudgetSchema,
  type PipelineRunState,
  PipelineRunStateSchema,
  type ProjectState,
  ShotIdSchema,
  ThemeIdSchema,
  WorkerAttemptRecordSchema,
} from "../contracts/index.js";
import type { ControlPlaneStore } from "../core/controlStore.js";
import { RevisionConflictError } from "../core/workspace.js";
import type { PipelineOrchestrator } from "./orchestrator.js";

const text = z.string().trim().min(1);
const scale = z.number().positive().max(16);
const version = z.number().int().positive();
const revisionFields = { expectedRevision: version.optional() };

export const pipelineInputSchema = z.object({
  brief: text,
  budget: PipelineBudgetSchema.partial().optional(),
  skipDirector: z.boolean().optional(),
  skipRender: z.boolean().optional(),
  renderScale: scale.optional(),
  ...revisionFields,
});

export const rerunInputSchema = z.object({
  shotId: ShotIdSchema,
  instruction: text,
  skipRender: z.boolean().optional(),
  renderScale: scale.optional(),
  ...revisionFields,
});

export const batchInputSchema = z.object({
  templateId: text,
  rows: z.array(z.record(z.string(), z.unknown())),
  concurrency: z.number().int().optional(),
  runQc: z.boolean().optional(),
  theme: ThemeIdSchema.optional(),
  aspect: AspectPresetSchema.optional(),
  fps: z.number().int().min(15).max(60).optional(),
  scale: scale.optional(),
});

type PipelineOptions = Parameters<PipelineOrchestrator["runPipeline"]>[0];
type RerunOptions = Parameters<PipelineOrchestrator["rerunShot"]>[0];

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function checkProjectRevision(project: ProjectState, expectedRevision?: number): void {
  if (expectedRevision !== undefined && project.revision !== expectedRevision) {
    throw new RevisionConflictError(project.id, expectedRevision, project.revision);
  }
}

export function optionalEvidence<T>(read: () => T): T | null {
  try {
    return read();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export async function runTrackedPipeline(
  orchestrator: PipelineOrchestrator,
  store: ControlPlaneStore,
  options: PipelineOptions,
  onStarted?: (run: PipelineRunState) => void,
): Promise<PipelineRunState> {
  let state: PipelineRunState | undefined;
  try {
    const run = await orchestrator.runPipeline({
      ...options,
      onEvent: (event) => {
        const { projectId, runId, type, payload } = event;
        if (type === "pipeline_started") {
          state = PipelineRunStateSchema.parse({
            projectId,
            runId,
            triggeredBy: options.triggeredBy,
            brief: options.brief,
            status: "running",
            currentStage: "queued",
            revisionRound: 0,
            workerCallsUsed: 0,
            budget: PipelineBudgetSchema.parse(options.budget ?? {}),
            startedAt: new Date().toISOString(),
          });
        }
        if (state) {
          if (type === "stage_started") state.currentStage = String(payload.stage);
          if (typeof payload.revisionRound === "number")
            state.revisionRound = payload.revisionRound;
          if (type === "worker_started") {
            state.attempts.push(WorkerAttemptRecordSchema.parse(payload));
            state.workerCallsUsed++;
          }
          if (type === "worker_finished") {
            const attempt = WorkerAttemptRecordSchema.parse(payload);
            const index = state.attempts.findIndex(
              ({ attemptId }) => attemptId === attempt.attemptId,
            );
            if (index >= 0) state.attempts[index] = attempt;
          }
          if (type === "qc_completed") state.finalQcId = String(payload.qcId);
          if (type === "visual_review_completed") state.reviewIds.push(String(payload.reviewId));
          if (type === "revision_started") state.finalQcId = undefined;
          if (type !== "pipeline_finished") store.saveRun(state);
        }
        if (type !== "pipeline_finished") store.appendEvent(event);
        if (type === "pipeline_started" && state) onStarted?.(state);
        options.onEvent?.(event);
      },
    });
    store.saveRun(run);
    store.appendEvent({
      projectId: run.projectId,
      runId: run.runId,
      type: "pipeline_finished",
      payload: {
        status: run.status,
        finalQcId: run.finalQcId,
        finalReportId: run.finalReportId,
        error: run.error,
      },
    });
    return run;
  } catch (error) {
    if (state) {
      const failed = {
        ...state,
        status: "failed" as const,
        error: errorMessage(error),
        finishedAt: new Date().toISOString(),
      };
      store.saveRun(failed);
      store.appendEvent({
        projectId: failed.projectId,
        runId: failed.runId,
        type: "pipeline_finished",
        payload: { status: failed.status, error: failed.error },
      });
    }
    throw error;
  }
}

export function rerunTrackedShot(
  orchestrator: PipelineOrchestrator,
  store: ControlPlaneStore,
  options: RerunOptions,
) {
  return orchestrator.rerunShot({
    ...options,
    onEvent: (event) => {
      store.appendEvent(event);
      options.onEvent?.(event);
    },
  });
}
