import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { z } from "zod";
import {
  loadProjectDiffusionDefaults,
  readDiffusionDefaults,
  recordObservedServerIgnoredFirstFrame,
  resolveDiffusionDefaultsPath,
  resolveProjectDiffusionDefaultsPath,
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
import {
  listActiveJobLeases,
  removeActiveJobLease,
  writeActiveJobLease,
} from "../../../../../../platform/core/activeJobs.js";
import { platformShortId, sha256FileStream } from "../../../../../../platform/core/hash.js";
import { computeFullJitterBackoffMs } from "../../../../../../platform/core/httpResilience.js";
import { resolveDomainOutputRoot } from "../../../../../../platform/core/projectRoots.js";
import {
  acquireSharedProviderSlot,
  classifyProviderNodeFailure,
  getSharedProviderInFlight,
  isSharedProviderDegraded,
  isUpstreamMissingJobError,
  markSharedProviderDegraded,
  markSharedProviderHealthy,
  type ProviderPoolNode,
  ProviderPoolTracker,
  selectLeastUtilizedProvider,
} from "../../../../../../platform/core/providerPool.js";
import { PersistedWorkerJobManager } from "../../../../../../platform/roles/shared/asyncJobs.js";
import { verifyClipFile } from "../../../shared/clipVerify.js";
import {
  concatSeamlessVideoClipsAsset,
  extractVideoFrameAsset,
} from "../../../shared/mediaEdit.js";
import { probeMedia } from "../../../shared/mediaProbe.js";
import { resolveContainedPath } from "../../../shared/paths.js";
import { styleBibleToProjectBible } from "../../../shared/promptBridge.js";
import { withProjectDirLock } from "../../../shared/workspace.js";
import { runThreeStageDiffusionBatch } from "../../../video-diffusion/batchScheduler.js";
import {
  type DiffusionCriticGateResult,
  runClipVisualCriticGate,
  runKeyframeVisualCriticGate,
  shouldRunClipVisualCritic,
  shouldRunKeyframeVisualCritic,
} from "../../../video-diffusion/criticGate.js";
import {
  highestSupportedResolution,
  resolveEffectiveDiffusionParams,
  resolvePreferredProviderId,
  withDiffusionProviderFallback,
  writebackDiffusionDefaults,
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
  tryWritebackDiffusionDefaults,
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
  type VideoGenJobResult,
} from "../../../video-diffusion/videoGenRegistry.js";
import type { MediaToolOutcome } from "../context.js";
import type { MediaProduceHandlerContext } from "./shared.js";

const RESOLUTION_HEIGHT: Record<VideoResolution, number> = {
  "480p": 480,
  "720p": 720,
  "1080p": 1080,
  "4k": 2160,
};
const STALE_ORPHAN_MS = 120_000;

type QualityVerifySummary = NonNullable<DiffusionJobRecord["verifySummary"]> & {
  resolutionDowngraded?: boolean;
  frozenFrameAlert?: boolean;
  anchorDropped?: boolean;
  blankFrames?: boolean;
  corruptClip?: boolean;
  resolutionOk?: boolean;
  fidelityScore?: number;
  frozenRatio?: number;
  flickerScore?: number;
  sceneChangeCount?: number;
  serverIgnoredFirstFrame?: boolean;
  retryable: boolean;
};

type DiffusionRunData = {
  job?: DiffusionJobRecord;
  jobId?: string;
  outputPath?: string;
  queued?: boolean;
  resumedInFlight?: boolean;
  status?: string;
  lastVerifySummary?: QualityVerifySummary;
};

function isDiffusionInFlight(data: DiffusionRunData): boolean {
  const status = data.status ?? data.job?.status;
  return (
    !data.outputPath &&
    (data.resumedInFlight === true ||
      data.queued === true ||
      status === "queued" ||
      status === "running")
  );
}

export { isUpstreamMissingJobError };

type DiffusionRunState = {
  attempts: number;
  maxAttempts: number;
  transportRetries: number;
  signal?: AbortSignal;
  resume?: { jobId: string; queried: VideoGenJobResult };
  repairPrompt?: string;
  resolutionFallbackFrom?: string;
  resolution?: VideoResolution;
  acceptCandidate: WeakMap<MediaToolOutcome, () => MediaToolOutcome>;
};

function optionalCount(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : fallback;
}

function maxQualityRetriesFor(args: Record<string, unknown>): number {
  return args.autoRepairOnVerifyFail === true
    ? Math.min(2, Math.max(0, optionalCount(args.maxQualityRetries, 0)))
    : 0;
}

function createRunState(
  args: Record<string, unknown>,
  signal?: AbortSignal,
  defaultTransportRetries = 0,
): DiffusionRunState {
  const transportRetries = Math.min(
    3,
    Math.max(0, optionalCount(args.maxRetries, defaultTransportRetries)),
  );
  return {
    attempts: 0,
    transportRetries,
    maxAttempts: Math.max(
      1,
      optionalCount(
        args.maxTotalAttemptsPerShot,
        1 + transportRetries + maxQualityRetriesFor(args) + (args.allowFallback === true ? 1 : 0),
      ),
    ),
    signal,
    acceptCandidate: new WeakMap(),
  };
}

function isAmbiguousDiffusionError(error: unknown): boolean {
  if (error instanceof VideoGenExecutionError) {
    const { details } = error;
    if (
      details.needsReconcile ||
      details.errorCode === "TIMEOUT" ||
      details.errorCode === "UNKNOWN_SUBMIT_STATE" ||
      details.providerStatus === "queued" ||
      details.providerStatus === "running"
    )
      return true;
    if (details.errorCode || details.providerStatus === "failed") return false;
  }
  if (!(error instanceof Error)) return false;
  return (
    /\bneedsReconcile\b/i.test(error.message) ||
    classifyVideoProviderFailure({ errorMessage: error.message, operationKind: "submit" })
      .needsReconcile === true
  );
}

function hasAcceptedDiffusionJob(error: unknown): boolean {
  return error instanceof VideoGenExecutionError && Boolean(error.details.jobId);
}

function queuedDiffusionJobData(job: DiffusionJobRecord) {
  return {
    queued: true,
    jobId: job.jobId,
    ...(job.providerJobId ? { providerJobId: job.providerJobId } : {}),
    targetOutputPath: job.targetOutputPath ?? job.outputPath,
    keyframeCritic: job.keyframeCriticSummary,
    job,
  };
}

function compareCandidates(a: QualityVerifySummary, b: QualityVerifySummary): number {
  const ascending = (left: number, right: number) => (left < right ? -1 : Number(left > right));
  return (
    a.blockingIssues.length - b.blockingIssues.length ||
    Number(b.resolutionOk === true) - Number(a.resolutionOk === true) ||
    (b.fidelityScore ?? -1) - (a.fidelityScore ?? -1) ||
    ascending(a.frozenRatio ?? Infinity, b.frozenRatio ?? Infinity) ||
    ascending(a.flickerScore ?? Infinity, b.flickerScore ?? Infinity)
  );
}

function updateDiffusionRecord(
  ledger: DiffusionJobLedger,
  job: DiffusionJobRecord,
  update: (current: DiffusionJobRecord) => DiffusionJobRecord,
): DiffusionJobRecord {
  for (let attempt = 0; ; attempt += 1) {
    const snapshot = ledger.read();
    const index = snapshot.jobs.findIndex((entry) => entry.jobId === job.jobId);
    const current = snapshot.jobs[index];
    if (!current) return job;
    const updated = update(current);
    if (updated === current) return current;
    snapshot.jobs[index] = updated;
    try {
      ledger.write(snapshot, { expectedRevision: snapshot.revision });
      return ledger.get(job.jobId) ?? updated;
    } catch (error) {
      if (
        attempt >= 4 ||
        !(error instanceof Error) ||
        !error.message.startsWith("Diffusion ledger revision conflict:")
      )
        throw error;
    }
  }
}

export function updateDiffusionCompletionEvidence(
  ledger: DiffusionJobLedger,
  job: DiffusionJobRecord,
  evidence: Pick<
    DiffusionJobRecord,
    | "generationFinishedAt"
    | "cacheEligible"
    | "verifySummary"
    | "verifiedAt"
    | "visualReviewRef"
    | "keyframeReviewRef"
  >,
  serverIgnoredFirstFrame?: boolean,
): DiffusionJobRecord {
  return updateDiffusionRecord(ledger, job, (current) => {
    if (current.status !== "completed" || current.outputSha256 !== job.outputSha256) {
      return current;
    }
    return {
      ...current,
      ...evidence,
      generationFinishedAt: current.generationFinishedAt ?? evidence.generationFinishedAt,
      ...(serverIgnoredFirstFrame
        ? {
            sampleInfo: { ...current.sampleInfo, serverIgnoredFirstFrame: true },
          }
        : {}),
    };
  });
}

function writebackRunDefaults(
  input: Parameters<typeof tryWritebackDiffusionDefaults>[0] & {
    projectDir?: string;
    persistGlobalDefaults?: boolean;
    sourceProjectId?: string;
    sourceJobId: string;
  },
): ReturnType<typeof tryWritebackDiffusionDefaults> {
  const ctx = input.writebackContext ?? input.job.writebackContext;
  if (!ctx?.persistDefaults || input.job.status !== "completed") {
    return tryWritebackDiffusionDefaults(input);
  }
  if (!input.projectDir && !input.persistGlobalDefaults && input.sourceProjectId) {
    return {
      ok: true,
      providerId: ctx.providerId,
      updatedFields: [],
      skippedFields: [],
      skippedReason: "missing_project_dir",
    };
  }
  try {
    return writebackDiffusionDefaults({
      dataRoot: input.dataRoot,
      projectDir: input.projectDir,
      persistGlobalDefaults: input.persistGlobalDefaults,
      sourceProjectId: input.sourceProjectId,
      sourceJobId: input.sourceJobId,
      jobId: input.job.jobId,
      providerId: ctx.providerId,
      stage: ctx.stage,
      submittedAtMs: ctx.submittedAtMs,
      patch: {
        ...ctx.patch,
        ...(input.resolvedModel && !ctx.patch.model ? { model: input.resolvedModel } : {}),
        ...(input.resolvedSeed !== undefined && ctx.patch.seed === undefined
          ? { seed: input.resolvedSeed }
          : {}),
      },
      isDraftToFinal: ctx.isDraftToFinal,
      persistSeed: ctx.persistSeed,
      allowDowngradeDefault: input.allowDowngradeDefault,
      minFinalResolution: input.provider
        ? (highestSupportedResolution(input.provider) ??
          input.provider.defaultFinalResolution ??
          "1080p")
        : undefined,
    });
  } catch (error) {
    return {
      ok: false,
      providerId: ctx.providerId,
      updatedFields: [],
      skippedFields: [],
      warning: `Defaults write-back skipped due to store error (video job remains completed): ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

async function verifyGeneratedDiffusionClip(input: {
  clipPath: string;
  outputDir: string;
  job: DiffusionJobRecord;
  strictResolution: boolean;
  requireSingleTake: boolean;
  expectedHeight?: number;
  firstFrameRefPath?: string;
  lastFrameRefPath?: string;
  serverIgnoredFirstFrame?: boolean;
}): Promise<QualityVerifySummary> {
  const { clipPath, job } = input;
  try {
    const report = await verifyClipFile({
      clipPath,
      expectedDurationSec: job.durationSec,
      requireSingleTake: input.requireSingleTake,
      firstFrameRefPath: input.firstFrameRefPath,
      lastFrameRefPath: input.lastFrameRefPath,
      strictFirstFrameAnchor: true,
      outputDir: input.outputDir,
    });
    const blockingIssues = [...report.blockingIssues];
    const warnings = [...report.warnings];
    const targetHeight = job.resolution && RESOLUTION_HEIGHT[job.resolution];
    const minHeight = input.expectedHeight ?? (targetHeight ? Math.round(targetHeight * 0.9) : 0);
    const resolutionDowngraded = minHeight > 0 && report.probe.height < minHeight;
    if (resolutionDowngraded) {
      const message = `Clip height ${report.probe.height}px is below the required minimum ${minHeight}px.`;
      (input.strictResolution ? blockingIssues : warnings).push(message);
    }
    const frozenFrameAlert =
      report.stripReport?.frozenFrameAlert === true ||
      (report.temporal.frozenRatio >= 0.8 && report.probe.durationSec >= 1);
    if (report.stripReport?.frozenFrameAlert === true) {
      blockingIssues.push("All sampled frames are visually identical.");
    }
    if (input.serverIgnoredFirstFrame) {
      blockingIssues.push("Provider reported ignoring the first-frame anchor.");
    }
    const anchorDropped =
      input.serverIgnoredFirstFrame === true ||
      report.anchorDropped === true ||
      report.anchorAlignment.some((anchor) => !anchor.aligned);
    const blankFrames = report.stripReport?.hasBlockingAlert === true;
    const corruptClip =
      report.probe.fileSizeBytes === 0 ||
      report.probe.width <= 0 ||
      report.probe.height <= 0 ||
      report.probe.durationSec <= 0;
    return {
      passed: blockingIssues.length === 0,
      blockingIssues,
      warnings,
      jitterAlert: report.temporal.jitterAlert,
      flickerAlert: report.temporal.flickerAlert,
      stripPath: report.stripPath,
      clipSha256: job.outputSha256,
      checkedAt: report.checkedAt,
      resolutionDowngraded,
      resolutionOk: !resolutionDowngraded,
      fidelityScore: report.firstFrameFidelityScore,
      frozenRatio: report.temporal.frozenRatio,
      flickerScore: report.temporal.flickerScore,
      sceneChangeCount: report.temporal.sceneChangeCount,
      serverIgnoredFirstFrame: input.serverIgnoredFirstFrame,
      frozenFrameAlert,
      anchorDropped,
      blankFrames,
      corruptClip,
      retryable:
        (input.strictResolution && resolutionDowngraded) ||
        frozenFrameAlert ||
        anchorDropped ||
        (input.requireSingleTake && report.temporal.sceneChangeCount > 0) ||
        blankFrames ||
        corruptClip,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const { cmd, stderr } = (error ?? {}) as { cmd?: string; stderr?: string };
    // Tool and reference-file failures do not justify a paid re-generation.
    const corruptClip =
      message.startsWith("No video stream found in clip:") ||
      (cmd?.includes(clipPath) === true &&
        /invalid data found when processing input|moov atom not found|error (?:while )?decoding|invalid nal unit|corrupt decoded frame/i.test(
          stderr ?? "",
        ));
    return {
      passed: false,
      blockingIssues: [`Clip verification failed: ${message.slice(0, 400)}`],
      warnings: [],
      clipSha256: job.outputSha256,
      checkedAt: new Date().toISOString(),
      corruptClip,
      retryable: corruptClip,
    };
  }
}

export function createProduceDiffusionRunHandlers(
  ctx: MediaProduceHandlerContext & { jobManager?: PersistedWorkerJobManager },
): Record<
  string,
  (
    projectId: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ) => Promise<MediaToolOutcome>
> {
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
  const jobManager = ctx.jobManager ?? new PersistedWorkerJobManager(dataRoot);
  const getRegisteredProjectDir = (projectId: string) =>
    projectId && workspace.projectExists(projectId)
      ? workspace.getProjectPaths(projectId).projectDir
      : undefined;
  const resolveDiffusionOutput = (
    args: Record<string, unknown>,
    registeredProjectDir: string | undefined,
    toolName: string,
  ) =>
    resolveDomainOutputRoot({
      dataRoot,
      repoRoot,
      toolName,
      projectDir: typeof args.projectDir === "string" ? args.projectDir : undefined,
      outputDir: typeof args.outputDir === "string" ? args.outputDir : undefined,
      registeredProjectDir,
      subDir: "diffusion",
    });
  const startLease = (kind: "diffusion_video" | "diffusion_batch", jobId: string) => {
    const key = { domain: "video", kind, jobId };
    const refresh = () => writeActiveJobLease(dataRoot, { ...key, status: "running" });
    refresh();
    const heartbeat = setInterval(() => {
      try {
        refresh();
      } catch {
        // The next heartbeat can refresh a lease after a transient write failure.
      }
    }, 30_000);
    heartbeat.unref();
    return () => {
      clearInterval(heartbeat);
      removeActiveJobLease(dataRoot, key);
    };
  };
  const recordIgnoredFirstFrame = (providerId: string, projectDir?: string): void => {
    try {
      recordObservedServerIgnoredFirstFrame(
        projectDir
          ? resolveProjectDiffusionDefaultsPath(projectDir)
          : resolveDiffusionDefaultsPath(dataRoot),
        providerId,
        true,
      );
    } catch {
      // Generation can continue if the observation cannot be persisted.
    }
  };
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

  const runDiffusionVideo = async (
    projectId: string,
    args: Record<string, unknown>,
    runState: DiffusionRunState,
    deferPolling = false,
  ): Promise<MediaToolOutcome> => {
    const registeredProjectDir = getRegisteredProjectDir(projectId);
    const { rootDir: outDir, projectDir } = resolveDiffusionOutput(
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
      releaseLease = startLease("diffusion_video", internalJobId);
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
                registerAndBindDiffusionClip(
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
      {
        // Pass 1: Reap stale local orphans only after ruling out ambiguous remote submissions.
        const resumeRecord = runState.resume && ledger.get(runState.resume.jobId);
        const activeMatches = runState.resume
          ? resumeRecord
            ? [resumeRecord]
            : []
          : ledger
              .list()
              .filter(
                (entry) =>
                  (entry.cacheKey === cacheKey ||
                    (shotId !== undefined &&
                      entry.shotId === shotId &&
                      entry.stage === effectiveStage)) &&
                  (entry.status === "running" ||
                    entry.status === "queued" ||
                    (entry.status === "failed" && entry.needsReconcile === true)),
              );
        for (const existing of activeMatches) {
          if (runState.resume || args.forceResubmit === true || existing.providerJobId) continue;
          if (existing.needsReconcile === true) {
            throw new VideoGenExecutionError(
              `Diffusion job '${existing.jobId}' needsReconcile. Reconcile or cancel it before resubmitting, or pass forceResubmit: true.`,
              { providerId: existing.providerId, needsReconcile: true },
            );
          }
          const updatedMs = Date.parse(existing.updatedAt);
          if (
            !activeDiffusionControllers.has(existing.jobId) &&
            Number.isFinite(updatedMs) &&
            Date.now() - updatedMs > STALE_ORPHAN_MS &&
            !listActiveJobLeases(dataRoot, { domain: "video" }).some(
              (lease) => lease.kind === "diffusion_video" && lease.jobId === existing.jobId,
            )
          ) {
            const updated = updateDiffusionRecord(ledger, existing, (current) =>
              current.updatedAt === existing.updatedAt &&
              !current.providerJobId &&
              !current.needsReconcile &&
              (current.status === "running" || current.status === "queued")
                ? {
                    ...current,
                    status: "failed",
                    error: "Stale local diffusion job without a provider job ID or live lease.",
                    updatedAt: new Date().toISOString(),
                  }
                : current,
            );
            if (updated.status === "running" || updated.status === "queued") {
              return reuseActiveJob(updated);
            }
          } else if (shotId || existing.status === "running") {
            return reuseActiveJob(existing);
          }
        }

        // Pass 2: Resume active in-flight remote jobs with providerJobId instead of double-billing.
        for (const existing of activeMatches) {
          if (!existing.providerJobId) continue;
          if (!runState.resume && args.forceResubmit === true && existing.cacheKey !== cacheKey) {
            continue;
          }
          if (
            existing.status === "cancelled" ||
            (existing.status === "completed" && existing.outputPath)
          ) {
            return {
              data: { jobId: existing.jobId, job: existing, outputPath: existing.outputPath },
            };
          }

          if (
            !runState.resume &&
            args.forceResubmit !== true &&
            (existing.cacheKey !== cacheKey || deferPolling || args.poll === false)
          ) {
            return reuseActiveJob(existing);
          }

          const existingProvider = configuredVideoProviders.find(
            (provider) =>
              provider.id === existing.providerId &&
              provider.enabled &&
              !isToolDisabled(provider.id),
          );
          const existingMod =
            existingProvider && providerRegistry.resolveForProvider(existingProvider);
          const resumeTargetPath =
            existing.outputPath ??
            existing.targetOutputPath ??
            path.join(outDir, `${existing.jobId}.mp4`);
          if (runState.resume || (existingProvider && existingMod?.pollStatus)) {
            let queried: VideoGenJobResult;
            try {
              queried =
                runState.resume?.queried ??
                (await existingMod!.pollStatus!(
                  existingProvider!,
                  existing.providerJobId,
                  process.env,
                  resumeTargetPath,
                  {
                    noWatermark: effectiveNoWatermark === true || existing.noWatermark === true,
                    signal,
                    timeoutMs:
                      Math.min(600, Math.max(1, optionalCount(pollTimeoutSecVal, 120))) * 1000,
                    mode: existing.mode,
                    submittedAtMs:
                      existing.submittedAtMs ??
                      (Number.isFinite(Date.parse(existing.createdAt))
                        ? Date.parse(existing.createdAt)
                        : undefined),
                    requestedResolution: existing.resolution,
                    hasFirstFrame:
                      availableRefRoles.includes("first_frame") ||
                      availableRefRoles.includes("subject_image"),
                  },
                ));
            } catch (error) {
              signal.throwIfAborted();
              if (!isUpstreamMissingJobError(error)) {
                throw new VideoGenExecutionError(
                  error instanceof Error ? error.message : String(error),
                  {
                    ...(error instanceof VideoGenExecutionError ? error.details : {}),
                    providerId: existing.providerId,
                    jobId: existing.providerJobId,
                  },
                );
              }
              const message = error instanceof Error ? error.message : String(error);
              ledger.updateFromPoll(existing.jobId, {
                status: "failed",
                needsReconcile: false,
                error: `Upstream job missing/expired (404): ${message}`,
              });
              continue;
            }
            if (queried.serverIgnoredFirstFrame === true) {
              recordIgnoredFirstFrame(existing.providerId, defaultsProjectDir);
            }
            const fileReady =
              queried.outputPath &&
              fs.statSync(queried.outputPath, { throwIfNoEntry: false })?.isFile()
                ? queried.outputPath
                : undefined;
            if (queried.status === "succeeded" && fileReady) {
              const generationFinishedAt = new Date().toISOString();
              const outputSha256 = sha256FileStream(fileReady).sha256;
              const resolvedModel = queried.model ?? existing.model;
              const consistencySummary = await computeDraftFinalConsistencySummary(
                approvedDraft,
                existing.stage,
                fileReady,
              );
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
                ...(consistencySummary ? { consistencySummary } : {}),
                draftVerdict:
                  existing.stage === "draft" ? (existing.draftVerdict ?? "pending") : undefined,
              });
              if (committed.skippedBecauseCancelled) {
                return {
                  data: { cancelled: true, jobId: committed.job.jobId, job: committed.job },
                };
              }
              const checked = await verifyCompletedClip(
                updateDiffusionCompletionEvidence(
                  ledger,
                  committed.job,
                  { generationFinishedAt },
                  queried.serverIgnoredFirstFrame,
                ),
                fileReady,
                queried.serverIgnoredFirstFrame,
              );
              const critiqued = await runClipCriticIfEnabled(
                checked.job,
                checked.lastVerifySummary,
              );
              const clipBlocked =
                checked.lastVerifySummary?.passed === false ||
                critiqued.clipCritic?.verdict === "revise";
              const candidate = {
                data: {
                  ...checked,
                  job: critiqued.job,
                  ...(critiqued.clipCritic ? { clipCritic: critiqued.clipCritic } : {}),
                  cacheHit: false,
                  resumedInFlight: true,
                  jobId: critiqued.job.jobId,
                  providerJobId: critiqued.job.providerJobId,
                  outputPath: fileReady,
                  ...(consistencySummary ? { consistencySummary } : {}),
                },
              };
              return deferCandidateAcceptance(candidate, () => {
                let finalJob = critiqued.job;
                const wb = writebackRunDefaults({
                  dataRoot,
                  projectDir: defaultsProjectDir,
                  persistGlobalDefaults: args.persistGlobalDefaults === true,
                  sourceProjectId: projectId || undefined,
                  sourceJobId: existing.jobId,
                  job: finalJob,
                  provider: existingProvider,
                  resolvedModel,
                  resolvedSeed: queried.seed ?? finalJob.seed,
                  writebackContext:
                    clipBlocked && finalJob.writebackContext
                      ? { ...finalJob.writebackContext, persistDefaults: false }
                      : undefined,
                  allowDowngradeDefault: args.allowDowngradeDefault === true,
                });
                finalJob = ledger.attachDefaultsWriteback(existing.jobId, wb);
                if (finalJob.shotId && !clipBlocked && isDiffusionJobCacheEligible(finalJob)) {
                  ledger.supersedeOlderActiveJobs(finalJob.shotId, finalJob.jobId, {
                    minAgeMs: STALE_ORPHAN_MS,
                  });
                }
                const resumedBound = clipBlocked
                  ? {}
                  : registerAndBindDiffusionClip(
                      projectId,
                      registeredProjectDir,
                      fileReady,
                      finalJob.jobId,
                      finalJob.durationSec,
                      args,
                    );
                return {
                  ...(resumedBound.asset
                    ? { asset: resumedBound.asset, linkedMode: resumedBound.linkedMode }
                    : {}),
                  defaultsWriteback: wb,
                  job: finalJob,
                };
              });
            }
            if (queried.status === "failed") {
              const needsReconcile = args.forceResubmit !== true && queried.needsReconcile === true;
              ledger.updateFromPoll(existing.jobId, {
                status: "failed",
                needsReconcile,
                error: queried.logs ?? "Remote provider job failed during in-flight resume poll.",
              });
              if (runState.resume || needsReconcile) {
                throw new VideoGenExecutionError(queried.logs ?? "Remote diffusion job failed.", {
                  providerId: existing.providerId,
                  jobId: existing.providerJobId,
                  providerStatus: "failed",
                  needsReconcile,
                });
              }
              continue;
            }
            if (!runState.resume && args.forceResubmit === true) continue;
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
            return reuseActiveJob({ ...updated.job, targetOutputPath: resumeTargetPath });
          }

          return reuseActiveJob({ ...existing, targetOutputPath: resumeTargetPath });
        }
      }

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
            const queueStalled = /\bUPSTREAM_QUEUE_STALLED\b/i.test(errMsg);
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
        recordIgnoredFirstFrame(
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
          : registerAndBindDiffusionClip(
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

  const startAsync = (
    kind: "diffusion_video" | "diffusion_batch",
    projectId: string,
    args: Record<string, unknown>,
    run: (signal: AbortSignal, jobId: string) => Promise<MediaToolOutcome>,
    parentSignal?: AbortSignal,
  ): MediaToolOutcome => {
    parentSignal?.throwIfAborted();
    const queued = jobManager.createJob({
      projectId: projectId || "media-direct",
      domain: "video",
      role: kind,
      executorId:
        typeof args.providerId === "string" && args.providerId.trim() ? args.providerId : "auto",
    });
    const job = jobManager.startJob(queued, async (signal) => {
      const { data } = await run(
        parentSignal ? AbortSignal.any([signal, parentSignal]) : signal,
        queued.jobId,
      );
      return { outputMeta: { result: data } };
    });
    return { data: { async: true, job } };
  };

  const runHandlers: Record<
    string,
    (
      projectId: string,
      args: Record<string, unknown>,
      signal?: AbortSignal,
    ) => Promise<MediaToolOutcome>
  > = {
    diffusion_video: async (projectId, args, parentSignal) => {
      const run = async (signal?: AbortSignal): Promise<MediaToolOutcome> => {
        signal?.throwIfAborted();
        const configuredProviders = readLegacyConfig().videoProviders;
        const output = resolveDiffusionOutput(
          args,
          getRegisteredProjectDir(projectId),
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
        ? startAsync("diffusion_video", projectId, args, run, parentSignal)
        : run(parentSignal);
    },

    diffusion_batch: async (projectId, args, parentSignal) => {
      parentSignal?.throwIfAborted();
      const shotItems = Array.isArray(args.shots)
        ? (args.shots as Array<Record<string, unknown>>)
        : [];
      if (shotItems.length === 0) {
        throw new Error("media_produce(diffusion_batch) requires a non-empty 'shots' array.");
      }
      const registeredBatchProjectDir = getRegisteredProjectDir(projectId);
      const batchDefaultsDir =
        registeredBatchProjectDir ??
        (typeof args.projectDir === "string" ? args.projectDir : undefined);
      const configuredProviders = readLegacyConfig().videoProviders;
      const explicitProviderId =
        typeof args.providerId === "string" && args.providerId.trim()
          ? args.providerId.trim()
          : undefined;
      const targetProviderId =
        explicitProviderId ??
        (batchDefaultsDir
          ? loadProjectDiffusionDefaults(batchDefaultsDir).activeVideoProviderId
          : undefined) ??
        readDiffusionDefaults(dataRoot).activeVideoProviderId;
      const targetProvider = targetProviderId
        ? configuredProviders.find((entry) => entry.id === targetProviderId)
        : configuredProviders.find((entry) => entry.enabled && !isToolDisabled(entry.id));
      const failoverGroupMembers = targetProvider?.failoverGroup
        ? configuredProviders.filter(
            (entry) =>
              entry.enabled &&
              !isToolDisabled(entry.id) &&
              entry.failoverGroup === targetProvider.failoverGroup,
          )
        : [];
      const poolProviders =
        failoverGroupMembers.length > 1 && (!explicitProviderId || args.allowFallback !== false)
          ? failoverGroupMembers
          : targetProvider
            ? [targetProvider]
            : [];
      const poolNodes: ProviderPoolNode[] = poolProviders.map((entry) => ({
        id: entry.id,
        maxConcurrency: entry.maxConcurrency ?? (entry.kind === "http_api" ? 2 : 8),
        isDefault: entry.isDefault,
        failoverGroup: entry.failoverGroup,
      }));
      const useMultiProviderPool = poolNodes.length > 1;
      const strictPrimaryId =
        useMultiProviderPool && explicitProviderId ? targetProvider?.id : undefined;
      const targetCap =
        targetProvider?.maxConcurrency ?? (targetProvider?.kind === "http_api" ? 2 : 8);
      const totalPoolCap = useMultiProviderPool
        ? poolNodes.reduce((sum, node) => sum + node.maxConcurrency, 0)
        : targetCap;
      const providerConcurrencyCap = strictPrimaryId ? targetCap : Math.max(1, totalPoolCap);
      const defaultRequested = Math.min(32, providerConcurrencyCap || 5);
      const requestedConcurrency = Math.max(
        1,
        Math.min(
          32,
          typeof args.concurrency === "number" ? Math.floor(args.concurrency) : defaultRequested,
        ),
      );
      const concurrency = Math.max(1, Math.min(requestedConcurrency, providerConcurrencyCap));
      const concurrencyCappedFrom =
        requestedConcurrency > concurrency ? requestedConcurrency : undefined;
      const poolTracker = new ProviderPoolTracker(poolNodes);
      const batchEffectiveMaxConcurrency = strictPrimaryId
        ? Math.max(
            concurrency,
            Math.min(
              32,
              poolNodes.reduce((sum, node) => sum + node.maxConcurrency, 0),
            ),
          )
        : concurrency;

      interface BatchResultItem {
        index: number;
        shotId?: string;
        dependsOnShotId?: string;
        ok: boolean;
        inFlight?: boolean;
        jobId?: string;
        outputPath?: string;
        assetId?: string;
        cacheHit?: boolean;
        keyframeCritic?: DiffusionJobRecord["keyframeCriticSummary"];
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
      let resumedCount = 0;
      let chainedCount = 0;

      const runBatch = async (signal?: AbortSignal, batchId = platformShortId("diff-batch")) => {
        const releaseLease = startLease("diffusion_batch", batchId);
        try {
          const active = new Map<
            number,
            {
              args: Record<string, unknown>;
              job: DiffusionJobRecord;
              deadline: number;
            }
          >();
          const executeBatchIndex = async (idx: number, assignedProviderId?: string) => {
            const item = shotItems[idx]!;
            const shotId =
              typeof item.shotId === "string" && item.shotId.trim()
                ? item.shotId.trim()
                : undefined;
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
            const useAssignedPoolNode =
              useMultiProviderPool &&
              typeof assignedProviderId === "string" &&
              !(typeof item.providerId === "string" && item.providerId.trim());
            const mergedArgs: Record<string, unknown> = {
              providerId: useAssignedPoolNode ? assignedProviderId : args.providerId,
              mode: args.mode,
              durationSec: args.durationSec,
              resolution: args.resolution,
              aspectRatio: args.aspectRatio,
              draftOnly: args.draftOnly,
              stage: args.stage,
              allowFallback: useMultiProviderPool ? false : (args.allowFallback ?? true),
              registerAsAsset: args.registerAsAsset,
              bindToShotProp: args.bindToShotProp,
              persistDefaults: args.persistDefaults,
              persistGlobalDefaults: args.persistGlobalDefaults,
              persistSeed: args.persistSeed,
              projectDir: args.projectDir,
              outputDir: args.outputDir,
              model: useAssignedPoolNode ? undefined : args.model,
              poll: args.poll,
              pollTimeoutSec: args.pollTimeoutSec,
              maxRetries: args.maxRetries,
              maxTotalAttemptsPerShot: args.maxTotalAttemptsPerShot,
              autoRepairOnVerifyFail: args.autoRepairOnVerifyFail,
              maxQualityRetries: args.maxQualityRetries,
              strictResolution: args.strictResolution,
              requireSingleTake: args.requireSingleTake,
              skipVerify: args.skipVerify,
              enableClipVisualCritic: args.enableClipVisualCritic,
              enableKeyframeVisualCritic: args.enableKeyframeVisualCritic,
              allowUnapprovedKeyframe: args.allowUnapprovedKeyframe,
              shotRole: args.shotRole,
              budget: args.budget,
              forceResubmit: args.forceResubmit,
              ...item,
              ...(useAssignedPoolNode ? { providerId: assignedProviderId } : {}),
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
            signal?.throwIfAborted();
            const trackedProviderId =
              typeof mergedArgs.providerId === "string" && mergedArgs.providerId.trim()
                ? mergedArgs.providerId.trim()
                : assignedProviderId;
            if (trackedProviderId) poolTracker.recordAttempt(trackedProviderId);
            const state = createRunState(mergedArgs, signal, 2);
            const outcome = await runDiffusionVideo(
              projectId,
              mergedArgs,
              state,
              mergedArgs.poll !== false,
            );
            return {
              outcome,
              mergedArgs,
              state,
              chainedTailFrameAssetId,
              providerId: trackedProviderId,
            };
          };

          type Prepared = NonNullable<Awaited<ReturnType<typeof executeBatchIndex>>>;
          const submissions = new Map<number, Prepared>();
          const recordOutcome = (idx: number, entry: BatchResultItem) => {
            const item = shotItems[idx]!;
            const shotId = typeof item.shotId === "string" ? item.shotId.trim() : undefined;
            const depShotId = depByIndex.get(idx);
            const saved = {
              ...entry,
              ...(shotId ? { shotId } : {}),
              ...(depShotId ? { dependsOnShotId: depShotId } : {}),
            };
            results[idx] = saved;
            if (shotId) completedByShotId.set(shotId, saved);
            manifestItems[itemKey(idx, shotId)] = saved;
            persistManifest();
          };

          const scheduled = await runThreeStageDiffusionBatch<
            number,
            Prepared | undefined,
            VideoGenJobResult,
            void
          >({
            items: shotItems.map((_, idx) => idx),
            getItemKey: (idx) => String(idx),
            getDependsOnKey: (idx) => {
              const dep = depByIndex.get(idx);
              const parent = dep === undefined ? undefined : shotIdToIndex.get(dep);
              return parent === undefined ? undefined : String(parent);
            },
            maxConcurrency: batchEffectiveMaxConcurrency,
            pollIntervalMs: 1_000,
            signal,
            ...(useMultiProviderPool
              ? {
                  providerPool: {
                    providers: poolNodes,
                    strictPrimaryId,
                    isFailoverEligible: (error, stage) => {
                      return (
                        stage === "submit" &&
                        !hasAcceptedDiffusionJob(error) &&
                        !isAmbiguousDiffusionError(error) &&
                        classifyProviderNodeFailure(error).isNodeFailure
                      );
                    },
                    onSuccess: (idx, providerId) => {
                      if (!submissions.has(idx)) return;
                      markSharedProviderHealthy("video", providerId);
                      poolTracker.recordSuccess(providerId);
                    },
                    onFailure: (_idx, providerId, error, degraded) => {
                      const classified = classifyProviderNodeFailure(error);
                      if (classified.isNodeFailure) {
                        markSharedProviderDegraded(
                          "video",
                          providerId,
                          classified.reason,
                          classified.cooldownMs,
                        );
                      }
                      poolTracker.recordFailure(providerId, classified.reason, degraded);
                    },
                    onFailover: ({ key, fromProviderId, toProviderId, reason, stage }) => {
                      const idx = Number(key);
                      const shotId =
                        typeof shotItems[idx]?.shotId === "string"
                          ? String(shotItems[idx]!.shotId).trim()
                          : undefined;
                      poolTracker.recordFailover({
                        itemKey: shotId || `idx_${key}`,
                        fromProviderId,
                        toProviderId,
                        reason,
                        stage,
                      });
                    },
                    onBeforeRequeue: (idx) => {
                      active.delete(idx);
                      submissions.delete(idx);
                    },
                  },
                }
              : {}),
            async submit(idx, submitOptions) {
              const prepared = await executeBatchIndex(idx, submitOptions.providerId);
              if (!prepared) return { result: undefined };
              submissions.set(idx, prepared);
              const payload = prepared.outcome.data as DiffusionRunData;
              const { job } = payload;
              if (
                isDiffusionInFlight(payload) &&
                payload.resumedInFlight !== true &&
                prepared.mergedArgs.poll !== false &&
                job?.providerJobId
              ) {
                const timeoutSec = Math.min(
                  600,
                  Math.max(1, optionalCount(prepared.mergedArgs.pollTimeoutSec, 120)),
                );
                active.set(idx, {
                  args: prepared.mergedArgs,
                  job,
                  deadline: Date.now() + timeoutSec * 1000,
                });
                return { providerJobId: job.providerJobId };
              }
              return { result: prepared };
            },
            async poll(idx, providerJobId) {
              const { args: itemArgs, job, deadline } = active.get(idx)!;
              const stillRunning = () =>
                new VideoGenExecutionError(
                  "Still in flight remotely; check diffusion_status before retrying.",
                  {
                    providerId: job.providerId,
                    jobId: providerJobId,
                    providerStatus: "running",
                    needsReconcile: true,
                  },
                );
              const remaining = deadline - Date.now();
              if (remaining <= 0) return { status: "failed", error: stillRunning() };
              const target = job.targetOutputPath;
              const ledger = target ? new DiffusionJobLedger(path.dirname(target)) : undefined;
              if (ledger && ledger.get(job.jobId)?.status === "cancelled") {
                return { status: "failed", error: new Error("Diffusion job was cancelled.") };
              }
              const provider = readLegacyConfig().videoProviders.find(
                (candidate) => candidate.id === job.providerId,
              );
              const module =
                provider?.enabled && !isToolDisabled(provider.id)
                  ? providerRegistry.resolveForProvider(provider)
                  : undefined;
              if (
                !provider ||
                !module?.pollStatus ||
                (module.id === "mcp-video-default" && !provider.mcpStatusToolName?.trim())
              ) {
                return { status: "failed", error: stillRunning() };
              }
              const polled = await module.pollStatus(provider, providerJobId, process.env, target, {
                signal,
                timeoutMs: remaining,
                noWatermark: job.noWatermark === true || itemArgs.noWatermark === true,
                mode: job.mode,
                hasFirstFrame:
                  job.mode === "i2v" ||
                  job.mode === "first_last" ||
                  Boolean(job.refHashes.first_frame || job.refHashes.subject_image),
              });
              if (polled.status === "succeeded" && polled.outputPath) {
                return { status: "succeeded", result: polled };
              }
              if (polled.status === "failed") {
                ledger?.updateFromPoll(job.jobId, {
                  status: "failed",
                  error: polled.logs ?? "Remote provider job failed.",
                  needsReconcile: polled.needsReconcile ?? false,
                });
                return {
                  status: "failed",
                  error: new VideoGenExecutionError(polled.logs ?? "Remote provider job failed.", {
                    providerId: job.providerId,
                    jobId: providerJobId,
                    providerStatus: "failed",
                    needsReconcile: polled.needsReconcile,
                  }),
                };
              }
              const status = polled.status === "running" ? "running" : "queued";
              ledger?.updateFromPoll(job.jobId, {
                status,
                workRef: polled.workRef,
                model: polled.model,
              });
              return {
                status,
                retryAfterMs: (polled as VideoGenJobResult & { retryAfterMs?: number })
                  .retryAfterMs,
              };
            },
            async finalize(idx, generated) {
              const prepared = submissions.get(idx);
              if (!prepared) {
                if (results[idx]?.ok === false) throw new Error(results[idx]?.error);
                return;
              }
              const { mergedArgs, state } = prepared;
              let outcome = prepared.outcome;
              if (generated.source === "poll") {
                state.resume = { jobId: active.get(idx)!.job.jobId, queried: generated.result };
                try {
                  outcome = await runDiffusionVideo(projectId, mergedArgs, state);
                } finally {
                  delete state.resume;
                }
              }
              outcome = await withQualityRepair(projectId, mergedArgs, state, outcome);
              const payload = outcome.data as DiffusionRunData & {
                asset?: { id: string };
                cacheHit?: boolean;
              };
              const inFlight = isDiffusionInFlight(payload);
              const verifyFailed =
                payload.lastVerifySummary?.passed === false ||
                payload.job?.verifySummary?.passed === false;
              const ok = !inFlight && !!payload.outputPath && !verifyFailed;
              recordOutcome(idx, {
                index: idx,
                ok,
                ...(inFlight
                  ? {
                      inFlight,
                      error: "Still in flight remotely; check diffusion_status before retrying.",
                    }
                  : {}),
                ...(!ok && !inFlight
                  ? {
                      error: verifyFailed
                        ? "Generated clip failed verification."
                        : "Diffusion returned no completed output.",
                    }
                  : {}),
                jobId: payload.jobId,
                outputPath: payload.outputPath,
                assetId: payload.asset?.id,
                cacheHit: payload.cacheHit === true || undefined,
                keyframeCritic: payload.job?.keyframeCriticSummary,
                chainedFromTailFrameAssetId: prepared.chainedTailFrameAssetId,
                attempts: state.attempts,
              });
              if (!ok) throw new Error(results[idx]?.error);
            },
          });
          for (const entry of scheduled) {
            const idx = Number(entry.key);
            if (entry.ok || results[idx]) continue;
            const err = entry.error;
            if (
              err instanceof ResourceDisabledError ||
              err instanceof ResourceFallbackExhaustedError
            ) {
              const pending = err as { pendingApproval?: unknown; approvalCandidates?: unknown };
              approvalRequests.push(
                pending.pendingApproval ?? pending.approvalCandidates ?? err.message,
              );
            }
            const pending = active.get(idx);
            const inFlight = pending && isAmbiguousDiffusionError(err);
            recordOutcome(idx, {
              index: idx,
              ok: false,
              ...(inFlight
                ? {
                    inFlight: true,
                    jobId: pending.job.jobId,
                    keyframeCritic: pending.job.keyframeCriticSummary,
                  }
                : {}),
              attempts: submissions.get(idx)?.state.attempts ?? 0,
              error: inFlight
                ? "Still in flight remotely; check diffusion_status before retrying."
                : err instanceof Error
                  ? err.message
                  : String(err),
            });
          }
          const succeeded = results.filter((r) => r.ok).length;
          const failed = results.length - succeeded;
          const poolSummary =
            useMultiProviderPool || poolTracker.hasFailoverOrDegradation()
              ? poolTracker.buildSummary()
              : undefined;
          return {
            data: {
              ok: failed === 0,
              projectId,
              concurrency,
              effectiveConcurrency: concurrency,
              ...(concurrencyCappedFrom !== undefined
                ? { concurrencyCappedFrom, providerConcurrencyCap }
                : {}),
              ...(poolSummary ? poolSummary : {}),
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
        } finally {
          releaseLease();
        }
      };
      return args.async === true
        ? startAsync("diffusion_batch", projectId, args, runBatch, parentSignal)
        : runBatch(parentSignal);
    },

    extend_clip: async (projectId, args, signal) => {
      signal?.throwIfAborted();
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
      const extensionOutcome = await runHandlers.diffusion_video!(
        projectId,
        continuationArgs,
        signal,
      );
      signal?.throwIfAborted();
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
