import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  normalizeVisualReviewerChecks,
  PlatformFindingResolutionSchema,
  PlatformVisualEvidenceBundleSchema,
  PlatformVisualReviewReportSchema,
} from "../../../../../platform/contracts/index.js";
import { platformShortId } from "../../../../../platform/core/hash.js";
import {
  defaultBrainGatePort,
  defaultVisualReviewerRolePort,
} from "../../../../../platform/roles/index.js";
import {
  clampRoleJobWaitTimeout,
  summarizeAsyncRoleJob,
} from "../../../../../platform/roles/shared/asyncJobs.js";
import { validateGodotWorkspace } from "../../gameWorkspace.js";
import { evaluateGameApprovalPolicy, type GameApprovalPolicyContext } from "../../roleProfiles.js";
import { runGameQc, showGameQc } from "../../shared/gameQc.js";
import {
  approveGameSlice,
  buildGameDeliveryReport,
  cancelGameJob,
  checkGameExportReadiness,
  cleanupGameWorkspace,
  exportGameProject,
  extractOpenFindingsFromGameReviewHistory,
  findLatestPersistedCaptures,
  gameReviewLock,
  getGameAdvisories,
  getGameJob,
  listGameJobs,
  readGameDesignManifest,
  readGameVisualReviews,
  recordGameRoleProvenance,
  recordGameVisualReview,
  resolveReadyGameRoleExecutors,
  runGameBatchCheck,
  runGameCaptureSheet,
  runGameHeadlessCheck,
  runGameMovieCapture,
  runGameVisualCapture,
  showGameDeliveryReport,
  upsertGameExportPreset,
} from "../../shared/gameService.js";
import { GameReviewSubmissionSchema } from "../schemas.js";
import {
  type AsyncGameRoleJobHooks,
  type GameHandlerContext,
  type GameHandlerFn,
  makeProjectRecord,
} from "./context.js";

const gameReviewSubmissionWithResolutions = GameReviewSubmissionSchema.extend({
  findingResolutions: z.array(PlatformFindingResolutionSchema).max(32).optional(),
});

function stringList(value: unknown): string[] | undefined {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : undefined;
}

const captureOptionsSchema = z.object({
  debugCollisions: z.boolean().optional(),
  actions: z
    .array(
      z.object({
        action: z.string().min(1),
        holdFrames: z.number().int().positive().optional(),
        waitAfterFrames: z.number().int().nonnegative().optional(),
      }),
    )
    .optional(),
  mouseClick: z
    .object({
      x: z.number(),
      y: z.number(),
      buttonIndex: z.number().int().positive().optional(),
      waitAfterFrames: z.number().int().nonnegative().optional(),
    })
    .optional(),
  callMethod: z
    .object({
      nodePath: z.string().optional(),
      method: z.string().min(1),
      args: z.array(z.unknown()).optional(),
    })
    .optional(),
});

const captureStateSchema = captureOptionsSchema.extend({
  label: z.string().min(1),
  scene: z.string().optional(),
  waitFrames: z.number().int().positive().optional(),
});

export function createVerifyAndExportHandlers(
  ctx: GameHandlerContext,
): Record<string, GameHandlerFn> {
  const {
    repoRoot,
    dataRoot,
    explicitCustomConfigPath,
    roleJobManager,
    makeGameFailedRunVerifier,
    enqueueAsyncGameRoleJob,
    resolveGodotProjectRoot,
    effectiveProbeOptions,
    bypassOpt,
    ensureGameEnabled,
  } = ctx;

  const godotVerify: GameHandlerFn = async (args) => {
    const projectId = String(args.projectId ?? "");
    const workspaceId = String(args.workspaceId ?? "main");
    const check = String(args.check ?? "workspace_lint");

    if (check === "visual_review") {
      const reviewProjectId = projectId || "game-default";
      const root = resolveGodotProjectRoot("godot_verify", reviewProjectId, workspaceId, args);
      const execute = (hooks?: AsyncGameRoleJobHooks) =>
        gameReviewLock.withExclusiveSlot(reviewProjectId, "visual_reviewer", async () => {
          hooks?.signal.throwIfAborted();
          const resolvedRoot = fs.existsSync(root) ? root : undefined;
          const latest = resolvedRoot ? findLatestPersistedCaptures(resolvedRoot) : undefined;
          const captureSha256Map = latest?.captureSha256Map ?? {};
          const qc = resolvedRoot ? showGameQc(resolvedRoot) : undefined;
          const qcSummary = qc
            ? {
                qcId: qc.qcId,
                effectiveState: qc.effectiveState,
                checks: qc.checks.map(({ id, verdict, summary }) => ({ id, verdict, summary })),
                unverifiedItems: qc.unverifiedItems,
              }
            : null;
          const supplied = PlatformVisualEvidenceBundleSchema.parse({
            domain: "game",
            projectId: reviewProjectId,
            ...(args.evidence as Record<string, unknown> | undefined),
          });
          if (
            qc?.effectiveState === "failed" &&
            (args.qcPassed === true || supplied.qcPassed === true)
          ) {
            throw new Error(
              "Cannot override failed persisted game QC with qcPassed: true. Fix the failures and rerun game_qc.",
            );
          }
          const qcPassed =
            qc?.effectiveState === "failed" ||
            args.qcPassed === false ||
            supplied.qcPassed === false
              ? false
              : qc?.effectiveState === "passed" ||
                  args.qcPassed === true ||
                  supplied.qcPassed === true
                ? true
                : undefined;
          const graphicalSessionAvailable =
            args.graphicalSessionAvailable === false || supplied.graphicalSessionAvailable === false
              ? false
              : latest?.capturePaths.length ||
                  args.graphicalSessionAvailable === true ||
                  supplied.graphicalSessionAvailable === true
                ? true
                : undefined;
          const history = resolvedRoot ? readGameVisualReviews(resolvedRoot) : [];
          const round = history.length + 1;
          const openFindings = extractOpenFindingsFromGameReviewHistory(
            history,
            supplied.previousIssues,
          );
          const previousIssues = [...new Set(openFindings.map((finding) => finding.message))].slice(
            0,
            24,
          );
          const manifest = resolvedRoot ? readGameDesignManifest(resolvedRoot) : undefined;
          const manifestChecks = [
            ...(stringList(manifest?.executionTokens?.forVisualReviewer) ?? []),
            ...(manifest?.verificationCriteria ?? []),
          ];
          const evidenceImages = [
            ...new Map(
              [
                ...(latest?.capturePaths ?? []).map((capturePath) => ({
                  path: capturePath,
                  kind: "keyframe" as const,
                })),
                ...supplied.evidenceImages,
              ].map((image) => [path.resolve(image.path), image]),
            ).values(),
          ].slice(0, 32);
          const hasHitboxOverlay =
            latest?.hasHitboxOverlay === true ||
            evidenceImages.some(
              (image) =>
                image.kind !== "reference_anchor" &&
                /hitbox/i.test(path.basename(image.path)) &&
                fs.statSync(image.path, { throwIfNoEntry: false })?.isFile(),
            );
          const evidence = PlatformVisualEvidenceBundleSchema.parse({
            ...supplied,
            domain: "game",
            projectId: reviewProjectId,
            round,
            evidenceImages,
            referenceImagePaths:
              stringList(args.referenceImagePaths) ?? supplied.referenceImagePaths,
            previousIssues,
            openFindings,
            graphicalSessionAvailable,
            qcPassed,
            machineChecksSummary: qcSummary
              ? qcSummary.checks
                  .map((check) => check.summary)
                  .join("\n")
                  .slice(0, 2400)
              : supplied.machineChecksSummary,
            styleFidelityChecks: normalizeVisualReviewerChecks([
              ...(stringList(args.styleFidelityChecks) ?? []),
              ...supplied.styleFidelityChecks,
              ...manifestChecks,
            ]),
          });
          const brief = [
            typeof args.brief === "string" ? args.brief : "",
            manifest?.figureGroundReadability
              ? `Figure-ground: ${manifest.figureGroundReadability}`
              : "",
          ]
            .filter(Boolean)
            .join("\n");
          const gameContextFiles = {
            ...(manifest
              ? {
                  "game-design-manifest.json": {
                    kind: "inline" as const,
                    content: `${JSON.stringify(manifest, null, 2)}\n`,
                  },
                }
              : {}),
            "game-review-context.json": {
              kind: "inline" as const,
              content: `${JSON.stringify(
                {
                  projectId: reviewProjectId,
                  workspaceId,
                  round,
                  captureCount: evidenceImages.filter((image) => image.kind !== "reference_anchor")
                    .length,
                  captureSha256Map,
                  qcSummary,
                  openFindings,
                  previousIssues,
                  hasHitboxOverlay,
                  headlessPassed: args.headlessPassed,
                  styleFidelityChecks: evidence.styleFidelityChecks,
                },
                null,
                2,
              )}\n`,
            },
          };
          const policyContext: GameApprovalPolicyContext = {
            graphicalSessionAvailable,
            qcPassed,
            headlessPassed:
              typeof args.headlessPassed === "boolean" ? args.headlessPassed : undefined,
            openFindings,
            hasHitboxOverlay,
          };
          let reviewResult: Awaited<ReturnType<typeof defaultVisualReviewerRolePort.review>>;
          try {
            reviewResult = await defaultVisualReviewerRolePort.review({
              repoRoot,
              dataRoot,
              projectDir: resolvedRoot,
              configPath: explicitCustomConfigPath,
              evidence,
              contextFiles: gameContextFiles,
              brief: brief || undefined,
              executorId: typeof args.executorId === "string" ? args.executorId : undefined,
              model: typeof args.model === "string" ? args.model : undefined,
              effort: typeof args.effort === "string" ? args.effort : undefined,
              skills: stringList(args.skills),
              styleSkills: stringList(args.styleSkills),
              autoMatchStyles:
                typeof args.autoMatchStyles === "boolean" ? args.autoMatchStyles : undefined,
              skillSearchRoots: [
                "host/skills",
                "domains/game/skills/domain",
                "domains/game/skills/styles",
              ],
              dryRun: args.dryRun === true,
              signal: hooks?.signal,
              onSpawn: hooks?.updatePid,
              onActivity: hooks?.touchActivity,
              validator: {
                validate({ parsedJson }) {
                  const candidate = PlatformVisualReviewReportSchema.parse(parsedJson);
                  return {
                    ok: true,
                    blockingIssues: [],
                    artifact: evaluateGameApprovalPolicy(candidate, policyContext),
                  };
                },
              },
            });
            hooks?.signal.throwIfAborted();
          } catch (error) {
            const failedRunId = hooks?.jobId ?? platformShortId("review-fail");
            if (resolvedRoot && args.dryRun !== true) {
              recordGameRoleProvenance(
                resolvedRoot,
                defaultBrainGatePort.evaluateRoleDispatchGate({
                  projectId: reviewProjectId,
                  role: "visual_reviewer",
                  roleInstance: "game_playability_critic",
                  action: "godot_verify(visual_review)",
                  roleEnabled: true,
                  readyExecutorIds: [],
                  usedPlatformRole: true,
                  outcome: hooks?.signal.aborted ? "cancelled" : "failed",
                  runId: failedRunId,
                }).provenance,
              );
            }
            if (error && typeof error === "object") {
              (error as { failedRunId?: string }).failedRunId = failedRunId;
            }
            throw error;
          }
          if (reviewResult.mode === "needs_input") {
            return { ...reviewResult, captureSha256Map };
          }
          const report =
            reviewResult.report &&
            evaluateGameApprovalPolicy(reviewResult.report, {
              ...policyContext,
              captureCount: reviewResult.evidenceImagePaths.length,
            });
          if (resolvedRoot && report && args.dryRun !== true) {
            recordGameVisualReview(resolvedRoot, {
              reviewId: report.reviewId,
              round,
              reviewer: report.reviewerExecutor,
              verdict: report.verdict,
              summary: report.summary,
              gameScorecard: report.gameScorecard,
              blockingCount: report.issues.filter((issue) => issue.severity === "blocking").length,
              report,
              openFindings,
            });
            const gate = defaultBrainGatePort.evaluateRoleDispatchGate({
              projectId: reviewProjectId,
              role: "visual_reviewer",
              roleInstance: "game_playability_critic",
              action: "godot_verify(visual_review)",
              roleEnabled: true,
              readyExecutorIds: [],
              usedPlatformRole: true,
              outcome: "succeeded",
              executorId: reviewResult.selectedExecutorId,
              model: reviewResult.effectiveModel,
              runId: report.reviewId,
            });
            recordGameRoleProvenance(resolvedRoot, gate.provenance);
          }
          return { ...reviewResult, ...(report ? { report } : {}), captureSha256Map };
        });
      if (args.async === true && args.dryRun !== true) {
        return enqueueAsyncGameRoleJob(
          "game_playability_critic",
          reviewProjectId,
          typeof args.executorId === "string" ? args.executorId : undefined,
          execute,
          root,
        );
      }
      return { data: await execute() };
    }

    if (check === "submit_review") {
      const reviewProjectId = projectId || "game-default";
      return gameReviewLock.withExclusiveSlot(reviewProjectId, "visual_reviewer", async () => {
        const submission = gameReviewSubmissionWithResolutions.parse(args.review ?? args);
        const ignoredFields =
          args.review && typeof args.review === "object"
            ? Object.keys(args.review).filter(
                (key) => !Object.hasOwn(gameReviewSubmissionWithResolutions.shape, key),
              )
            : [];
        const effectiveBypassReason =
          submission.selfReviewReason?.trim() ||
          submission.bypassReason?.trim() ||
          submission.bypassRoleReason?.trim() ||
          submission.fallbackReason?.trim();
        const failedRunId = submission.failedRunId?.trim();
        const root = resolveGodotProjectRoot("godot_verify", reviewProjectId, workspaceId, args);
        const history = readGameVisualReviews(root);
        const openFindings = extractOpenFindingsFromGameReviewHistory(history);
        const latest = fs.existsSync(root) ? findLatestPersistedCaptures(root) : undefined;
        const qc = fs.existsSync(root) ? showGameQc(root) : undefined;
        const candidate = PlatformVisualReviewReportSchema.parse({
          ...submission,
          reviewId: platformShortId("review"),
          domain: "game",
          projectId: reviewProjectId,
          round: submission.round ?? history.length + 1,
          reviewerExecutor: submission.reviewerExecutor ?? "external-brain-fallback",
          multimodalVerified: false,
          summary: submission.summary ?? "External Brain visual review submission",
          affectedTargetIds: [...new Set(submission.issues?.map((issue) => issue.targetId))],
          evidenceImagePaths: latest?.capturePaths,
          createdAt: new Date().toISOString(),
        });
        const evaluated = evaluateGameApprovalPolicy(candidate, {
          captureCount: latest?.capturePaths.length,
          graphicalSessionAvailable: args.graphicalSessionAvailable === false ? false : undefined,
          qcPassed: qc?.effectiveState === "failed" || args.qcPassed === false ? false : undefined,
          headlessPassed:
            typeof args.headlessPassed === "boolean" ? args.headlessPassed : undefined,
          openFindings,
          hasHitboxOverlay: latest?.hasHitboxOverlay ?? false,
        });
        const downgradedForScoreFloor =
          submission.verdict === "approve" &&
          Object.values(evaluated.gameScorecard ?? {}).some((score) => score < 6);
        // Preserve the manual submission verdict for score-floor failures even without captures.
        const report = downgradedForScoreFloor
          ? { ...evaluated, verdict: "revise" as const }
          : evaluated;
        const review = recordGameVisualReview(root, {
          reviewId: report.reviewId,
          round: report.round,
          reviewer: report.reviewerExecutor,
          verdict: report.verdict,
          summary: report.summary,
          gameScorecard: report.gameScorecard,
          blockingCount: report.issues.filter((issue) => issue.severity === "blocking").length,
          report,
          openFindings,
        });
        const reviewerState = resolveReadyGameRoleExecutors(
          repoRoot,
          "visual_reviewer",
          explicitCustomConfigPath,
        );
        const reviewGate = defaultBrainGatePort.evaluateRoleDispatchGate({
          projectId: reviewProjectId,
          role: "visual_reviewer",
          roleInstance: "game_playability_critic",
          action: "godot_verify(submit_review)",
          roleEnabled: reviewerState.enabled,
          readyExecutorIds: reviewerState.readyExecutorIds,
          usedPlatformRole: false,
          bypassReason: effectiveBypassReason,
          failedRunId,
          verifyFailedRunId: makeGameFailedRunVerifier(reviewProjectId, root),
        });
        recordGameRoleProvenance(root, reviewGate.provenance);
        return {
          data: {
            recorded: true,
            downgradedForScoreFloor,
            roleProvenance: reviewGate.provenance,
            ...(ignoredFields.length > 0
              ? {
                  ignoredFields,
                  warnings: [`Ignored these review fields: ${ignoredFields.join(", ")}.`],
                }
              : {}),
            ...(reviewGate.advisory ? { roleDispatchAdvisory: reviewGate.advisory } : {}),
            review: {
              ...review,
              issues: report.issues,
              selfReviewReason: submission.selfReviewReason,
              ...(effectiveBypassReason ? { bypassReason: effectiveBypassReason } : {}),
              ...(failedRunId ? { failedRunId } : {}),
            },
          },
        };
      });
    }
    if (check === "role_job_list") {
      return {
        data: {
          check,
          jobs: roleJobManager
            .listJobs({
              domain: "game",
              projectId: projectId || undefined,
              batchId: typeof args.batchId === "string" ? args.batchId : undefined,
            })
            .map(summarizeAsyncRoleJob),
        },
      };
    }
    if (check === "role_job_status") {
      const jobId = String(args.jobId ?? "");
      const job = roleJobManager.getJob(jobId);
      if (job?.domain !== "game") throw new Error(`Unknown game role job '${jobId}'.`);
      return { data: { check, job } };
    }
    if (check === "role_job_wait") {
      const jobId = typeof args.jobId === "string" ? args.jobId : "";
      const batchId = typeof args.batchId === "string" ? args.batchId : "";
      const ids = jobId
        ? [jobId]
        : batchId
          ? roleJobManager.listJobs({ domain: "game", batchId }).map((j) => j.jobId)
          : [];
      if (ids.length === 0) throw new Error("role_job_wait requires jobId or batchId.");
      const { effectiveTimeoutMs, timeoutClamped, maxTimeoutMs } = clampRoleJobWaitTimeout(
        typeof args.timeoutMs === "number" ? args.timeoutMs : undefined,
        60_000,
      );
      const waitResult = await roleJobManager.waitForJobs(ids, effectiveTimeoutMs);
      return {
        data: {
          check,
          ...waitResult,
          effectiveTimeoutMs,
          ...(timeoutClamped ? { timeoutClamped, maxTimeoutMs } : {}),
          ...(!waitResult.completed ? { suggestedNextPollMs: 5_000 } : {}),
        },
      };
    }
    if (check === "role_job_cancel") {
      const jobId = String(args.jobId ?? "");
      const existing = roleJobManager.getJob(jobId);
      if (existing?.domain !== "game") {
        throw new Error(`Unknown game role job '${jobId}'.`);
      }
      return { data: { check, job: roleJobManager.cancelJob(jobId) } };
    }
    const root = resolveGodotProjectRoot("godot_verify", projectId, workspaceId, args);
    if (check === "workspace_lint") {
      return {
        data: {
          check,
          root,
          result: validateGodotWorkspace(root),
          advisories: getGameAdvisories({ projectRoot: root }),
        },
      };
    }
    if (check === "list_jobs") {
      return { data: { check, jobs: listGameJobs(root) } };
    }
    if (check === "job_status") {
      const jobId = String(args.jobId ?? "");
      const job = getGameJob(root, jobId);
      if (!job) throw new Error(`Game job '${jobId}' not found.`);
      return { data: { check, job } };
    }
    if (check === "cancel_job") {
      const job = cancelGameJob(
        root,
        String(args.jobId ?? ""),
        typeof args.notes === "string" ? args.notes : undefined,
      );
      return { data: { check, job } };
    }
    if (check === "approve_slice") {
      const verdict = args.verdict;
      if (verdict !== "approved" && verdict !== "rejected") {
        throw new Error("approve_slice requires explicit verdict: 'approved' or 'rejected'.");
      }
      const res = approveGameSlice({
        projectRoot: root,
        jobId: String(args.jobId ?? ""),
        verdict,
        expectedContentHash:
          typeof args.expectedContentHash === "string" ? args.expectedContentHash : undefined,
        notes: typeof args.notes === "string" ? args.notes : undefined,
        approvedBy: typeof args.approvedBy === "string" ? args.approvedBy : undefined,
        headlessPassed: typeof args.headlessPassed === "boolean" ? args.headlessPassed : undefined,
        allowVisualUnverified: args.allowVisualUnverified === true,
        visualReviewId: typeof args.visualReviewId === "string" ? args.visualReviewId : undefined,
        visualReviewVerdict:
          args.visualReviewVerdict === "approve" ||
          args.visualReviewVerdict === "revise" ||
          args.visualReviewVerdict === "needs_brain_visual_review"
            ? args.visualReviewVerdict
            : undefined,
      });
      return { data: { check, ...res } };
    }

    const captureOptions = args.captureOptions as Record<string, unknown> | undefined;
    if (check === "game_qc") {
      const result = runGameQc({
        projectId,
        projectRoot: root,
        capturePaths: findLatestPersistedCaptures(root).capturePaths,
        strictInputMap: captureOptions?.strictInputMap === true,
        failOnFrozen: captureOptions?.failOnFrozen === true,
      });
      return { data: { check, result } };
    }

    ensureGameEnabled();
    if (check === "export_readiness") {
      return {
        data: {
          check,
          result: checkGameExportReadiness({
            projectRoot: root,
            preset: typeof args.preset === "string" ? args.preset : undefined,
            probeOptions: effectiveProbeOptions(),
          }),
        },
      };
    }
    if (check === "headless_check") {
      const run = await runGameHeadlessCheck({
        projectRoot: root,
        repoRoot,
        testScript: typeof args.testScript === "string" ? args.testScript : undefined,
        quitAfter: typeof args.quitAfter === "number" ? args.quitAfter : undefined,
        probeOptions: effectiveProbeOptions(),
        useCache: args.useCache === true,
      });
      return { data: { check, result: run.outcome, job: run.job, cached: run.cached } };
    }
    if (check === "batch_check") {
      const run = await runGameBatchCheck({
        projectRoot: root,
        repoRoot,
        testScripts: Array.isArray(args.testScripts)
          ? args.testScripts.filter((s): s is string => typeof s === "string")
          : undefined,
        scenes: Array.isArray(args.scenes)
          ? args.scenes.filter((s): s is string => typeof s === "string")
          : undefined,
        retryFailedOnly: args.retryFailedOnly === true,
        quitAfter: typeof args.quitAfter === "number" ? args.quitAfter : undefined,
        timeoutMs: typeof args.timeoutMs === "number" ? args.timeoutMs : undefined,
        probeOptions: effectiveProbeOptions(),
      });
      return { data: { check, result: run, job: run.job } };
    }
    if (check === "record_movie") {
      const { format, fps, frames, transcodeMp4 } = z
        .object({
          format: z.enum(["avi", "png", "mp4"]).optional(),
          fps: z.number().int().positive().optional(),
          frames: z.number().int().positive().optional(),
          transcodeMp4: z.boolean().optional(),
        })
        .parse(captureOptions ?? {});
      const run = await runGameMovieCapture({
        projectRoot: root,
        repoRoot,
        scene: typeof args.scene === "string" ? args.scene : undefined,
        label: typeof args.label === "string" ? args.label : undefined,
        frames: frames ?? (typeof args.quitAfter === "number" ? args.quitAfter : undefined),
        fps,
        format,
        transcodeMp4,
        captureOptions: captureOptionsSchema
          .optional()
          .parse(captureOptions?.capturePlan ?? captureOptions),
        headlessOnly: args.headlessOnly === true,
        timeoutMs: typeof args.timeoutMs === "number" ? args.timeoutMs : undefined,
        probeOptions: effectiveProbeOptions(),
      });
      return { data: { check, result: run.capture, job: run.job } };
    }
    if (check === "visual_capture") {
      const run = await runGameVisualCapture({
        projectRoot: root,
        repoRoot,
        scene: typeof args.scene === "string" ? args.scene : undefined,
        label: typeof args.label === "string" ? args.label : undefined,
        waitFrames: typeof args.waitFrames === "number" ? args.waitFrames : undefined,
        captureOptions: captureOptionsSchema
          .optional()
          .parse(captureOptions?.capturePlan ?? captureOptions),
        includeHitboxOverlay: captureOptions?.includeHitboxOverlay === true,
        headlessOnly: args.headlessOnly === true,
        timeoutMs: typeof args.timeoutMs === "number" ? args.timeoutMs : undefined,
        probeOptions: effectiveProbeOptions(),
      });
      const inlineImages =
        run.capture.verdict === "passed" &&
        args.returnImage !== false &&
        run.capture.capturePath &&
        fs.existsSync(run.capture.capturePath)
          ? [{ path: run.capture.capturePath, mimeType: "image/png" }]
          : [];
      return {
        data: { check, result: run.capture, job: run.job },
        ...(inlineImages.length ? { inlineImages } : {}),
      };
    }
    if (check === "capture_sheet") {
      const run = await runGameCaptureSheet({
        projectRoot: root,
        repoRoot,
        states: z.array(captureStateSchema).optional().parse(args.states),
        scene: typeof args.scene === "string" ? args.scene : undefined,
        label: typeof args.label === "string" ? args.label : undefined,
        waitFrames: typeof args.waitFrames === "number" ? args.waitFrames : undefined,
        captureOptions: captureOptionsSchema
          .optional()
          .parse(captureOptions?.capturePlan ?? captureOptions),
        includeHitboxOverlay: captureOptions?.includeHitboxOverlay === true,
        headlessOnly: args.headlessOnly === true,
        timeoutMs: typeof args.timeoutMs === "number" ? args.timeoutMs : undefined,
        probeOptions: effectiveProbeOptions(),
      });
      const imgPath = run.sheet.contactSheetPath ?? run.sheet.capturePaths[0];
      const inlineImages =
        run.sheet.verdict === "passed" &&
        args.returnImage !== false &&
        imgPath &&
        fs.existsSync(imgPath)
          ? [{ path: imgPath, mimeType: "image/png" }]
          : [];
      return {
        data: { check, result: run.sheet, job: run.job },
        ...(inlineImages.length ? { inlineImages } : {}),
      };
    }
    throw new Error(`Unknown godot_verify check '${check}'`);
  };

  const godotExport: GameHandlerFn = async (args) => {
    const action = String(args.action ?? "show_report");
    const projectId = String(args.projectId ?? "");
    const workspaceId = String(args.workspaceId ?? "main");
    const root = resolveGodotProjectRoot("godot_export", projectId, workspaceId, args);
    const project = makeProjectRecord(projectId);

    if (action === "export_preset_upsert") {
      ensureGameEnabled();
      const preset = {
        name: String(args.preset ?? args.name ?? ""),
        platform: String(args.platform ?? "Windows Desktop"),
        exportPath: String(args.exportPath ?? "exports/game.exe"),
        runnable: args.runnable !== false,
        options:
          args.options && typeof args.options === "object"
            ? (args.options as Record<string, string | number | boolean>)
            : undefined,
      };
      return {
        data: upsertGameExportPreset({
          dataRoot,
          project,
          workspaceId,
          projectRoot: root,
          preset,
          bypassDisabledCheck: bypassOpt(),
        }),
      };
    }
    if (action === "export_release" || action === "export_debug" || action === "export_pack") {
      ensureGameEnabled();
      return {
        data: await exportGameProject({
          projectRoot: root,
          repoRoot,
          preset: String(args.preset ?? ""),
          filename: String(args.filename ?? (action === "export_pack" ? "game.pck" : "")),
          debug: action === "export_debug",
          pack: action === "export_pack",
          outputDir: typeof args.outputDir === "string" ? args.outputDir : undefined,
          requireVisualVerified: args.requireVisualVerified === true,
          allowUnverifiedSlice: args.allowUnverifiedSlice === true,
          probeOptions: effectiveProbeOptions(),
        }),
      };
    }
    if (action === "build_report") {
      const report = buildGameDeliveryReport({ projectId, projectRoot: root });
      if (args.cleanupBuild === true) {
        const cleanup = cleanupGameWorkspace({
          projectId,
          projectRoot: root,
          options: { tempCaptures: false, godotCache: true, dryRun: args.dryRun === true },
        });
        return { data: { ...report, cleanup } };
      }
      return {
        data: report,
      };
    }
    if (action === "show_report") {
      return {
        data: showGameDeliveryReport({
          projectId,
          projectRoot: root,
          reportId: typeof args.reportId === "string" ? args.reportId : undefined,
        }),
      };
    }
    if (action === "cleanup") {
      return {
        data: cleanupGameWorkspace({
          projectId,
          projectRoot: root,
          options: {
            tempCaptures: args.tempCaptures !== false,
            godotCache: args.godotCache === true,
            failedExports: args.failedExports === true,
            supersededExports: args.supersededExports === true,
            orphanExports: args.orphanExports === true,
            unusedAssets: args.unusedAssets === true,
            dryRun: args.dryRun !== false,
          },
        }),
      };
    }
    throw new Error(`Unknown godot_export action '${action}'`);
  };

  return {
    godot_verify: godotVerify,
    godot_export: godotExport,
  };
}
