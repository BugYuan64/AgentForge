import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  HandoffAssetKindSchema,
  HandoffCheckReceiptSchema,
  ImageHandoffMetadataSchema,
} from "../../../../../platform/contracts/handoff.js";
import {
  DirectorModeSchema,
  WorkerAllocationSlotSchema,
} from "../../../../../platform/contracts/index.js";
import { exportHandoffBundle, importHandoffBundle } from "../../../../../platform/core/handoff.js";
import { platformShortId } from "../../../../../platform/core/hash.js";
import { resolveDomainOutputRoot } from "../../../../../platform/core/projectRoots.js";
import {
  summarizeAsyncRoleJob,
  type WorkerJobStatus,
} from "../../../../../platform/roles/shared/asyncJobs.js";
import { findFailingAestheticAxes } from "../../roleProfiles.js";
import {
  ExecutorEffortSchema,
  type ReferenceRole,
  WorkerRoleSchema,
} from "../../shared/contracts/index.js";
import { resolveContainedPath } from "../../shared/paths.js";
import { importReference } from "../../shared/reference.js";
import {
  dispatchVideoWorkerBatch,
  startVideoWorkerBatchAsync,
  type VideoWorkerBatchResult,
  type VideoWorkerInstanceId,
  type VideoWorkerTaskInputSchema,
} from "../../videoWorkers.js";
import { runPreflightCheck } from "../../workers/preflight.js";
import type { MediaHandlerContext, MediaToolOutcome } from "./context.js";

const MICROKERNEL_VIDEO_INSTANCES: readonly VideoWorkerInstanceId[] = [
  "video_world_architect",
  "video_shot_coder",
  "video_template_filler",
];

const LegacyWorkerTaskSchema = z.object({
  role: WorkerRoleSchema,
  brief: z.string(),
  directorMode: DirectorModeSchema.optional(),
  taskId: z.string().optional(),
  shotId: z.string().optional(),
  executorId: z.string().optional(),
  fallbackExecutorId: z.string().nullable().optional(),
  model: z.string().optional(),
  effort: ExecutorEffortSchema.optional(),
  skills: z.array(z.string()).optional(),
  mcps: z.array(z.string()).optional(),
  attachments: z.array(z.string()).optional(),
  includeVideoCreatorMcp: z.boolean().optional(),
  autoApply: z.boolean().optional(),
  smokePreview: z.boolean().optional(),
  maxSelfRepairs: z.number().optional(),
  timeoutSec: z.number().optional(),
  idleTimeoutSec: z.number().optional(),
});

function resolveVideoWorkerInstance(role: string): VideoWorkerInstanceId | undefined {
  if (role === "shot_coder") return "video_shot_coder";
  if (role === "template_filler") return "video_template_filler";
  return MICROKERNEL_VIDEO_INSTANCES.find((instance) => instance === role);
}

function videoWorkerJobSummary(started: ReturnType<typeof startVideoWorkerBatchAsync>) {
  const { async, batchId, roleInstance, concurrency, total, jobIds, jobs } = started;
  return { async, batchId, roleInstance, concurrency, total, jobIds, jobs };
}

export function createWorkerAndHandoffHandlers(
  ctx: MediaHandlerContext,
): Record<string, (args: Record<string, unknown>) => Promise<MediaToolOutcome>> {
  const {
    options,
    repoRoot,
    dataRoot,
    workspace,
    qcVerifier,
    jobManager,
    getCachedOrchestrator,
    requireOrchestrator,
    evaluateProjectPromptGate,
  } = ctx;
  return {
    worker_and_handoff: async (args) => {
      const action = String(args.action ?? "worker_probe");
      const useAsync = args.async !== false && args.dryRun !== true;
      if (action === "worker_probe") {
        return {
          data: await runPreflightCheck({
            repoRoot,
            pluginsConfigPath: options.legacyPluginsConfigPath,
            targets: Array.isArray(args.targets) ? (args.targets as string[]) : undefined,
            probeMode:
              args.probeMode === "live" || args.probeMode === "fast" ? args.probeMode : undefined,
          }),
        };
      }
      if (action === "worker_start") {
        const projectId = String(args.projectId ?? "");
        const promptGate =
          projectId && (args.promptGateMode === "strict" || args.promptGateMode === "advisory")
            ? evaluateProjectPromptGate(
                projectId,
                args.promptGateMode,
                args.allowGateOverride === true,
              )
            : undefined;
        const requestedRole = String(args.role ?? "video_shot_coder");
        const roleInstance = resolveVideoWorkerInstance(requestedRole);
        if (roleInstance) {
          const shotIds = Array.isArray(args.shotIds)
            ? args.shotIds.filter((s): s is string => typeof s === "string")
            : undefined;
          const batchInput = {
            repoRoot,
            dataRoot,
            workspace,
            projectId,
            roleInstance,
            configPath: options.legacyPluginsConfigPath,
            autoApply: args.autoApply !== false,
            dryRun: args.dryRun === true,
            stageOnDryRun: args.stageOnDryRun === true,
            tasks: [
              {
                id: String(args.shotId ?? args.moduleName ?? roleInstance),
                roleInstance,
                objective: String(args.taskBrief ?? args.brief ?? "Author procedural video module"),
                shotId: typeof args.shotId === "string" ? args.shotId : undefined,
                shotIds,
                moduleName: typeof args.moduleName === "string" ? args.moduleName : undefined,
                attachments: Array.isArray(args.attachments)
                  ? (args.attachments as string[])
                  : undefined,
                designatedSkills: Array.isArray(args.skills)
                  ? (args.skills as string[])
                  : undefined,
                styleSkills: Array.isArray(args.styleSkills)
                  ? (args.styleSkills as string[])
                  : undefined,
                timeoutSec: typeof args.timeoutSec === "number" ? args.timeoutSec : undefined,
              },
            ],
          };
          if (useAsync) {
            const started = startVideoWorkerBatchAsync({ ...batchInput, jobManager });
            return {
              data: { ...videoWorkerJobSummary(started), ...(promptGate ? { promptGate } : {}) },
            };
          }
          const batchRes = await dispatchVideoWorkerBatch(batchInput);
          return { data: promptGate ? { ...batchRes, promptGate } : batchRes };
        }
        const orch = requireOrchestrator();
        const dispatchOpts = {
          projectId,
          triggeredBy: "external_brain" as const,
          role: WorkerRoleSchema.parse(requestedRole),
          brief: String(args.taskBrief ?? args.brief ?? ""),
          shotId: typeof args.shotId === "string" ? args.shotId : undefined,
          directorMode:
            typeof args.directorMode === "string"
              ? DirectorModeSchema.parse(args.directorMode)
              : undefined,
          executorId:
            typeof args.executorId === "string"
              ? args.executorId
              : typeof args.executor === "string"
                ? args.executor
                : undefined,
          fallbackExecutorId:
            args.fallbackExecutorId === null || typeof args.fallbackExecutorId === "string"
              ? (args.fallbackExecutorId as string | null)
              : undefined,
          model: typeof args.model === "string" ? args.model : undefined,
          effort:
            typeof args.effort === "string" ? ExecutorEffortSchema.parse(args.effort) : undefined,
          skills: Array.isArray(args.skills) ? (args.skills as string[]) : undefined,
          mcps: Array.isArray(args.mcps) ? (args.mcps as string[]) : undefined,
          attachments: Array.isArray(args.attachments) ? (args.attachments as string[]) : undefined,
          includeVideoCreatorMcp:
            typeof args.includeVideoCreatorMcp === "boolean"
              ? args.includeVideoCreatorMcp
              : undefined,
          autoApply: typeof args.autoApply === "boolean" ? args.autoApply : undefined,
          smokePreview: typeof args.smokePreview === "boolean" ? args.smokePreview : undefined,
          maxSelfRepairs: typeof args.maxSelfRepairs === "number" ? args.maxSelfRepairs : undefined,
          timeoutSec: typeof args.timeoutSec === "number" ? args.timeoutSec : undefined,
          idleTimeoutSec: typeof args.idleTimeoutSec === "number" ? args.idleTimeoutSec : undefined,
          dryRun: args.dryRun === true,
        };
        if (args.async === false || args.dryRun === true) {
          const result = await orch.dispatchWorker(dispatchOpts);
          return { data: promptGate ? { ...result, promptGate } : result };
        }
        return {
          data: {
            async: true,
            job: orch.startWorkerJob(dispatchOpts),
            ...(promptGate ? { promptGate } : {}),
          },
        };
      }
      if (action === "worker_batch") {
        const projectId = String(args.projectId ?? "");
        const promptGate =
          projectId && (args.promptGateMode === "strict" || args.promptGateMode === "advisory")
            ? evaluateProjectPromptGate(
                projectId,
                args.promptGateMode,
                args.allowGateOverride === true,
              )
            : undefined;
        const tasks = Array.isArray(args.tasks)
          ? z.array(z.record(z.string(), z.unknown())).parse(args.tasks)
          : [];
        const allocationSet = Array.isArray(args.allocationSet)
          ? z.array(WorkerAllocationSlotSchema).parse(args.allocationSet)
          : undefined;
        const instanceTasks = tasks.map((task) => {
          const roleInstance =
            typeof task.role === "string" ? resolveVideoWorkerInstance(task.role) : undefined;
          return roleInstance ? { task, roleInstance } : undefined;
        });
        if (instanceTasks.length > 0 && instanceTasks.every((entry) => entry !== undefined)) {
          const groupedTasks = new Map<
            VideoWorkerInstanceId,
            z.input<typeof VideoWorkerTaskInputSchema>[]
          >();
          for (const [idx, { task: t, roleInstance }] of instanceTasks.entries()) {
            let group = groupedTasks.get(roleInstance);
            if (!group) {
              group = [];
              groupedTasks.set(roleInstance, group);
            }
            group.push({
              id: String(
                t.id ??
                  t.shotId ??
                  (Array.isArray(t.shotIds) && t.shotIds.length
                    ? `shard-${t.shotIds[0]}-${t.shotIds[t.shotIds.length - 1]}`
                    : undefined) ??
                  t.moduleName ??
                  `${roleInstance}-${idx + 1}`,
              ),
              roleInstance,
              objective: String(t.taskBrief ?? t.brief ?? t.objective ?? "Author procedural shot"),
              shotId: typeof t.shotId === "string" ? t.shotId : undefined,
              shotIds: Array.isArray(t.shotIds)
                ? t.shotIds.filter((s: unknown): s is string => typeof s === "string")
                : undefined,
              moduleName: typeof t.moduleName === "string" ? t.moduleName : undefined,
              attachments: Array.isArray(t.attachments) ? (t.attachments as string[]) : undefined,
              designatedSkills: Array.isArray(t.skills) ? (t.skills as string[]) : undefined,
              styleSkills: Array.isArray(t.styleSkills) ? (t.styleSkills as string[]) : undefined,
              timeoutSec: typeof t.timeoutSec === "number" ? t.timeoutSec : undefined,
            });
          }

          const batchInput = {
            repoRoot,
            dataRoot,
            workspace,
            projectId,
            configPath: options.legacyPluginsConfigPath,
            allocationOverride: allocationSet,
            maxConcurrencyOverride:
              typeof args.maxConcurrency === "number" ? args.maxConcurrency : undefined,
            autoApply: args.autoApply !== false,
            dryRun: args.dryRun === true,
            stageOnDryRun: args.stageOnDryRun === true,
          };
          const groupInputs = Array.from(groupedTasks, ([roleInstance, tasks]) => ({
            ...batchInput,
            roleInstance,
            tasks,
          }));
          const gate = promptGate ? { promptGate } : {};
          if (useAsync) {
            if (groupInputs.length === 1) {
              const started = startVideoWorkerBatchAsync({ ...groupInputs[0]!, jobManager });
              return { data: { ...videoWorkerJobSummary(started), ...gate } };
            }
            const batchId = platformShortId("wbatch");
            const groups = groupInputs.map((group) =>
              videoWorkerJobSummary(startVideoWorkerBatchAsync({ ...group, batchId, jobManager })),
            );
            return {
              data: {
                async: true,
                batchId,
                groups,
                jobIds: groups.flatMap((group) => group.jobIds),
                jobs: groups.flatMap((group) => group.jobs),
                total: tasks.length,
                ...gate,
              },
            };
          }

          if (groupInputs.length === 1) {
            return { data: { ...(await dispatchVideoWorkerBatch(groupInputs[0]!)), ...gate } };
          }
          const groups: VideoWorkerBatchResult[] = [];
          for (const group of groupInputs) groups.push(await dispatchVideoWorkerBatch(group));
          const results = groups.flatMap((group) => group.results);
          const succeeded = results.filter((result) => result.ok).length;
          return {
            data: {
              ok: succeeded === results.length,
              mode: batchInput.dryRun ? "dry_run" : "executed",
              total: results.length,
              succeeded,
              failed: results.length - succeeded,
              groups,
              results,
              ...gate,
            },
          };
        }
        const orch = requireOrchestrator();
        const batchOpts = {
          projectId,
          triggeredBy: "external_brain" as const,
          tasks: z.array(LegacyWorkerTaskSchema).parse(tasks),
          allocationSet,
          maxConcurrency: typeof args.maxConcurrency === "number" ? args.maxConcurrency : undefined,
          dryRun: args.dryRun === true,
        };
        if (args.async === false || args.dryRun === true) {
          const result = await orch.dispatchWorkers(batchOpts);
          return { data: promptGate ? { ...result, promptGate } : result };
        }
        return {
          data: {
            async: true,
            ...orch.startWorkerBatch(batchOpts),
            ...(promptGate ? { promptGate } : {}),
          },
        };
      }
      if (action === "worker_wait") {
        const ids = Array.isArray(args.jobIds)
          ? (args.jobIds as string[])
          : typeof args.jobId === "string"
            ? [args.jobId]
            : typeof args.batchId === "string"
              ? jobManager.listJobs({ batchId: args.batchId }).map((j) => j.jobId)
              : [];
        return {
          data: await jobManager.waitForJobs(
            ids,
            typeof args.timeoutMs === "number" ? args.timeoutMs : 30_000,
          ),
        };
      }
      if (action === "worker_status") {
        const jobId = typeof args.jobId === "string" ? args.jobId : "";
        if (jobId) {
          const job = jobManager.getJob(jobId) ?? getCachedOrchestrator()?.getWorkerJob(jobId);
          if (!job) throw new Error(`Unknown worker job '${jobId}'`);
          return { data: { job: args.detail === "summary" ? summarizeAsyncRoleJob(job) : job } };
        }
        const jobs = jobManager.listJobs({
          domain: typeof args.domain === "string" ? args.domain : undefined,
          projectId: typeof args.projectId === "string" ? args.projectId : undefined,
          role: typeof args.role === "string" ? args.role : undefined,
          batchId: typeof args.batchId === "string" ? args.batchId : undefined,
          status:
            typeof args.statusFilter === "string"
              ? (args.statusFilter as WorkerJobStatus)
              : undefined,
          limit: typeof args.limit === "number" ? args.limit : undefined,
        });
        return {
          data: {
            jobs: args.detail === "full" ? jobs : jobs.map(summarizeAsyncRoleJob),
          },
        };
      }
      if (action === "worker_cancel") {
        const jobId = String(args.jobId ?? "");
        const orch = getCachedOrchestrator();
        return {
          data: orch?.getWorkerJob(jobId)
            ? orch.cancelWorkerJob(jobId)
            : jobManager.cancelJob(jobId),
        };
      }
      if (action === "export_handoff") {
        const sourcePath = path.resolve(String(args.sourcePath ?? ""));
        const kind = HandoffAssetKindSchema.parse(args.kind ?? "video");
        const handoffProjectId =
          typeof args.projectId === "string" && args.projectId.trim() ? args.projectId.trim() : "";
        const registeredProjectDir =
          handoffProjectId && workspace.projectExists(handoffProjectId)
            ? workspace.getProjectPaths(handoffProjectId).projectDir
            : undefined;
        const checks =
          args.checks === undefined
            ? []
            : z.array(HandoffCheckReceiptSchema).max(32).parse(args.checks);
        if (args.checks === undefined && registeredProjectDir) {
          const latestQcPath = resolveContainedPath(registeredProjectDir, "qc/latest.json");
          if (fs.statSync(latestQcPath, { throwIfNoEntry: false })?.isFile()) {
            const { report, effectiveState, staleReason } = qcVerifier.showQc(handoffProjectId);
            checks.push({
              checkerId: "video.verify_qc",
              verdict:
                effectiveState === "stale"
                  ? "unavailable"
                  : effectiveState === "passed"
                    ? "passed"
                    : "failed",
              summary: (staleReason ?? `Machine QC ${effectiveState}.`).slice(0, 600),
              checkedAt: report.createdAt,
              metrics: { qcId: report.qcId, videoSha256: report.videoSha256 },
            });
          }
          const [latestReview] = workspace.listVisualReviews(handoffProjectId);
          if (latestReview) {
            const reviewScope = latestReview.reviewScope ?? "final";
            const scores = latestReview.aestheticScorecard;
            const passed =
              latestReview.verdict === "approve" &&
              !latestReview.issues.some((issue) => issue.severity === "blocking") &&
              (reviewScope !== "final" || typeof scores?.narrativeArc === "number") &&
              findFailingAestheticAxes(scores).length === 0;
            checks.push({
              checkerId: "video.visual_review",
              verdict:
                latestReview.verdict === "needs_brain_visual_review"
                  ? "unavailable"
                  : passed
                    ? "passed"
                    : "failed",
              summary: latestReview.summary.slice(0, 600),
              checkedAt: latestReview.completedAt ?? latestReview.createdAt,
              metrics: { reviewId: latestReview.reviewId, reviewScope },
            });
          }
        }
        const outDir = resolveDomainOutputRoot({
          dataRoot,
          repoRoot,
          toolName: "worker_and_handoff(export_handoff)",
          projectDir: typeof args.projectDir === "string" ? args.projectDir : undefined,
          outputDir: typeof args.outputDir === "string" ? args.outputDir : undefined,
          registeredProjectDir,
          subDir: "handoffs",
        }).rootDir;
        return {
          data: exportHandoffBundle({
            outputDir: outDir,
            bundleId: typeof args.bundleId === "string" ? args.bundleId : undefined,
            title: typeof args.title === "string" ? args.title : "Media Asset Handoff",
            producer: {
              domain: "video",
              projectId: handoffProjectId || "media-default",
            },
            assets: [{ sourcePath, kind }],
            checks,
          }),
        };
      }
      if (action === "import_handoff") {
        const imported = importHandoffBundle(String(args.bundlePath ?? ""), {
          requirePassedChecks: args.requirePassedChecks !== false,
        });
        const imageMetadataByAsset = imported.assets.map(({ entry }) => {
          const parsed = ImageHandoffMetadataSchema.safeParse(entry.metadata);
          return parsed.success ? parsed.data : undefined;
        });
        if (typeof args.projectId === "string" && args.projectId.trim()) {
          const targetProjectId = args.projectId.trim();
          const registered = imported.assets.map(({ entry, absolutePath }, idx) => {
            const asset = workspace.registerAssetFromFile(targetProjectId, absolutePath, {
              kind:
                entry.kind === "model_3d"
                  ? "model_3d"
                  : entry.kind === "audio"
                    ? "audio"
                    : entry.kind === "video"
                      ? "video"
                      : "image",
              filename: entry.filename,
            });
            const imageMeta = imageMetadataByAsset[idx];
            return imageMeta ? { ...asset, imageMetadata: imageMeta } : asset;
          });
          const registeredReferences =
            args.registerAsReference === true
              ? imported.assets.flatMap(({ entry, absolutePath }, idx) => {
                  if (entry.kind !== "image") return [];
                  const imageMeta = imageMetadataByAsset[idx];
                  const roleMap: Record<string, ReferenceRole> = {
                    character_sheet: "identity_truth",
                    style_anchor: "style_anchor",
                    hero_keyframe: "tension_keyframe",
                    first_frame: "first_frame",
                    last_frame: "last_frame",
                    background_plate: "backdrop_candidate",
                    foreground_cutout: "prop_sheet",
                  };
                  const refRole = (imageMeta?.role && roleMap[imageMeta.role]) || "style_anchor";
                  const noteParts = [
                    `Imported from handoff ${imported.manifest.bundleId} (${imported.manifest.producer.domain})`,
                    imageMeta?.providerId ? `provider=${imageMeta.providerId}` : "",
                    imageMeta?.promptHash ? `promptHash=${imageMeta.promptHash}` : "",
                    imageMeta?.seed !== undefined ? `seed=${imageMeta.seed}` : "",
                    imageMeta?.styleAnchorId ? `styleAnchorId=${imageMeta.styleAnchorId}` : "",
                  ].filter(Boolean);
                  return [
                    importReference(workspace, targetProjectId, {
                      sourcePath: absolutePath,
                      scope: typeof args.shotId === "string" ? "shot" : "project",
                      shotId: typeof args.shotId === "string" ? args.shotId : undefined,
                      role: refRole,
                      notes: noteParts.join(" · "),
                      providerId: imageMeta?.providerId,
                    }),
                  ];
                })
              : [];
          return {
            data: {
              manifest: imported.manifest,
              registeredAssets: registered,
              ...(registeredReferences.length > 0 ? { registeredReferences } : {}),
            },
          };
        }
        return {
          data: {
            ...imported,
            imageMetadata: imageMetadataByAsset.filter((item) => item !== undefined),
          },
        };
      }
      throw new Error(`Unknown worker_and_handoff action '${action}'`);
    },
  };
}
