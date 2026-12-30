import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { z } from "zod";
import {
  loadProjectDiffusionDefaults,
  readDiffusionDefaults,
} from "../../../../../../platform/config/diffusionDefaultsStore.js";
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
import { computeFullJitterBackoffMs } from "../../../../../../platform/core/httpResilience.js";
import {
  acquireSharedProviderSlot,
  classifyProviderNodeFailure,
  getSharedProviderInFlight,
  isSharedProviderDegraded,
  markSharedProviderDegraded,
  markSharedProviderHealthy,
  type ProviderPoolNode,
  ProviderPoolTracker,
  selectLeastUtilizedProvider,
} from "../../../../../../platform/core/providerPool.js";
import { resolveContainedPath } from "../../../shared/paths.js";
import { styleBibleToProjectBible } from "../../../shared/promptBridge.js";
import {
  type DiffusionCriticGateResult,
  runClipVisualCriticGate,
  runKeyframeVisualCriticGate,
  shouldRunClipVisualCritic,
  shouldRunKeyframeVisualCritic,
} from "../../../video-diffusion/criticGate.js";
import {
  resolveEffectiveDiffusionParams,
  resolvePreferredProviderId,
  withDiffusionProviderFallback,
} from "../../../video-diffusion/diffusionDefaults.js";
import {
  assertDiffusionBudget,
  assertNoSilentT2vDowngrade,
  buildDiffusionCacheKeyForRun,
  computeDraftFinalConsistencySummary,
  type DiffusionBudgetConfig,
  isDraftClipRole,
  isReferenceSheetRole,
  listDisabledVideoApprovalCandidates,
  normalizeReferenceUrls,
  resolveDiffusionPromptPackage,
  resolveTargetVideoProvider,
  stageDiffusionReferences,
} from "../../../video-diffusion/diffusionService.js";
import {
  DiffusionJobLedger,
  type DiffusionJobRecord,
  hashText,
  isDiffusionJobCacheEligible,
} from "../../../video-diffusion/jobLedger.js";
import {
  classifyVideoProviderFailure,
  defaultVideoGenProviderRegistry,
  VideoGenExecutionError,
} from "../../../video-diffusion/videoGenRegistry.js";
import type { MediaToolOutcome } from "../context.js";
import { handleInFlightDiffusionResume } from "./diffusionInFlightResume.js";
import {
  compareCandidates,
  createRunState,
  type DiffusionRunData,
  type DiffusionRunState,
  hasAcceptedDiffusionJob,
  isAmbiguousDiffusionError,
  isDiffusionInFlight,
  maxQualityRetriesFor,
  type QualityVerifySummary,
  queuedDiffusionJobData,
  STALE_ORPHAN_MS,
  updateDiffusionCompletionEvidence,
  updateDiffusionRecord,
  verifyGeneratedDiffusionClip,
  writebackRunDefaults,
} from "./diffusionRunTypes.js";
import type {
  DiffusionRunHandlerContext,
  DiffusionRuntimeSupport,
} from "./diffusionRuntimeSupport.js";

export function createDiffusionSingleRun(
  ctx: DiffusionRunHandlerContext,
  runtime: DiffusionRuntimeSupport,
) {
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

  const runDiffusionVideo = async (
    projectId: string,
    args: Record<string, unknown>,
    runState: DiffusionRunState,
    deferPolling = false,
  ): Promise<MediaToolOutcome> => {
    const registeredProjectDir = runtime.getRegisteredProjectDir(projectId);
    const { rootDir: outDir, projectDir } = runtime.resolveDiffusionOutput(
      args,
      registeredProjectDir,
      "media_produce(diffusion_video)",
    );
    const defaultsProjectDir = registeredProjectDir ?? projectDir;
    fs.mkdirSync(outDir, { recursive: true });
    const ledger = new DiffusionJobLedger(outDir);
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "af-media-diff-"));
    const inputsDir = path.join(workDir, "inputs");
    const stagingDir = path.join(workDir, "staging");
    fs.mkdirSync(inputsDir, { recursive: true });
    fs.mkdirSync(stagingDir, { recursive: true });
    const internalJobId = platformShortId("diff");
    const abortController = new AbortController();
    const signal = runState.signal
      ? AbortSignal.any([abortController.signal, runState.signal])
      : abortController.signal;
    activeDiffusionControllers.set(internalJobId, abortController);
    let releaseLease: (() => void) | undefined;
    let awaitingSubmission = false;
    try {
      signal.throwIfAborted();
      releaseLease = runtime.startLease("diffusion_video", internalJobId);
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
      const sourceRefPaths = { ...explicitRefPaths };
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
      const shotId = typeof args.shotId === "string" ? args.shotId.trim() || undefined : undefined;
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
          Object.assign(sourceRefPaths, newRefPaths);
        }
      }
      const configuredVideoProviders = readLegacyConfig().videoProviders;
      const preferredProvider = resolvePreferredProviderId({
        providers: configuredVideoProviders,
        defaults: defaultsData,
        projectDir: defaultsProjectDir,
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
      const resolutionFallback =
        runState.resolutionFallbackFrom &&
        configuredVideoProviders.find(
          (candidate) =>
            candidate.id !== runState.resolutionFallbackFrom &&
            candidate.enabled &&
            !isToolDisabled(candidate.id) &&
            candidate.modes.includes(provisionalResolvedMode) &&
            (!effectiveWorkRef || candidate.supportsDraftToFinal !== false) &&
            (!runState.resolution ||
              !candidate.supportedResolutions?.length ||
              candidate.supportedResolutions.includes(runState.resolution)) &&
            (provisionalDuration === undefined ||
              (provisionalDuration >=
                (candidate.minDurationSec ?? candidate.durationRangeSec?.[0] ?? 0) &&
                provisionalDuration <= (candidate.durationRangeSec?.[1] ?? Infinity) &&
                (!candidate.supportedDurations?.length ||
                  candidate.supportedDurations.some(
                    (duration) => Math.abs(duration - provisionalDuration) <= 0.01,
                  )))),
        );
      const resolvedProvider = resolveTargetVideoProvider(
        configuredVideoProviders,
        resolutionFallback ? resolutionFallback.id : preferredProvider.providerId,
        provisionalResolvedMode,
        {
          durationSec: provisionalDuration,
          resolution:
            runState.resolution ??
            (typeof args.resolution === "string"
              ? (args.resolution as VideoResolution)
              : undefined),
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
        ...(typeof args.providerId === "string" && !resolutionFallback
          ? { providerId: args.providerId }
          : {}),
        ...(!resolutionFallback && typeof args.model === "string" && args.model.trim()
          ? { model: args.model.trim() }
          : {}),
        ...(typeof args.mode === "string" ? { mode: args.mode as VideoGenMode } : {}),
        ...(typeof args.durationSec === "number" ? { durationSec: args.durationSec } : {}),
        ...(typeof args.aspectRatio === "string" && args.aspectRatio.trim()
          ? { aspectRatio: args.aspectRatio.trim() }
          : {}),
        ...(runState.resolution
          ? { resolution: runState.resolution }
          : typeof args.resolution === "string"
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
        ...(!resolutionFallback && typeof args.workflowId === "string" && args.workflowId.trim()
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
        projectDir: defaultsProjectDir,
        useProviderModelDefaults: Boolean(resolutionFallback),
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
      const effectiveDiffPrompt = runState.repairPrompt
        ? `${finalPromptPkg.positivePrompt} ${runState.repairPrompt}`
        : finalPromptPkg.positivePrompt;
      const effectiveDiffNegative = finalPromptPkg.negativePrompt;
      const effectiveProviderId = resolvedProvider.id;
      const selectedModule = deferPolling
        ? providerRegistry.resolveForProvider(resolvedProvider)
        : undefined;
      const submitOnly =
        !!selectedModule?.pollStatus &&
        (selectedModule.id !== "mcp-video-default" || !!resolvedProvider.mcpStatusToolName?.trim());
      const verifyCompletedClip = async (
        job: DiffusionJobRecord,
        clipPath: string,
        serverIgnoredFirstFrame?: boolean,
      ) => {
        if (args.skipVerify === true) return { job };
        const anchored = job.mode !== "t2v";
        const ignoredFirstFrame =
          anchored &&
          (serverIgnoredFirstFrame === true ||
            job.sampleInfo?.serverIgnoredFirstFrame === true ||
            (job.verifySummary as QualityVerifySummary | undefined)?.serverIgnoredFirstFrame ===
              true);
        const summary = await verifyGeneratedDiffusionClip({
          clipPath,
          outputDir: path.join(outDir, "verify-strips"),
          job,
          strictResolution:
            (job.stage === "final" && args.strictResolution !== false) ||
            args.strictResolution === true ||
            typeof args.expectedHeight === "number",
          requireSingleTake: args.requireSingleTake === true,
          expectedHeight: typeof args.expectedHeight === "number" ? args.expectedHeight : undefined,
          firstFrameRefPath: anchored
            ? (inputArtifacts.first_frame ?? inputArtifacts.subject_image)?.stagedInputPath
            : undefined,
          lastFrameRefPath:
            job.mode === "first_last" ? inputArtifacts.last_frame?.stagedInputPath : undefined,
          serverIgnoredFirstFrame: ignoredFirstFrame,
        });
        return {
          job: updateDiffusionCompletionEvidence(
            ledger,
            job,
            {
              verifySummary: summary,
              verifiedAt: summary.checkedAt,
              ...(!summary.passed || summary.resolutionDowngraded ? { cacheEligible: false } : {}),
            },
            ignoredFirstFrame,
          ),
          lastVerifySummary: summary,
        };
      };
      const deferCandidateAcceptance = (
        outcome: MediaToolOutcome,
        accept: () => Record<string, unknown>,
      ): MediaToolOutcome => {
        runState.acceptCandidate.set(outcome, () => ({
          ...outcome,
          data: { ...(outcome.data as Record<string, unknown>), ...accept() },
        }));
        return outcome;
      };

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
      const runClipCriticIfEnabled = async (
        job: DiffusionJobRecord,
        verifySummary: QualityVerifySummary | undefined,
        keyframeReviewRef?: DiffusionJobRecord["keyframeReviewRef"],
      ): Promise<{ job: DiffusionJobRecord; clipCritic?: DiffusionCriticGateResult }> => {
        if (!shouldRunClipVisualCritic(args)) {
          return {
            job: keyframeReviewRef
              ? updateDiffusionCompletionEvidence(ledger, job, { keyframeReviewRef })
              : job,
            clipCritic: {
              status: "skipped_disabled",
              roleInstance: "video_clip_critic",
              skippedReason: "enableClipVisualCritic=false",
            },
          };
        }
        const clipCritic = await runClipVisualCriticGate({
          repoRoot,
          dataRoot,
          workspace,
          projectId,
          projectDir: defaultsProjectDir,
          readLegacyConfig,
          shot: targetShot,
          shotId: job.shotId,
          prompt: effectiveDiffPrompt,
          job,
          stripPath: verifySummary?.stripPath,
          anchorPaths: [
            (inputArtifacts.first_frame ?? inputArtifacts.subject_image)?.stagedInputPath,
            inputArtifacts.last_frame?.stagedInputPath,
          ],
          qcPassed: verifySummary?.passed,
          signal,
        });
        const nextJob =
          clipCritic.visualReviewRef || keyframeReviewRef
            ? updateDiffusionCompletionEvidence(ledger, job, {
                ...(clipCritic.visualReviewRef
                  ? { visualReviewRef: clipCritic.visualReviewRef }
                  : {}),
                ...(keyframeReviewRef ? { keyframeReviewRef } : {}),
              })
            : job;
        return { job: nextJob, clipCritic };
      };
      if (args.skipCache !== true && args.forceResubmit !== true && !runState.resume) {
        const cached = ledger.findCachedCompleted(cacheKey);
        const cachedPath = cached?.outputPath;
        if (cached && cachedPath && isDiffusionJobCacheEligible(cached)) {
          const shouldReverifyCache =
            args.skipVerify !== true &&
            (!cached.verifySummary ||
              cached.stage === "final" ||
              maxQualityRetriesFor(args) > 0 ||
              args.strictResolution === true ||
              args.requireSingleTake === true ||
              typeof args.expectedHeight === "number");
          const checked = shouldReverifyCache
            ? await verifyCompletedClip(cached, cachedPath)
            : {
                job: cached,
                lastVerifySummary: cached.verifySummary as QualityVerifySummary | undefined,
              };
          if (isDiffusionJobCacheEligible(checked.job)) {
            return deferCandidateAcceptance(
              {
                data: {
                  cacheHit: true,
                  jobId: cached.jobId,
                  outputPath: cachedPath,
                  defaultsWriteback: {
                    ok: true,
                    providerId: cached.providerId,
                    updatedFields: [],
                    skippedFields: [],
                    skippedReason: "cache_hit",
                  },
                  ...checked,
                },
              },
              () =>
                runtime.registerAndBindDiffusionClip(
                  projectId,
                  registeredProjectDir,
                  cachedPath,
                  cached.jobId,
                  cached.durationSec,
                  args,
                ),
            );
          }
        }
      }

      const idempotencyKey = hashText(JSON.stringify([project.id, shotId, cacheKey]));
      const reuseActiveJob = (job: DiffusionJobRecord): MediaToolOutcome => ({
        data: { ...queuedDiffusionJobData(job), resumedInFlight: true },
      });
      const resumed = await handleInFlightDiffusionResume({
        ledger,
        runState,
        cacheKey,
        shotId,
        effectiveStage,
        args,
        dataRoot,
        activeDiffusionControllers,
        configuredVideoProviders,
        providerRegistry,
        outDir,
        effectiveNoWatermark,
        pollTimeoutSecVal,
        availableRefRoles,
        signal,
        defaultsProjectDir,
        approvedDraft,
        projectId,
        registeredProjectDir,
        deferPolling,
        runtime,
        verifyCompletedClip,
        runClipCriticIfEnabled,
        deferCandidateAcceptance,
      });
      if (resumed) return resumed;

      if (runState.resume) throw new Error("Diffusion job disappeared before finalization.");
      if (runState.attempts >= runState.maxAttempts) {
        throw new Error("Diffusion maxTotalAttemptsPerShot exhausted.");
      }

      const budget =
        args.budget && typeof args.budget === "object"
          ? (args.budget as DiffusionBudgetConfig)
          : undefined;
      assertDiffusionBudget(ledger, {
        shotId,
        stage: effectiveStage,
        durationSec: effectiveDurationSec,
        budget,
      });

      const outputFilename =
        typeof args.outputFilename === "string" && args.outputFilename.trim()
          ? args.outputFilename.trim()
          : `${internalJobId}.mp4`;
      const targetOutputPath = path.join(outDir, path.basename(outputFilename));

      const firstFrameSource = sourceRefPaths.first_frame ?? sourceRefPaths.subject_image;
      const lastFrameSource = sourceRefPaths.last_frame;
      const reservationMetadata = {
        idempotencyKey,
        firstFrameRefPath: firstFrameSource ? path.resolve(firstFrameSource) : undefined,
        lastFrameRefPath: lastFrameSource ? path.resolve(lastFrameSource) : undefined,
        sourceProjectId: projectId || undefined,
      };
      const baseRecord: DiffusionJobRecord = {
        ...reservationMetadata,
        jobId: internalJobId,
        shotId,
        providerId: effectiveProviderId,
        model: effectiveModel,
        mode: effectiveMode,
        stage: effectiveStage,
        resolution: effectiveResolution,
        durationSec: effectiveDurationSec,
        aspectRatio: effectiveAspectRatio,
        seed: effectiveSeed,
        workflowId: effectiveWorkflowId,
        promptHash: hashText(effectiveDiffPrompt),
        negativePromptHash: effectiveDiffNegative ? hashText(effectiveDiffNegative) : undefined,
        prompt: effectiveDiffPrompt,
        ...(effectiveDiffNegative ? { negativePrompt: effectiveDiffNegative } : {}),
        refHashes,
        cacheKey,
        workRef: effectiveWorkRef,
        sourceDraftJobId: approvedDraft?.jobId,
        targetOutputPath,
        submittedAtMs,
        writebackContext: resolvedParams.writebackContext,
        status: "queued",
        createdAt: now,
        updatedAt: now,
      };
      signal.throwIfAborted();
      if (shotId && args.forceResubmit !== true) {
        const reservation = ledger.reserveShotJob(baseRecord);
        if (!reservation.reserved) return reuseActiveJob(reservation.job);
      } else {
        ledger.upsert(baseRecord);
      }
      awaitingSubmission = true;

      const keyframeDecision = shouldRunKeyframeVisualCritic(
        args,
        targetShot,
        loadedProject?.storyboard,
      );
      const cachedOnlyKeyframe = args.keyframeCriticMode === "cached_only";
      const keyframeCritic: DiffusionCriticGateResult =
        keyframeDecision.run && !runState.repairPrompt
          ? await runKeyframeVisualCriticGate({
              repoRoot,
              dataRoot,
              workspace,
              projectId,
              projectDir: defaultsProjectDir,
              readLegacyConfig,
              shot: targetShot,
              shotId,
              prompt: effectiveDiffPrompt,
              keyShotReasons: keyframeDecision.keyShotReasons,
              cachedOnly: cachedOnlyKeyframe,
              anchorPaths: [
                (inputArtifacts.first_frame ?? inputArtifacts.subject_image)?.stagedInputPath,
                inputArtifacts.last_frame?.stagedInputPath,
              ],
              signal,
            })
          : {
              status: "skipped_disabled",
              roleInstance: "video_keyframe_critic",
              skippedReason: runState.repairPrompt ? "quality_repair" : keyframeDecision.reason,
            };
      const keyframeCriticSummary = {
        status: keyframeCritic.status,
        reviewId: keyframeCritic.reviewId,
        ...(keyframeCritic.cacheHit !== undefined ? { cacheHit: keyframeCritic.cacheHit } : {}),
        ...(keyframeCritic.durationMs !== undefined
          ? { durationMs: keyframeCritic.durationMs }
          : {}),
        verdict: keyframeCritic.verdict,
        keyShotReasons: keyframeDecision.keyShotReasons,
        error: keyframeCritic.error?.slice(0, 1000),
        skippedReason: keyframeCritic.skippedReason,
      };
      const saveRunMetadata = () =>
        updateDiffusionRecord(ledger, baseRecord, (current) => ({
          ...current,
          ...reservationMetadata,
          keyframeCriticSummary,
          ...(keyframeCritic.visualReviewRef
            ? { keyframeReviewRef: keyframeCritic.visualReviewRef }
            : {}),
        }));
      saveRunMetadata();
      if (
        args.allowUnapprovedKeyframe !== true &&
        (keyframeCritic.status === "error" ||
          keyframeCritic.status === "locked" ||
          (keyframeCritic.status === "executed" && keyframeCritic.verdict === "revise"))
      ) {
        ledger.markCancelled(
          internalJobId,
          keyframeCriticSummary.error ?? "Keyframe critic requested revision.",
        );
        return {
          data: {
            blocked: true,
            keyframeGateBlocked: true,
            keyShotReasons: keyframeDecision.keyShotReasons,
            keyframeCritic,
          },
        };
      }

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
          shotId,
          durationSec: effectiveDurationSec,
          aspectRatio: effectiveAspectRatio,
          model: effectiveModel,
          seed: effectiveSeed,
          draftOnly: effectiveDraftOnly,
          resolution: effectiveResolution,
          stage: effectiveStage,
          poll: submitOnly ? false : typeof args.poll === "boolean" ? args.poll : undefined,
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
          motionDirection: typeof motionDirectionVal === "string" ? motionDirectionVal : undefined,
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
          projectDir: defaultsProjectDir,
          ledgerJobId: internalJobId,
          // Count every adapter submission against the same transport and quality budget.
          maxRetries: 0,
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
      let fallbackFromProviderId = resolutionFallback ? runState.resolutionFallbackFrom : undefined;
      const canFallbackEnabled = args.allowFallback === true;
      let transportRetries = 0;
      try {
        while (true) {
          signal.throwIfAborted();
          runState.attempts += 1;
          task.parameters.providerId = activeProviderId;
          task.parameters.model = activeModel;
          if (fallbackFromProviderId !== undefined && effectiveProviderId !== activeProviderId) {
            task.parameters.workflowId = undefined;
          }
          try {
            const execute = async () => {
              if (ledger.get(internalJobId)?.status === "cancelled") {
                abortController.abort();
              }
              signal.throwIfAborted();
              awaitingSubmission = false;
              const execution = diffusionAdapter.executeTask({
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
                  attemptNumber: runState.attempts,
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
                signal,
              });
              try {
                return await execution;
              } finally {
                // The adapter writes its own job record, including on submission acknowledgement.
                saveRunMetadata();
              }
            };
            res = await (fallbackFromProviderId !== undefined
              ? withDiffusionProviderFallback(activeProviderId, execute)
              : execute());
            break;
          } catch (runErr) {
            const persisted = ledger.get(internalJobId);
            if (
              signal.aborted ||
              runErr instanceof ResourceDisabledError ||
              hasAcceptedDiffusionJob(runErr) ||
              isAmbiguousDiffusionError(runErr) ||
              persisted?.needsReconcile ||
              persisted?.providerJobId
            ) {
              throw runErr;
            }
            const errMsg = runErr instanceof Error ? runErr.message : String(runErr);
            const details = runErr instanceof VideoGenExecutionError ? runErr.details : undefined;
            const classified = classifyVideoProviderFailure({
              errorMessage: errMsg,
              stdout: details?.stdout,
              stderr: details?.stderr,
              operationKind: "submit",
            });
            const retryable = details?.errorCode
              ? (details.retryableOnSubmit ??
                (details.errorCode === "RATE_LIMITED" && details.retryable === true))
              : classified.retryable;
            if (runState.attempts >= runState.maxAttempts) throw runErr;
            const queueStalled = /\bUPSTREAM_(?:QUEUE|RUNNING)_STALLED\b/i.test(errMsg);
            if (retryable && transportRetries < runState.transportRetries && !queueStalled) {
              const backoffMs = computeFullJitterBackoffMs(transportRetries, {
                baseMs: 500,
                maxMs: 10_000,
              });
              await sleep(
                Math.max(
                  backoffMs,
                  (details?.retryAfterSec ?? classified.retryAfterSec ?? 0) * 1000,
                ),
                undefined,
                { signal },
              );
              transportRetries += 1;
              continue;
            }
            attemptedEnabledProviders.push({ id: activeProviderId, error: errMsg });
            if (!canFallbackEnabled) throw runErr;
            if (deferPolling && (retryable || queueStalled)) throw runErr;
            const nextEnabled = configuredVideoProviders.find(
              (candidate) =>
                !triedProviderIds.has(candidate.id) &&
                candidate.enabled &&
                !isToolDisabled(candidate.id) &&
                candidate.modes.includes(effectiveMode) &&
                (!effectiveResolution ||
                  candidate.supportedResolutions?.includes(effectiveResolution) !== false) &&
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
            const nextModule = providerRegistry.resolveForProvider(nextEnabled);
            task.parameters.poll =
              deferPolling &&
              nextModule.pollStatus &&
              (nextModule.id !== "mcp-video-default" || nextEnabled.mcpStatusToolName?.trim())
                ? false
                : args.poll;
          }
        }
      } catch (error) {
        if (signal.aborted) {
          if (!awaitingSubmission && abortController.signal.aborted) {
            ledger.markCancelled(internalJobId, "Cancelled by user.");
          }
          throw error;
        }
        const genErr = error instanceof VideoGenExecutionError ? error : undefined;
        const persistedBefore = ledger.get(internalJobId) ?? baseRecord;
        const providerStatus = genErr?.details.providerStatus;
        const needsReconcile =
          genErr?.details.needsReconcile ||
          persistedBefore.needsReconcile ||
          (isAmbiguousDiffusionError(error) &&
            providerStatus !== "failed" &&
            !persistedBefore.providerJobId);
        const isInFlight =
          providerStatus === "queued" ||
          providerStatus === "running" ||
          (providerStatus !== "failed" &&
            Boolean(persistedBefore.providerJobId) &&
            (persistedBefore.status === "queued" ||
              persistedBefore.status === "running" ||
              isAmbiguousDiffusionError(error)));
        if (isInFlight && (deferPolling || args.poll === false)) {
          const queuedRecord: typeof baseRecord = {
            ...persistedBefore,
            status: providerStatus === "queued" ? "queued" : "running",
            cacheKey,
            targetOutputPath,
            ...(genErr?.details.jobId ? { providerJobId: genErr.details.jobId } : {}),
            ...(genErr?.details.workRef ? { workRef: genErr.details.workRef } : {}),
            ...(genErr?.details.providerId ? { providerId: genErr.details.providerId } : {}),
            ...(needsReconcile ? { needsReconcile: true } : {}),
            updatedAt: new Date().toISOString(),
          };
          delete queuedRecord.error;
          const savedQueued = ledger.upsert(queuedRecord);
          return {
            data: {
              ...queuedDiffusionJobData(savedQueued),
              paramSources: resolvedParams.paramSources,
              ...(resolvedParams.modeFallbackReason
                ? { modeFallbackReason: resolvedParams.modeFallbackReason }
                : {}),
              ...(resolvedParams.envOverrideHint
                ? { envOverrideHint: resolvedParams.envOverrideHint }
                : {}),
            },
          };
        }
        const nextStatus = isInFlight
          ? providerStatus === "queued"
            ? "queued"
            : "running"
          : "failed";
        ledger.upsert({
          ...persistedBefore,
          status: nextStatus,
          cacheKey,
          targetOutputPath,
          ...(genErr?.details.jobId ? { providerJobId: genErr.details.jobId } : {}),
          ...(genErr?.details.workRef ? { workRef: genErr.details.workRef } : {}),
          ...(genErr?.details.providerId ? { providerId: genErr.details.providerId } : {}),
          ...(needsReconcile ? { needsReconcile: true } : {}),
          error: error instanceof Error ? error.message.slice(0, 1000) : String(error),
          updatedAt: new Date().toISOString(),
        });
        throw error;
      }
      const primaryOutput = res.submission.outputs[0];
      const outMeta = (primaryOutput?.metadata ?? {}) as Record<string, unknown>;
      const outputProviderId =
        typeof outMeta.providerId === "string" ? outMeta.providerId : undefined;
      if (outMeta.serverIgnoredFirstFrame === true) {
        runtime.recordIgnoredFirstFrame(
          outputProviderId ?? ledger.get(internalJobId)?.providerId ?? baseRecord.providerId,
          defaultsProjectDir,
        );
      }
      if (primaryOutput?.kind === "delegation_receipt") {
        const delegatedRecord = ledger.upsert({
          ...(ledger.get(internalJobId) ?? baseRecord),
          status: "queued",
          updatedAt: new Date().toISOString(),
        });
        return {
          data: {
            delegated: true,
            jobId: delegatedRecord.jobId,
            job: delegatedRecord,
            keyframeCritic: delegatedRecord.keyframeCriticSummary,
            submission: res.submission,
          },
        };
      }
      const stagedFile = path.join(stagingDir, primaryOutput!.stagedRelativePath);
      const finalPath = path.join(outDir, path.basename(stagedFile));
      fs.copyFileSync(stagedFile, finalPath);
      const generationFinishedAt = new Date().toISOString();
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
        providerId: outputProviderId ?? persisted.providerId,
        providerJobId: typeof outMeta.jobId === "string" ? outMeta.jobId : persisted.providerJobId,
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
        ...(typeof effectiveNoWatermark === "boolean" ? { noWatermark: effectiveNoWatermark } : {}),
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
      const checked = await verifyCompletedClip(
        updateDiffusionCompletionEvidence(
          ledger,
          committed.job,
          { generationFinishedAt },
          outMeta.serverIgnoredFirstFrame === true,
        ),
        finalPath,
        outMeta.serverIgnoredFirstFrame === true,
      );
      const critiqued = await runClipCriticIfEnabled(
        checked.job,
        checked.lastVerifySummary,
        keyframeCritic.visualReviewRef,
      );
      const clipBlocked =
        checked.lastVerifySummary?.passed === false || critiqued.clipCritic?.verdict === "revise";
      const candidate: MediaToolOutcome = {
        data: {
          ...checked,
          job: critiqued.job,
          keyframeCritic,
          ...(critiqued.clipCritic ? { clipCritic: critiqued.clipCritic } : {}),
          jobId: critiqued.job.jobId,
          outputPath: finalPath,
          cacheHit: false,
          ...(fallbackFromProviderId
            ? { fallbackFrom: fallbackFromProviderId, attempts: attemptedEnabledProviders }
            : {}),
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
          ...(consistencySummary ? { consistencySummary } : {}),
          submission: res.submission,
        },
      };
      return deferCandidateAcceptance(candidate, () => {
        const writebackContext =
          critiqued.job.providerId === resolvedProvider.id
            ? resolvedParams.writebackContext
            : critiqued.job.writebackContext;
        const defaultsWriteback = writebackRunDefaults({
          dataRoot,
          projectDir: defaultsProjectDir,
          persistGlobalDefaults: args.persistGlobalDefaults === true,
          sourceProjectId: projectId || undefined,
          sourceJobId: critiqued.job.jobId,
          job: critiqued.job,
          provider: configuredVideoProviders.find(
            (provider) => provider.id === committed.job.providerId,
          ),
          resolvedModel,
          resolvedSeed,
          writebackContext:
            clipBlocked && writebackContext
              ? { ...writebackContext, persistDefaults: false }
              : writebackContext,
          allowDowngradeDefault: args.allowDowngradeDefault === true,
        });
        const completedRecord = ledger.attachDefaultsWriteback(internalJobId, defaultsWriteback);
        if (
          completedRecord.shotId &&
          !clipBlocked &&
          isDiffusionJobCacheEligible(completedRecord)
        ) {
          ledger.supersedeOlderActiveJobs(completedRecord.shotId, completedRecord.jobId, {
            minAgeMs: STALE_ORPHAN_MS,
          });
        }
        const { asset: registeredAsset, linkedMode } = clipBlocked
          ? {}
          : runtime.registerAndBindDiffusionClip(
              projectId,
              registeredProjectDir,
              finalPath,
              completedRecord.jobId,
              completedRecord.durationSec,
              args,
            );
        return {
          ...(registeredAsset ? { asset: registeredAsset, linkedMode } : {}),
          defaultsWriteback,
          job: completedRecord,
        };
      });
    } catch (error) {
      if (awaitingSubmission) {
        ledger.markCancelled(
          internalJobId,
          error instanceof Error ? error.message.slice(0, 1000) : String(error),
        );
      } else if (!signal.aborted) {
        const accepted = ledger.get(internalJobId);
        if (accepted?.providerJobId || accepted?.needsReconcile) {
          throw new VideoGenExecutionError(error instanceof Error ? error.message : String(error), {
            ...(error instanceof VideoGenExecutionError ? error.details : {}),
            providerId: accepted.providerId,
            jobId: accepted.providerJobId,
            needsReconcile: accepted.needsReconcile,
          });
        }
      }
      throw error;
    } finally {
      activeDiffusionControllers.delete(internalJobId);
      try {
        releaseLease?.();
      } finally {
        fs.rmSync(workDir, { recursive: true, force: true });
      }
    }
  };

  const withQualityRepair = async (
    projectId: string,
    args: Record<string, unknown>,
    state: DiffusionRunState,
    firstOutcome?: MediaToolOutcome,
  ): Promise<MediaToolOutcome> => {
    const maxRetries = maxQualityRetriesFor(args);
    let outcome = firstOutcome ?? (await runDiffusionVideo(projectId, args, state));
    let best: { outcome: MediaToolOutcome; summary: QualityVerifySummary } | undefined;
    let qualityRepairAttempts = 0;
    let qualityRepairError: string | undefined;
    const promptLocks = new Set<string>();
    while (true) {
      const { lastVerifySummary: summary, job } = outcome.data as DiffusionRunData;
      if (summary && (!best || compareCandidates(summary, best.summary) < 0)) {
        best = { outcome, summary };
      }
      if (
        !summary?.retryable ||
        qualityRepairAttempts >= maxRetries ||
        state.attempts >= state.maxAttempts
      )
        break;

      if (summary.resolutionDowngraded) {
        const resolution = job?.resolution;
        promptLocks.add(
          resolution
            ? `Native ${resolution} output at the requested aspect ratio. Preserve native resolution without downscaling.`
            : "Render at the requested native resolution and aspect ratio without downscaling.",
        );
        if (args.allowFallback === true && !state.resolutionFallbackFrom) {
          state.resolutionFallbackFrom = job?.providerId;
          state.resolution = resolution;
        }
      }
      if (summary.anchorDropped || summary.serverIgnoredFirstFrame) {
        promptLocks.add(
          "Use the supplied first-frame image as the exact opening frame and preserve its subject, pose, and composition.",
        );
      }
      if (args.requireSingleTake === true && (summary.sceneChangeCount ?? 0) > 0) {
        promptLocks.add("continuous single-take, zero jump cuts");
      }
      if (summary.frozenFrameAlert) {
        promptLocks.add("Maintain visible subject or camera motion throughout the clip.");
      }
      if (summary.blankFrames || summary.corruptClip) {
        promptLocks.add(
          "Render a complete, uninterrupted clip with visible content in every frame.",
        );
      }
      state.repairPrompt = [...promptLocks].join(" ");
      qualityRepairAttempts += 1;
      try {
        // Keep each clip at its own path so its ledger hash and verification evidence stay valid.
        outcome = await runDiffusionVideo(
          projectId,
          {
            ...args,
            skipCache: true,
            outputFilename: undefined,
            forceResubmit: args.forceResubmit === true,
          },
          state,
        );
        if (isDiffusionInFlight(outcome.data as DiffusionRunData)) break;
      } catch (error) {
        state.signal?.throwIfAborted();
        qualityRepairError = error instanceof Error ? error.message : String(error);
        break;
      }
    }
    state.signal?.throwIfAborted();
    const winner = best?.outcome ?? outcome;
    const selected = state.acceptCandidate.get(winner)?.() ?? winner;
    if (maxRetries === 0) return selected;
    return {
      ...selected,
      data: {
        ...(selected.data as Record<string, unknown>),
        qualityRepairAttempts,
        ...(qualityRepairError ? { qualityRepairError } : {}),
      },
    };
  };

  const diffusionVideo = async (
    projectId: string,
    args: Record<string, unknown>,
    parentSignal?: AbortSignal,
  ): Promise<MediaToolOutcome> => {
    const run = async (signal?: AbortSignal): Promise<MediaToolOutcome> => {
      signal?.throwIfAborted();
      const configuredProviders = readLegacyConfig().videoProviders;
      const output = runtime.resolveDiffusionOutput(
        args,
        runtime.getRegisteredProjectDir(projectId),
        "media_produce(diffusion_video)",
      );
      const explicitProviderId =
        typeof args.providerId === "string" && args.providerId.trim()
          ? args.providerId.trim()
          : undefined;
      const preferredId =
        explicitProviderId ??
        (output.projectDir
          ? loadProjectDiffusionDefaults(output.projectDir).activeVideoProviderId
          : undefined) ??
        readDiffusionDefaults(dataRoot).activeVideoProviderId;
      const primary = preferredId
        ? configuredProviders.find((entry) => entry.id === preferredId)
        : configuredProviders.find((entry) => entry.enabled && !isToolDisabled(entry.id));
      const poolMembers = primary?.failoverGroup
        ? configuredProviders.filter(
            (entry) =>
              entry.enabled &&
              !isToolDisabled(entry.id) &&
              entry.failoverGroup === primary.failoverGroup,
          )
        : [];
      const poolNodes: ProviderPoolNode[] = poolMembers.map((entry) => ({
        id: entry.id,
        maxConcurrency: entry.maxConcurrency ?? (entry.kind === "http_api" ? 2 : 8),
        isDefault: entry.isDefault,
        failoverGroup: entry.failoverGroup,
      }));
      const canPoolFailover = poolNodes.length > 1 && args.allowFallback !== false;
      if (!canPoolFailover) {
        return withQualityRepair(projectId, args, createRunState(args, signal));
      }

      const tracker = new ProviderPoolTracker(poolNodes);
      const ledger = new DiffusionJobLedger(output.rootDir);
      const tried = new Set<string>();
      let lastError: unknown;
      while (tried.size < poolNodes.length) {
        signal?.throwIfAborted();
        const eligible = poolNodes.filter((n) => !tried.has(n.id));
        let chosen: ProviderPoolNode | undefined;
        if (tried.size === 0 && explicitProviderId) {
          chosen = eligible.find((n) => n.id === explicitProviderId);
        } else {
          chosen =
            selectLeastUtilizedProvider(eligible, {
              getInFlight: (id) => getSharedProviderInFlight("video", id),
              isDegraded: (id) => isSharedProviderDegraded("video", id).degraded,
              requireCapacity: false,
              remoteActiveCountByProvider: ledger.countActiveByProvider(),
            }) ?? eligible[0];
        }
        if (!chosen) break;
        tried.add(chosen.id);
        const releaseSlot = acquireSharedProviderSlot("video", chosen.id);
        tracker.recordAttempt(chosen.id);
        const attemptArgs: Record<string, unknown> = {
          ...args,
          providerId: chosen.id,
          ...(explicitProviderId && chosen.id !== explicitProviderId ? { model: undefined } : {}),
          allowFallback: false,
        };
        try {
          const outcome = await withQualityRepair(
            projectId,
            attemptArgs,
            createRunState(attemptArgs, signal),
          );
          markSharedProviderHealthy("video", chosen.id);
          tracker.recordSuccess(chosen.id);
          if (!tracker.hasFailoverOrDegradation()) return outcome;
          return {
            ...outcome,
            data: {
              ...(outcome.data as Record<string, unknown>),
              ...tracker.buildSummary(),
            },
          };
        } catch (error) {
          lastError = error;
          if (signal?.aborted || error instanceof ResourceDisabledError) throw error;
          const nodeFailure = classifyProviderNodeFailure(error);
          const canRetryOnPeer =
            nodeFailure.isNodeFailure &&
            !hasAcceptedDiffusionJob(error) &&
            !isAmbiguousDiffusionError(error);
          if (nodeFailure.isNodeFailure) {
            markSharedProviderDegraded(
              "video",
              chosen.id,
              nodeFailure.reason,
              nodeFailure.cooldownMs,
            );
          }
          tracker.recordFailure(chosen.id, nodeFailure.reason, nodeFailure.isNodeFailure);
          const remaining = poolNodes.filter((n) => !tried.has(n.id));
          if (!canRetryOnPeer || remaining.length === 0) throw error;
          const peer =
            selectLeastUtilizedProvider(remaining, {
              getInFlight: (id) => getSharedProviderInFlight("video", id),
              isDegraded: (id) => isSharedProviderDegraded("video", id).degraded,
              requireCapacity: false,
              remoteActiveCountByProvider: ledger.countActiveByProvider(),
            }) ?? remaining[0]!;
          tracker.recordFailover({
            itemKey:
              typeof args.shotId === "string" && args.shotId.trim()
                ? args.shotId.trim()
                : "diffusion_video",
            fromProviderId: chosen.id,
            toProviderId: peer.id,
            reason: nodeFailure.reason,
            stage: "submit",
          });
        } finally {
          releaseSlot();
        }
      }
      throw lastError ?? new Error("All video providers in failoverGroup failed.");
    };
    return args.async === true
      ? runtime.startAsync("diffusion_video", projectId, args, run, parentSignal)
      : run(parentSignal);
  };

  return { runDiffusionVideo, withQualityRepair, diffusionVideo };
}

export type DiffusionSingleRun = ReturnType<typeof createDiffusionSingleRun>;
