import path from "node:path";
import { z } from "zod";
import { WorkerAllocationSlotSchema } from "../../../../../platform/contracts/index.js";
import { exportHandoffBundle, importHandoffBundle } from "../../../../../platform/core/handoff.js";
import { platformShortId } from "../../../../../platform/core/hash.js";
import { resolveDomainOutputRoot } from "../../../../../platform/core/projectRoots.js";
import { defaultBrainGatePort } from "../../../../../platform/roles/index.js";
import type { GodotProjectPatch } from "../../gameWorkspace.js";
import {
  authorGameWorkspace,
  importGameAssets,
  readGameDesignManifest,
  recordGameRoleProvenance,
  resolveReadyGameRoleExecutors,
  scaffoldGameProject,
} from "../../shared/gameService.js";
import {
  dispatchGameWorkerBatch,
  GameWorkerRoleSchema,
  GameWorkerTaskSpecSchema,
} from "../../shared/gameWorkers.js";
import {
  type AsyncGameRoleJobHooks,
  type GameHandlerContext,
  type GameHandlerFn,
  makeProjectRecord,
} from "./context.js";

export function createAuthoringHandlers(ctx: GameHandlerContext): Record<string, GameHandlerFn> {
  const {
    options,
    repoRoot,
    dataRoot,
    explicitCustomConfigPath,
    projectRoots,
    makeGameFailedRunVerifier,
    enqueueAsyncGameRoleJob,
    resolveGodotProjectRoot,
    effectiveProbeOptions,
    bypassOpt,
    ensureGameEnabled,
  } = ctx;

  const godotAuthor: GameHandlerFn = async (args) => {
    ensureGameEnabled();
    const projectId = String(args.projectId ?? "");
    const workspaceId = String(args.workspaceId ?? "main");
    const root = resolveGodotProjectRoot("godot_author", projectId, workspaceId, args);
    const project = makeProjectRecord(projectId);
    const action = typeof args.action === "string" ? args.action : "patch";
    if (action === "author_batch") {
      const runBatch = async (hooks?: AsyncGameRoleJobHooks) => {
        const rawTasks = Array.isArray(args.workerTasks) ? args.workerTasks : [];
        if (rawTasks.length === 0) {
          throw new Error("godot_author(action='author_batch') requires non-empty 'workerTasks'.");
        }
        const parsedTasks = rawTasks.map((entry) => GameWorkerTaskSpecSchema.parse(entry));
        const role = args.role ? GameWorkerRoleSchema.parse(args.role) : parsedTasks[0]!.role;
        const manifest = readGameDesignManifest(root);
        const manifestSummary = manifest
          ? JSON.stringify({
              genre: manifest.genre,
              dimension: manifest.dimension,
              coreLoop: manifest.coreLoop,
              artDirection: manifest.artDirection,
              playerControls: manifest.playerControls,
            })
          : undefined;
        const batch = await dispatchGameWorkerBatch({
          repoRoot,
          dataRoot,
          projectRoot: root,
          configPath: options.configPath,
          role,
          tasks: parsedTasks,
          maxConcurrencyOverride:
            typeof args.maxConcurrency === "number" ? args.maxConcurrency : undefined,
          allocationOverride: Array.isArray(args.allocationSet)
            ? z.array(WorkerAllocationSlotSchema).parse(args.allocationSet)
            : undefined,
          attachments: z.array(z.string()).optional().parse(args.attachments),
          resumeFromWorkDir:
            typeof args.resumeFromWorkDir === "string" ? args.resumeFromWorkDir : undefined,
          resolvedAnswers: z.record(z.string(), z.string()).optional().parse(args.resolvedAnswers),
          dryRun: args.dryRun === true,
          manifestSummary,
          runGodotHeadlessCheck: args.runGodotHeadlessCheck !== false,
          godotProbeOptions: effectiveProbeOptions(),
          signal: hooks?.signal,
          onSpawn: hooks?.updatePid,
          onActivity: hooks?.touchActivity,
        });
        hooks?.signal.throwIfAborted();
        if (args.dryRun !== true) {
          for (const item of batch.results) {
            const gateRes = defaultBrainGatePort.evaluateRoleDispatchGate({
              projectId,
              role: "worker",
              roleInstance: item.role,
              action: "godot_author(author_batch)",
              roleEnabled: true,
              readyExecutorIds: [],
              usedPlatformRole: true,
              executorId: item.executorId,
              model: item.model,
              runId:
                hooks?.jobId ??
                (item.isolatedWorkDir ? path.basename(item.isolatedWorkDir) : undefined),
              outcome: item.status === "succeeded" || item.ok ? "succeeded" : "failed",
            });
            recordGameRoleProvenance(root, gateRes.provenance);
          }
        }
        if (args.apply === true && args.dryRun !== true && batch.stagedFiles.length > 0) {
          const applied = authorGameWorkspace({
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
          return { ...batch, applied };
        }
        return batch;
      };
      if (args.async === true && args.dryRun !== true) {
        return enqueueAsyncGameRoleJob(
          typeof args.role === "string" ? args.role : "game_script_coder",
          projectId,
          undefined,
          runBatch,
          root,
        );
      }
      return { data: await runBatch() };
    }
    if (action !== "patch") {
      throw new Error(`Unsupported godot_author action '${action}'`);
    }
    const patchPayload: Record<string, unknown> = {};
    for (const key of [
      "mainScene",
      "autoloads",
      "inputActions",
      "dimension",
      "viewportSize",
      "renderingMethod",
      "audioBuses",
      "physicsLayers",
      "exportPresets",
      "registerAssets",
      "registerScenes",
      "registerScripts",
      "writeFiles",
      "deleteFiles",
    ]) {
      if (args[key] !== undefined) patchPayload[key] = args[key];
    }
    const res = authorGameWorkspace({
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
    const { writeFiles, registerScenes, registerScripts } = patchPayload as GodotProjectPatch;
    const authoredPaths = [
      ...(writeFiles ?? []).map((file) => file.relativePath),
      ...(registerScenes ?? []),
      ...(registerScripts ?? []),
    ];
    const roleInstance =
      authoredPaths.length > 0 &&
      authoredPaths.every((file) => /\.(tscn|tres|gdshader)$/i.test(file))
        ? "game_scene_coder"
        : "game_script_coder";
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
      action: "godot_author(patch)",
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
        roleProvenance: patchGate.provenance,
        ...(patchGate.advisory ? { roleDispatchAdvisory: patchGate.advisory } : {}),
      },
    };
  };

  return {
    godot_scaffold: async (args) => {
      ensureGameEnabled();
      const projectId = String(args.projectId ?? platformShortId("game"));
      const workspaceId = String(args.workspaceId ?? "main");
      const root = resolveGodotProjectRoot("godot_scaffold", projectId, workspaceId, args, true);
      const project = makeProjectRecord(
        projectId,
        typeof args.title === "string" ? args.title : undefined,
      );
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
      return { data: res };
    },

    godot_author: godotAuthor,

    godot_import_asset: async (args) => {
      ensureGameEnabled();
      const projectId = String(args.projectId ?? "");
      const workspaceId = String(args.workspaceId ?? "main");
      const root = resolveGodotProjectRoot("godot_import_asset", projectId, workspaceId, args);
      const project = makeProjectRecord(projectId);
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
        filePaths: Array.isArray(args.filePaths)
          ? args.filePaths.filter((p): p is string => typeof p === "string")
          : undefined,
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
          assetRelativePath: first?.relativePath,
          scenePath: first?.wrapperScenePath,
          imported: res.prepared.assets,
          revision: res.revision,
          lint: res.lint,
        },
      };
    },

    handoff_bundle: async (args) => {
      const action = String(args.action ?? "export");
      if (action === "import") {
        return { data: importHandoffBundle(String(args.bundlePath ?? "")) };
      }
      if (action === "export") {
        const sourcePath = path.resolve(String(args.sourcePath ?? ""));
        const exportProjectId =
          typeof args.projectId === "string" && args.projectId.trim() ? args.projectId.trim() : "";
        const exported = exportHandoffBundle({
          outputDir: resolveDomainOutputRoot({
            dataRoot,
            repoRoot,
            toolName: "handoff_bundle(export)",
            projectDir: typeof args.projectDir === "string" ? args.projectDir : undefined,
            outputDir: typeof args.outputDir === "string" ? args.outputDir : undefined,
            registeredProjectDir: exportProjectId ? projectRoots.get(exportProjectId) : undefined,
            subDir: "handoffs",
          }).rootDir,
          bundleId: typeof args.bundleId === "string" ? args.bundleId : undefined,
          title: typeof args.title === "string" ? args.title : "Game Asset Handoff",
          producer: {
            domain: "game",
            projectId: String(args.projectId ?? "game-default"),
          },
          assets: [
            {
              sourcePath,
              kind: (typeof args.kind === "string" ? args.kind : "other") as Parameters<
                typeof exportHandoffBundle
              >[0]["assets"][number]["kind"],
            },
          ],
        });
        return { data: exported };
      }
      throw new Error(`Unknown handoff_bundle action '${action}'`);
    },
  };
}
