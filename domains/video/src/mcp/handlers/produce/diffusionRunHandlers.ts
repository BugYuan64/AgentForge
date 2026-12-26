import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { z } from "zod";
import { readDiffusionDefaults } from "../../../../../../platform/config/diffusionDefaultsStore.js";
import {
  isToolDisabled,
  ResourceDisabledError,
  ResourceFallbackExhaustedError,
} from "../../../../../../platform/config/runtimeContext.js";
import {
  CreationProjectSchema,
  type DiffusionReusableParams,
  PlanTaskRecordSchema,
  type ProjectBibleSchema,
  type PromptSpecInput,
  PromptSpecInputSchema,
  type VideoGenMode,
  type VideoResolution,
} from "../../../../../../platform/contracts/index.js";
import { platformShortId, sha256FileStream } from "../../../../../../platform/core/hash.js";
import { resolveDomainOutputRoot } from "../../../../../../platform/core/projectRoots.js";
import {
  concatSeamlessVideoClipsAsset,
  extractVideoFrameAsset,
} from "../../../shared/mediaEdit.js";
import { probeMedia } from "../../../shared/mediaProbe.js";
import { resolveContainedPath } from "../../../shared/paths.js";
import { styleBibleToProjectBible } from "../../../shared/promptBridge.js";
import { withProjectDirLock } from "../../../shared/workspace.js";
import {
  resolveEffectiveDiffusionParams,
  resolvePreferredProviderId,
} from "../../../video-diffusion/diffusionDefaults.js";
import {
  assertDiffusionBudget,
  assertNoSilentT2vDowngrade,
  buildDiffusionCacheKeyForRun,
  computeDraftFinalConsistencySummary,
  type DiffusionBudgetConfig,
  ensureDiffusionJobRecordFromStart,
  isDraftClipRole,
  isReferenceSheetRole,
  listDisabledVideoApprovalCandidates,
  normalizeReferenceUrls,
  resolveDiffusionPromptPackage,
  resolveTargetVideoProvider,
  stageDiffusionReferences,
  tryWritebackDiffusionDefaults,
} from "../../../video-diffusion/diffusionService.js";
import { DiffusionJobLedger } from "../../../video-diffusion/jobLedger.js";
import {
  defaultVideoGenProviderRegistry,
  VideoGenExecutionError,
} from "../../../video-diffusion/videoGenRegistry.js";
import type { MediaToolOutcome } from "../context.js";
import type { MediaProduceHandlerContext } from "./shared.js";

export function createProduceDiffusionRunHandlers(
  ctx: MediaProduceHandlerContext,
): Record<string, (projectId: string, args: Record<string, unknown>) => Promise<MediaToolOutcome>> {
  const {
    repoRoot,
    dataRoot,
    workspace,
    store,
    diffusionAdapter,
    providerRegistry = defaultVideoGenProviderRegistry,
    readLegacyConfig,
    activeDiffusionControllers,
  } = ctx;
  const registerAndBindDiffusionClip = (
    projectId: string,
    registeredProjectDir: string | undefined,
    clipPath: string | undefined,
    jobId: string,
    durationSec: number | undefined,
    args: Record<string, unknown>,
  ): {
    asset?: ReturnType<typeof workspace.registerAssetFromFile>["asset"];
    linkedMode?: "hardlink" | "copy";
  } => {
    if (
      args.registerAsAsset !== true ||
      !registeredProjectDir ||
      !clipPath ||
      !fs.statSync(clipPath, { throwIfNoEntry: false })?.isFile() ||
      !workspace.projectExists(projectId)
    ) {
      return {};
    }
    return withProjectDirLock(registeredProjectDir, () => {
      let width: number | undefined;
      let height: number | undefined;
      let probedDuration = durationSec;
      try {
        const p = probeMedia(clipPath);
        if (p.width > 0) width = p.width;
        if (p.height > 0) height = p.height;
        if (p.durationSec > 0) probedDuration = p.durationSec;
      } catch {
        // Optional ffprobe metadata enrichment.
      }
      const requestedAssetId =
        typeof args.assetId === "string" && args.assetId.trim()
          ? args.assetId.trim()
          : typeof args.shotId === "string" && args.shotId.trim()
            ? `diff_${args.shotId.trim()}`
            : `diff_${jobId}`;
      const registered = workspace.registerAssetFromFile(projectId, clipPath, {
        id: requestedAssetId,
        kind: "video",
        filename: `${requestedAssetId}.mp4`,
        durationSec: probedDuration,
        width,
        height,
        linkMode: "hardlink",
      });
      let linkedMode: "hardlink" | "copy" = "copy";
      try {
        const srcStat = fs.statSync(clipPath);
        const dstStat = fs.statSync(
          workspace.resolveAssetAbsolutePath(projectId, registered.asset.id),
        );
        linkedMode =
          srcStat.ino !== 0 && srcStat.dev === dstStat.dev && srcStat.ino === dstStat.ino
            ? "hardlink"
            : "copy";
      } catch {
        linkedMode = "copy";
      }
      if (
        typeof args.shotId === "string" &&
        args.shotId.trim() &&
        typeof args.bindToShotProp === "string" &&
        args.bindToShotProp.trim()
      ) {
        const currentProj = workspace.loadProject(projectId);
        const targetShot = currentProj.storyboard.shots.find((s) => s.id === args.shotId);
        if (targetShot) {
          workspace.upsertShot(projectId, {
            ...targetShot,
            props: {
              ...targetShot.props,
              [args.bindToShotProp.trim()]: registered.asset.id,
            },
          });
        }
      }
      return { asset: registered.asset, linkedMode };
    });
  };

  const runHandlers: Record<
    string,
    (projectId: string, args: Record<string, unknown>) => Promise<MediaToolOutcome>
  > = {
    diffusion_video: async (projectId, args) => {
      const registeredProjectDir =
        projectId && workspace.projectExists(projectId)
          ? workspace.getProjectPaths(projectId).projectDir
          : undefined;
      const outDir = resolveDomainOutputRoot({
        dataRoot,
        repoRoot,
        toolName: "media_produce(diffusion_video)",
        projectDir: typeof args.projectDir === "string" ? args.projectDir : undefined,
        outputDir: typeof args.outputDir === "string" ? args.outputDir : undefined,
        registeredProjectDir,
        subDir: "diffusion",
      }).rootDir;
      fs.mkdirSync(outDir, { recursive: true });
      const ledger = new DiffusionJobLedger(outDir);
      const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "af-media-diff-"));
      const inputsDir = path.join(workDir, "inputs");
      const stagingDir = path.join(workDir, "staging");
      fs.mkdirSync(inputsDir, { recursive: true });
      fs.mkdirSync(stagingDir, { recursive: true });
      const internalJobId = platformShortId("diff");
      const abortController = new AbortController();
      activeDiffusionControllers.set(internalJobId, abortController);
      try {
        const explicitRefPaths =
          args.referencePaths && typeof args.referencePaths === "object"
            ? { ...(args.referencePaths as Record<string, string>) }
            : {};
        const frameRefPaths = {
          first_frame: args.firstFrameRefPath,
          last_frame: args.lastFrameRefPath,
        };
        for (const [role, refPath] of Object.entries(frameRefPaths)) {
          if (
            !Object.hasOwn(explicitRefPaths, role) &&
            typeof refPath === "string" &&
            refPath.trim()
          ) {
            explicitRefPaths[role] = refPath.trim();
          }
        }
        const { inputArtifacts, refHashes } =
          Object.keys(explicitRefPaths).length > 0
            ? stageDiffusionReferences(explicitRefPaths, inputsDir, () => platformShortId("art"))
            : { inputArtifacts: {}, refHashes: {} };
        const normalizedRefUrls = normalizeReferenceUrls(args.referenceUrls);
        const now = new Date().toISOString();
        const project = CreationProjectSchema.parse({
          id: projectId || "media-direct",
          name: "Diffusion Video Direct",
          goal: "Direct diffusion video generation",
          workspaceKinds: ["video"],
          createdAt: now,
          updatedAt: now,
        });
        const requestedDraftJobId =
          typeof args.draftJobId === "string" && args.draftJobId.trim()
            ? args.draftJobId.trim()
            : undefined;
        const requestedSourceWorkRef =
          typeof args.sourceWorkRef === "string" && args.sourceWorkRef.trim()
            ? args.sourceWorkRef.trim()
            : undefined;
        const approvedDraft =
          requestedDraftJobId || requestedSourceWorkRef
            ? ledger.assertCanPromoteDraft({
                draftJobId: requestedDraftJobId,
                sourceWorkRef: requestedSourceWorkRef,
              })
            : undefined;
        const isDraftToFinal = Boolean(approvedDraft || requestedSourceWorkRef);
        const effectiveWorkRef = requestedSourceWorkRef ?? approvedDraft?.workRef;
        const defaultsData = readDiffusionDefaults(dataRoot);
        const loadedProject = registeredProjectDir ? workspace.loadProject(projectId) : undefined;
        const visualBibleLock =
          loadedProject?.visualBibleLock ?? loadedProject?.storyboard.visualBibleLock;
        const shotId = typeof args.shotId === "string" ? args.shotId : undefined;
        const targetShot =
          shotId !== undefined
            ? loadedProject?.storyboard.shots.find((s) => s.id === shotId)
            : undefined;
        const projectDiffusion = {
          storyboardDefaults: loadedProject?.storyboard.diffusionDefaults,
          shotParams: targetShot?.diffusionParams,
        };
        const forbidT2vDowngrade = Boolean(
          (visualBibleLock?.locked && visualBibleLock.allowUnanchoredT2v !== true) ||
            targetShot?.visualDriver === "diffusion_i2v" ||
            targetShot?.visualDriver === "diffusion_first_last",
        );
        const pParams =
          args.providerParams && typeof args.providerParams === "object"
            ? (args.providerParams as Record<string, unknown>)
            : {};
        const pickParam = (key: string) => (args[key] !== undefined ? args[key] : pParams[key]);
        const noWatermarkVal = pickParam("noWatermark");
        const taskTraceIdVal = pickParam("taskTraceId");
        const pollTimeoutSecVal = pickParam("pollTimeoutSec");
        const hdrVal = pickParam("hdr");
        const imageCountVal = pickParam("imageCount");
        const keepOriginalSoundVal = pickParam("keepOriginalSound");
        const enableAudioVal = pickParam("enableAudio");
        const allowEmptyPromptVal = pickParam("allowEmptyPrompt");
        const elementsVal = pickParam("elements");
        const motionIdVal = pickParam("motionId");
        const motionDirectionVal = pickParam("motionDirection");
        const namedInputsVal = pickParam("namedInputs");
        const rationaleVal = pickParam("rationale");

        const provisionalMode = (
          typeof args.mode === "string" ? args.mode : (approvedDraft?.mode ?? "i2v")
        ) as VideoGenMode;
        let parsedSpec: PromptSpecInput | undefined;
        let savedBible: z.infer<typeof ProjectBibleSchema> | undefined;
        const loadedStyleBible = loadedProject?.storyboard.styleBible;
        if (args.promptSpec || typeof args.promptSpecId === "string") {
          const saved =
            typeof args.promptSpecId === "string"
              ? store.getPromptSpec(args.promptSpecId)
              : undefined;
          if (typeof args.promptSpecId === "string" && !saved) {
            throw new Error(`Unknown prompt spec '${args.promptSpecId}'.`);
          }
          parsedSpec = args.promptSpec ? PromptSpecInputSchema.parse(args.promptSpec) : saved!.spec;
          savedBible =
            saved?.bible ??
            (loadedStyleBible ? styleBibleToProjectBible(loadedStyleBible) : undefined);
        }

        const prePrompt = resolveDiffusionPromptPackage({
          prompt: typeof args.prompt === "string" ? args.prompt : undefined,
          negativePrompt: typeof args.negativePrompt === "string" ? args.negativePrompt : undefined,
          mode: provisionalMode,
          promptSpec: parsedSpec,
          bible: savedBible,
          styleBible: loadedStyleBible,
          visualBibleLock,
          repoRoot,
          projectDir: registeredProjectDir,
          shotId,
        });
        if (registeredProjectDir) {
          const mergedRefPaths = { ...prePrompt.referenceBindings, ...explicitRefPaths };
          const newRefPaths: Record<string, string> = {};
          if (loadedProject && targetShot) {
            const shotBindings = {
              first_frame: targetShot.referenceId,
              last_frame: targetShot.endReferenceId,
            };
            for (const [role, referenceId] of Object.entries(shotBindings)) {
              if (!referenceId || Object.hasOwn(inputArtifacts, role)) continue;
              const ref = loadedProject.references.find((entry) => entry.id === referenceId);
              if (!ref) continue;
              const resolved = resolveContainedPath(registeredProjectDir, ref.relativePath);
              if (fs.statSync(resolved, { throwIfNoEntry: false })?.isFile()) {
                newRefPaths[role] = resolved;
              }
            }
          }
          for (const [role, sourcePath] of Object.entries(mergedRefPaths)) {
            if (
              Object.hasOwn(inputArtifacts, role) ||
              Object.hasOwn(newRefPaths, role) ||
              isDraftClipRole(role) ||
              isReferenceSheetRole(role)
            ) {
              continue;
            }
            const resolved = path.resolve(registeredProjectDir, sourcePath);
            if (fs.statSync(resolved, { throwIfNoEntry: false })?.isFile()) {
              newRefPaths[role] = resolved;
            }
          }
          if (Object.keys(newRefPaths).length > 0) {
            const staged = stageDiffusionReferences(newRefPaths, inputsDir, () =>
              platformShortId("art"),
            );
            Object.assign(inputArtifacts, staged.inputArtifacts);
            Object.assign(refHashes, staged.refHashes);
          }
        }
        const configuredVideoProviders = readLegacyConfig().videoProviders;
        const preferredProvider = resolvePreferredProviderId({
          providers: configuredVideoProviders,
          defaults: defaultsData,
          explicitProviderId: typeof args.providerId === "string" ? args.providerId : undefined,
          approvedDraftProviderId: approvedDraft?.providerId,
          shotProviderId: projectDiffusion.shotParams?.providerId,
          compiledProviderId: prePrompt.inheritedProviderId,
          storyboardProviderId: projectDiffusion.storyboardDefaults?.providerId,
        });
        const provisionalResolvedMode = (
          typeof args.mode === "string"
            ? args.mode
            : (approvedDraft?.mode ??
              projectDiffusion.shotParams?.mode ??
              prePrompt.inheritedMode ??
              projectDiffusion.storyboardDefaults?.mode ??
              "i2v")
        ) as VideoGenMode;
        const provisionalDuration =
          typeof args.durationSec === "number"
            ? args.durationSec
            : (approvedDraft?.durationSec ??
              projectDiffusion.shotParams?.durationSec ??
              prePrompt.inheritedParams?.durationSec ??
              projectDiffusion.storyboardDefaults?.durationSec);
        const resolvedProvider = resolveTargetVideoProvider(
          configuredVideoProviders,
          preferredProvider.providerId,
          provisionalResolvedMode,
          {
            durationSec: provisionalDuration,
            resolution:
              typeof args.resolution === "string"
                ? (args.resolution as VideoResolution)
                : undefined,
            requiresDraftToFinal: Boolean(effectiveWorkRef),
            allowFallback: args.allowFallback === true,
          },
        );
        const explicitEnableAudio =
          typeof enableAudioVal === "boolean"
            ? enableAudioVal
            : typeof args.generateAudio === "boolean"
              ? args.generateAudio
              : undefined;
        const explicitParams: DiffusionReusableParams = {
          ...(typeof args.providerId === "string" ? { providerId: args.providerId } : {}),
          ...(typeof args.model === "string" && args.model.trim()
            ? { model: args.model.trim() }
            : {}),
          ...(typeof args.mode === "string" ? { mode: args.mode as VideoGenMode } : {}),
          ...(typeof args.durationSec === "number" ? { durationSec: args.durationSec } : {}),
          ...(typeof args.aspectRatio === "string" && args.aspectRatio.trim()
            ? { aspectRatio: args.aspectRatio.trim() }
            : {}),
          ...(typeof args.resolution === "string"
            ? { resolution: args.resolution as VideoResolution }
            : {}),
          ...(args.stage === "draft" || args.stage === "final" ? { stage: args.stage } : {}),
          ...(explicitEnableAudio !== undefined ? { enableAudio: explicitEnableAudio } : {}),
          ...(typeof noWatermarkVal === "boolean" ? { noWatermark: noWatermarkVal } : {}),
          ...(hdrVal === "none" || hdrVal === "hdr" ? { hdr: hdrVal } : {}),
          ...(typeof imageCountVal === "number" ? { imageCount: imageCountVal } : {}),
          ...(typeof keepOriginalSoundVal === "boolean"
            ? { keepOriginalSound: keepOriginalSoundVal }
            : {}),
          ...(typeof args.workflowId === "string" && args.workflowId.trim()
            ? { workflowId: args.workflowId.trim() }
            : {}),
          ...(typeof args.seed === "number" ? { seed: args.seed } : {}),
        };
        const approvedDraftParams: DiffusionReusableParams | undefined = approvedDraft
          ? {
              providerId: approvedDraft.providerId,
              ...(approvedDraft.model ? { model: approvedDraft.model } : {}),
              mode: approvedDraft.mode,
              ...(approvedDraft.durationSec !== undefined
                ? { durationSec: approvedDraft.durationSec }
                : {}),
              ...(approvedDraft.aspectRatio ? { aspectRatio: approvedDraft.aspectRatio } : {}),
              ...(approvedDraft.workflowId ? { workflowId: approvedDraft.workflowId } : {}),
              ...(approvedDraft.seed !== undefined ? { seed: approvedDraft.seed } : {}),
              stage: "final",
            }
          : undefined;
        const submittedAtMs = Date.now();
        const availableRefRoles = [
          ...Object.keys(inputArtifacts),
          ...(normalizedRefUrls?.map((entry) => entry.role) ?? []),
        ];
        const resolvedParams = resolveEffectiveDiffusionParams({
          provider: resolvedProvider,
          defaults: defaultsData,
          explicit: explicitParams,
          approvedDraft: approvedDraftParams,
          shot: projectDiffusion.shotParams,
          compiled: prePrompt.inheritedParams,
          storyboard: projectDiffusion.storyboardDefaults,
          availableRefRoles,
          allowModeFallback:
            typeof args.mode !== "string" && !approvedDraft?.mode && !prePrompt.inheritedMode,
          forbidT2vDowngrade,
          isDraftToFinal,
          draftOnly: typeof args.draftOnly === "boolean" ? args.draftOnly : undefined,
          persistDefaults: args.persistDefaults !== false,
          persistSeed: args.persistSeed !== false,
          submittedAtMs,
        });
        const effectiveMode = resolvedParams.resolvedMode;
        if (!isDraftToFinal) {
          assertNoSilentT2vDowngrade({
            shotId,
            requestedMode: resolvedParams.requestedMode,
            resolvedMode: effectiveMode,
            shotVisualDriver: targetShot?.visualDriver,
            visualBibleLock,
            availableRefRoles,
            allowUnanchoredT2v: args.allowUnanchoredT2v === true,
          });
        }
        const effectiveStage = resolvedParams.stage;
        const effectiveDraftOnly = isDraftToFinal
          ? false
          : typeof args.draftOnly === "boolean"
            ? args.draftOnly
            : effectiveStage === "draft";
        const effectiveResolution = resolvedParams.effective.resolution;
        const effectiveModel = resolvedParams.effective.model;
        const effectiveDurationSec = resolvedParams.effective.durationSec;
        const effectiveAspectRatio = resolvedParams.effective.aspectRatio;
        const effectiveWorkflowId = resolvedParams.effective.workflowId;
        const effectiveSeed = resolvedParams.effective.seed;
        const effectiveEnableAudio = resolvedParams.effective.enableAudio;
        const effectiveNoWatermark = resolvedParams.effective.noWatermark;
        const effectiveHdr = resolvedParams.effective.hdr;
        const effectiveImageCount = resolvedParams.effective.imageCount;
        const effectiveKeepOriginalSound = resolvedParams.effective.keepOriginalSound;
        // Resolve/strip negativePrompt against the RESOLVED provider (fixes auto mode mismatch).
        const finalPromptPkg = resolveDiffusionPromptPackage({
          prompt:
            (typeof args.prompt === "string" && args.prompt.trim() ? args.prompt : undefined) ??
            prePrompt.positivePrompt,
          negativePrompt:
            (typeof args.negativePrompt === "string" ? args.negativePrompt : undefined) ??
            prePrompt.negativePrompt,
          mode: effectiveMode,
          promptSpec: parsedSpec,
          bible: savedBible,
          styleBible: loadedStyleBible,
          visualBibleLock,
          repoRoot,
          projectDir: registeredProjectDir,
          shotId: typeof args.shotId === "string" ? args.shotId : undefined,
          provider: resolvedProvider,
        });
        const effectiveDiffPrompt = finalPromptPkg.positivePrompt;
        const effectiveDiffNegative = finalPromptPkg.negativePrompt;
        const effectiveProviderId = resolvedProvider.id;

        const cacheKey = buildDiffusionCacheKeyForRun({
          providerId: effectiveProviderId,
          model: effectiveModel,
          mode: effectiveMode,
          stage: effectiveStage,
          draftOnly: effectiveDraftOnly,
          resolution: effectiveResolution,
          prompt: effectiveDiffPrompt,
          negativePrompt: effectiveDiffNegative,
          durationSec: effectiveDurationSec,
          aspectRatio: effectiveAspectRatio,
          seed: effectiveSeed,
          workflowId: effectiveWorkflowId,
          generateAudio: effectiveEnableAudio,
          refHashes,
          referenceUrls: normalizedRefUrls,
          sourceWorkRef: effectiveWorkRef,
        });
        if (args.skipCache !== true) {
          const cached = ledger.findCachedCompleted(cacheKey);
          if (cached) {
            const cachedBound = registerAndBindDiffusionClip(
              projectId,
              registeredProjectDir,
              cached.outputPath,
              cached.jobId,
              cached.durationSec,
              args,
            );
            return {
              data: {
                cacheHit: true,
                jobId: cached.jobId,
                outputPath: cached.outputPath,
                ...(cachedBound.asset
                  ? { asset: cachedBound.asset, linkedMode: cachedBound.linkedMode }
                  : {}),
                defaultsWriteback: {
                  ok: true,
                  providerId: cached.providerId,
                  updatedFields: [],
                  skippedFields: [],
                  skippedReason: "cache_hit",
                },
                job: cached,
              },
            };
          }

          // Pass 1: Reap stale orphans without providerJobId (>120s without heartbeat) first.
          const STALE_ORPHAN_MS = 120_000;
          const activeMatches = ledger
            .list({ providerId: effectiveProviderId })
            .filter(
              (entry) =>
                entry.cacheKey === cacheKey &&
                (entry.status === "running" || entry.status === "queued"),
            );
          for (const existing of activeMatches) {
            if (existing.providerJobId) continue;
            const updatedMs = Date.parse(existing.updatedAt);
            if (Number.isFinite(updatedMs) && Date.now() - updatedMs > STALE_ORPHAN_MS) {
              ledger.upsert({
                ...existing,
                status: "failed",
                error:
                  "Stale orphan running job without providerJobId (>120s without heartbeat); automatically marked failed.",
                updatedAt: new Date().toISOString(),
              });
            }
          }

          // Pass 2: Resume active in-flight remote jobs with providerJobId instead of double-billing.
          for (const existing of activeMatches) {
            if (!existing.providerJobId) continue;

            if (args.poll === false) {
              return {
                data: {
                  resumedInFlight: true,
                  queued: true,
                  jobId: existing.jobId,
                  providerJobId: existing.providerJobId,
                  targetOutputPath: existing.targetOutputPath ?? existing.outputPath,
                  job: existing,
                },
              };
            }

            const existingMod = providerRegistry.resolveForProvider(resolvedProvider);
            const resumeTargetPath =
              existing.outputPath ??
              existing.targetOutputPath ??
              path.join(outDir, `${existing.jobId}.mp4`);
            if (existingMod.pollStatus) {
              const queried = await existingMod.pollStatus(
                resolvedProvider,
                existing.providerJobId,
                process.env,
                resumeTargetPath,
                {
                  noWatermark: effectiveNoWatermark === true || existing.noWatermark === true,
                  signal: abortController.signal,
                },
              );
              const fileReady =
                queried.outputPath &&
                fs.statSync(queried.outputPath, { throwIfNoEntry: false })?.isFile()
                  ? queried.outputPath
                  : undefined;
              if (queried.status === "succeeded" && fileReady) {
                const outputSha256 = sha256FileStream(fileReady).sha256;
                const resolvedModel = queried.model ?? existing.model;
                const committed = ledger.commitCompletedRun(existing.jobId, {
                  model: resolvedModel,
                  workRef: queried.workRef,
                  seed: queried.seed,
                  canUpscaleFinal: queried.canUpscaleFinal,
                  creditsConsumed: queried.creditsConsumed,
                  videoUrl: queried.videoUrl,
                  urlWithoutWatermark: queried.urlWithoutWatermark,
                  previewUrl: queried.previewUrl,
                  sampleInfo: queried.sampleInfo,
                  outputPath: fileReady,
                  outputSha256,
                  draftVerdict:
                    existing.stage === "draft" ? (existing.draftVerdict ?? "pending") : undefined,
                });
                let finalJob = committed.job;
                const wb = tryWritebackDiffusionDefaults({
                  dataRoot,
                  job: finalJob,
                  resolvedModel,
                  resolvedSeed: queried.seed ?? finalJob.seed,
                });
                finalJob = ledger.attachDefaultsWriteback(existing.jobId, wb);
                const resumedBound = registerAndBindDiffusionClip(
                  projectId,
                  registeredProjectDir,
                  fileReady,
                  finalJob.jobId,
                  finalJob.durationSec,
                  args,
                );
                return {
                  data: {
                    cacheHit: false,
                    resumedInFlight: true,
                    jobId: finalJob.jobId,
                    providerJobId: finalJob.providerJobId,
                    outputPath: fileReady,
                    ...(resumedBound.asset
                      ? { asset: resumedBound.asset, linkedMode: resumedBound.linkedMode }
                      : {}),
                    defaultsWriteback: wb,
                    job: finalJob,
                  },
                };
              }
              if (queried.status === "failed") {
                ledger.upsert({
                  ...existing,
                  status: "failed",
                  error: queried.logs ?? "Remote provider job failed during in-flight resume poll.",
                  updatedAt: new Date().toISOString(),
                });
                continue;
              }
              const updated = ledger.updateFromPoll(existing.jobId, {
                status: queried.status === "running" ? "running" : "queued",
                model: queried.model ?? existing.model,
                workRef: queried.workRef,
                videoUrl: queried.videoUrl,
                urlWithoutWatermark: queried.urlWithoutWatermark,
                previewUrl: queried.previewUrl,
                needsReconcile: queried.needsReconcile,
                sampleInfo: queried.sampleInfo,
              });
              return {
                data: {
                  resumedInFlight: true,
                  queued: true,
                  jobId: updated.job.jobId,
                  providerJobId: updated.job.providerJobId,
                  targetOutputPath: resumeTargetPath,
                  job: updated.job,
                },
              };
            }

            return {
              data: {
                resumedInFlight: true,
                queued: true,
                jobId: existing.jobId,
                providerJobId: existing.providerJobId,
                targetOutputPath: resumeTargetPath,
                job: existing,
              },
            };
          }
        }

        const budget =
          args.budget && typeof args.budget === "object"
            ? (args.budget as DiffusionBudgetConfig)
            : undefined;
        assertDiffusionBudget(ledger, {
          shotId: typeof args.shotId === "string" ? args.shotId : undefined,
          stage: effectiveStage,
          durationSec: effectiveDurationSec,
          budget,
        });

        const outputFilename =
          typeof args.outputFilename === "string" && args.outputFilename.trim()
            ? args.outputFilename.trim()
            : `${internalJobId}.mp4`;
        const targetOutputPath = path.join(outDir, path.basename(outputFilename));

        const baseRecord = ensureDiffusionJobRecordFromStart(ledger, {
          jobId: internalJobId,
          shotId: typeof args.shotId === "string" ? args.shotId : undefined,
          providerId: effectiveProviderId,
          model: effectiveModel,
          mode: effectiveMode,
          stage: effectiveStage,
          resolution: effectiveResolution,
          durationSec: effectiveDurationSec,
          aspectRatio: effectiveAspectRatio,
          seed: effectiveSeed,
          workflowId: effectiveWorkflowId,
          prompt: effectiveDiffPrompt,
          negativePrompt: effectiveDiffNegative,
          refHashes,
          cacheKey,
          workRef: effectiveWorkRef,
          sourceDraftJobId: approvedDraft?.jobId,
          targetOutputPath,
          submittedAtMs,
          writebackContext: resolvedParams.writebackContext,
          now,
        });

        const task = PlanTaskRecordSchema.parse({
          id: platformShortId("task"),
          planId: "plan-direct",
          projectId: project.id,
          planRevision: 1,
          title: "video.generate_diffusion",
          objective: "Generate diffusion video clip",
          workspaceKind: "video",
          capability: "video.generate_diffusion",
          parameters: {
            prompt: effectiveDiffPrompt,
            negativePrompt: effectiveDiffNegative,
            mode: effectiveMode,
            providerId: effectiveProviderId,
            shotId: typeof args.shotId === "string" ? args.shotId : undefined,
            durationSec: effectiveDurationSec,
            aspectRatio: effectiveAspectRatio,
            model: effectiveModel,
            seed: effectiveSeed,
            draftOnly: effectiveDraftOnly,
            resolution: effectiveResolution,
            stage: effectiveStage,
            poll: typeof args.poll === "boolean" ? args.poll : undefined,
            pollTimeoutSec: typeof pollTimeoutSecVal === "number" ? pollTimeoutSecVal : undefined,
            noWatermark: effectiveNoWatermark,
            hdr: effectiveHdr,
            imageCount: effectiveImageCount,
            keepOriginalSound: effectiveKeepOriginalSound,
            enableAudio: effectiveEnableAudio,
            allowEmptyPrompt:
              typeof allowEmptyPromptVal === "boolean" ? allowEmptyPromptVal : undefined,
            elements: Array.isArray(elementsVal) ? elementsVal : undefined,
            motionId: typeof motionIdVal === "string" ? motionIdVal : undefined,
            motionDirection:
              typeof motionDirectionVal === "string" ? motionDirectionVal : undefined,
            namedInputs:
              namedInputsVal && typeof namedInputsVal === "object"
                ? (namedInputsVal as Record<string, string>)
                : undefined,
            taskTraceId: typeof taskTraceIdVal === "string" ? taskTraceIdVal : undefined,
            rationale: typeof rationaleVal === "string" ? rationaleVal : undefined,
            draftJobId: approvedDraft?.jobId,
            sourceWorkRef: effectiveWorkRef,
            workflowId: effectiveWorkflowId,
            skipCache: true,
            persistDefaults: args.persistDefaults !== false,
            persistSeed: args.persistSeed !== false,
            diffusionDir: outDir,
            projectDir: registeredProjectDir,
            ledgerJobId: internalJobId,
            maxRetries: typeof args.maxRetries === "number" ? args.maxRetries : undefined,
            referenceUrls: normalizedRefUrls,
            generateAudio: effectiveEnableAudio,
            outputFilename,
          },
          outputSpec: { kind: "video_clip" },
          status: "running",
          attemptCount: 1,
          createdAt: now,
          updatedAt: now,
        });
        let res: Awaited<ReturnType<typeof diffusionAdapter.executeTask>>;
        let activeProviderId = effectiveProviderId;
        let activeModel = effectiveModel;
        const attemptedEnabledProviders: Array<{ id: string; error: string }> = [];
        const triedProviderIds = new Set<string>([effectiveProviderId]);
        let fallbackFromProviderId: string | undefined;
        const canFallbackEnabled = args.allowFallback === true;
        try {
          while (true) {
            task.parameters.providerId = activeProviderId;
            task.parameters.model = activeModel;
            try {
              res = await diffusionAdapter.executeTask({
                repoRoot,
                dataRoot,
                project,
                task,
                attempt: {
                  attemptId: platformShortId("att"),
                  projectId: project.id,
                  planId: "plan-direct",
                  planRevision: 1,
                  taskId: task.id,
                  attemptNumber: attemptedEnabledProviders.length + 1,
                  ownerId: "media-mcp",
                  executorId: diffusionAdapter.id,
                  status: "running",
                  summary: "",
                  inputHashes: {},
                  outputArtifactIds: [],
                  checkIds: [],
                  stagingDir,
                  selectionReasons: [],
                  startedAt: now,
                },
                workDir,
                inputsDir,
                stagingDir,
                inputArtifacts,
                signal: abortController.signal,
              });
              break;
            } catch (runErr) {
              if (abortController.signal.aborted || runErr instanceof ResourceDisabledError) {
                throw runErr;
              }
              const errMsg = runErr instanceof Error ? runErr.message : String(runErr);
              attemptedEnabledProviders.push({ id: activeProviderId, error: errMsg });
              if (!canFallbackEnabled) throw runErr;
              const nextEnabled = configuredVideoProviders.find(
                (candidate) =>
                  !triedProviderIds.has(candidate.id) &&
                  candidate.enabled &&
                  !isToolDisabled(candidate.id) &&
                  candidate.modes.includes(effectiveMode) &&
                  (!effectiveWorkRef || candidate.supportsDraftToFinal !== false) &&
                  (effectiveDurationSec === undefined ||
                    ((candidate.minDurationSec ?? candidate.durationRangeSec?.[0] ?? 0) <=
                      effectiveDurationSec &&
                      (!candidate.durationRangeSec ||
                        effectiveDurationSec <= candidate.durationRangeSec[1]))),
              );
              if (!nextEnabled) {
                throw new ResourceFallbackExhaustedError(
                  "videoProviders",
                  attemptedEnabledProviders,
                  listDisabledVideoApprovalCandidates(configuredVideoProviders, {
                    mode: effectiveMode,
                    durationSec: effectiveDurationSec,
                    resolution: effectiveResolution,
                    requiresDraftToFinal: Boolean(effectiveWorkRef),
                  }),
                );
              }
              if (!fallbackFromProviderId) fallbackFromProviderId = activeProviderId;
              triedProviderIds.add(nextEnabled.id);
              activeProviderId = nextEnabled.id;
              activeModel = nextEnabled.defaultModel;
            }
          }
        } catch (error) {
          if (abortController.signal.aborted) {
            ledger.markCancelled(internalJobId, "Cancelled by user.");
            throw error;
          }
          const genErr = error instanceof VideoGenExecutionError ? error : undefined;
          const isInFlight =
            genErr?.details.providerStatus === "queued" ||
            genErr?.details.providerStatus === "running";
          const persistedBefore = ledger.get(internalJobId) ?? baseRecord;
          if (isInFlight && args.poll === false) {
            const queuedRecord: typeof baseRecord = {
              ...persistedBefore,
              status: genErr!.details.providerStatus!,
              targetOutputPath,
              ...(genErr?.details.jobId ? { providerJobId: genErr.details.jobId } : {}),
              ...(genErr?.details.workRef ? { workRef: genErr.details.workRef } : {}),
              ...(genErr?.details.providerId ? { providerId: genErr.details.providerId } : {}),
              ...(genErr?.details.needsReconcile ? { needsReconcile: true } : {}),
              updatedAt: new Date().toISOString(),
            };
            delete queuedRecord.error;
            const savedQueued = ledger.upsert(queuedRecord);
            return {
              data: {
                queued: true,
                jobId: savedQueued.jobId,
                ...(savedQueued.providerJobId ? { providerJobId: savedQueued.providerJobId } : {}),
                targetOutputPath,
                paramSources: resolvedParams.paramSources,
                ...(resolvedParams.modeFallbackReason
                  ? { modeFallbackReason: resolvedParams.modeFallbackReason }
                  : {}),
                ...(resolvedParams.envOverrideHint
                  ? { envOverrideHint: resolvedParams.envOverrideHint }
                  : {}),
                job: savedQueued,
              },
            };
          }
          const nextStatus = isInFlight ? genErr!.details.providerStatus! : "failed";
          ledger.upsert({
            ...persistedBefore,
            status: nextStatus,
            targetOutputPath,
            ...(genErr?.details.jobId ? { providerJobId: genErr.details.jobId } : {}),
            ...(genErr?.details.workRef ? { workRef: genErr.details.workRef } : {}),
            ...(genErr?.details.providerId ? { providerId: genErr.details.providerId } : {}),
            ...(genErr?.details.needsReconcile ? { needsReconcile: true } : {}),
            error: error instanceof Error ? error.message.slice(0, 1000) : String(error),
            updatedAt: new Date().toISOString(),
          });
          throw error;
        }
        const primaryOutput = res.submission.outputs[0];
        if (primaryOutput?.kind === "delegation_receipt") {
          const delegatedRecord = ledger.upsert({
            ...baseRecord,
            status: "queued",
            updatedAt: new Date().toISOString(),
          });
          return {
            data: {
              delegated: true,
              jobId: delegatedRecord.jobId,
              job: delegatedRecord,
              submission: res.submission,
            },
          };
        }
        const outMeta = (primaryOutput?.metadata ?? {}) as Record<string, unknown>;
        const stagedFile = path.join(stagingDir, primaryOutput!.stagedRelativePath);
        const finalPath = path.join(outDir, path.basename(stagedFile));
        fs.copyFileSync(stagedFile, finalPath);
        const outputSha256 = sha256FileStream(finalPath).sha256;
        const consistencySummary = await computeDraftFinalConsistencySummary(
          approvedDraft,
          effectiveStage,
          finalPath,
        );
        const persisted = ledger.get(internalJobId) ?? baseRecord;
        const resolvedModel =
          typeof outMeta.model === "string" ? outMeta.model : (persisted.model ?? effectiveModel);
        const resolvedSeed = typeof outMeta.seed === "number" ? outMeta.seed : persisted.seed;
        const committed = ledger.commitCompletedRun(internalJobId, {
          providerId:
            typeof outMeta.providerId === "string" ? outMeta.providerId : persisted.providerId,
          providerJobId:
            typeof outMeta.jobId === "string" ? outMeta.jobId : persisted.providerJobId,
          model: resolvedModel,
          workRef: typeof outMeta.workRef === "string" ? outMeta.workRef : persisted.workRef,
          seed: resolvedSeed,
          creditsConsumed:
            typeof outMeta.creditsConsumed === "number"
              ? outMeta.creditsConsumed
              : persisted.creditsConsumed,
          canUpscaleFinal:
            typeof outMeta.canUpscaleFinal === "boolean"
              ? outMeta.canUpscaleFinal
              : persisted.canUpscaleFinal,
          sampleInfo:
            outMeta.sampleInfo && typeof outMeta.sampleInfo === "object"
              ? (outMeta.sampleInfo as Record<string, unknown>)
              : persisted.sampleInfo,
          videoUrl: typeof outMeta.videoUrl === "string" ? outMeta.videoUrl : persisted.videoUrl,
          urlWithoutWatermark:
            typeof outMeta.urlWithoutWatermark === "string"
              ? outMeta.urlWithoutWatermark
              : persisted.urlWithoutWatermark,
          previewUrl:
            typeof outMeta.previewUrl === "string" ? outMeta.previewUrl : persisted.previewUrl,
          ...(typeof effectiveNoWatermark === "boolean"
            ? { noWatermark: effectiveNoWatermark }
            : {}),
          ...(typeof taskTraceIdVal === "string" ? { taskTraceId: taskTraceIdVal } : {}),
          outputPath: finalPath,
          outputSha256,
          draftVerdict:
            effectiveStage === "draft" ? (persisted.draftVerdict ?? "pending") : undefined,
          ...(consistencySummary ? { consistencySummary } : {}),
        });
        if (committed.skippedBecauseCancelled) {
          if (
            !committed.job.outputPath ||
            path.resolve(committed.job.outputPath).toLowerCase() !==
              path.resolve(finalPath).toLowerCase()
          ) {
            fs.rmSync(finalPath, { force: true });
          }
          return {
            data: {
              cancelled: true,
              jobId: committed.job.jobId,
              job: committed.job,
            },
          };
        }
        const defaultsWriteback = tryWritebackDiffusionDefaults({
          dataRoot,
          job: committed.job,
          resolvedModel,
          resolvedSeed,
          writebackContext: resolvedParams.writebackContext,
          allowDowngradeDefault: args.allowDowngradeDefault === true,
        });
        const completedRecord = ledger.attachDefaultsWriteback(internalJobId, defaultsWriteback);
        const { asset: registeredAsset, linkedMode } = registerAndBindDiffusionClip(
          projectId,
          registeredProjectDir,
          finalPath,
          completedRecord.jobId,
          completedRecord.durationSec,
          args,
        );
        return {
          data: {
            jobId: completedRecord.jobId,
            outputPath: finalPath,
            cacheHit: false,
            ...(fallbackFromProviderId
              ? { fallbackFrom: fallbackFromProviderId, attempts: attemptedEnabledProviders }
              : {}),
            ...(registeredAsset ? { asset: registeredAsset, linkedMode } : {}),
            ...(Array.isArray(outMeta.warnings) && outMeta.warnings.length > 0
              ? { warnings: outMeta.warnings }
              : {}),
            ...(outMeta.serverIgnoredFirstFrame === true ? { serverIgnoredFirstFrame: true } : {}),
            paramSources: resolvedParams.paramSources,
            ...(resolvedParams.modeFallbackReason
              ? { modeFallbackReason: resolvedParams.modeFallbackReason }
              : {}),
            ...(resolvedParams.envOverrideHint
              ? { envOverrideHint: resolvedParams.envOverrideHint }
              : {}),
            defaultsWriteback,
            job: completedRecord,
            ...(consistencySummary ? { consistencySummary } : {}),
            submission: res.submission,
          },
        };
      } finally {
        activeDiffusionControllers.delete(internalJobId);
        fs.rmSync(workDir, { recursive: true, force: true });
      }
    },

    diffusion_batch: async (projectId, args) => {
      const shotItems = Array.isArray(args.shots)
        ? (args.shots as Array<Record<string, unknown>>)
        : [];
      if (shotItems.length === 0) {
        throw new Error("media_produce(diffusion_batch) requires a non-empty 'shots' array.");
      }
      const registeredBatchProjectDir =
        projectId && workspace.projectExists(projectId)
          ? workspace.getProjectPaths(projectId).projectDir
          : undefined;
      const requestedConcurrency = Math.max(
        1,
        Math.min(8, typeof args.concurrency === "number" ? Math.floor(args.concurrency) : 5),
      );
      const configuredProviders = readLegacyConfig().videoProviders;
      const targetProviderId =
        typeof args.providerId === "string" && args.providerId.trim()
          ? args.providerId.trim()
          : readDiffusionDefaults(dataRoot).activeVideoProviderId;
      const targetProvider = targetProviderId
        ? configuredProviders.find((entry) => entry.id === targetProviderId)
        : configuredProviders.find((entry) => entry.enabled && !isToolDisabled(entry.id));
      const providerConcurrencyCap =
        targetProvider?.maxConcurrency ?? (targetProvider?.kind === "http_api" ? 2 : 8);
      const concurrency = Math.max(1, Math.min(requestedConcurrency, providerConcurrencyCap));
      const concurrencyCappedFrom =
        requestedConcurrency > concurrency ? requestedConcurrency : undefined;
      const maxRetries = Math.max(
        0,
        Math.min(3, typeof args.maxRetries === "number" ? Math.floor(args.maxRetries) : 2),
      );

      interface BatchResultItem {
        index: number;
        shotId?: string;
        dependsOnShotId?: string;
        ok: boolean;
        jobId?: string;
        outputPath?: string;
        assetId?: string;
        cacheHit?: boolean;
        resumedFromManifest?: boolean;
        chainedFromTailFrameAssetId?: string;
        attempts: number;
        error?: string;
      }

      const rawManifestPath =
        typeof args.manifestPath === "string" && args.manifestPath.trim()
          ? args.manifestPath.trim()
          : undefined;
      const resumeEnabled =
        args.resume === true || (rawManifestPath !== undefined && args.resume !== false);
      let resolvedManifestPath: string | undefined;
      if (rawManifestPath) {
        if (path.isAbsolute(rawManifestPath)) {
          resolvedManifestPath = rawManifestPath;
        } else {
          const baseRoot =
            registeredBatchProjectDir ??
            resolveDomainOutputRoot({
              dataRoot,
              repoRoot,
              toolName: "media_produce(diffusion_batch)",
              projectDir: typeof args.projectDir === "string" ? args.projectDir : undefined,
              outputDir: typeof args.outputDir === "string" ? args.outputDir : undefined,
              registeredProjectDir: registeredBatchProjectDir,
              subDir: "diffusion",
            }).rootDir;
          resolvedManifestPath = resolveContainedPath(baseRoot, rawManifestPath);
        }
      } else if (args.resume === true) {
        const batchOutDir = resolveDomainOutputRoot({
          dataRoot,
          repoRoot,
          toolName: "media_produce(diffusion_batch)",
          projectDir: typeof args.projectDir === "string" ? args.projectDir : undefined,
          outputDir: typeof args.outputDir === "string" ? args.outputDir : undefined,
          registeredProjectDir: registeredBatchProjectDir,
          subDir: "diffusion",
        }).rootDir;
        resolvedManifestPath = path.join(batchOutDir, "batch-manifest.json");
      }

      const manifestItems: Record<string, BatchResultItem> = {};
      if (
        resumeEnabled &&
        resolvedManifestPath &&
        fs.statSync(resolvedManifestPath, { throwIfNoEntry: false })?.isFile()
      ) {
        try {
          const parsedManifest = JSON.parse(fs.readFileSync(resolvedManifestPath, "utf8")) as {
            items?: Record<string, BatchResultItem>;
          };
          if (parsedManifest?.items && typeof parsedManifest.items === "object") {
            Object.assign(manifestItems, parsedManifest.items);
          }
        } catch {
          // Ignore unreadable manifest and regenerate cleanly.
        }
      }

      const persistManifest = () => {
        if (!resolvedManifestPath) return;
        fs.mkdirSync(path.dirname(resolvedManifestPath), { recursive: true });
        const tmp = `${resolvedManifestPath}.${platformShortId("mf")}.tmp`;
        try {
          fs.writeFileSync(
            tmp,
            `${JSON.stringify(
              {
                schemaVersion: 1,
                projectId,
                updatedAt: new Date().toISOString(),
                items: manifestItems,
              },
              null,
              2,
            )}\n`,
            "utf8",
          );
          fs.renameSync(tmp, resolvedManifestPath);
        } finally {
          fs.rmSync(tmp, { force: true });
        }
      };

      const itemKey = (idx: number, shotId?: string) => shotId?.trim() || `idx_${idx}`;
      const shotIdToIndex = new Map<string, number>();
      const depByIndex = new Map<number, string>();
      for (const [idx, item] of shotItems.entries()) {
        const shotId =
          typeof item.shotId === "string" && item.shotId.trim() ? item.shotId.trim() : undefined;
        if (shotId) shotIdToIndex.set(shotId, idx);
        const dep =
          typeof item.dependsOnShotId === "string" && item.dependsOnShotId.trim()
            ? item.dependsOnShotId.trim()
            : undefined;
        if (dep) depByIndex.set(idx, dep);
      }

      // Detect circular dependsOnShotId graphs up front.
      const visitState = new Map<number, "visiting" | "done">();
      const checkCycle = (idx: number, trail: string[]) => {
        const state = visitState.get(idx);
        if (state === "done") return;
        const shotLabel =
          typeof shotItems[idx]?.shotId === "string" && String(shotItems[idx]!.shotId).trim()
            ? String(shotItems[idx]!.shotId).trim()
            : `#${idx}`;
        if (state === "visiting") {
          throw new Error(
            `Circular dependsOnShotId dependency detected: ${[...trail, shotLabel].join(" -> ")}.`,
          );
        }
        visitState.set(idx, "visiting");
        const depShotId = depByIndex.get(idx);
        if (depShotId !== undefined) {
          const depIdx = shotIdToIndex.get(depShotId);
          if (depIdx !== undefined) checkCycle(depIdx, [...trail, shotLabel]);
        }
        visitState.set(idx, "done");
      };
      for (let i = 0; i < shotItems.length; i++) checkCycle(i, []);

      const results: BatchResultItem[] = new Array(shotItems.length);
      const completedByShotId = new Map<string, BatchResultItem>();
      const approvalRequests: Array<unknown> = [];
      const pendingIndices = new Set<number>(shotItems.map((_, idx) => idx));
      const inFlightIndices = new Set<number>();
      let resumedCount = 0;
      let chainedCount = 0;

      const pickReadyIndex = (): number | undefined => {
        for (const idx of pendingIndices) {
          if (inFlightIndices.has(idx)) continue;
          const depId = depByIndex.get(idx);
          if (!depId) return idx;
          const depInBatch = shotIdToIndex.has(depId);
          if (!depInBatch || completedByShotId.has(depId)) return idx;
        }
        return undefined;
      };

      const executeBatchIndex = async (idx: number) => {
        const item = shotItems[idx]!;
        const shotId =
          typeof item.shotId === "string" && item.shotId.trim() ? item.shotId.trim() : undefined;
        const depShotId = depByIndex.get(idx);
        const key = itemKey(idx, shotId);

        const recordItem = (entry: BatchResultItem) => {
          results[idx] = entry;
          if (shotId) completedByShotId.set(shotId, entry);
          manifestItems[key] = entry;
          persistManifest();
        };

        if (resumeEnabled) {
          const prior = manifestItems[key];
          if (
            prior?.ok &&
            prior.outputPath &&
            fs.statSync(prior.outputPath, { throwIfNoEntry: false })?.isFile()
          ) {
            resumedCount += 1;
            recordItem({
              ...prior,
              index: idx,
              ...(shotId ? { shotId } : {}),
              ...(depShotId ? { dependsOnShotId: depShotId } : {}),
              resumedFromManifest: true,
            });
            return;
          }
        }

        let chainedTailFramePath: string | undefined;
        let chainedTailFrameAssetId: string | undefined;
        if (depShotId) {
          const depResult = completedByShotId.get(depShotId) ?? manifestItems[depShotId];
          if (!depResult?.ok) {
            recordItem({
              index: idx,
              ...(shotId ? { shotId } : {}),
              dependsOnShotId: depShotId,
              ok: false,
              attempts: 0,
              error: `Dependency shot '${depShotId}' failed or has no completed output; skipped dependent shot.`,
            });
            return;
          }
          if (!projectId || !workspace.projectExists(projectId)) {
            recordItem({
              index: idx,
              ...(shotId ? { shotId } : {}),
              dependsOnShotId: depShotId,
              ok: false,
              attempts: 0,
              error: `dependsOnShotId '${depShotId}' requires an existing projectId to extract tail frame.`,
            });
            return;
          }
          let depAssetId = depResult.assetId;
          if (!depAssetId && depResult.outputPath && registeredBatchProjectDir) {
            const reg = registerAndBindDiffusionClip(
              projectId,
              registeredBatchProjectDir,
              depResult.outputPath,
              depResult.jobId ?? platformShortId("dep"),
              undefined,
              { registerAsAsset: true },
            );
            depAssetId = reg.asset?.id;
          }
          if (!depAssetId) {
            recordItem({
              index: idx,
              ...(shotId ? { shotId } : {}),
              dependsOnShotId: depShotId,
              ok: false,
              attempts: 0,
              error: `Dependency shot '${depShotId}' produced no clip asset or file for tail-frame chaining.`,
            });
            return;
          }
          const tail = await extractVideoFrameAsset(workspace, projectId, {
            sourceAssetId: depAssetId,
            fromEndSec: 0.04,
            assetId: `${depAssetId}_chain_${platformShortId("ch")}`.slice(0, 64),
          });
          chainedTailFramePath = tail.absolutePath;
          chainedTailFrameAssetId = tail.asset.id;
          chainedCount += 1;
        }

        const existingItemRefs =
          item.referencePaths && typeof item.referencePaths === "object"
            ? (item.referencePaths as Record<string, string>)
            : {};
        const mergedArgs: Record<string, unknown> = {
          providerId: args.providerId,
          mode: args.mode,
          durationSec: args.durationSec,
          resolution: args.resolution,
          aspectRatio: args.aspectRatio,
          draftOnly: args.draftOnly,
          stage: args.stage,
          allowFallback: args.allowFallback ?? true,
          registerAsAsset: args.registerAsAsset,
          bindToShotProp: args.bindToShotProp,
          persistDefaults: args.persistDefaults,
          persistSeed: args.persistSeed,
          projectDir: args.projectDir,
          outputDir: args.outputDir,
          ...item,
          ...(chainedTailFramePath
            ? {
                mode: typeof item.mode === "string" ? item.mode : "i2v",
                firstFrameRefPath: chainedTailFramePath,
                referencePaths: {
                  ...existingItemRefs,
                  first_frame: chainedTailFramePath,
                },
              }
            : {}),
        };
        let lastErr: unknown;
        let attempts = 0;
        for (let attempt = 0; attempt <= maxRetries; attempt++) {
          attempts = attempt + 1;
          try {
            const out = await runHandlers.diffusion_video!(projectId, mergedArgs);
            const payload = (out.data ?? {}) as Record<string, unknown>;
            const assetObj = payload.asset as { id?: string } | undefined;
            recordItem({
              index: idx,
              ...(shotId ? { shotId } : {}),
              ...(depShotId ? { dependsOnShotId: depShotId } : {}),
              ok: true,
              ...(typeof payload.jobId === "string" ? { jobId: payload.jobId } : {}),
              ...(typeof payload.outputPath === "string" ? { outputPath: payload.outputPath } : {}),
              ...(assetObj?.id ? { assetId: assetObj.id } : {}),
              ...(payload.cacheHit === true ? { cacheHit: true } : {}),
              ...(chainedTailFrameAssetId
                ? { chainedFromTailFrameAssetId: chainedTailFrameAssetId }
                : {}),
              attempts,
            });
            lastErr = undefined;
            break;
          } catch (err) {
            lastErr = err;
            if (
              err instanceof ResourceDisabledError ||
              err instanceof ResourceFallbackExhaustedError
            ) {
              break;
            }
            const msg = err instanceof Error ? err.message : String(err);
            const retryable =
              /fetch failed|econnreset|etimedout|timeout|socket hang up|\b429\b|\b50[234]\b/i.test(
                msg,
              );
            if (!retryable || attempt >= maxRetries) break;
            await new Promise((resolve) => setTimeout(resolve, 1200 * (attempt + 1)));
          }
        }
        if (lastErr !== undefined) {
          if (
            lastErr instanceof ResourceDisabledError ||
            lastErr instanceof ResourceFallbackExhaustedError
          ) {
            const maybePending = lastErr as {
              pendingApproval?: unknown;
              approvalCandidates?: unknown;
            };
            approvalRequests.push(
              maybePending.pendingApproval ?? maybePending.approvalCandidates ?? lastErr.message,
            );
          }
          recordItem({
            index: idx,
            ...(shotId ? { shotId } : {}),
            ...(depShotId ? { dependsOnShotId: depShotId } : {}),
            ok: false,
            ...(chainedTailFrameAssetId
              ? { chainedFromTailFrameAssetId: chainedTailFrameAssetId }
              : {}),
            attempts,
            error: lastErr instanceof Error ? lastErr.message : String(lastErr),
          });
        }
      };

      const waiters = new Set<() => void>();
      const notifyWaiters = () => {
        for (const wake of waiters) wake();
        waiters.clear();
      };
      const runSlot = async () => {
        while (pendingIndices.size > 0) {
          const nextIdx = pickReadyIndex();
          if (nextIdx === undefined) {
            if (inFlightIndices.size === 0) {
              // Unresolvable remaining dependencies.
              for (const orphanIdx of [...pendingIndices]) {
                pendingIndices.delete(orphanIdx);
                const depId = depByIndex.get(orphanIdx);
                const orphanShot =
                  typeof shotItems[orphanIdx]?.shotId === "string"
                    ? String(shotItems[orphanIdx]!.shotId)
                    : undefined;
                const failItem: BatchResultItem = {
                  index: orphanIdx,
                  ...(orphanShot ? { shotId: orphanShot } : {}),
                  ...(depId ? { dependsOnShotId: depId } : {}),
                  ok: false,
                  attempts: 0,
                  error: `Unresolved dependency shot '${depId ?? "unknown"}'.`,
                };
                results[orphanIdx] = failItem;
                manifestItems[itemKey(orphanIdx, orphanShot)] = failItem;
                persistManifest();
              }
              break;
            }
            await new Promise<void>((resolve) => {
              waiters.add(resolve);
            });
            continue;
          }
          inFlightIndices.add(nextIdx);
          try {
            await executeBatchIndex(nextIdx);
          } finally {
            inFlightIndices.delete(nextIdx);
            pendingIndices.delete(nextIdx);
            notifyWaiters();
          }
        }
      };
      await Promise.all(
        Array.from({ length: Math.min(concurrency, shotItems.length) }, () => runSlot()),
      );
      const succeeded = results.filter((r) => r.ok).length;
      const failed = results.length - succeeded;
      return {
        data: {
          ok: failed === 0,
          projectId,
          concurrency,
          effectiveConcurrency: concurrency,
          ...(concurrencyCappedFrom !== undefined
            ? { concurrencyCappedFrom, providerConcurrencyCap }
            : {}),
          total: results.length,
          succeeded,
          failed,
          ...(resumedCount > 0 ? { resumedCount } : {}),
          ...(chainedCount > 0 ? { chainedCount } : {}),
          ...(resolvedManifestPath ? { manifestPath: resolvedManifestPath } : {}),
          ...(approvalRequests.length > 0
            ? { approvalRequired: true, pendingApprovals: approvalRequests }
            : {}),
          results,
        },
      };
    },

    extend_clip: async (projectId, args) => {
      if (!projectId || !workspace.projectExists(projectId)) {
        throw new Error(`extend_clip requires an existing projectId (got '${projectId}').`);
      }
      const { projectDir } = workspace.getProjectPaths(projectId);
      let sourceAssetId =
        typeof args.sourceAssetId === "string" && args.sourceAssetId.trim()
          ? args.sourceAssetId.trim()
          : typeof args.assetId === "string" && args.assetId.trim()
            ? args.assetId.trim()
            : undefined;
      if (!sourceAssetId) {
        let sourceClipPath: string | undefined;
        if (typeof args.jobId === "string" && args.jobId.trim()) {
          const jobId = args.jobId.trim();
          const diffusionDir = path.join(projectDir, "diffusion");
          const ledger = new DiffusionJobLedger(diffusionDir);
          let rec = ledger.get(jobId);
          if (!rec && fs.existsSync(path.join(projectDir, "jobs.json"))) {
            rec = new DiffusionJobLedger(projectDir).get(jobId);
          }
          if (!rec?.outputPath) {
            throw new Error(`extend_clip could not find a completed clip for jobId '${jobId}'.`);
          }
          sourceClipPath = rec.outputPath;
          if (!path.isAbsolute(sourceClipPath)) {
            sourceClipPath = resolveContainedPath(projectDir, rec.outputPath);
            if (!fs.statSync(sourceClipPath, { throwIfNoEntry: false })?.isFile()) {
              sourceClipPath = resolveContainedPath(diffusionDir, rec.outputPath);
            }
          }
        } else if (typeof args.clipPath === "string" && args.clipPath.trim()) {
          sourceClipPath = path.resolve(args.clipPath.trim());
        }
        if (!sourceClipPath || !fs.statSync(sourceClipPath, { throwIfNoEntry: false })?.isFile()) {
          throw new Error(
            "extend_clip requires sourceAssetId, assetId, completed jobId, or existing clipPath.",
          );
        }
        const registeredSrc = registerAndBindDiffusionClip(
          projectId,
          projectDir,
          sourceClipPath,
          platformShortId("extsrc"),
          undefined,
          { registerAsAsset: true },
        );
        if (!registeredSrc.asset) {
          throw new Error("extend_clip failed to register source clip into project workspace.");
        }
        sourceAssetId = registeredSrc.asset.id;
      }

      const extStem = platformShortId("ext");
      const tailFrame = await extractVideoFrameAsset(workspace, projectId, {
        sourceAssetId,
        fromEndSec: 0.04,
        assetId: `${sourceAssetId}_tail_${extStem}`.slice(0, 64),
      });
      const extensionAssetId = `${sourceAssetId}_cont_${extStem}`.slice(0, 64);
      const existingRefPaths =
        args.referencePaths && typeof args.referencePaths === "object"
          ? (args.referencePaths as Record<string, string>)
          : {};
      const continuationArgs: Record<string, unknown> = {
        ...args,
        mode: "i2v",
        firstFrameRefPath: tailFrame.absolutePath,
        referencePaths: {
          ...existingRefPaths,
          first_frame: tailFrame.absolutePath,
        },
        registerAsAsset: true,
        assetId: extensionAssetId,
        bindToShotProp: undefined,
      };
      const extensionOutcome = await runHandlers.diffusion_video!(projectId, continuationArgs);
      const extData = (extensionOutcome.data ?? {}) as Record<string, unknown>;
      if (extData.queued === true) {
        return {
          data: {
            ok: true,
            extended: false,
            queued: true,
            sourceAssetId,
            tailFrameAssetId: tailFrame.asset.id,
            extensionAssetId,
            extensionResult: extData,
            note: "Continuation segment queued asynchronously; poll via diffusion_status(poll=true) and then run asset_manage(action='concat_clips') to stitch into a long-hold asset.",
          },
        };
      }
      const extAssetObj = extData.asset as { id?: string } | undefined;
      const resolvedExtAssetId = extAssetObj?.id ?? extensionAssetId;
      const crossfadeSec = typeof args.crossfadeSec === "number" ? args.crossfadeSec : 0.08;
      const outputAssetId =
        typeof args.outputAssetId === "string" && args.outputAssetId.trim()
          ? args.outputAssetId.trim()
          : `${sourceAssetId}_extended_${extStem}`.slice(0, 64);
      const stitched = concatSeamlessVideoClipsAsset(workspace, projectId, {
        sourceAssetIds: [sourceAssetId, resolvedExtAssetId],
        outputAssetId,
        crossfadeSec,
      });

      if (
        typeof args.shotId === "string" &&
        args.shotId.trim() &&
        typeof args.bindToShotProp === "string" &&
        args.bindToShotProp.trim()
      ) {
        const currentProj = workspace.loadProject(projectId);
        const targetShot = currentProj.storyboard.shots.find((s) => s.id === args.shotId);
        if (targetShot) {
          workspace.upsertShot(projectId, {
            ...targetShot,
            props: {
              ...targetShot.props,
              [args.bindToShotProp.trim()]: stitched.asset.id,
            },
          });
        }
      }

      return {
        data: {
          ok: true,
          extended: true,
          sourceAssetId,
          tailFrameAssetId: tailFrame.asset.id,
          extensionAssetId: resolvedExtAssetId,
          stitchedAsset: stitched.asset,
          durationSec: stitched.durationSec,
          width: stitched.width,
          height: stitched.height,
          fps: stitched.fps,
          crossfadeSec: stitched.crossfadeSec,
          extensionJobId: extData.jobId,
        },
      };
    },
  };
  return runHandlers;
}
