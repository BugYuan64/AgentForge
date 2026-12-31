import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  ModelingHtmlHudModeSchema,
  WorkerAllocationSlotSchema,
} from "../../../../../platform/contracts/index.js";
import { platformShortId } from "../../../../../platform/core/hash.js";
import {
  atomicWritePlatformFile,
  resolveContainedPlatformPath,
} from "../../../../../platform/core/paths.js";
import {
  createFailedRunVerifier,
  defaultBrainGatePort,
} from "../../../../../platform/roles/index.js";
import { dispatchBlenderSceneWorker, dispatchBlenderSceneWorkers } from "../../blenderWorker.js";
import {
  dispatchHtmlShowcaseWorkerBatch,
  HtmlShowcaseWorkerTaskInputSchema,
} from "../../htmlShowcaseWorker.js";
import { allocateRevisionedOutputPath, runModelingBatch } from "../../modeling-code/batch.js";
import { findModelingPreset, resolveModelingPresetFile } from "../../modelingPresets.js";
import { buildHtmlShowcase } from "../../shared/htmlShowcase.js";
import { computeModelingCacheKey, ModelingJobLedger } from "../../shared/jobLedger.js";
import {
  convertModelViaDriver,
  loadModelingRoleProvenance,
  recordModelingRoleProvenance,
  renderSceneViaDriver,
  renderSequenceViaDriver,
  renderTurntableViaDriver,
  resolveReadyModelingRoleExecutors,
} from "../../shared/modelingService.js";
import {
  batchError,
  booleanOption,
  deriveOutcome,
  glbImageFormatOption,
  type ModelingHandlerContext,
  type ModelingToolHandler,
  makeTempTaskContext,
  numberOption,
  readOptionBag,
  stringOption,
} from "./context.js";

export function createRenderAndAuthorHandlers(
  ctx: ModelingHandlerContext,
): Record<string, ModelingToolHandler> {
  const {
    repoRoot,
    dataRoot,
    workerConfigPath,
    asyncJobManager,
    adapter,
    runRoleAction,
    resolveEffectiveProjectId,
    resolveOptionalProjectDir,
    resolveModelingOutputDir,
  } = ctx;

  return {
    render_studio_still: async (args) => {
      const action = String(args.action ?? "still");
      if (action === "author_scene") {
        return runRoleAction(args, "blender_scene_coder", async (signal) => {
          const outDir = resolveModelingOutputDir(
            "render_studio_still(author_scene)",
            args,
            "outputs",
          );
          const rawSceneId = typeof args.sceneId === "string" ? args.sceneId : "scene_01";
          const sceneId =
            rawSceneId.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^\.+/, "") || "scene_01";
          const explicitCompiledSpec =
            typeof args.compiledSpecPath === "string"
              ? args.compiledSpecPath
              : resolveOptionalProjectDir(args);
          const result = await dispatchBlenderSceneWorker({
            repoRoot,
            dataRoot,
            configPath: workerConfigPath,
            sceneId,
            brief: String(args.brief ?? args.taskBrief ?? ""),
            outputScriptPath: resolveContainedPlatformPath(outDir, `${sceneId}.py`),
            common3dPath: typeof args.common3dPath === "string" ? args.common3dPath : undefined,
            storyboardSnapshotPath:
              typeof args.storyboardSnapshotPath === "string"
                ? args.storyboardSnapshotPath
                : undefined,
            compiledSpecPath: explicitCompiledSpec,
            skills: Array.isArray(args.skills)
              ? args.skills.filter((s): s is string => typeof s === "string")
              : undefined,
            styleSkills: Array.isArray(args.styleSkills)
              ? args.styleSkills.filter((s): s is string => typeof s === "string")
              : undefined,
            autoMatchStyles:
              typeof args.autoMatchStyles === "boolean" ? args.autoMatchStyles : undefined,
            attachments: Array.isArray(args.attachments)
              ? args.attachments.filter((s): s is string => typeof s === "string")
              : undefined,
            executorId: typeof args.executorId === "string" ? args.executorId : undefined,
            model: typeof args.model === "string" ? args.model : undefined,
            effort: typeof args.effort === "string" ? (args.effort as any) : undefined,
            smokeRender: args.smokeRender !== false,
            smokeFrames: Array.isArray(args.frames)
              ? args.frames.filter((n): n is number => typeof n === "number")
              : undefined,
            dryRun: args.dryRun === true,
            signal,
          });
          signal?.throwIfAborted();
          const optProjectDir = resolveOptionalProjectDir(args);
          if (optProjectDir && args.dryRun !== true) {
            const ledger = new ModelingJobLedger(optProjectDir);
            const job = ledger.createJob({
              track: "3d_scene_env",
              providerId: `worker:${result.selectedExecutorId ?? "blender_scene_coder"}`,
              stage: "draft",
              status: "running",
              sceneId,
              cacheKey: computeModelingCacheKey({
                action: "author_scene",
                sceneId,
                brief: String(args.brief ?? args.taskBrief ?? ""),
              }),
              metadata: {
                action: "author_scene",
                projectId: typeof args.projectId === "string" ? args.projectId : undefined,
                workerId: result.workerId,
                executorId: result.selectedExecutorId,
              },
            });
            ledger.updateJob(job.jobId, {
              status: result.ok ? "completed" : "failed",
              outputPaths: result.deliveredFiles ?? (result.scriptPath ? [result.scriptPath] : []),
              ...(result.error ? { error: result.error } : {}),
            });
            recordModelingRoleProvenance(
              optProjectDir,
              defaultBrainGatePort.evaluateRoleDispatchGate({
                role: "worker",
                roleInstance: "blender_scene_coder",
                action: "render_studio_still(author_scene)",
                roleEnabled: true,
                readyExecutorIds: result.selectedExecutorId ? [result.selectedExecutorId] : [],
                usedPlatformRole: true,
                outcome: deriveOutcome(result.ok, result.error),
                executorId: result.selectedExecutorId,
                runId: path.basename(result.isolatedWorkDir),
              }).provenance,
            );
          }
          return {
            ok: result.ok,
            error: result.error,
            outputFilePath: result.scriptPath,
            logPath: result.streamLogPaths?.at(-1),
            data: result,
            inlineImages:
              args.returnImage !== false && result.smoke?.renderedFrames?.[0]
                ? [{ path: result.smoke.renderedFrames[0], mimeType: "image/png" }]
                : undefined,
          };
        });
      }
      if (action === "author_batch") {
        return runRoleAction(args, "blender_scene_coder", async (signal, _jobId, hooks) => {
          const outDir = resolveModelingOutputDir(
            "render_studio_still(author_batch)",
            args,
            "outputs",
          );
          const rawTasks = Array.isArray(args.tasks)
            ? (args.tasks as Record<string, unknown>[])
            : [];
          const explicitCompiledSpec =
            typeof args.compiledSpecPath === "string"
              ? args.compiledSpecPath
              : resolveOptionalProjectDir(args);
          const moduleIds = new Set<string>();
          const tasks = rawTasks.map((t, idx) => {
            const moduleId = stringOption(t.moduleId)?.trim() || undefined;
            if (moduleId) {
              if (moduleIds.has(moduleId)) {
                throw new Error(`Duplicate moduleId '${moduleId}' in author_batch tasks`);
              }
              moduleIds.add(moduleId);
            }
            const rawSceneId = typeof t.sceneId === "string" ? t.sceneId : `scene_${idx + 1}`;
            const sceneId =
              rawSceneId.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^\.+/, "") ||
              `scene_${idx + 1}`;
            return {
              sceneId,
              moduleId,
              attachments: Array.isArray(t.attachments)
                ? t.attachments.filter((s): s is string => typeof s === "string")
                : undefined,
              brief: String(t.brief ?? t.taskBrief ?? ""),
              outputScriptPath: allocateRevisionedOutputPath(outDir, sceneId, ".py"),
              common3dPath:
                typeof t.common3dPath === "string"
                  ? t.common3dPath
                  : typeof args.common3dPath === "string"
                    ? args.common3dPath
                    : undefined,
              storyboardSnapshotPath:
                typeof t.storyboardSnapshotPath === "string"
                  ? t.storyboardSnapshotPath
                  : typeof args.storyboardSnapshotPath === "string"
                    ? args.storyboardSnapshotPath
                    : undefined,
              compiledSpecPath:
                typeof t.compiledSpecPath === "string" ? t.compiledSpecPath : explicitCompiledSpec,
              skills: Array.isArray(t.skills)
                ? t.skills.filter((s): s is string => typeof s === "string")
                : undefined,
              styleSkills: Array.isArray(t.styleSkills)
                ? t.styleSkills.filter((s): s is string => typeof s === "string")
                : Array.isArray(args.styleSkills)
                  ? args.styleSkills.filter((s): s is string => typeof s === "string")
                  : undefined,
              autoMatchStyles:
                typeof t.autoMatchStyles === "boolean"
                  ? t.autoMatchStyles
                  : typeof args.autoMatchStyles === "boolean"
                    ? args.autoMatchStyles
                    : undefined,
              smokeFrames: Array.isArray(t.frames)
                ? t.frames.filter((n): n is number => typeof n === "number")
                : undefined,
            };
          });
          const allocationSet = Array.isArray(args.allocationSet)
            ? z.array(WorkerAllocationSlotSchema).parse(args.allocationSet)
            : undefined;
          const batch = await dispatchBlenderSceneWorkers({
            repoRoot,
            dataRoot,
            configPath: workerConfigPath,
            tasks,
            attachments: Array.isArray(args.attachments)
              ? args.attachments.filter((s): s is string => typeof s === "string")
              : undefined,
            allocationSet,
            compiledSpecPath: explicitCompiledSpec,
            executorId: typeof args.executorId === "string" ? args.executorId : undefined,
            model: typeof args.model === "string" ? args.model : undefined,
            effort: typeof args.effort === "string" ? (args.effort as any) : undefined,
            maxConcurrency:
              typeof args.maxConcurrency === "number" ? args.maxConcurrency : undefined,
            smokeRender: args.smokeRender !== false,
            dryRun: args.dryRun === true,
            signal,
            onSpawn: hooks?.updatePid,
            onActivity: hooks?.touchActivity,
          });
          signal?.throwIfAborted();
          const optBatchProjectDir = resolveOptionalProjectDir(args);
          if (optBatchProjectDir && args.dryRun !== true) {
            const ledger = new ModelingJobLedger(optBatchProjectDir);
            for (const item of batch.results) {
              const job = ledger.createJob({
                track: "3d_scene_env",
                providerId: `worker:${item.selectedExecutorId ?? "blender_scene_coder"}`,
                stage: "draft",
                status: "running",
                sceneId: item.sceneId,
                cacheKey: computeModelingCacheKey({
                  action: "author_batch",
                  runId: batch.runId,
                  sceneId: item.sceneId,
                }),
                metadata: {
                  action: "author_batch",
                  runId: batch.runId,
                  workerId: item.workerId,
                  executorId: item.selectedExecutorId,
                },
              });
              ledger.updateJob(job.jobId, {
                status: item.ok ? "completed" : "failed",
                outputPaths: item.deliveredFiles ?? (item.scriptPath ? [item.scriptPath] : []),
                ...(item.error ? { error: item.error } : {}),
              });
              recordModelingRoleProvenance(
                optBatchProjectDir,
                defaultBrainGatePort.evaluateRoleDispatchGate({
                  role: "worker",
                  roleInstance: "blender_scene_coder",
                  action: "render_studio_still(author_batch)",
                  roleEnabled: true,
                  readyExecutorIds: item.selectedExecutorId ? [item.selectedExecutorId] : [],
                  usedPlatformRole: true,
                  outcome: deriveOutcome(item.ok, item.error),
                  executorId: item.selectedExecutorId,
                  runId: path.basename(item.isolatedWorkDir),
                }).provenance,
              );
            }
          }
          const firstSmokeFrame = batch.results.find((r) => r.smoke?.renderedFrames?.[0])?.smoke
            ?.renderedFrames?.[0];
          return {
            ok: batch.failed === 0,
            error: batchError(batch.results),
            data: batch,
            inlineImages:
              args.returnImage !== false && firstSmokeFrame
                ? [{ path: firstSmokeFrame, mimeType: "image/png" }]
                : undefined,
          };
        });
      }
      if (action === "author_html_showcase") {
        return runRoleAction(args, "modeling_html_showcase_coder", async (signal) => {
          const outDir = resolveModelingOutputDir(
            "render_studio_still(author_html_showcase)",
            args,
            "outputs",
          );
          const scOpts = readOptionBag(args, "showcaseOptions");
          const resolvedGlb = scOpts.glbPath ?? args.glbPath ?? args.inputGlbPath;
          const rawTasks = Array.isArray(args.tasks)
            ? args.tasks
            : [
                {
                  id: typeof args.sceneId === "string" ? args.sceneId : "showcase_01",
                  objective: String(args.brief ?? args.taskBrief ?? ""),
                  glbPath: stringOption(resolvedGlb),
                  parityManifestPath: stringOption(
                    scOpts.parityManifestPath ?? args.parityManifestPath,
                  ),
                  hdriPath: stringOption(scOpts.hdriPath ?? args.hdriPath),
                  ...(typeof args.compiledSpecPath === "string"
                    ? { compiledSpecPath: args.compiledSpecPath }
                    : resolveOptionalProjectDir(args)
                      ? { compiledSpecPath: resolveOptionalProjectDir(args) }
                      : {}),
                  ...(Array.isArray(args.attachments)
                    ? {
                        attachments: args.attachments.filter(
                          (s): s is string => typeof s === "string",
                        ),
                      }
                    : {}),
                },
              ];
          const tasks = z.array(HtmlShowcaseWorkerTaskInputSchema).min(1).parse(rawTasks);
          const allocationOverride = Array.isArray(args.allocationSet)
            ? z.array(WorkerAllocationSlotSchema).parse(args.allocationSet)
            : undefined;
          const batch = await dispatchHtmlShowcaseWorkerBatch({
            repoRoot,
            dataRoot,
            tasks,
            outputDir: path.join(outDir, "showcase"),
            configPath: workerConfigPath,
            allocationOverride,
            maxConcurrency:
              typeof args.maxConcurrency === "number" ? args.maxConcurrency : undefined,
            styleSkills: Array.isArray(args.styleSkills)
              ? args.styleSkills.filter((s): s is string => typeof s === "string")
              : undefined,
            dryRun: args.dryRun === true,
            signal,
            stageOnDryRun: (scOpts.stageOnDryRun ?? args.stageOnDryRun) === true,
          });
          signal?.throwIfAborted();
          const optShowcaseProjectDir = resolveOptionalProjectDir(args);
          if (optShowcaseProjectDir && args.dryRun !== true) {
            const ledger = new ModelingJobLedger(optShowcaseProjectDir);
            for (const item of batch.results) {
              const job = ledger.createJob({
                track: "3d_scene_env",
                providerId: `worker:${item.executorId}`,
                stage: "draft",
                status: "running",
                sceneId: item.taskId,
                cacheKey: computeModelingCacheKey({
                  action: "author_html_showcase",
                  taskId: item.taskId,
                  outputDir: path.join(outDir, "showcase"),
                }),
                metadata: {
                  action: "author_html_showcase",
                  executorId: item.executorId,
                  entryScriptPath: item.entryScriptPath,
                },
              });
              ledger.updateJob(job.jobId, {
                status: item.ok ? "completed" : "failed",
                outputPaths:
                  item.deliveredFiles ?? (item.entryScriptPath ? [item.entryScriptPath] : []),
                ...(item.error ? { error: item.error } : {}),
              });
              recordModelingRoleProvenance(
                optShowcaseProjectDir,
                defaultBrainGatePort.evaluateRoleDispatchGate({
                  role: "worker",
                  roleInstance: "modeling_html_showcase_coder",
                  action: "render_studio_still(author_html_showcase)",
                  roleEnabled: true,
                  readyExecutorIds: item.executorId ? [item.executorId] : [],
                  usedPlatformRole: true,
                  outcome: deriveOutcome(item.ok, item.error),
                  executorId: item.executorId,
                  model: item.model,
                  runId: path.basename(item.workerDir),
                }).provenance,
              );
            }
          }
          return { ok: batch.ok, data: batch, error: batchError(batch.results) };
        });
      }
      if (action === "build_html_showcase") {
        const outDir = resolveModelingOutputDir(
          "render_studio_still(build_html_showcase)",
          args,
          "outputs",
        );
        const scOpts = readOptionBag(args, "showcaseOptions");
        const projectDir = resolveOptionalProjectDir(args);
        const rawOutputHtmlPath = stringOption(
          scOpts.outputHtmlPath ?? args.outputHtmlPath,
        )?.trim();
        const autoTranscodeInlinePreview =
          (scOpts.autoTranscodeInlinePreview ?? args.autoTranscodeInlinePreview) === true;
        const failedRunId = stringOption(scOpts.failedRunId ?? args.failedRunId)?.trim();
        const bypassReason = stringOption(scOpts.bypassRoleReason ?? args.bypassRoleReason)?.trim();
        const outFilename =
          typeof args.outputFilename === "string" && args.outputFilename.trim()
            ? args.outputFilename.trim()
            : "showcase.html";
        const outputRoot =
          rawOutputHtmlPath && args.outputDir === undefined && projectDir ? projectDir : outDir;
        // The containment helper accepts relative paths and rejects traversal and symlinks.
        const outputHtmlPath = resolveContainedPlatformPath(
          outputRoot,
          rawOutputHtmlPath && path.isAbsolute(rawOutputHtmlPath)
            ? path.relative(outputRoot, rawOutputHtmlPath)
            : rawOutputHtmlPath || outFilename,
        );
        const resolvedEntry = scOpts.entryScriptPath ?? args.entryScriptPath ?? args.scriptPath;
        const resolvedGlb = scOpts.glbPath ?? args.glbPath ?? args.inputGlbPath;
        const resolvedTitle = scOpts.title ?? args.title;
        const resolvedTemplate = scOpts.htmlTemplatePath ?? args.htmlTemplatePath;
        const built = await buildHtmlShowcase({
          repoRoot,
          projectDir,
          projectId: typeof args.projectId === "string" ? args.projectId : undefined,
          entryScriptPath: path.resolve(String(resolvedEntry ?? "")),
          outputHtmlPath,
          glbPath: typeof resolvedGlb === "string" ? resolvedGlb : undefined,
          hdriPath: stringOption(scOpts.hdriPath ?? args.hdriPath),
          lightmapPath: stringOption(scOpts.lightmapPath ?? args.lightmapPath),
          hudMode: ModelingHtmlHudModeSchema.optional().parse(scOpts.hudMode ?? args.hudMode),
          parityManifestPath: stringOption(scOpts.parityManifestPath ?? args.parityManifestPath),
          cyclesVideoPath: stringOption(scOpts.cyclesVideoPath ?? args.cyclesVideoPath),
          cyclesStills: z
            .array(z.object({ label: z.string(), path: z.string() }))
            .optional()
            .parse(scOpts.cyclesStills ?? args.cyclesStills),
          maxInlineVideoBytes: numberOption(scOpts.maxInlineVideoBytes ?? args.maxInlineVideoBytes),
          autoTranscodeInlinePreview,
          title: typeof resolvedTitle === "string" ? resolvedTitle : undefined,
          htmlTemplatePath: typeof resolvedTemplate === "string" ? resolvedTemplate : undefined,
          minify: (scOpts.minify ?? args.minify) === true,
        });
        if (projectDir && (failedRunId || bypassReason)) {
          const roleInstance = "modeling_html_showcase_coder";
          const workerState = resolveReadyModelingRoleExecutors(
            repoRoot,
            roleInstance,
            workerConfigPath,
          );
          recordModelingRoleProvenance(
            projectDir,
            defaultBrainGatePort.evaluateRoleDispatchGate({
              projectId: resolveEffectiveProjectId(args, projectDir),
              role: "worker",
              roleInstance,
              action: "render_studio_still(build_html_showcase)",
              roleEnabled: workerState.enabled,
              readyExecutorIds: workerState.readyExecutorIds,
              usedPlatformRole: false,
              failedRunId,
              bypassReason,
              verifyFailedRunId: createFailedRunVerifier({
                domain: "modeling",
                projectId: resolveEffectiveProjectId(args, projectDir),
                jobManager: asyncJobManager,
                loadProvenance: () => loadModelingRoleProvenance(projectDir),
              }),
            }).provenance,
          );
        }
        return { data: built };
      }
      if (action === "render_scene") {
        return runRoleAction(
          args,
          "render_scene",
          async (signal) => {
            const outDir = resolveModelingOutputDir(
              "render_studio_still(render_scene)",
              args,
              "renders",
            );
            const rOpts = readOptionBag(args, "renderOptions");
            const rawCameras = rOpts.cameras ?? args.cameras;
            const rawClayPass = rOpts.clayPass ?? args.clayPass;
            const rawExportGlb = rOpts.exportGlbPath ?? args.exportGlbPath;
            const rawSaveBlend = rOpts.saveBlendPath ?? args.saveBlendPath;
            const hdriId = typeof args.hdriId === "string" ? args.hdriId : undefined;
            const hdriPath = hdriId
              ? resolveModelingPresetFile(
                  repoRoot,
                  "hdri",
                  findModelingPreset(repoRoot, "hdri", hdriId),
                )
              : undefined;
            const rendered = await renderSceneViaDriver({
              repoRoot,
              projectDir: resolveOptionalProjectDir(args),
              projectId: typeof args.projectId === "string" ? args.projectId : undefined,
              scriptPath: path.resolve(String(args.scriptPath ?? "")),
              outDir,
              frames: Array.isArray(args.frames)
                ? args.frames.filter((n): n is number => typeof n === "number")
                : undefined,
              width: typeof args.width === "number" ? args.width : 1920,
              height: typeof args.height === "number" ? args.height : 1080,
              samples: typeof args.samples === "number" ? args.samples : undefined,
              engine: args.engine === "CYCLES" || args.engine === "EEVEE" ? args.engine : undefined,
              device:
                args.device === "auto" || args.device === "gpu" || args.device === "cpu"
                  ? args.device
                  : "auto",
              hdriPath,
              transparent: args.transparent === true,
              bloom: args.bloom === true,
              cameras:
                rawCameras === "all"
                  ? "all"
                  : Array.isArray(rawCameras)
                    ? rawCameras.filter((c): c is string => typeof c === "string")
                    : undefined,
              clayPass: rawClayPass === true,
              exportGlbPath:
                typeof rawExportGlb === "string" && rawExportGlb.trim()
                  ? path.resolve(rawExportGlb)
                  : undefined,
              exportParityPath: stringOption(rOpts.exportParityPath ?? args.exportParityPath),
              glbImageFormat: glbImageFormatOption(rOpts.glbImageFormat ?? args.glbImageFormat),
              glbImageQuality: numberOption(rOpts.glbImageQuality ?? args.glbImageQuality),
              resume: booleanOption(rOpts.resume ?? args.resume),
              signal,
              saveBlendPath:
                typeof rawSaveBlend === "string" && rawSaveBlend.trim()
                  ? path.resolve(rawSaveBlend)
                  : undefined,
            });
            return {
              ok: rendered.ok,
              error: rendered.error,
              outputFilePath: rendered.renderedFrames[0],
              data: rendered,
              inlineImages:
                args.returnImage !== false && rendered.renderedFrames[0]
                  ? [{ path: rendered.renderedFrames[0], mimeType: "image/png" }]
                  : undefined,
            };
          },
          "blender-3d",
        );
      }
      if (action === "render_sequence") {
        return runRoleAction(
          args,
          "render_sequence",
          async (signal) => {
            const rOpts = readOptionBag(args, "renderOptions");
            const outDir = resolveModelingOutputDir(
              "render_studio_still(render_sequence)",
              args,
              "renders",
            );
            const engine = rOpts.engine ?? args.engine;
            const device = rOpts.device ?? args.device;
            const hdriId = stringOption(rOpts.hdriId ?? args.hdriId);
            const rendered = await renderSequenceViaDriver({
              repoRoot,
              projectDir: resolveOptionalProjectDir(args),
              projectId: stringOption(args.projectId),
              scriptPath: stringOption(rOpts.scriptPath ?? args.scriptPath),
              blendPath: stringOption(rOpts.blendPath ?? args.blendPath),
              computeTarget: stringOption(rOpts.computeTarget ?? args.computeTarget),
              outDir,
              frameStart: numberOption(rOpts.frameStart ?? args.frameStart),
              frameEnd: numberOption(rOpts.frameEnd ?? args.frameEnd),
              step: numberOption(rOpts.step ?? args.step),
              width: numberOption(rOpts.width ?? args.width),
              height: numberOption(rOpts.height ?? args.height),
              samples: numberOption(rOpts.samples ?? args.samples),
              engine: engine === "CYCLES" || engine === "EEVEE" ? engine : undefined,
              device:
                device === "auto" || device === "gpu" || device === "cpu" ? device : undefined,
              adaptiveThreshold: numberOption(rOpts.adaptiveThreshold ?? args.adaptiveThreshold),
              maxBounces: numberOption(rOpts.maxBounces ?? args.maxBounces),
              persistentData: booleanOption(rOpts.persistentData ?? args.persistentData),
              resume: booleanOption(rOpts.resume ?? args.resume),
              hdriPath: hdriId
                ? resolveModelingPresetFile(
                    repoRoot,
                    "hdri",
                    findModelingPreset(repoRoot, "hdri", hdriId),
                  )
                : undefined,
              transparent: booleanOption(rOpts.transparent ?? args.transparent),
              bloom: booleanOption(rOpts.bloom ?? args.bloom),
              encodeMp4Path: stringOption(rOpts.encodeMp4Path ?? args.encodeMp4Path),
              fps: numberOption(rOpts.fps ?? args.fps),
              crf: numberOption(rOpts.crf ?? args.crf),
              timeoutMs: numberOption(rOpts.timeoutMs ?? args.timeoutMs),
              signal,
            });
            const previewFrame = rendered.renderedFrames[0] ?? rendered.skippedFrames[0];
            return {
              ok: rendered.ok,
              error: rendered.error,
              outputFilePath: rendered.encodedMp4Path ?? previewFrame,
              data: rendered,
              inlineImages:
                args.returnImage !== false && previewFrame
                  ? [{ path: previewFrame, mimeType: "image/png" }]
                  : undefined,
            };
          },
          "blender-3d",
        );
      }
      if (action === "turntable") {
        const outDir = resolveModelingOutputDir("render_studio_still(turntable)", args, "renders");
        const hdriId = typeof args.hdriId === "string" ? args.hdriId : undefined;
        const hdriPath = hdriId
          ? resolveModelingPresetFile(
              repoRoot,
              "hdri",
              findModelingPreset(repoRoot, "hdri", hdriId),
            )
          : undefined;
        const inputPath =
          typeof args.inputGlbPath === "string"
            ? path.resolve(args.inputGlbPath)
            : typeof args.presetModelId === "string"
              ? resolveModelingPresetFile(
                  repoRoot,
                  "models",
                  findModelingPreset(repoRoot, "models", args.presetModelId),
                )
              : "";
        if (!inputPath) {
          throw new Error("turntable requires inputGlbPath or presetModelId");
        }
        const ttDir = path.join(outDir, platformShortId("turntable"));
        const res = await renderTurntableViaDriver({
          repoRoot,
          projectDir: resolveOptionalProjectDir(args),
          projectId: typeof args.projectId === "string" ? args.projectId : undefined,
          inputPath,
          outDir: ttDir,
          frames: typeof args.turntableFrames === "number" ? args.turntableFrames : 12,
          width: typeof args.width === "number" ? args.width : 1280,
          height: typeof args.height === "number" ? args.height : 720,
          samples: typeof args.samples === "number" ? args.samples : 16,
          engine: args.engine === "CYCLES" || args.engine === "EEVEE" ? args.engine : "EEVEE",
          device:
            args.device === "auto" || args.device === "gpu" || args.device === "cpu"
              ? args.device
              : "auto",
          hdriPath,
          elevation: typeof args.elevation === "number" ? args.elevation : 20,
          transparent: args.transparent === true,
          bloom: args.bloom === true,
        });
        return {
          data: res,
          inlineImages:
            args.returnImage !== false && res.renderedFrames[0]
              ? [{ path: res.renderedFrames[0], mimeType: "image/png" }]
              : undefined,
        };
      }
      if (action === "convert") {
        const rOpts = readOptionBag(args, "renderOptions");
        const outDir = resolveModelingOutputDir("render_studio_still(convert)", args, "outputs");
        const inputPath = path.resolve(String(args.inputGlbPath ?? ""));
        const outFilename =
          typeof args.outputFilename === "string" && args.outputFilename.trim()
            ? args.outputFilename.trim()
            : `${path.basename(inputPath, path.extname(inputPath))}-converted.glb`;
        const outputPath = resolveContainedPlatformPath(outDir, outFilename);
        const converted = await convertModelViaDriver({
          repoRoot,
          inputPath,
          outputPath,
          projectDir: resolveOptionalProjectDir(args),
          center: args.center === true,
          draco: args.draco === true,
          glbImageFormat: glbImageFormatOption(rOpts.glbImageFormat ?? args.glbImageFormat),
          glbImageQuality: numberOption(rOpts.glbImageQuality ?? args.glbImageQuality),
        });
        return { data: converted };
      }
      if (action === "render_batch") {
        const outDir = resolveModelingOutputDir(
          "render_studio_still(render_batch)",
          args,
          "renders",
        );
        const rawTasks = Array.isArray(args.tasks) ? (args.tasks as Record<string, unknown>[]) : [];
        const sharedConfig = {
          projectDir: args.projectDir,
          projectId: args.projectId,
          frames: args.frames,
          engine: args.engine,
          width: args.width,
          height: args.height,
          samples: args.samples,
          device: args.device,
          hdriPath: args.hdriPath,
          transparent: args.transparent,
          bloom: args.bloom,
          cameras: args.cameras,
          clayPass: args.clayPass,
          exportGlbPath: args.exportGlbPath,
          resume: args.resume,
          saveBlendPath: args.saveBlendPath,
        };
        const summary = await runModelingBatch({
          outputDir:
            typeof args.batchDir === "string" && args.batchDir.trim()
              ? path.resolve(args.batchDir)
              : outDir,
          rows: rawTasks.map((t, idx) => ({
            itemId:
              typeof t.sceneId === "string"
                ? t.sceneId
                : typeof t.itemId === "string"
                  ? t.itemId
                  : `item_${idx + 1}`,
            payload: t,
          })),
          sharedConfig,
          concurrency: typeof args.maxConcurrency === "number" ? args.maxConcurrency : 1,
          resumeFromBatchDir:
            typeof args.resumeFromBatchDir === "string" ? args.resumeFromBatchDir : undefined,
          retryFailedOnly: args.retryFailedOnly === true,
          executeRow: async (row) => {
            const p = row.payload;
            if (typeof p.scriptPath === "string") {
              const rowDir = resolveContainedPlatformPath(
                outDir,
                row.itemId.replace(/[^A-Za-z0-9._-]+/g, "_"),
              );
              const frames = p.frames ?? sharedConfig.frames;
              const device = p.device ?? sharedConfig.device;
              const cameras = p.cameras ?? sharedConfig.cameras;
              const projectId = stringOption(p.projectId) ?? stringOption(sharedConfig.projectId);
              const projectDir = resolveOptionalProjectDir({
                projectId,
                projectDir: stringOption(p.projectDir) ?? sharedConfig.projectDir,
              });
              const r = await renderSceneViaDriver({
                repoRoot,
                projectDir,
                projectId,
                scriptPath: path.resolve(p.scriptPath),
                outDir: rowDir,
                frames: Array.isArray(frames)
                  ? frames.filter((frame): frame is number => Number.isInteger(frame) && frame > 0)
                  : undefined,
                width: typeof p.width === "number" ? p.width : (args.width as number | undefined),
                height:
                  typeof p.height === "number" ? p.height : (args.height as number | undefined),
                samples:
                  typeof p.samples === "number" ? p.samples : (args.samples as number | undefined),
                engine:
                  p.engine === "CYCLES" || p.engine === "EEVEE"
                    ? p.engine
                    : args.engine === "CYCLES" || args.engine === "EEVEE"
                      ? args.engine
                      : undefined,
                device:
                  device === "auto" || device === "gpu" || device === "cpu" ? device : undefined,
                hdriPath: stringOption(p.hdriPath ?? sharedConfig.hdriPath),
                transparent: booleanOption(p.transparent ?? sharedConfig.transparent),
                bloom: booleanOption(p.bloom ?? sharedConfig.bloom),
                cameras:
                  cameras === "all"
                    ? "all"
                    : Array.isArray(cameras)
                      ? cameras.filter((camera): camera is string => typeof camera === "string")
                      : undefined,
                clayPass: booleanOption(p.clayPass ?? sharedConfig.clayPass),
                exportGlbPath: stringOption(p.exportGlbPath ?? sharedConfig.exportGlbPath),
                resume: booleanOption(p.resume ?? sharedConfig.resume),
                saveBlendPath: stringOption(p.saveBlendPath ?? sharedConfig.saveBlendPath),
              });
              const outputPath = r.renderedFrames[0] ?? r.skippedFiles?.[0];
              return {
                status: r.ok && outputPath ? "succeeded" : "render_failed",
                outputPath,
                errors: r.ok ? [] : [r.error ?? "Scene render failed"],
              };
            }
            if (typeof p.inputGlbPath === "string") {
              const rowFilename = `${row.itemId.replace(/[^A-Za-z0-9._-]+/g, "_")}.png`;
              const temp = makeTempTaskContext(
                repoRoot,
                adapter,
                "modeling.render_still",
                { ...args, ...p, outputFilename: rowFilename },
                "image",
                { model: path.resolve(p.inputGlbPath) },
              );
              try {
                const res = await adapter.executeTask(temp.context);
                const stagedPath = path.join(
                  temp.stagingDir,
                  res.submission.outputs[0]!.stagedRelativePath,
                );
                const finalPath = resolveContainedPlatformPath(outDir, rowFilename);
                atomicWritePlatformFile(outDir, finalPath, fs.readFileSync(stagedPath));
                return { status: "succeeded", outputPath: finalPath };
              } finally {
                fs.rmSync(temp.workDir, { recursive: true, force: true });
              }
            }
            return {
              status: "validation_failed",
              errors: ["render_batch row requires scriptPath or inputGlbPath"],
            };
          },
        });
        return { data: summary };
      }
      const outputDir = resolveModelingOutputDir("render_studio_still", args, "renders");
      const filename =
        typeof args.outputFilename === "string"
          ? args.outputFilename
          : `${platformShortId("still")}.png`;
      const finalPath = resolveContainedPlatformPath(outputDir, filename);
      const inputFiles: Record<string, string> = {};
      if (typeof args.inputGlbPath === "string") {
        inputFiles.model = args.inputGlbPath;
      }
      const temp = makeTempTaskContext(
        repoRoot,
        adapter,
        "modeling.render_still",
        { ...args, outputFilename: filename },
        "image",
        inputFiles,
      );
      try {
        const res = await adapter.executeTask(temp.context);
        const stagedPath = path.join(
          temp.stagingDir,
          res.submission.outputs[0]!.stagedRelativePath,
        );
        atomicWritePlatformFile(outputDir, finalPath, fs.readFileSync(stagedPath));
        return {
          data: { outputPath: finalPath, filename, logs: res.logs },
          inlineImages:
            args.returnImage !== false ? [{ path: finalPath, mimeType: "image/png" }] : undefined,
        };
      } finally {
        fs.rmSync(temp.workDir, { recursive: true, force: true });
      }
    },
  };
}
