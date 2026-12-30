import fs from "node:fs";
import path from "node:path";
import {
  normalizeVisualReviewerChecks,
  PlatformVisualEvidenceBundleSchema,
} from "../../../../../platform/contracts/index.js";
import { platformShortId } from "../../../../../platform/core/hash.js";
import {
  defaultBrainGatePort,
  defaultVisualReviewerRolePort,
} from "../../../../../platform/roles/index.js";
import { summarizeAsyncRoleJob } from "../../../../../platform/roles/shared/asyncJobs.js";
import { validateGodotWorkspace } from "../../gameWorkspace.js";
import {
  approveGameSlice,
  buildGameDeliveryReport,
  cancelGameJob,
  checkGameExportReadiness,
  cleanupGameWorkspace,
  exportGameProject,
  findLatestPersistedCaptures,
  getGameAdvisories,
  getGameJob,
  listGameJobs,
  readGameDesignManifest,
  recordGameRoleProvenance,
  recordGameVisualReview,
  resolveReadyGameRoleExecutors,
  runGameBatchCheck,
  runGameCaptureSheet,
  runGameHeadlessCheck,
  runGameVisualCapture,
  showGameDeliveryReport,
  upsertGameExportPreset,
} from "../../shared/gameService.js";
import { GameReviewSubmissionSchema } from "../schemas.js";
import { type GameHandlerContext, type GameHandlerFn, makeProjectRecord } from "./context.js";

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
      if (args.async === true && args.dryRun !== true) {
        return enqueueAsyncGameRoleJob(
          "game_playability_critic",
          projectId || "game-default",
          typeof args.executorId === "string" ? args.executorId : undefined,
          async () => (await godotVerify({ ...args, async: false })).data,
        );
      }
      let attachedPaths: string[] = [];
      let captureSha256Map: Record<string, string> = {};
      let resolvedRoot: string | undefined;
      let manifestChecks: string[] = [];
      let manifestCriteriaBrief = "";
      if (projectId) {
        try {
          const root = resolveGodotProjectRoot("godot_verify", projectId, workspaceId, args);
          if (fs.existsSync(root)) {
            resolvedRoot = root;
            const latest = findLatestPersistedCaptures(root);
            attachedPaths = latest.capturePaths;
            captureSha256Map = latest.captureSha256Map;
            const manifest = readGameDesignManifest(root);
            if (manifest) {
              const tokenChecks = (
                manifest.executionTokens as { forVisualReviewer?: string[] } | undefined
              )?.forVisualReviewer;
              manifestChecks = [...(tokenChecks ?? []), ...manifest.verificationCriteria];
              if (manifest.figureGroundReadability) {
                manifestCriteriaBrief = `Figure-ground: ${manifest.figureGroundReadability}`;
              }
            }
          }
        } catch {
          // Optional auto-attach; fall back to caller-supplied evidence.
        }
      }
      const callerChecks = Array.isArray(args.styleFidelityChecks)
        ? args.styleFidelityChecks.filter((s): s is string => typeof s === "string")
        : [];
      const suppliedEvidence = (args.evidence as Record<string, unknown> | undefined) ?? {};
      const suppliedChecks = suppliedEvidence.styleFidelityChecks;
      const normalizedSuppliedChecks =
        Array.isArray(suppliedChecks) && suppliedChecks.every((item) => typeof item === "string")
          ? normalizeVisualReviewerChecks(suppliedChecks)
          : undefined;
      const evidence = PlatformVisualEvidenceBundleSchema.parse({
        domain: "game",
        projectId: projectId || "game-default",
        ...(attachedPaths.length
          ? {
              evidenceImages: attachedPaths.map((p) => ({
                path: p,
                kind: "keyframe" as const,
              })),
            }
          : {}),
        graphicalSessionAvailable:
          typeof args.graphicalSessionAvailable === "boolean"
            ? args.graphicalSessionAvailable
            : attachedPaths.length > 0
              ? true
              : undefined,
        qcPassed: typeof args.qcPassed === "boolean" ? args.qcPassed : undefined,
        styleFidelityChecks: normalizeVisualReviewerChecks([...callerChecks, ...manifestChecks]),
        ...suppliedEvidence,
        ...(normalizedSuppliedChecks ? { styleFidelityChecks: normalizedSuppliedChecks } : {}),
      });
      const mergedBrief = [typeof args.brief === "string" ? args.brief : "", manifestCriteriaBrief]
        .filter(Boolean)
        .join("\n");
      const gameContextFiles: Record<
        string,
        { kind: "inline"; content: string } | { kind: "copy"; sourcePath: string }
      > = {};
      if (resolvedRoot) {
        const manifestFile = [
          path.join(resolvedRoot, "prompts", "game-design-manifest.json"),
          path.join(resolvedRoot, "game-design-manifest.json"),
        ].find((file) => fs.statSync(file, { throwIfNoEntry: false })?.isFile());
        if (manifestFile) {
          gameContextFiles["game-design-manifest.json"] = {
            kind: "copy",
            sourcePath: manifestFile,
          };
        }
        gameContextFiles["game-review-context.json"] = {
          kind: "inline",
          content: `${JSON.stringify(
            {
              projectId: projectId || "game-default",
              workspaceId,
              captureCount: attachedPaths.length,
              captureSha256Map,
              styleFidelityChecks: evidence.styleFidelityChecks,
            },
            null,
            2,
          )}\n`,
        };
      }
      let reviewResult: Awaited<ReturnType<typeof defaultVisualReviewerRolePort.review>>;
      try {
        reviewResult = await defaultVisualReviewerRolePort.review({
          repoRoot,
          dataRoot,
          evidence,
          ...(Object.keys(gameContextFiles).length > 0 ? { contextFiles: gameContextFiles } : {}),
          brief: mergedBrief || undefined,
          executorId: typeof args.executorId === "string" ? args.executorId : undefined,
          model: typeof args.model === "string" ? args.model : undefined,
          effort: typeof args.effort === "string" ? args.effort : undefined,
          skills: Array.isArray(args.skills)
            ? args.skills.filter((s): s is string => typeof s === "string")
            : undefined,
          styleSkills: Array.isArray(args.styleSkills)
            ? args.styleSkills.filter((s): s is string => typeof s === "string")
            : undefined,
          skillSearchRoots: [
            "host/skills",
            "domains/game/skills/domain",
            "domains/game/skills/styles",
          ],
          dryRun: args.dryRun === true,
        });
      } catch (err) {
        const failedRunId = platformShortId("review-fail");
        if (resolvedRoot && args.dryRun !== true) {
          recordGameRoleProvenance(
            resolvedRoot,
            defaultBrainGatePort.evaluateRoleDispatchGate({
              projectId: projectId || "game-default",
              role: "visual_reviewer",
              roleInstance: "game_playability_critic",
              action: "godot_verify(visual_review)",
              roleEnabled: true,
              readyExecutorIds: [],
              usedPlatformRole: true,
              outcome: "failed",
              runId: failedRunId,
            }).provenance,
          );
        }
        if (err && typeof err === "object") {
          (err as { failedRunId?: string }).failedRunId = failedRunId;
        }
        throw err;
      }
      if (resolvedRoot && reviewResult.report && args.dryRun !== true) {
        recordGameVisualReview(resolvedRoot, {
          reviewId: reviewResult.report.reviewId,
          reviewer: reviewResult.report.reviewerExecutor,
          verdict: reviewResult.report.verdict,
          summary: reviewResult.report.summary,
          ...(reviewResult.report.gameScorecard
            ? { gameScorecard: reviewResult.report.gameScorecard }
            : {}),
          blockingCount: reviewResult.report.issues.filter((i) => i.severity === "blocking").length,
        });
        const gateRes = defaultBrainGatePort.evaluateRoleDispatchGate({
          projectId: projectId || "game-default",
          role: "visual_reviewer",
          roleInstance: "game_playability_critic",
          action: "godot_verify(visual_review)",
          roleEnabled: true,
          readyExecutorIds: [],
          usedPlatformRole: true,
          outcome: reviewResult.report ? "succeeded" : "failed",
          executorId: reviewResult.selectedExecutorId,
          model: reviewResult.effectiveModel,
          runId: reviewResult.report.reviewId,
        });
        recordGameRoleProvenance(resolvedRoot, gateRes.provenance);
      }
      return { data: { ...reviewResult, captureSha256Map } };
    }

    if (check === "submit_review") {
      const submission = GameReviewSubmissionSchema.parse(args.review ?? args);
      const effectiveBypassReason =
        submission.selfReviewReason?.trim() ||
        submission.bypassReason?.trim() ||
        submission.bypassRoleReason?.trim() ||
        submission.fallbackReason?.trim();
      const failedRunId = submission.failedRunId?.trim();
      const root = resolveGodotProjectRoot("godot_verify", projectId, workspaceId, args);
      const failingAxes = Object.entries(submission.gameScorecard ?? {})
        .filter(([, score]) => score < 6)
        .map(([axis]) => axis);
      const downgradedForScoreFloor = submission.verdict === "approve" && failingAxes.length > 0;
      const issues = submission.issues ?? [];
      if (downgradedForScoreFloor) {
        issues.push({
          targetId: projectId,
          severity: "blocking",
          category: "style_fidelity",
          message: `Scores below 6/10 include ${failingAxes.join(", ")}.`,
          suggestedFix: "Revise the visuals on each listed axis and submit an updated review.",
        });
      }
      const review = recordGameVisualReview(root, {
        reviewId: platformShortId("review"),
        round: submission.round,
        reviewer: submission.reviewerExecutor ?? "external-brain-fallback",
        verdict: downgradedForScoreFloor ? "revise" : submission.verdict,
        summary: submission.summary ?? "External Brain visual review submission",
        gameScorecard: submission.gameScorecard,
        blockingCount: issues.filter((issue) => issue.severity === "blocking").length,
      });
      const reviewerState = resolveReadyGameRoleExecutors(
        repoRoot,
        "visual_reviewer",
        explicitCustomConfigPath,
      );
      const reviewGate = defaultBrainGatePort.evaluateRoleDispatchGate({
        projectId,
        role: "visual_reviewer",
        roleInstance: "game_playability_critic",
        action: "godot_verify(submit_review)",
        roleEnabled: reviewerState.enabled,
        readyExecutorIds: reviewerState.readyExecutorIds,
        usedPlatformRole: false,
        bypassReason: effectiveBypassReason,
        failedRunId,
        verifyFailedRunId: makeGameFailedRunVerifier(projectId, root),
      });
      recordGameRoleProvenance(root, reviewGate.provenance);
      return {
        data: {
          recorded: true,
          downgradedForScoreFloor,
          roleProvenance: reviewGate.provenance,
          ...(reviewGate.advisory ? { roleDispatchAdvisory: reviewGate.advisory } : {}),
          review: {
            ...review,
            issues,
            selfReviewReason: submission.selfReviewReason,
            ...(effectiveBypassReason ? { bypassReason: effectiveBypassReason } : {}),
            ...(failedRunId ? { failedRunId } : {}),
          },
        },
      };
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
      const timeoutMs =
        typeof args.timeoutMs === "number" ? Math.min(args.timeoutMs, 1_800_000) : 60_000;
      return { data: { check, ...(await roleJobManager.waitForJobs(ids, timeoutMs)) } };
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
        probeOptions: effectiveProbeOptions(),
      });
      return { data: { check, result: run, job: run.job } };
    }
    if (check === "visual_capture") {
      const run = await runGameVisualCapture({
        projectRoot: root,
        repoRoot,
        scene: typeof args.scene === "string" ? args.scene : undefined,
        headlessOnly: args.headlessOnly === true,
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
      const states = Array.isArray(args.states)
        ? (args.states as Array<{ label: string; scene?: string; waitFrames?: number }>)
        : undefined;
      const run = await runGameCaptureSheet({
        projectRoot: root,
        repoRoot,
        states,
        headlessOnly: args.headlessOnly === true,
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
    if (action === "export_release" || action === "export_debug") {
      ensureGameEnabled();
      return {
        data: await exportGameProject({
          projectRoot: root,
          repoRoot,
          preset: String(args.preset ?? ""),
          filename: String(args.filename ?? ""),
          debug: action === "export_debug",
          outputDir: typeof args.outputDir === "string" ? args.outputDir : undefined,
          requireVisualVerified: args.requireVisualVerified === true,
          allowUnverifiedSlice: args.allowUnverifiedSlice === true,
          probeOptions: effectiveProbeOptions(),
        }),
      };
    }
    if (action === "build_report") {
      return {
        data: buildGameDeliveryReport({
          projectId,
          projectRoot: root,
        }),
      };
    }
    if (action === "show_report") {
      return {
        data: showGameDeliveryReport({
          projectId,
          projectRoot: root,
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
