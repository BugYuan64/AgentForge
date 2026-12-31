import fs from "node:fs";
import path from "node:path";
import { defaultBrainGatePort } from "../../../../../platform/roles/index.js";
import {
  clampRoleJobWaitTimeout,
  MAX_ROLE_JOB_WAIT_MS,
} from "../../../../../platform/roles/shared/asyncJobs.js";
import { cleanupModelingProjectBuild, clearModelingCache } from "../../shared/cleanup.js";
import {
  ModelingDraftVerdictSchema,
  ModelingJobLedger,
  ModelingJobStageSchema,
  ModelingJobStatusSchema,
  ModelingJobTrackSchema,
} from "../../shared/jobLedger.js";
import {
  initModelingProject,
  loadModelingReviewHistory,
  loadModelingRoleProvenance,
} from "../../shared/modelingService.js";
import { verifyModelingPreviewReceipt } from "../../shared/previewInspect.js";
import { showModelingQc } from "../../shared/qc.js";
import { buildModelingReport, showModelingReport } from "../../shared/report.js";
import {
  type ModelingHandlerContext,
  type ModelingToolHandler,
  numberOption,
  stringOption,
} from "./context.js";

export function createProjectHandlers(
  ctx: ModelingHandlerContext,
): Record<string, ModelingToolHandler> {
  const { dataRoot, asyncJobManager, resolveProjectDir } = ctx;

  return {
    modeling_project: async (args) => {
      const action = String(args.action ?? "status");
      if (action === "role_job_list") {
        const jobs = asyncJobManager.listJobs({
          projectId: stringOption(args.projectId),
          batchId: stringOption(args.batchId),
          limit: 50,
        });
        return { data: { count: jobs.length, jobs } };
      }
      if (action === "role_job_status") {
        const jobId = String(args.jobId ?? "");
        if (!jobId) throw new Error("role_job_status requires jobId");
        const job = asyncJobManager.getJob(jobId);
        if (!job) throw new Error(`Unknown worker job ${jobId}`);
        return { data: job };
      }
      if (action === "role_job_wait") {
        const jobId = stringOption(args.jobId);
        const batchId = stringOption(args.batchId);
        if (!jobId && !batchId) throw new Error("role_job_wait requires jobId or batchId");
        const ids = jobId ? [jobId] : asyncJobManager.listJobs({ batchId }).map((job) => job.jobId);
        if (!ids.length) throw new Error(`Unknown worker job batch ${batchId}`);
        const { effectiveTimeoutMs, timeoutClamped, maxTimeoutMs } = clampRoleJobWaitTimeout(
          numberOption(args.timeoutMs),
          undefined,
          MAX_ROLE_JOB_WAIT_MS,
        );
        const waitRes = await asyncJobManager.waitForJobs(ids, effectiveTimeoutMs);
        return {
          data: {
            ...waitRes,
            effectiveTimeoutMs,
            ...(timeoutClamped ? { timeoutClamped, maxTimeoutMs } : {}),
            ...(!waitRes.completed ? { suggestedNextPollMs: 5_000 } : {}),
          },
        };
      }
      if (action === "role_job_cancel") {
        return { data: asyncJobManager.cancelJob(String(args.jobId ?? "")) };
      }
      if (action === "clear_cache") {
        return {
          data: clearModelingCache(dataRoot, {
            workerRuns: args.workerRuns === true,
            tempRenders: args.tempRenders !== false,
            dryRun: args.dryRun !== false,
          }),
        };
      }
      const { projectDir, projectId } = resolveProjectDir(`modeling_project(${action})`, args);
      const ledger = new ModelingJobLedger(projectDir);
      if (action === "init") {
        return { data: initModelingProject(projectDir, projectId) };
      }
      if (action === "status") {
        if (args.reconcileStale === true) ledger.reconcileStaleRunningJobs();
        const statePath = path.join(projectDir, "modeling", "state.json");
        const state = fs.statSync(statePath, { throwIfNoEntry: false })?.isFile()
          ? JSON.parse(fs.readFileSync(statePath, "utf8"))
          : undefined;
        const jobs = ledger.listJobs();
        const counts = {
          total: jobs.length,
          queued: jobs.filter((j) => j.status === "queued").length,
          running: jobs.filter((j) => j.status === "running").length,
          completed: jobs.filter((j) => j.status === "completed").length,
          failed: jobs.filter((j) => j.status === "failed").length,
          cancelled: jobs.filter((j) => j.status === "cancelled").length,
          approvedDrafts: jobs.filter((j) => j.draftVerdict === "approved").length,
        };
        let latestQc: unknown;
        try {
          latestQc = showModelingQc(projectDir);
        } catch {
          latestQc = undefined;
        }
        let latestReport: unknown;
        try {
          latestReport = showModelingReport(projectDir);
        } catch {
          latestReport = undefined;
        }
        const provenanceEntries = loadModelingRoleProvenance(projectDir);
        return {
          data: {
            projectDir,
            projectId,
            state,
            jobCounts: counts,
            latestQc,
            latestReport,
            visualReviews: loadModelingReviewHistory(projectDir),
            ...(provenanceEntries.length > 0
              ? {
                  roleProvenance: defaultBrainGatePort.summarizeRoleProvenance(provenanceEntries),
                }
              : {}),
            previewReceipt: verifyModelingPreviewReceipt(projectDir),
          },
        };
      }
      if (action === "job_list") {
        if (args.reconcileStale === true) ledger.reconcileStaleRunningJobs();
        const filter = {
          ...(typeof args.track === "string"
            ? { track: ModelingJobTrackSchema.parse(args.track) }
            : {}),
          ...(typeof args.stage === "string"
            ? { stage: ModelingJobStageSchema.parse(args.stage) }
            : {}),
          ...(typeof args.status === "string"
            ? { status: ModelingJobStatusSchema.parse(args.status) }
            : {}),
          ...(typeof args.sceneId === "string" ? { sceneId: args.sceneId } : {}),
        };
        const jobs = ledger.listJobs(Object.keys(filter).length > 0 ? filter : undefined);
        return { data: { count: jobs.length, jobs } };
      }
      if (action === "job_status") {
        const jobId = String(args.jobId ?? "");
        const job = ledger.getJob(jobId);
        if (!job) throw new Error(`Modeling job '${jobId}' not found.`);
        return { data: job };
      }
      if (action === "job_cancel") {
        const jobId = String(args.jobId ?? "");
        return {
          data: ledger.cancelJob(
            jobId,
            typeof args.reason === "string" ? args.reason : "Cancelled by caller",
          ),
        };
      }
      if (action === "approve_draft") {
        const jobId = String(args.jobId ?? "");
        const verdict = ModelingDraftVerdictSchema.parse(args.verdict ?? "approved");
        if (verdict === "pending") {
          throw new Error("approve_draft verdict must be 'approved' or 'rejected'");
        }
        return {
          data: ledger.approveDraft(jobId, {
            verdict,
            notes: typeof args.notes === "string" ? args.notes : undefined,
          }),
        };
      }
      if (action === "build_report") {
        const reportRes = buildModelingReport({
          projectDir,
          projectId,
          reportId: typeof args.reportId === "string" ? args.reportId : undefined,
          handoffBundlePaths: Array.isArray(args.handoffBundlePaths)
            ? args.handoffBundlePaths.filter((p): p is string => typeof p === "string")
            : undefined,
          extraArtifactPaths: Array.isArray(args.extraArtifactPaths)
            ? args.extraArtifactPaths.filter((p): p is string => typeof p === "string")
            : undefined,
          notes: typeof args.notes === "string" ? args.notes : undefined,
        });
        if (args.cleanupBuild === true) {
          const cleanup = cleanupModelingProjectBuild(projectDir, {
            blendBackups: args.blendBackups !== false,
            tempFiles: args.tempFiles !== false,
            smokeRenders: args.smokeRenders !== false,
            rejectedDrafts: args.rejectedDrafts === true,
            failedJobsArtifacts: args.failedJobsArtifacts === true,
            orphanDerivedAssets: args.orphanDerivedAssets === true,
            dryRun: args.dryRun === true,
          });
          return { data: { ...reportRes, cleanup } };
        }
        return { data: reportRes };
      }
      if (action === "show_report") {
        return {
          data: showModelingReport(
            projectDir,
            typeof args.reportId === "string" ? args.reportId : undefined,
          ),
        };
      }
      if (action === "cleanup") {
        return {
          data: cleanupModelingProjectBuild(projectDir, {
            blendBackups: args.blendBackups !== false,
            tempFiles: args.tempFiles !== false,
            smokeRenders: args.smokeRenders !== false,
            rejectedDrafts: args.rejectedDrafts === true,
            failedJobsArtifacts: args.failedJobsArtifacts === true,
            orphanDerivedAssets: args.orphanDerivedAssets === true,
            dryRun: args.dryRun !== false,
          }),
        };
      }
      throw new Error(`Unknown modeling_project action '${action}'`);
    },
  };
}
