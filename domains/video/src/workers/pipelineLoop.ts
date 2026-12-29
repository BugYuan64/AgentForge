import { syncAudioTimeline } from "../shared/audio.js";
import {
  type DynamicRoleOverride,
  DynamicRoleOverrideSchema,
  type PipelineRunState,
  type ProjectState,
  type QcReport,
  type RenderArtifactRecord,
  type Shot,
  StoryboardSchema,
  type VisualReviewIssue,
  type WorkerAttemptRecord,
  type WorkerRole,
} from "../shared/contracts/index.js";
import type { ReportBuilder } from "../video-code/report.js";
import {
  applyShotExecutionResult,
  type DispatchDeps,
  executeVisualReview,
} from "./dispatchHelpers.js";
import { qcBlockingIssues } from "./executors/apiAdapter.js";
import { runLimited, shotLocks } from "./locks.js";
import {
  errorMessage,
  type OrchestratorEventHandler,
  PipelineStop,
  RunContext,
  type RunOptions,
} from "./runContext.js";
import { invokeRoleWithFallback, requireAttemptSuccess } from "./workerInvocation.js";

export type ShotJob = {
  shot: Shot;
  issues: VisualReviewIssue[];
  release: () => void;
  attempt?: WorkerAttemptRecord;
  error?: string;
};

export type PipelineLoopDeps = DispatchDeps & {
  reportBuilder: ReportBuilder;
};

export async function renderShotPreview(
  deps: Pick<PipelineLoopDeps, "renderer" | "repoRoot">,
  run: RunContext,
  shotId: string,
): Promise<RenderArtifactRecord> {
  run.checkpoint();
  const { artifact } = await deps.renderer.renderShotPreview(run.state.projectId, shotId, {
    scale: run.options.renderScale,
    repoRoot: deps.repoRoot,
  });
  run.checkpoint();
  run.emit("shot_preview_completed", { shotId, renderId: artifact.renderId });
  return artifact;
}

export function invokeShot(
  deps: PipelineLoopDeps,
  run: RunContext,
  shot: Shot,
  issues: VisualReviewIssue[],
  brief = run.options.brief,
): Promise<WorkerAttemptRecord> {
  const { projectId } = run.state;
  const project = deps.workspace.loadProject(projectId);
  const role: "shot_coder" | "template_filler" =
    shot.kind === "custom" ? "shot_coder" : "template_filler";
  return invokeRoleWithFallback(
    deps,
    run,
    role,
    { project, shotId: shot.id, previousIssues: issues, brief },
    async (result) => {
      await applyShotExecutionResult(deps, {
        projectId,
        shotId: shot.id,
        role,
        result,
        autoApply: true,
      });
    },
  );
}

export async function runPipelineShots(
  deps: PipelineLoopDeps,
  run: RunContext,
  issues: VisualReviewIssue[],
  targets?: Set<string>,
): Promise<void> {
  const { projectId, budget } = run.state;
  const shots = deps.workspace
    .loadProject(projectId)
    .storyboard.shots.filter((shot) => (targets ? targets.has(shot.id) : shot.kind === "custom"));
  const jobs: ShotJob[] = [];
  try {
    for (const shot of shots) {
      run.checkpoint();
      jobs.push({
        shot,
        issues: issues.filter(({ shotId }) => shotId === shot.id),
        release: shotLocks.acquire(projectId, shot.id),
      });
    }
    let pending = jobs;
    for (let index = 0; pending.length && index < budget.maxShotAttempts; index++) {
      await runLimited(pending, async (job) => {
        run.checkpoint();
        job.attempt = await invokeShot(deps, run, job.shot, job.issues);
        job.error = job.attempt.status === "succeeded" ? undefined : job.attempt.summary;
        if (job.error) {
          job.issues = [
            ...job.issues,
            {
              shotId: job.shot.id,
              severity: "blocking",
              category: "other",
              message: job.error.slice(0, 300),
              suggestedFix: "Address the previous worker failure.",
            },
          ];
        }
      });
      // Preview rendering verifies the whole project hash. Finish this batch's writes before any previews begin.
      if (!run.options.skipRender) {
        const previews = pending.filter(({ shot, error }) => shot.kind === "custom" && !error);
        await runLimited(previews, async (job) => {
          try {
            await renderShotPreview(deps, run, job.shot.id);
          } catch (error) {
            if (error instanceof PipelineStop) throw error;
            job.error = errorMessage(error);
            job.issues = [
              ...job.issues,
              {
                shotId: job.shot.id,
                severity: "blocking",
                category: "other",
                message: job.error.slice(0, 300),
                suggestedFix:
                  "Correct the preview render failure and return the updated component.",
              },
            ];
            run.emit("shot_preview_failed", {
              shotId: job.shot.id,
              attemptId: job.attempt?.attemptId,
              error: job.error,
            });
          }
        });
      }
      pending = pending.filter(({ error }) => error !== undefined);
    }
    if (pending.length) {
      const detail = pending.map(({ shot, error }) => `${shot.id}: ${error}`).join("; ");
      throw new PipelineStop("budget_exhausted", `Shot attempt budget exhausted (${detail})`);
    }
  } finally {
    for (const job of jobs) job.release();
  }
}

export async function runVideoPipeline(
  deps: PipelineLoopDeps,
  options: RunOptions,
): Promise<PipelineRunState> {
  const run = new RunContext(options);
  const { state } = run;
  const { projectId, brief } = options;
  let loaded = false;
  try {
    run.emit("pipeline_started", { triggeredBy: state.triggeredBy, budget: state.budget });
    run.checkpoint();
    let project = deps.workspace.loadProject(projectId);
    loaded = true;
    if (!options.skipDirector) {
      run.stage("director");
      const original = project;
      requireAttemptSuccess(
        await invokeRoleWithFallback(deps, run, "director", { project, brief }, (result) => {
          const storyboard = StoryboardSchema.parse(result.storyboard);
          project = deps.workspace.updateStoryboard(projectId, storyboard, original.revision);
        }),
      );
    }

    run.stage("preprocess");
    if (
      project.storyboard.shots.some(
        (shot) => !shot.audioAssetId && (shot.narrationText?.trim() || shot.subtitle?.trim()),
      )
    ) {
      await syncAudioTimeline(deps.workspace, projectId);
      run.checkpoint();
    }

    let issues: VisualReviewIssue[] = [];
    let targets: Set<string> | undefined;
    while (true) {
      run.stage("shots");
      if (targets) state.finalQcId = undefined;
      await runPipelineShots(deps, run, issues, targets);
      run.stage("render_and_qc");
      let qc: QcReport | undefined;
      if (!options.skipRender) {
        await deps.renderer.renderFinal(projectId, {
          scale: options.renderScale,
          repoRoot: deps.repoRoot,
        });
        run.checkpoint();
        qc = deps.qcVerifier.verifyProject(projectId);
        state.finalQcId = qc.qcId;
        run.emit("qc_completed", { qcId: qc.qcId, state: qc.state });
      }

      run.stage("visual_review");
      const review = await executeVisualReview(deps, run, qc, issues);
      const qcFailed = qc !== undefined && qc.state !== "passed";
      if (
        !qcFailed &&
        (review.verdict === "approve" || review.verdict === "needs_brain_visual_review")
      ) {
        break;
      }

      const qcIssues = qcBlockingIssues(deps.workspace.loadProject(projectId), qc);
      targets = new Set(review.affectedShotIds);
      if (targets.size === 0) for (const issue of qcIssues) targets.add(issue.shotId);
      if (targets.size === 0)
        throw new Error(
          "Visual review requested a revision without identifying any affected shots",
        );
      if (state.revisionRound >= state.budget.maxRevisionRounds) {
        throw new PipelineStop(
          "budget_exhausted",
          "Pipeline revision round budget exhausted with unresolved QC or visual review issues",
        );
      }
      run.checkWorkerBudget();
      issues = [...review.issues];
      for (const issue of qcIssues) {
        if (
          targets.has(issue.shotId) &&
          !issues.some(
            (existing) => existing.shotId === issue.shotId && existing.message === issue.message,
          )
        )
          issues.push(issue);
      }
      for (const shotId of targets) {
        if (!issues.some((issue) => issue.shotId === shotId)) {
          issues.push({
            shotId,
            severity: "blocking",
            category: "other",
            message: review.summary.slice(0, 300),
            suggestedFix: "Revise the shot according to the visual review summary.",
          });
        }
      }
      state.revisionRound++;
      run.emit("revision_started", {
        revisionRound: state.revisionRound,
        affectedShotIds: [...targets],
      });
    }
    state.status = "succeeded";
  } catch (error) {
    state.status = error instanceof PipelineStop ? error.status : "failed";
    state.error = errorMessage(error);
  }

  if (loaded && state.status !== "cancelled") {
    try {
      run.stage("report");
      state.finalReportId = deps.reportBuilder.buildReport(projectId).reportId;
      run.checkpoint();
    } catch (error) {
      const previousError = state.error;
      state.status = error instanceof PipelineStop ? error.status : "failed";
      if (error instanceof PipelineStop) state.error = errorMessage(error);
      else
        state.error = `${previousError ? `${previousError}. ` : ""}Report generation failed: ${errorMessage(error)}`;
    }
  }
  state.finishedAt = new Date().toISOString();
  run.emit("pipeline_finished", {
    status: state.status,
    finalQcId: state.finalQcId,
    finalReportId: state.finalReportId,
    error: state.error,
  });
  return state;
}

export async function rerunSingleShot(
  deps: PipelineLoopDeps,
  options: {
    projectId: string;
    shotId: string;
    instruction: string;
    triggeredBy: PipelineRunState["triggeredBy"];
    override?: DynamicRoleOverride;
    skipRender?: boolean;
    renderScale?: number;
    onEvent?: OrchestratorEventHandler;
  },
): Promise<{
  attempt: WorkerAttemptRecord;
  project: ProjectState;
  shotRender?: RenderArtifactRecord;
}> {
  const { projectId, shotId, instruction } = options;
  const parsedOverride = options.override
    ? DynamicRoleOverrideSchema.parse(options.override)
    : undefined;
  const release = shotLocks.acquire(projectId, shotId);
  try {
    const project = deps.workspace.loadProject(projectId);
    const shot = project.storyboard.shots.find(({ id }) => id === shotId);
    if (!shot) throw new Error(`Unknown shot '${shotId}' in project '${projectId}'`);
    const role: WorkerRole = shot.kind === "custom" ? "shot_coder" : "template_filler";
    const run = new RunContext({
      ...options,
      brief: instruction,
      orchestration: parsedOverride ? { [role]: parsedOverride } : undefined,
    });
    run.stage("shots");
    const attempt = await invokeShot(deps, run, shot, [], instruction);
    requireAttemptSuccess(attempt);
    let shotRender: RenderArtifactRecord | undefined;
    if (!options.skipRender) {
      const rendered = await renderShotPreview(deps, run, shotId);
      shotRender = rendered;
    }
    return { attempt, project: deps.workspace.loadProject(projectId), shotRender };
  } finally {
    release();
  }
}
