import path from "node:path";
import { z } from "zod";
import { getActiveToolConfig } from "../../../../../platform/config/runtimeContext.js";
import {
  GameHandoffMetadataSchema,
  type HandoffCheckReceipt,
  HandoffCheckReceiptSchema,
} from "../../../../../platform/contracts/handoff.js";
import {
  EntityIdSchema,
  PlatformGameScorecardSchema,
  WorkerAllocationSlotSchema,
} from "../../../../../platform/contracts/index.js";
import { exportHandoffBundle, importHandoffBundle } from "../../../../../platform/core/handoff.js";
import { platformShortId } from "../../../../../platform/core/hash.js";
import { resolveDomainOutputRoot } from "../../../../../platform/core/projectRoots.js";
import { defaultBrainGatePort } from "../../../../../platform/roles/index.js";
import { summarizeAsyncRoleJob } from "../../../../../platform/roles/shared/asyncJobs.js";
import { WET_PIXELS_TOOL_ID, wetPixelsToolDriver } from "../../drivers/wetPixelsDriver.js";
import {
  validateWebH5PatchFiles,
  WEB_H5_PUBLISH_TARGETS,
  type WebH5PublishTarget,
} from "../../engines/webH5/webH5Sandbox.js";
import {
  readWebH5Workspace,
  scaffoldWebH5Project,
  validateWebH5Workspace,
  WebH5WorkspaceDriver,
} from "../../engines/webH5/webH5Workspace.js";
import { type GodotProjectPatch, resolveGameWorkspace } from "../../gameWorkspace.js";
import { prepareGameAssetImports } from "../../shared/assetPipeline.js";
import { computeGameWorkspaceContentHash } from "../../shared/gameJobLedger.js";
import { showGameQc } from "../../shared/gameQc.js";
import {
  authorGameWorkspace,
  importGameAssets,
  readGameDesignManifest,
  readGameVisualReviews,
  recordGameRoleProvenance,
  resolveReadyGameRoleExecutors,
  scaffoldGameProject,
} from "../../shared/gameService.js";
import {
  dispatchGameWorkerBatch,
  type GameWorkerRole,
  GameWorkerRoleSchema,
  GameWorkerTaskSpecSchema,
  startGameWorkerBatchAsync,
} from "../../shared/gameWorkers.js";
import {
  type GameEngineId,
  type GameHandlerContext,
  type GameHandlerFn,
  makeProjectRecord,
} from "./context.js";

const FOUNDATION_PATCH_KEYS = [
  "mainScene",
  "autoloads",
  "inputActions",
  "dimension",
  "viewportSize",
  "renderingMethod",
  "audioBuses",
  "physicsLayers",
] as const;

const WEB_H5_PATCH_KEYS = [
  "renderer",
  "dimension",
  "viewportProfile",
  "viewportSize",
  "entryHtml",
  "entryScript",
  "bundleBudgetKb",
  "forbiddenLiteralCopy",
  "publishTargets",
  "canvasOnlyUi",
  "registerScripts",
  "registerScenes",
  "registerAssets",
  "registerTests",
  "writeFiles",
  "deleteFiles",
] as const;

function readGameHandoffChecks(projectRoot: string): HandoffCheckReceipt[] {
  const checks: HandoffCheckReceipt[] = [];
  let qc: ReturnType<typeof showGameQc>;
  try {
    qc = showGameQc(projectRoot);
  } catch {
    // A malformed or unreadable optional receipt cannot certify the asset.
  }
  if (qc) {
    checks.push({
      checkerId: "game.game_qc",
      verdict: qc.effectiveState === "stale" ? "unavailable" : qc.effectiveState,
      summary:
        qc.effectiveState === "stale"
          ? "Game QC belongs to a previous workspace state."
          : `Game QC ${qc.effectiveState} (${qc.checks.length} checks).`,
      checkedAt: qc.createdAt,
      metrics: { qcId: qc.qcId, effectiveState: qc.effectiveState, contentHash: qc.contentHash },
    });
  }
  const review = readGameVisualReviews(projectRoot).at(-1);
  if (review && typeof review.reviewId === "string") {
    const scorecard = PlatformGameScorecardSchema.safeParse(review.gameScorecard).data;
    const stale =
      typeof review.contentHash === "string" &&
      review.contentHash.toLowerCase() !== computeGameWorkspaceContentHash(projectRoot);
    const passed =
      review.verdict === "approve" &&
      review.blockingCount === 0 &&
      scorecard !== undefined &&
      Object.values(scorecard).every((score) => typeof score !== "number" || score >= 6);
    let verdict: HandoffCheckReceipt["verdict"] = passed ? "passed" : "failed";
    if (stale || review.verdict === "needs_brain_visual_review") verdict = "unavailable";
    checks.push({
      checkerId: "game.visual_review",
      verdict,
      summary: stale
        ? "Visual review belongs to a previous workspace state."
        : (typeof review.summary === "string" && review.summary.slice(0, 600)) ||
          `Visual review ${verdict}.`,
      checkedAt: typeof review.createdAt === "string" ? review.createdAt : undefined,
      metrics: {
        reviewId: review.reviewId,
        recordedVerdict: review.verdict,
        ...(scorecard ? { gameScorecard: scorecard } : {}),
        ...(review.contentHash ? { contentHash: review.contentHash } : {}),
      },
    });
  }
  return checks;
}

function inferPatchRoleInstance(
  engineId: GameEngineId,
  patchPayload: Record<string, unknown>,
): GameWorkerRole {
  const writeFiles = Array.isArray(patchPayload.writeFiles)
    ? (patchPayload.writeFiles as Array<{ relativePath: string }>)
    : [];
  const writtenPaths = writeFiles.map((file) => file.relativePath);
  if (engineId === "web_h5") {
    if (writtenPaths.some((p) => /^index\.html$/i.test(p) || /^src\/(?:core|shared)\//i.test(p))) {
      return "game_world_architect";
    }
    if (writtenPaths.length > 0 && writtenPaths.every((p) => /^tests\//i.test(p))) {
      return "game_playtest_coder";
    }
    if (
      writtenPaths.length > 0 &&
      writtenPaths.every((p) => /\.(?:css|html|svg|glsl)$/i.test(p) || /hud|ui|scene/i.test(p))
    ) {
      return "game_scene_ui_coder";
    }
    return "game_gameplay_coder";
  }
  const { registerScenes, registerScripts, deleteFiles } = patchPayload as GodotProjectPatch;
  const authoredPaths = [...writtenPaths, ...(registerScenes ?? []), ...(registerScripts ?? [])];
  const hasFoundationChanges =
    FOUNDATION_PATCH_KEYS.some((key) => Object.hasOwn(patchPayload, key)) ||
    writtenPaths.some(
      (file) => path.posix.normalize(file.replaceAll("\\", "/")) === "project.godot",
    );
  const hasGameplayChanges = [...authoredPaths, ...(deleteFiles ?? [])].some((file) =>
    /\.(gd|tscn|tres|gdshader)$/i.test(file),
  );
  if (hasFoundationChanges && !hasGameplayChanges) return "game_world_architect";
  if (
    authoredPaths.length > 0 &&
    authoredPaths.every((file) => /\.(tscn|tres|gdshader)$/i.test(file))
  ) {
    return "game_scene_coder";
  }
  return "game_script_coder";
}

function applyWebH5WorkspacePatch(input: {
  dataRoot: string;
  project: ReturnType<typeof makeProjectRecord>;
  workspaceId: string;
  projectRoot: string;
  baseRevision?: number;
  allowAutoRebase?: boolean;
  summary?: string;
  payload: Record<string, unknown>;
}) {
  const driver = new WebH5WorkspaceDriver(input.dataRoot);
  driver.ensureWorkspace(input.project, input.workspaceId, input.projectRoot);
  const existing = readWebH5Workspace(input.projectRoot);
  const currentRev = existing?.revision ?? 1;
  const rebasedFromRevision =
    input.baseRevision !== undefined && input.baseRevision !== currentRev
      ? input.baseRevision
      : undefined;
  if (rebasedFromRevision !== undefined && input.allowAutoRebase !== true) {
    throw new Error(
      `Revision conflict: expected workspace revision ${input.baseRevision}, found ${currentRev}. Re-read workspace.json and resubmit.`,
    );
  }
  const rawWriteFiles = Array.isArray(input.payload.writeFiles)
    ? (input.payload.writeFiles as Array<{
        relativePath: string;
        content: string;
        encoding?: "utf8" | "base64";
      }>)
    : [];
  const utf8Files = rawWriteFiles.filter((f) => f.encoding !== "base64");
  const forbiddenLiteralCopy = Array.isArray(input.payload.forbiddenLiteralCopy)
    ? (input.payload.forbiddenLiteralCopy as string[])
    : existing?.forbiddenLiteralCopy;
  const publishTargets = Array.isArray(input.payload.publishTargets)
    ? input.payload.publishTargets.filter((t): t is WebH5PublishTarget =>
        (WEB_H5_PUBLISH_TARGETS as readonly string[]).includes(String(t)),
      )
    : existing?.publishTargets;
  const validation = validateWebH5PatchFiles(utf8Files, { forbiddenLiteralCopy, publishTargets });
  if (!validation.ok) {
    const details = validation.blockingIssues
      .map(
        (issue) =>
          `${issue.relativePath}${issue.line ? `:${issue.line}` : ""} [${issue.code}] ${issue.message}`,
      )
      .join("; ");
    throw new Error(`Web/H5 source safety check failed: ${details}`);
  }
  const patchRes = driver.applyPatch(
    input.project,
    {
      workspaceKind: "game",
      workspaceId: input.workspaceId,
      patchKind: "web_h5_project_patch",
      baseRevision: currentRev,
      summary: input.summary ?? "Update Web/H5 workspace",
      payload: input.payload,
    },
    { workspaceRootOverride: input.projectRoot },
  );
  if (!patchRes.ok) throw new Error(patchRes.conflict.message);
  return {
    projectId: input.project.id,
    workspaceId: input.workspaceId,
    engineId: "web_h5" as const,
    root: input.projectRoot,
    revision: patchRes.newRevision,
    ...(rebasedFromRevision !== undefined ? { rebasedFromRevision } : {}),
    changedPaths: patchRes.changedPaths,
    validation,
    lint: validateWebH5Workspace(input.projectRoot),
  };
}

export function createAuthoringHandlers(ctx: GameHandlerContext): Record<string, GameHandlerFn> {
  const {
    repoRoot,
    dataRoot,
    explicitCustomConfigPath,
    roleJobManager,
    projectRoots,
    makeGameFailedRunVerifier,
    resolveGodotProjectRoot,
    effectiveProbeOptions,
    bypassOpt,
  } = ctx;
  const ensureEngineEnabled =
    ctx.ensureEngineEnabled ??
    ((engineId: GameEngineId) => {
      if (engineId === "godot4") ctx.ensureGameEnabled();
    });
  const detectWorkspaceEngine =
    ctx.detectWorkspaceEngine ??
    ((_root: string, explicit?: unknown) => (explicit === "web_h5" ? "web_h5" : "godot4"));

  const gameAuthor: GameHandlerFn = async (args) => {
    const projectId = String(args.projectId ?? "");
    const workspaceId = String(args.workspaceId ?? "main");
    const root = resolveGodotProjectRoot("game_author", projectId, workspaceId, args);
    const engineId = detectWorkspaceEngine(root, args.engineId);
    ensureEngineEnabled(engineId);
    const project = makeProjectRecord(projectId);
    const action = typeof args.action === "string" ? args.action : "patch";

    if (action === "author_batch") {
      const rawTasks = Array.isArray(args.workerTasks) ? args.workerTasks : [];
      if (rawTasks.length === 0) {
        throw new Error("game_author(action='author_batch') requires non-empty 'workerTasks'.");
      }
      const requestedRole = GameWorkerRoleSchema.optional().parse(args.role);
      const taskSchema = requestedRole
        ? GameWorkerTaskSpecSchema.extend({ role: GameWorkerRoleSchema.default(requestedRole) })
        : GameWorkerTaskSpecSchema;
      const parsedTasks = rawTasks.map((entry) => taskSchema.parse(entry));
      const role = requestedRole ?? parsedTasks[0]!.role;
      const manifest = readGameDesignManifest(root);
      const manifestSummary = manifest
        ? JSON.stringify({
            engineId: manifest.engineId,
            genre: manifest.genre,
            dimension: manifest.dimension,
            coreLoop: manifest.coreLoop,
            artDirection: manifest.artDirection,
            playerControls: manifest.playerControls,
          })
        : undefined;
      const allocationOverride = Array.isArray(args.allocationSet)
        ? z.array(WorkerAllocationSlotSchema).parse(args.allocationSet)
        : undefined;
      const attachments = z.array(z.string()).optional().parse(args.attachments);
      const resolvedAnswers = z
        .record(z.string(), z.string())
        .optional()
        .parse(args.resolvedAnswers);

      if (args.async === true && args.dryRun !== true) {
        const started = startGameWorkerBatchAsync({
          projectId,
          batchId: typeof args.batchId === "string" ? args.batchId : undefined,
          jobManager: roleJobManager,
          repoRoot,
          dataRoot,
          projectRoot: root,
          configPath: explicitCustomConfigPath,
          engineId,
          role,
          tasks: parsedTasks,
          maxConcurrencyOverride:
            typeof args.maxConcurrency === "number" ? args.maxConcurrency : undefined,
          allocationOverride,
          attachments,
          resumeFromWorkDir:
            typeof args.resumeFromWorkDir === "string" ? args.resumeFromWorkDir : undefined,
          resolvedAnswers,
          manifestSummary,
          runGodotHeadlessCheck: args.runGodotHeadlessCheck !== false,
          godotProbeOptions: effectiveProbeOptions(),
          onTaskComplete({ result, job }) {
            const matchedTask = parsedTasks.find((t) => t.id === result.taskId);
            const gateRes = defaultBrainGatePort.evaluateRoleDispatchGate({
              projectId,
              role: "worker",
              roleInstance: matchedTask?.role ?? role,
              action: "game_author(author_batch)",
              roleEnabled: true,
              readyExecutorIds: [],
              usedPlatformRole: true,
              executorId: result.executorId,
              model: result.model,
              runId: job.jobId,
              outcome: result.ok ? "succeeded" : "failed",
            });
            recordGameRoleProvenance(root, gateRes.provenance);
            return undefined;
          },
          onBatchComplete(outcome) {
            if (args.apply !== true) return;
            const stagedFiles = outcome.results.flatMap((item) =>
              item.ok && item.artifact ? item.artifact : [],
            );
            if (!(outcome.ok || args.applyPartial === true) || stagedFiles.length === 0) return;
            const registerScripts = [
              ...new Set(
                stagedFiles
                  .map((f) => f.relativePath)
                  .filter((rel) => /\.(?:gd|js|mjs|ts)$/i.test(rel)),
              ),
            ];
            const registerScenes = [
              ...new Set(
                stagedFiles.map((f) => f.relativePath).filter((rel) => /\.tscn$/i.test(rel)),
              ),
            ];
            if (engineId === "web_h5") {
              applyWebH5WorkspacePatch({
                dataRoot,
                project,
                workspaceId,
                projectRoot: root,
                allowAutoRebase: true,
                summary:
                  typeof args.summary === "string"
                    ? args.summary
                    : `Apply ${stagedFiles.length} Web/H5 worker file(s)`,
                payload: {
                  writeFiles: stagedFiles,
                  registerScripts: registerScripts.filter((p) => /^src\//i.test(p)),
                  registerTests: registerScripts.filter((p) => /^tests\//i.test(p)),
                },
              });
            } else {
              authorGameWorkspace({
                dataRoot,
                project,
                workspaceId,
                projectRoot: root,
                allowAutoRebase: true,
                allowSystemCalls: args.allowSystemCalls === true,
                allowBrokenReferences: args.allowBrokenReferences === true,
                summary:
                  typeof args.summary === "string"
                    ? args.summary
                    : `Apply ${stagedFiles.length} game worker file(s)`,
                payload: {
                  writeFiles: stagedFiles,
                  registerScripts: registerScripts.filter((p) => /\.gd$/i.test(p)),
                  registerScenes,
                },
                bypassDisabledCheck: bypassOpt(),
              });
            }
          },
        });
        return {
          data: {
            async: true,
            engineId,
            batchId: started.batchId,
            role: started.role,
            jobs: started.jobs.map(summarizeAsyncRoleJob),
            pollAction: "game_verify(check='role_job_list', batchId=...)",
            waitAction: "game_verify(check='role_job_wait', batchId=...)",
          },
        };
      }

      const batch = await dispatchGameWorkerBatch({
        repoRoot,
        dataRoot,
        projectRoot: root,
        configPath: explicitCustomConfigPath,
        engineId,
        role,
        tasks: parsedTasks,
        maxConcurrencyOverride:
          typeof args.maxConcurrency === "number" ? args.maxConcurrency : undefined,
        allocationOverride,
        attachments,
        resumeFromWorkDir:
          typeof args.resumeFromWorkDir === "string" ? args.resumeFromWorkDir : undefined,
        resolvedAnswers,
        dryRun: args.dryRun === true,
        manifestSummary,
        runGodotHeadlessCheck: args.runGodotHeadlessCheck !== false,
        godotProbeOptions: effectiveProbeOptions(),
      });
      if (args.dryRun !== true) {
        for (const item of batch.results) {
          const gateRes = defaultBrainGatePort.evaluateRoleDispatchGate({
            projectId,
            role: "worker",
            roleInstance: item.role,
            action: "game_author(author_batch)",
            roleEnabled: true,
            readyExecutorIds: [],
            usedPlatformRole: true,
            executorId: item.executorId,
            model: item.model,
            runId: item.isolatedWorkDir ? path.basename(item.isolatedWorkDir) : undefined,
            outcome: item.status === "succeeded" || item.ok ? "succeeded" : "failed",
          });
          recordGameRoleProvenance(root, gateRes.provenance);
        }
      }
      const canApply =
        args.apply === true &&
        args.dryRun !== true &&
        batch.stagedFiles.length > 0 &&
        (batch.ok || args.applyPartial === true);
      if (canApply) {
        const applied =
          engineId === "web_h5"
            ? applyWebH5WorkspacePatch({
                dataRoot,
                project,
                workspaceId,
                projectRoot: root,
                baseRevision: typeof args.baseRevision === "number" ? args.baseRevision : undefined,
                allowAutoRebase: args.allowAutoRebase === true,
                summary:
                  typeof args.summary === "string"
                    ? args.summary
                    : `Apply ${batch.stagedFiles.length} Web/H5 worker file(s)`,
                payload: {
                  writeFiles: batch.stagedFiles,
                  registerScripts: batch.stagedFiles
                    .map((f) => f.relativePath)
                    .filter((p) => /^src\/.*\.(?:js|mjs|ts)$/i.test(p)),
                  registerTests: batch.stagedFiles
                    .map((f) => f.relativePath)
                    .filter((p) => /^tests\/.*\.(?:js|mjs|ts)$/i.test(p)),
                },
              })
            : authorGameWorkspace({
                dataRoot,
                project,
                workspaceId,
                projectRoot: root,
                baseRevision: typeof args.baseRevision === "number" ? args.baseRevision : undefined,
                allowAutoRebase: args.allowAutoRebase === true,
                allowSystemCalls: args.allowSystemCalls === true,
                allowBrokenReferences: args.allowBrokenReferences === true,
                summary:
                  typeof args.summary === "string"
                    ? args.summary
                    : `Apply ${batch.stagedFiles.length} game worker file(s)`,
                payload: {
                  writeFiles: batch.stagedFiles,
                  registerScripts: batch.registerScripts,
                  registerScenes: batch.registerScenes,
                },
                bypassDisabledCheck: bypassOpt(),
              });
        return { data: { ...batch, engineId, applied } };
      }
      return {
        data: {
          ...batch,
          engineId,
          ...(args.apply === true && !batch.ok && args.applyPartial !== true
            ? {
                applySkippedReason:
                  "Skipped applying partial batch outputs because one or more worker tasks failed. Pass applyPartial: true to apply successful tasks only.",
              }
            : {}),
        },
      };
    }

    if (action === "sync_wet_pixels_stage") {
      if (engineId !== "godot4") {
        throw new Error(
          "game_author(action='sync_wet_pixels_stage') requires a Godot 4.8 workspace (engineId='godot4'). For Web/H5 spritesheets use game_import_asset(wetPixelsExport=...).",
        );
      }
      const stageName = typeof args.stageName === "string" ? args.stageName.trim() : "";
      const planPath = typeof args.planPath === "string" ? args.planPath.trim() : "";
      if (!stageName || !planPath) {
        throw new Error(
          "game_author(action='sync_wet_pixels_stage') requires 'stageName' and 'planPath'.",
        );
      }
      const slot = getActiveToolConfig(WET_PIXELS_TOOL_ID);
      const syncResult = await wetPixelsToolDriver.invoke(slot, {
        action: "sync_godot_stage",
        cwd: root,
        repoRoot,
        args: {
          stageName,
          planPath,
          projectDir: root,
          dryRun: args.dryRun === true,
        },
      });
      if (!syncResult.ok) {
        throw new Error(syncResult.error || "Wet Pixels Godot stage sync failed.");
      }
      return {
        data: {
          projectId,
          workspaceId,
          engineId: "godot4",
          root,
          wetPixelsSync: syncResult.data,
          stdout: syncResult.stdout,
          stderr: syncResult.stderr,
        },
      };
    }

    if (action !== "patch") {
      throw new Error(`Unsupported game_author action '${action}'`);
    }

    const keys =
      engineId === "web_h5"
        ? WEB_H5_PATCH_KEYS
        : ([
            ...FOUNDATION_PATCH_KEYS,
            "exportPresets",
            "registerAssets",
            "registerScenes",
            "registerScripts",
            "writeFiles",
            "deleteFiles",
          ] as const);
    const patchPayload: Record<string, unknown> = {};
    for (const key of keys) {
      if (args[key] !== undefined) patchPayload[key] = args[key];
    }

    const res =
      engineId === "web_h5"
        ? applyWebH5WorkspacePatch({
            dataRoot,
            project,
            workspaceId,
            projectRoot: root,
            baseRevision: typeof args.baseRevision === "number" ? args.baseRevision : undefined,
            allowAutoRebase: args.allowAutoRebase === true,
            summary: typeof args.summary === "string" ? args.summary : undefined,
            payload: patchPayload,
          })
        : authorGameWorkspace({
            dataRoot,
            project,
            workspaceId,
            projectRoot: root,
            baseRevision: typeof args.baseRevision === "number" ? args.baseRevision : undefined,
            allowAutoRebase: args.allowAutoRebase === true,
            allowSystemCalls: args.allowSystemCalls === true,
            allowBrokenReferences: args.allowBrokenReferences === true,
            summary: typeof args.summary === "string" ? args.summary : undefined,
            payload: patchPayload,
            bypassDisabledCheck: bypassOpt(),
          });

    const roleInstance = inferPatchRoleInstance(engineId, patchPayload);
    const workerState = resolveReadyGameRoleExecutors(
      repoRoot,
      roleInstance,
      explicitCustomConfigPath,
    );
    const workerRunId =
      typeof args.workerRunId === "string" && args.workerRunId.trim()
        ? args.workerRunId.trim()
        : undefined;
    const patchGate = defaultBrainGatePort.evaluateRoleDispatchGate({
      projectId,
      role: "worker",
      roleInstance,
      action: "game_author(patch)",
      roleEnabled: workerState.enabled,
      readyExecutorIds: workerState.readyExecutorIds,
      usedPlatformRole: Boolean(workerRunId),
      runId: workerRunId,
      bypassReason:
        typeof args.bypassRoleReason === "string"
          ? args.bypassRoleReason
          : typeof args.bypassReason === "string"
            ? args.bypassReason
            : undefined,
      failedRunId: typeof args.failedRunId === "string" ? args.failedRunId : undefined,
      verifyFailedRunId: makeGameFailedRunVerifier(projectId, root),
    });
    recordGameRoleProvenance(root, patchGate.provenance);
    return {
      data: {
        ...res,
        engineId,
        roleProvenance: patchGate.provenance,
        ...(patchGate.advisory ? { roleDispatchAdvisory: patchGate.advisory } : {}),
      },
    };
  };

  const gameScaffold: GameHandlerFn = async (args) => {
    const projectId = String(args.projectId ?? platformShortId("game"));
    const workspaceId = String(args.workspaceId ?? "main");
    const root = resolveGodotProjectRoot("game_scaffold", projectId, workspaceId, args, true);
    const engineId = detectWorkspaceEngine(root, args.engineId);
    ensureEngineEnabled(engineId);
    const project = makeProjectRecord(
      projectId,
      typeof args.title === "string" ? args.title : undefined,
    );

    if (engineId === "web_h5") {
      const ws = scaffoldWebH5Project({
        projectRoot: root,
        workspaceId,
        renderer:
          args.renderer === "threejs" || args.renderer === "canvas2d" || args.renderer === "webgl2"
            ? args.renderer
            : undefined,
        dimension: args.dimension === "2d" || args.dimension === "3d" ? args.dimension : undefined,
        viewportProfile:
          args.viewportProfile === "portrait_mobile" ||
          args.viewportProfile === "landscape_pc" ||
          args.viewportProfile === "dual_mobile_pc"
            ? args.viewportProfile
            : undefined,
        viewportSize:
          Array.isArray(args.viewportSize) && args.viewportSize.length === 2
            ? [Number(args.viewportSize[0]), Number(args.viewportSize[1])]
            : undefined,
        bundleBudgetKb: typeof args.bundleBudgetKb === "number" ? args.bundleBudgetKb : undefined,
        forbiddenLiteralCopy: Array.isArray(args.forbiddenLiteralCopy)
          ? args.forbiddenLiteralCopy.filter((s): s is string => typeof s === "string")
          : undefined,
        publishTargets: Array.isArray(args.publishTargets)
          ? args.publishTargets.filter((t): t is WebH5PublishTarget =>
              (WEB_H5_PUBLISH_TARGETS as readonly string[]).includes(String(t)),
            )
          : undefined,
        canvasOnlyUi: typeof args.canvasOnlyUi === "boolean" ? args.canvasOnlyUi : undefined,
        promptSpecId: typeof args.promptSpecId === "string" ? args.promptSpecId : undefined,
        proposalBundleId:
          typeof args.proposalBundleId === "string" ? args.proposalBundleId : undefined,
        proposalOptionId:
          typeof args.proposalOptionId === "string" ? args.proposalOptionId : undefined,
        creationMode:
          args.creationMode === "direct_generate" || args.creationMode === "guided_debug"
            ? args.creationMode
            : undefined,
      });
      return {
        data: {
          projectId,
          workspaceId,
          engineId: "web_h5",
          root,
          revision: ws.revision,
          dimension: ws.dimension,
          renderer: ws.renderer,
          viewportProfile: ws.viewportProfile,
          workspace: ws,
          lint: validateWebH5Workspace(root),
        },
      };
    }

    const res = scaffoldGameProject({
      dataRoot,
      project,
      workspaceId,
      projectRoot: root,
      mainScene: typeof args.mainScene === "string" ? args.mainScene : undefined,
      dimension: args.dimension === "2d" || args.dimension === "3d" ? args.dimension : undefined,
      viewportSize:
        Array.isArray(args.viewportSize) && args.viewportSize.length === 2
          ? [Number(args.viewportSize[0]), Number(args.viewportSize[1])]
          : undefined,
      renderingMethod:
        args.renderingMethod === "forward_plus" ||
        args.renderingMethod === "mobile" ||
        args.renderingMethod === "gl_compatibility"
          ? args.renderingMethod
          : undefined,
      promptSpecId: typeof args.promptSpecId === "string" ? args.promptSpecId : undefined,
      proposalBundleId:
        typeof args.proposalBundleId === "string" ? args.proposalBundleId : undefined,
      proposalOptionId:
        typeof args.proposalOptionId === "string" ? args.proposalOptionId : undefined,
      creationMode:
        args.creationMode === "direct_generate" || args.creationMode === "guided_debug"
          ? args.creationMode
          : undefined,
      bypassDisabledCheck: bypassOpt(),
    });
    return { data: { ...res, engineId: "godot4" } };
  };

  const gameImportAsset: GameHandlerFn = async (args) => {
    const projectId = String(args.projectId ?? "");
    const workspaceId = String(args.workspaceId ?? "main");
    const root = resolveGodotProjectRoot("game_import_asset", projectId, workspaceId, args);
    const engineId = detectWorkspaceEngine(root, args.engineId);
    ensureEngineEnabled(engineId);
    const project = makeProjectRecord(projectId);

    const extraFilePaths: string[] = [];
    let wetPixelsExportResult: Record<string, unknown> | undefined;
    if (args.wetPixelsExport && typeof args.wetPixelsExport === "object") {
      const exportArgs = args.wetPixelsExport as Record<string, unknown>;
      const inputPath = typeof exportArgs.inputPath === "string" ? exportArgs.inputPath.trim() : "";
      if (!inputPath) {
        throw new Error("game_import_asset(wetPixelsExport) requires 'inputPath'.");
      }
      const outputDir =
        typeof exportArgs.outputDir === "string" && exportArgs.outputDir.trim()
          ? exportArgs.outputDir.trim()
          : path.join(".vc-game", "wet-pixels", platformShortId("sheet"));
      const slot = getActiveToolConfig(WET_PIXELS_TOOL_ID);
      const exportRun = await wetPixelsToolDriver.invoke(slot, {
        action: "export_sprite_sheet",
        cwd: root,
        repoRoot,
        args: {
          ...exportArgs,
          inputPath,
          outputDir,
        },
      });
      if (!exportRun.ok) {
        throw new Error(exportRun.error || "Wet Pixels sprite-sheet export failed.");
      }
      const exportData = (exportRun.data ?? {}) as {
        sheets?: string[];
        actorJsonPaths?: string[];
        proofPath?: string;
      };
      extraFilePaths.push(...(exportData.sheets ?? []), ...(exportData.actorJsonPaths ?? []));
      wetPixelsExportResult = {
        ...exportData,
        outputDir,
      };
    }

    const mergedFilePaths = [
      ...(Array.isArray(args.filePaths)
        ? args.filePaths.filter((p): p is string => typeof p === "string")
        : []),
      ...extraFilePaths,
    ];

    if (engineId === "web_h5") {
      const prepared = prepareGameAssetImports({
        projectRoot: root,
        filePath:
          typeof args.filePath === "string"
            ? args.filePath
            : typeof args.glbPath === "string"
              ? args.glbPath
              : undefined,
        filePaths: mergedFilePaths.length > 0 ? mergedFilePaths : undefined,
        handoffBundlePath:
          typeof args.handoffBundlePath === "string" ? args.handoffBundlePath : undefined,
        settings: {
          ...(typeof args.targetSubDir === "string" ? { targetSubDir: args.targetSubDir } : {}),
          generateWrapperScene: false,
          requirePassedChecks: args.requirePassedChecks !== false,
        },
      });
      const driver = new WebH5WorkspaceDriver(dataRoot);
      driver.ensureWorkspace(project, workspaceId, root);
      const currentRev = readWebH5Workspace(root)?.revision ?? 1;
      const patchRes = driver.applyPatch(
        project,
        {
          workspaceKind: "game",
          workspaceId,
          patchKind: "web_h5_project_patch",
          baseRevision: currentRev,
          summary: `Import ${prepared.registerAssets.length} asset(s) into Web/H5 workspace`,
          payload: {
            registerAssets: prepared.registerAssets.map((a) => ({
              relativePath: a.relativePath,
              kind: a.kind,
              sha256: a.sha256,
              ...(a.bundleId ? { bundleId: a.bundleId } : {}),
            })),
            writeFiles: prepared.writeFiles,
          },
        },
        { workspaceRootOverride: root },
      );
      if (!patchRes.ok) throw new Error(patchRes.conflict.message);
      const first = prepared.assets[0];
      return {
        data: {
          projectId,
          workspaceId,
          engineId: "web_h5",
          assetRelativePath: first?.relativePath,
          imported: prepared.assets,
          ...(wetPixelsExportResult ? { wetPixelsExport: wetPixelsExportResult } : {}),
          revision: patchRes.newRevision,
          lint: validateWebH5Workspace(root),
        },
      };
    }

    const res = importGameAssets({
      dataRoot,
      project,
      workspaceId,
      projectRoot: root,
      filePath:
        typeof args.filePath === "string"
          ? args.filePath
          : typeof args.glbPath === "string"
            ? args.glbPath
            : undefined,
      filePaths: mergedFilePaths.length > 0 ? mergedFilePaths : undefined,
      handoffBundlePath:
        typeof args.handoffBundlePath === "string" ? args.handoffBundlePath : undefined,
      settings: {
        ...(typeof args.sceneName === "string" ? { sceneName: args.sceneName } : {}),
        ...(typeof args.targetSubDir === "string" ? { targetSubDir: args.targetSubDir } : {}),
        generateWrapperScene: args.generateWrapperScene !== false,
        requirePassedChecks: args.requirePassedChecks !== false,
      },
      bypassDisabledCheck: bypassOpt(),
    });
    const first = res.prepared.assets[0];
    return {
      data: {
        projectId,
        workspaceId,
        engineId: "godot4",
        assetRelativePath: first?.relativePath,
        scenePath: first?.wrapperScenePath,
        imported: res.prepared.assets,
        ...(wetPixelsExportResult ? { wetPixelsExport: wetPixelsExportResult } : {}),
        revision: res.revision,
        lint: res.lint,
      },
    };
  };

  const handoffBundle: GameHandlerFn = async (args) => {
    const action = String(args.action ?? "export");
    if (action === "import") {
      return { data: importHandoffBundle(String(args.bundlePath ?? "")) };
    }
    if (action === "export") {
      const rawSourcePaths = Array.isArray(args.sourcePaths)
        ? args.sourcePaths.filter((p): p is string => typeof p === "string" && p.trim().length > 0)
        : [];
      const singleSource =
        typeof args.sourcePath === "string" && args.sourcePath.trim().length > 0
          ? [args.sourcePath.trim()]
          : [];
      const resolvedPaths = [...new Set([...singleSource, ...rawSourcePaths])].map((p) =>
        path.resolve(p),
      );
      if (resolvedPaths.length === 0) {
        throw new Error("handoff_bundle(export) requires 'sourcePath' or non-empty 'sourcePaths'.");
      }
      const exportProjectId =
        typeof args.projectId === "string" && args.projectId.trim() ? args.projectId.trim() : "";
      const output = resolveDomainOutputRoot({
        dataRoot,
        repoRoot,
        toolName: "handoff_bundle(export)",
        projectDir: typeof args.projectDir === "string" ? args.projectDir : undefined,
        outputDir: typeof args.outputDir === "string" ? args.outputDir : undefined,
        registeredProjectDir: exportProjectId ? projectRoots.get(exportProjectId) : undefined,
        subDir: "handoffs",
      });
      let checks: HandoffCheckReceipt[] | undefined;
      if (args.checks !== undefined) {
        checks = z.array(HandoffCheckReceiptSchema).max(32).parse(args.checks);
      } else if (output.projectDir) {
        checks = readGameHandoffChecks(output.projectDir);
      } else if (EntityIdSchema.safeParse(exportProjectId).success) {
        checks = readGameHandoffChecks(resolveGameWorkspace(dataRoot, exportProjectId, "main"));
      }
      const parsedMeta =
        args.metadata !== undefined ? GameHandoffMetadataSchema.parse(args.metadata) : undefined;
      const kind = (typeof args.kind === "string" ? args.kind : "other") as Parameters<
        typeof exportHandoffBundle
      >[0]["assets"][number]["kind"];
      const exported = exportHandoffBundle({
        outputDir: output.rootDir,
        checks,
        bundleId: typeof args.bundleId === "string" ? args.bundleId : undefined,
        title: typeof args.title === "string" ? args.title : "Game Asset Handoff",
        producer: {
          domain: "game",
          projectId: String(args.projectId ?? "game-default"),
        },
        assets: resolvedPaths.map((sourcePath) => ({
          sourcePath,
          kind,
          ...(parsedMeta ? { metadata: parsedMeta } : {}),
        })),
      });
      return { data: exported };
    }
    throw new Error(`Unknown handoff_bundle action '${action}'`);
  };

  return {
    game_scaffold: gameScaffold,
    game_author: gameAuthor,
    game_import_asset: gameImportAsset,
    handoff_bundle: handoffBundle,
    godot_scaffold: (args) => gameScaffold({ engineId: "godot4", ...args }),
    godot_author: gameAuthor,
    godot_import_asset: gameImportAsset,
  };
}
