import fs from "node:fs";
import path from "node:path";
import { isToolDisabled } from "../../../../../../platform/config/runtimeContext.js";
import type { VideoProviderPlugin } from "../../../../../../platform/contracts/index.js";
import { listActiveJobLeases } from "../../../../../../platform/core/activeJobs.js";
import { sha256FileStream } from "../../../../../../platform/core/hash.js";
import type { DiffusionCriticGateResult } from "../../../video-diffusion/criticGate.js";
import { computeDraftFinalConsistencySummary } from "../../../video-diffusion/diffusionService.js";
import {
  type DiffusionJobLedger,
  type DiffusionJobRecord,
  isDiffusionJobCacheEligible,
} from "../../../video-diffusion/jobLedger.js";
import {
  VideoGenExecutionError,
  type VideoGenJobResult,
  type VideoGenProviderRegistry,
} from "../../../video-diffusion/videoGenRegistry.js";
import type { MediaToolOutcome } from "../context.js";
import {
  type DiffusionRunState,
  isUpstreamMissingJobError,
  optionalCount,
  type QualityVerifySummary,
  queuedDiffusionJobData,
  STALE_ORPHAN_MS,
  updateDiffusionCompletionEvidence,
  updateDiffusionRecord,
  writebackRunDefaults,
} from "./diffusionRunTypes.js";
import type { DiffusionRuntimeSupport } from "./diffusionRuntimeSupport.js";

export interface InFlightResumeInput {
  ledger: DiffusionJobLedger;
  runState: DiffusionRunState;
  cacheKey: string;
  shotId: string | undefined;
  effectiveStage: DiffusionJobRecord["stage"];
  args: Record<string, unknown>;
  dataRoot: string;
  activeDiffusionControllers: Map<string, AbortController>;
  configuredVideoProviders: VideoProviderPlugin[];
  providerRegistry: VideoGenProviderRegistry;
  outDir: string;
  effectiveNoWatermark: boolean | undefined;
  pollTimeoutSecVal: unknown;
  availableRefRoles: string[];
  signal: AbortSignal;
  defaultsProjectDir: string | undefined;
  approvedDraft: DiffusionJobRecord | undefined;
  projectId: string;
  registeredProjectDir: string | undefined;
  deferPolling: boolean;
  runtime: DiffusionRuntimeSupport;
  verifyCompletedClip: (
    job: DiffusionJobRecord,
    clipPath: string,
    serverIgnoredFirstFrame?: boolean,
  ) => Promise<{ job: DiffusionJobRecord; lastVerifySummary?: QualityVerifySummary }>;
  runClipCriticIfEnabled: (
    job: DiffusionJobRecord,
    verifySummary: QualityVerifySummary | undefined,
    keyframeReviewRef?: DiffusionJobRecord["keyframeReviewRef"],
  ) => Promise<{ job: DiffusionJobRecord; clipCritic?: DiffusionCriticGateResult }>;
  deferCandidateAcceptance: (
    outcome: MediaToolOutcome,
    accept: () => Record<string, unknown>,
  ) => MediaToolOutcome;
}

export async function handleInFlightDiffusionResume(
  input: InFlightResumeInput,
): Promise<MediaToolOutcome | undefined> {
  const {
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
    runtime,
    verifyCompletedClip,
    runClipCriticIfEnabled,
    deferCandidateAcceptance,
  } = input;

  const reuseActiveJob = (job: DiffusionJobRecord): MediaToolOutcome => ({
    data: { ...queuedDiffusionJobData(job), resumedInFlight: true },
  });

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
      (existing.cacheKey !== cacheKey || input.deferPolling || args.poll === false)
    ) {
      return reuseActiveJob(existing);
    }

    const existingProvider = configuredVideoProviders.find(
      (provider) =>
        provider.id === existing.providerId && provider.enabled && !isToolDisabled(provider.id),
    );
    const existingMod = existingProvider && providerRegistry.resolveForProvider(existingProvider);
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
              timeoutMs: Math.min(600, Math.max(1, optionalCount(pollTimeoutSecVal, 120))) * 1000,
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
          throw new VideoGenExecutionError(error instanceof Error ? error.message : String(error), {
            ...(error instanceof VideoGenExecutionError ? error.details : {}),
            providerId: existing.providerId,
            jobId: existing.providerJobId,
          });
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
        runtime.recordIgnoredFirstFrame(existing.providerId, defaultsProjectDir);
      }
      const fileReady =
        queried.outputPath && fs.statSync(queried.outputPath, { throwIfNoEntry: false })?.isFile()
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
        const critiqued = await runClipCriticIfEnabled(checked.job, checked.lastVerifySummary);
        const clipBlocked =
          checked.lastVerifySummary?.passed === false || critiqued.clipCritic?.verdict === "revise";
        const candidate: MediaToolOutcome = {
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
            : runtime.registerAndBindDiffusionClip(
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

  return undefined;
}
