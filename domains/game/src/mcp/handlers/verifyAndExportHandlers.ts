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
import { runWebH5NodeTests, webH5ToolDriver } from "../../drivers/webH5Driver.js";
import {
  buildWebH5OfflineBundle,
  runWebH5Playtest,
  WebH5PlaytestParametersSchema,
} from "../../engines/webH5/webH5PlaytestDriver.js";
import {
  WEB_H5_PUBLISH_TARGETS,
  type WebH5PublishTarget,
} from "../../engines/webH5/webH5Sandbox.js";
import { readWebH5Workspace, validateWebH5Workspace } from "../../engines/webH5/webH5Workspace.js";
import { validateGodotWorkspace } from "../../gameWorkspace.js";
import { evaluateGameApprovalPolicy, type GameApprovalPolicyContext } from "../../roleProfiles.js";
import {
  computeGameJobCacheKey,
  computeGameWorkspaceContentHash,
  type GameArtifactDigest,
  GameJobLedger,
  resolveGameStateDir,
} from "../../shared/gameJobLedger.js";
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
  getLatestCurrentHeadlessOutcome,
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
import { digestFileArtifact } from "../../shared/gameVerifyService.js";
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

function readTelemetrySummary(telemetryPath?: string): string | undefined {
  if (!telemetryPath || !fs.existsSync(telemetryPath)) return undefined;
  try {
    const raw = JSON.parse(fs.readFileSync(telemetryPath, "utf8")) as Record<string, unknown>;
    const summaryObj = {
      verdict: raw.verdict,
      summary: raw.summary,
      nodeTests: raw.nodeTests,
      sampleCount: Array.isArray(raw.samples) ? raw.samples.length : 0,
      samplesPreview: Array.isArray(raw.samples) ? raw.samples.slice(0, 6) : undefined,
      errors: Array.isArray(raw.errors) ? raw.errors.slice(0, 5) : undefined,
      browserErrors: Array.isArray(raw.browserErrors) ? raw.browserErrors.slice(0, 5) : undefined,
    };
    return JSON.stringify(summaryObj).slice(0, 2400);
  } catch {
    return undefined;
  }
}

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
  } = ctx;
  const ensureEngineEnabled =
    ctx.ensureEngineEnabled ??
    ((engineId: "godot4" | "web_h5") => {
      if (engineId === "godot4") ctx.ensureGameEnabled();
    });
  const detectWorkspaceEngine =
    ctx.detectWorkspaceEngine ??
    ((_root: string, explicit?: unknown) => (explicit === "web_h5" ? "web_h5" : "godot4"));

  const gameVerify: GameHandlerFn = async (args) => {
    const projectId = String(args.projectId ?? "");
    const workspaceId = String(args.workspaceId ?? "main");
    const check = String(args.check ?? "workspace_lint");

    if (check === "visual_review") {
      const reviewProjectId = projectId || "game-default";
      const root = resolveGodotProjectRoot("game_verify", reviewProjectId, workspaceId, args);
      const roleInstance =
        typeof args.roleInstance === "string" && args.roleInstance.trim()
          ? args.roleInstance.trim()
          : "game_playability_critic";
      const execute = (hooks?: AsyncGameRoleJobHooks) =>
        gameReviewLock.withExclusiveSlot(reviewProjectId, "visual_reviewer", async () => {
          hooks?.signal.throwIfAborted();
          const resolvedRoot = fs.existsSync(root) ? root : undefined;
          const latest = resolvedRoot ? findLatestPersistedCaptures(resolvedRoot) : undefined;
          const captureSha256Map = latest?.captureSha256Map ?? {};
          const qc = resolvedRoot ? showGameQc(resolvedRoot) : undefined;
          const latestHeadless = resolvedRoot
            ? getLatestCurrentHeadlessOutcome(resolvedRoot)
            : undefined;
          const headlessPassed =
            typeof args.headlessPassed === "boolean" ? args.headlessPassed : latestHeadless?.passed;
          const telemetrySummary = readTelemetrySummary(latest?.telemetryPath);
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
            evidenceFlags: {
              ...supplied.evidenceFlags,
              hasHitboxOverlay,
              ...(headlessPassed !== undefined ? { headlessPassed } : {}),
              ...(telemetrySummary ? { requireSevenAxis: true } : {}),
            },
            ...(telemetrySummary ? { telemetrySummary } : {}),
            machineChecksSummary: qcSummary
              ? qcSummary.checks
                  .map((c) => c.summary)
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
            ...(latest?.telemetryPath && fs.existsSync(latest.telemetryPath)
              ? {
                  "playtest-telemetry.json": {
                    kind: "inline" as const,
                    content: fs.readFileSync(latest.telemetryPath, "utf8"),
                  },
                }
              : {}),
            "game-review-context.json": {
              kind: "inline" as const,
              content: `${JSON.stringify(
                {
                  projectId: reviewProjectId,
                  workspaceId,
                  roleInstance,
                  round,
                  captureCount: evidenceImages.filter((image) => image.kind !== "reference_anchor")
                    .length,
                  captureSha256Map,
                  qcSummary,
                  openFindings,
                  previousIssues,
                  hasHitboxOverlay,
                  hasMotionStrip: Boolean(latest?.motionStripPath),
                  headlessPassed,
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
            headlessPassed,
            openFindings,
            hasHitboxOverlay,
            requireSevenAxis: Boolean(telemetrySummary),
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
                  roleInstance,
                  action: "game_verify(visual_review)",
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
              roleInstance,
              action: "game_verify(visual_review)",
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
          roleInstance,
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
        const rawPayload =
          args.review && typeof args.review === "object"
            ? {
                ...(args.findingResolutions !== undefined
                  ? { findingResolutions: args.findingResolutions }
                  : {}),
                ...(args.review as Record<string, unknown>),
              }
            : args;
        const submission = gameReviewSubmissionWithResolutions.parse(rawPayload);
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
        const root = resolveGodotProjectRoot("game_verify", reviewProjectId, workspaceId, args);
        const history = readGameVisualReviews(root);
        const openFindings = extractOpenFindingsFromGameReviewHistory(history);
        const latest = fs.existsSync(root) ? findLatestPersistedCaptures(root) : undefined;
        const qc = fs.existsSync(root) ? showGameQc(root) : undefined;
        const latestHeadless = fs.existsSync(root)
          ? getLatestCurrentHeadlessOutcome(root)
          : undefined;
        const headlessPassed =
          typeof args.headlessPassed === "boolean" ? args.headlessPassed : latestHeadless?.passed;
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
          headlessPassed,
          openFindings,
          hasHitboxOverlay: latest?.hasHitboxOverlay ?? false,
        });
        const downgradedForScoreFloor =
          submission.verdict === "approve" &&
          Object.values(evaluated.gameScorecard ?? {}).some(
            (score) => typeof score === "number" && score < 6,
          );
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
          action: "game_verify(submit_review)",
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
              ...(report.findingResolutions
                ? { findingResolutions: report.findingResolutions }
                : {}),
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

    const root = resolveGodotProjectRoot("game_verify", projectId, workspaceId, args);
    const engineId = detectWorkspaceEngine(root, args.engineId);

    if (check === "workspace_lint") {
      if (engineId === "web_h5") {
        return {
          data: {
            check,
            engineId: "web_h5",
            root,
            result: validateWebH5Workspace(root),
            advisories: getGameAdvisories({ projectRoot: root }),
          },
        };
      }
      return {
        data: {
          check,
          engineId: "godot4",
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
      const requestedPublishTargets = stringList(captureOptions?.publishTargets)?.filter(
        (t): t is WebH5PublishTarget => (WEB_H5_PUBLISH_TARGETS as readonly string[]).includes(t),
      );
      const maxFirstFrameMs =
        typeof captureOptions?.maxFirstFrameMs === "number" &&
        Number.isFinite(captureOptions.maxFirstFrameMs) &&
        captureOptions.maxFirstFrameMs > 0
          ? captureOptions.maxFirstFrameMs
          : undefined;
      const result = runGameQc({
        projectId,
        projectRoot: root,
        capturePaths: findLatestPersistedCaptures(root).capturePaths,
        strictInputMap: captureOptions?.strictInputMap === true,
        failOnFrozen: captureOptions?.failOnFrozen === true,
        forbiddenCopy: stringList(captureOptions?.forbiddenCopy),
        ...(requestedPublishTargets?.length ? { publishTargets: requestedPublishTargets } : {}),
        ...(maxFirstFrameMs !== undefined ? { maxFirstFrameMs } : {}),
      });
      return { data: { check, engineId, result } };
    }

    ensureEngineEnabled(engineId);

    if (engineId === "web_h5") {
      const ws = readWebH5Workspace(root);
      const stateDir = resolveGameStateDir(root);
      const ledger = new GameJobLedger(stateDir);
      const contentHash = computeGameWorkspaceContentHash(root);
      const workspaceRevision = ws?.revision ?? 1;

      if (check === "export_readiness") {
        const probe = webH5ToolDriver.probe(undefined);
        const lint = validateWebH5Workspace(root);
        const ok = probe.available && lint.verdict === "passed";
        return {
          data: {
            check,
            engineId: "web_h5",
            result: {
              verdict: ok ? "passed" : probe.available ? "failed" : "unavailable",
              summary: ok
                ? `Web/H5 export readiness passed (${probe.detail}).`
                : probe.available
                  ? lint.summary
                  : probe.detail,
              metrics: { probe, lint: lint.metrics },
            },
          },
        };
      }

      if (check === "headless_check" || check === "batch_check") {
        const testFiles =
          stringList(args.testScripts) ??
          (typeof args.testScript === "string" ? [args.testScript] : (ws?.tests ?? []));
        const run = await runWebH5NodeTests({
          cwd: root,
          testFiles,
          timeoutMs: typeof args.timeoutMs === "number" ? args.timeoutMs : 30_000,
        });
        const jobId = platformShortId("ghead");
        const now = new Date().toISOString();
        const job = ledger.upsert({
          jobId,
          kind: "headless_check",
          status: run.ok ? "completed" : "failed",
          cacheKey: computeGameJobCacheKey({
            kind: "headless_check",
            workspaceRevision,
            contentHash,
            engineId: "web_h5",
            mode: testFiles.join(","),
          }),
          workspaceRevision,
          contentHash,
          engineId: "web_h5",
          testScript: testFiles[0],
          artifacts: [],
          summary: run.ok
            ? `Web/H5 Node tests passed (${run.data.passedFiles.length} file(s)).`
            : `Web/H5 Node tests failed (${run.data.failedFiles.length} file(s)).`,
          ...(run.ok ? {} : { error: (run.stderr || run.stdout).slice(0, 600) }),
          createdAt: now,
          updatedAt: now,
        });
        return {
          data: {
            check,
            engineId: "web_h5",
            result: {
              verdict: run.ok ? "passed" : "failed",
              summary: job.summary,
              metrics: {
                ...run.data,
                stdout: run.stdout.slice(0, 4000),
                stderr: run.stderr.slice(0, 4000),
              },
            },
            job,
          },
        };
      }

      if (check === "playtest_verify" || check === "visual_capture" || check === "capture_sheet") {
        const playtestParams = WebH5PlaytestParametersSchema.parse({
          ...(captureOptions ?? {}),
          ...(typeof args.timeoutMs === "number" ? { timeoutMs: args.timeoutMs } : {}),
          ...(args.headlessOnly === true ? { skipBrowser: true } : {}),
          ...(Array.isArray(args.testScripts) ? { testFiles: args.testScripts } : {}),
        });
        const run = await runWebH5Playtest({
          ...playtestParams,
          projectRoot: root,
          repoRoot,
        });
        const artifacts: GameArtifactDigest[] = [
          ...run.frames.map((frame) => digestFileArtifact(frame.path, "image")),
          ...(run.motionStripPath && fs.existsSync(run.motionStripPath)
            ? [digestFileArtifact(run.motionStripPath, "image")]
            : []),
          ...(run.contactSheetPath && fs.existsSync(run.contactSheetPath)
            ? [digestFileArtifact(run.contactSheetPath, "image")]
            : []),
          ...(fs.existsSync(run.telemetryPath)
            ? [digestFileArtifact(run.telemetryPath, "playtest_telemetry")]
            : []),
          ...(fs.existsSync(run.captureManifestPath)
            ? [digestFileArtifact(run.captureManifestPath, "capture_manifest")]
            : []),
        ];
        const kind =
          check === "playtest_verify"
            ? ("playtest_verify" as const)
            : check === "capture_sheet"
              ? ("capture_sheet" as const)
              : ("visual_capture" as const);
        const now = new Date().toISOString();
        const status =
          run.verdict === "passed"
            ? ("completed" as const)
            : run.verdict === "unavailable"
              ? ("unavailable" as const)
              : ("failed" as const);
        const job = ledger.upsert({
          jobId: run.jobId,
          kind,
          status,
          cacheKey: computeGameJobCacheKey({
            kind,
            workspaceRevision,
            contentHash,
            engineId: "web_h5",
          }),
          workspaceRevision,
          contentHash,
          engineId: "web_h5",
          targetPath: run.contactSheetPath ?? run.motionStripPath ?? run.frames[0]?.path,
          artifacts,
          summary: run.summary,
          ...(status === "completed" ? {} : { error: run.summary }),
          createdAt: now,
          updatedAt: now,
        });
        const imgPath = run.contactSheetPath ?? run.motionStripPath ?? run.frames[0]?.path;
        const inlineImages =
          run.verdict === "passed" &&
          args.returnImage !== false &&
          imgPath &&
          fs.existsSync(imgPath)
            ? [{ path: imgPath, mimeType: "image/png" }]
            : [];
        return {
          data: { check, engineId: "web_h5", result: run, job },
          ...(inlineImages.length ? { inlineImages } : {}),
        };
      }

      throw new Error(`Check '${check}' is not supported for Web/H5 workspaces.`);
    }

    if (check === "export_readiness") {
      return {
        data: {
          check,
          engineId: "godot4",
          result: checkGameExportReadiness({
            projectRoot: root,
            preset: typeof args.preset === "string" ? args.preset : undefined,
            probeOptions: effectiveProbeOptions(),
          }),
        },
      };
    }
    if (check === "headless_check" || check === "playtest_verify") {
      const run = await runGameHeadlessCheck({
        projectRoot: root,
        repoRoot,
        testScript: typeof args.testScript === "string" ? args.testScript : undefined,
        quitAfter: typeof args.quitAfter === "number" ? args.quitAfter : undefined,
        probeOptions: effectiveProbeOptions(),
        useCache: args.useCache === true,
      });
      return {
        data: { check, engineId: "godot4", result: run.outcome, job: run.job, cached: run.cached },
      };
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
      return { data: { check, engineId: "godot4", result: run, job: run.job } };
    }
    if (check === "record_movie") {
      const { format, fps, frames, transcodeMp4, extractMotionStrip } = z
        .object({
          format: z.enum(["avi", "png", "mp4"]).optional(),
          fps: z.number().int().positive().optional(),
          frames: z.number().int().positive().optional(),
          transcodeMp4: z.boolean().optional(),
          extractMotionStrip: z.boolean().optional(),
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
        extractMotionStrip: extractMotionStrip !== false,
        captureOptions: captureOptionsSchema
          .optional()
          .parse(captureOptions?.capturePlan ?? captureOptions),
        headlessOnly: args.headlessOnly === true,
        timeoutMs: typeof args.timeoutMs === "number" ? args.timeoutMs : undefined,
        probeOptions: effectiveProbeOptions(),
      });
      return { data: { check, engineId: "godot4", result: run.capture, job: run.job } };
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
        data: { check, engineId: "godot4", result: run.capture, job: run.job },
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
        data: { check, engineId: "godot4", result: run.sheet, job: run.job },
        ...(inlineImages.length ? { inlineImages } : {}),
      };
    }
    throw new Error(`Unknown game_verify check '${check}'`);
  };

  const gameExport: GameHandlerFn = async (args) => {
    const action = String(args.action ?? "show_report");
    const projectId = String(args.projectId ?? "");
    const workspaceId = String(args.workspaceId ?? "main");
    const root = resolveGodotProjectRoot("game_export", projectId, workspaceId, args);
    const project = makeProjectRecord(projectId);

    if (action === "export_bundle") {
      ensureEngineEnabled("web_h5");
      const stateDir = resolveGameStateDir(root);
      const ledger = new GameJobLedger(stateDir);
      const contentHash = computeGameWorkspaceContentHash(root);
      if (args.allowUnverifiedSlice !== true) {
        const receipt = ledger.readSliceReceipt();
        if (
          receipt?.verdict !== "approved" ||
          receipt.contentHash.toLowerCase() !== contentHash.toLowerCase()
        ) {
          throw new Error(
            "Web/H5 export_bundle requires an approved slice receipt for the current workspace contentHash (or pass allowUnverifiedSlice: true).",
          );
        }
        if (args.requireVisualVerified === true && receipt.captureVerdict !== "passed") {
          throw new Error(
            "Web/H5 export_bundle with requireVisualVerified requires passing browser captures.",
          );
        }
      }
      const bundle = await buildWebH5OfflineBundle({
        projectRoot: root,
        repoRoot,
        outputDir: typeof args.outputDir === "string" ? args.outputDir : undefined,
        bundleBudgetKb: typeof args.bundleBudgetKb === "number" ? args.bundleBudgetKb : undefined,
      });
      const ws = readWebH5Workspace(root);
      const jobId = platformShortId("gexp");
      const now = new Date().toISOString();
      const job = ledger.upsert({
        jobId,
        kind: "export_release",
        status: "completed",
        cacheKey: computeGameJobCacheKey({
          kind: "export_release",
          workspaceRevision: ws?.revision ?? 1,
          contentHash,
          engineId: "web_h5",
          preset: "web_h5_offline_bundle",
        }),
        workspaceRevision: ws?.revision ?? 1,
        contentHash,
        engineId: "web_h5",
        preset: "web_h5_offline_bundle",
        targetPath: bundle.htmlPath,
        artifacts: [
          digestFileArtifact(bundle.htmlPath, "web_h5_bundle"),
          digestFileArtifact(bundle.manifestPath, "web_h5_export_manifest"),
        ],
        summary: `Exported offline Web/H5 bundle (${bundle.totalBytes} bytes, ${bundle.files.length} files).`,
        createdAt: now,
        updatedAt: now,
      });
      return {
        data: {
          ok: true,
          verdict: "passed",
          engineId: "web_h5",
          ...bundle,
          job,
        },
      };
    }

    if (action === "export_preset_upsert") {
      ensureEngineEnabled("godot4");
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
      ensureEngineEnabled("godot4");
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
      return { data: report };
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
    throw new Error(`Unknown game_export action '${action}'`);
  };

  return {
    game_verify: gameVerify,
    game_export: gameExport,
    godot_verify: gameVerify,
    godot_export: gameExport,
  };
}
