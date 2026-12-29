import type { VideoResolution } from "../../../../../../platform/contracts/index.js";
import { isUpstreamMissingJobError } from "../../../../../../platform/core/providerPool.js";
import { verifyClipFile } from "../../../shared/clipVerify.js";
import {
  highestSupportedResolution,
  writebackDiffusionDefaults,
} from "../../../video-diffusion/diffusionDefaults.js";
import { tryWritebackDiffusionDefaults } from "../../../video-diffusion/diffusionService.js";
import type { DiffusionJobLedger, DiffusionJobRecord } from "../../../video-diffusion/jobLedger.js";
import {
  classifyVideoProviderFailure,
  VideoGenExecutionError,
  type VideoGenJobResult,
} from "../../../video-diffusion/videoGenRegistry.js";
import type { MediaToolOutcome } from "../context.js";

export const RESOLUTION_HEIGHT: Record<VideoResolution, number> = {
  "480p": 480,
  "720p": 720,
  "1080p": 1080,
  "4k": 2160,
};

export const STALE_ORPHAN_MS = 120_000;

export type QualityVerifySummary = NonNullable<DiffusionJobRecord["verifySummary"]> & {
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

export type DiffusionRunData = {
  job?: DiffusionJobRecord;
  jobId?: string;
  outputPath?: string;
  queued?: boolean;
  resumedInFlight?: boolean;
  status?: string;
  lastVerifySummary?: QualityVerifySummary;
};

export function isDiffusionInFlight(data: DiffusionRunData): boolean {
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

export type DiffusionRunState = {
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

export function optionalCount(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : fallback;
}

export function maxQualityRetriesFor(args: Record<string, unknown>): number {
  return args.autoRepairOnVerifyFail === true
    ? Math.min(2, Math.max(0, optionalCount(args.maxQualityRetries, 0)))
    : 0;
}

export function createRunState(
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

export function isAmbiguousDiffusionError(error: unknown): boolean {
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

export function hasAcceptedDiffusionJob(error: unknown): boolean {
  return error instanceof VideoGenExecutionError && Boolean(error.details.jobId);
}

export function queuedDiffusionJobData(job: DiffusionJobRecord) {
  return {
    queued: true,
    jobId: job.jobId,
    ...(job.providerJobId ? { providerJobId: job.providerJobId } : {}),
    targetOutputPath: job.targetOutputPath ?? job.outputPath,
    keyframeCritic: job.keyframeCriticSummary,
    job,
  };
}

export function compareCandidates(a: QualityVerifySummary, b: QualityVerifySummary): number {
  const ascending = (left: number, right: number) => (left < right ? -1 : Number(left > right));
  return (
    a.blockingIssues.length - b.blockingIssues.length ||
    Number(b.resolutionOk === true) - Number(a.resolutionOk === true) ||
    (b.fidelityScore ?? -1) - (a.fidelityScore ?? -1) ||
    ascending(a.frozenRatio ?? Infinity, b.frozenRatio ?? Infinity) ||
    ascending(a.flickerScore ?? Infinity, b.flickerScore ?? Infinity)
  );
}

export function updateDiffusionRecord(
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

export function writebackRunDefaults(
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

export async function verifyGeneratedDiffusionClip(input: {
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
