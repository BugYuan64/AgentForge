import fs from "node:fs";
import path from "node:path";
import {
  readDiffusionDefaults,
  recordObservedServerIgnoredFirstFrame,
  resolveDiffusionDefaultsPath,
  resolveProjectDiffusionDefaultsPath,
} from "../../../../../../platform/config/diffusionDefaultsStore.js";
import { isToolDisabled } from "../../../../../../platform/config/runtimeContext.js";
import type {
  DiffusionDefaultsWritebackResult,
  VideoProviderPlugin,
} from "../../../../../../platform/contracts/index.js";
import { sha256FileStream } from "../../../../../../platform/core/hash.js";
import { resolveDomainOutputRoot } from "../../../../../../platform/core/projectRoots.js";
import {
  buildCardInputFromVideoProvider,
  buildResourceCardDetail,
} from "../../../../../../platform/resources/resourceCard.js";
import { verifyClipFile } from "../../../shared/clipVerify.js";
import {
  runClipVisualCriticGate,
  shouldRunClipVisualCritic,
} from "../../../video-diffusion/criticGate.js";
import {
  highestSupportedResolution,
  writebackDiffusionDefaults,
} from "../../../video-diffusion/diffusionDefaults.js";
import { computeDraftFinalConsistencySummary } from "../../../video-diffusion/diffusionService.js";
import {
  DiffusionJobLedger,
  type DiffusionJobRecord,
  isDiffusionJobCacheEligible,
} from "../../../video-diffusion/jobLedger.js";
import {
  defaultVideoGenProviderRegistry,
  type VideoGenJobResult,
  type VideoProviderAssetKind,
} from "../../../video-diffusion/videoGenRegistry.js";
import type { MediaToolOutcome } from "../context.js";
import { STALE_ORPHAN_MS, updateDiffusionCompletionEvidence } from "./diffusionRunTypes.js";
import type { MediaProduceHandlerContext } from "./shared.js";

function writebackPolledDefaults(input: {
  dataRoot: string;
  projectDir?: string;
  projectId: string;
  job: DiffusionJobRecord;
  provider: VideoProviderPlugin;
  persistGlobalDefaults: boolean;
  allowDowngradeDefault: boolean;
}): DiffusionDefaultsWritebackResult {
  const { job, provider } = input;
  const context = job.writebackContext;
  const emptyResult = { providerId: job.providerId, updatedFields: [], skippedFields: [] };
  if (!context?.persistDefaults) {
    return {
      ...emptyResult,
      ok: true,
      skippedReason: context ? "persist_disabled" : "no_writeback_context",
    };
  }
  if (
    (input.projectId || job.sourceProjectId) &&
    !input.projectDir &&
    !input.persistGlobalDefaults
  ) {
    return { ...emptyResult, ok: true, skippedReason: "missing_project_dir" };
  }
  try {
    return writebackDiffusionDefaults({
      dataRoot: input.dataRoot,
      projectDir: input.projectDir,
      persistGlobalDefaults: input.persistGlobalDefaults,
      sourceProjectId: input.projectId || job.sourceProjectId,
      sourceJobId: job.jobId,
      jobId: job.jobId,
      providerId: context.providerId,
      stage: context.stage,
      submittedAtMs: context.submittedAtMs,
      patch: {
        ...context.patch,
        ...(job.model && !context.patch.model ? { model: job.model } : {}),
        ...(job.seed !== undefined && context.patch.seed === undefined ? { seed: job.seed } : {}),
      },
      isDraftToFinal: context.isDraftToFinal,
      persistSeed: context.persistSeed,
      allowDowngradeDefault: input.allowDowngradeDefault,
      minFinalResolution:
        highestSupportedResolution(provider) ?? provider.defaultFinalResolution ?? "1080p",
    });
  } catch (error) {
    return {
      ...emptyResult,
      ok: false,
      warning: `Defaults write-back skipped due to store error: ${String(error)}`,
    };
  }
}

export function createProduceDiffusionQueryHandlers(
  ctx: MediaProduceHandlerContext,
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
    providerRegistry = defaultVideoGenProviderRegistry,
    readLegacyConfig,
    activeDiffusionControllers,
  } = ctx;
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
      // Polling can continue if the observation cannot be persisted.
    }
  };
  return {
    diffusion_list: async (projectId, args) => {
      const registeredDir =
        projectId && workspace.projectExists(projectId)
          ? workspace.getProjectPaths(projectId).projectDir
          : undefined;
      const outDir = resolveDomainOutputRoot({
        dataRoot,
        repoRoot,
        toolName: "media_produce(diffusion_list)",
        projectDir: typeof args.projectDir === "string" ? args.projectDir : undefined,
        outputDir: typeof args.outputDir === "string" ? args.outputDir : undefined,
        registeredProjectDir: registeredDir,
        subDir: "diffusion",
      }).rootDir;
      const ledger = new DiffusionJobLedger(outDir);
      const jobs = ledger.list({
        shotId: typeof args.shotId === "string" ? args.shotId : undefined,
        stage: args.stage === "draft" || args.stage === "final" ? args.stage : undefined,
        providerId: typeof args.providerId === "string" ? args.providerId : undefined,
      });
      return { data: { ledgerPath: ledger.filePath, jobs } };
    },
    provider_capabilities: async (_projectId, args, signal) => {
      const configured = readLegacyConfig().videoProviders;
      const requestedId =
        typeof args.providerId === "string" && args.providerId.trim()
          ? args.providerId.trim()
          : undefined;
      const target = requestedId
        ? configured.find((p) => p.id === requestedId)
        : (configured.find((p) => p.enabled && !isToolDisabled(p.id) && p.isDefault) ??
          configured.find((p) => p.enabled && !isToolDisabled(p.id)) ??
          configured[0]);
      if (!target) {
        throw new Error(
          requestedId
            ? `Video provider '${requestedId}' is not registered in videoProviders.`
            : "No videoProviders entries are configured.",
        );
      }
      const mod = providerRegistry.resolveForProvider(target);
      const probe = providerRegistry.probeProvider(target);
      const enabled = target.enabled && !isToolDisabled(target.id);
      const resourceCard = buildResourceCardDetail(
        buildCardInputFromVideoProvider(
          { ...target, enabled },
          {
            available: probe.available,
            status: probe.status,
            detail: probe.detail.slice(0, 400),
            resolvedPath: probe.resolvedCommand?.slice(0, 500),
          },
        ),
      );
      let stored: ReturnType<typeof readDiffusionDefaults> | undefined;
      try {
        stored = readDiffusionDefaults(dataRoot, resolveDiffusionDefaultsPath(dataRoot));
      } catch {
        // Use the registry configuration if stored observations are unavailable.
      }
      const observedIgnored =
        stored?.videoProviders?.[target.id]?.observedServerIgnoredFirstFrame === true;
      const effectiveI2vAnchor =
        target.effectiveI2vAnchor ?? (observedIgnored ? false : target.modes.includes("i2v"));
      const capabilityMetadata = {
        modes: target.modes,
        effectiveI2vAnchor,
        observedServerIgnoredFirstFrame: observedIgnored,
        ...(effectiveI2vAnchor === false && target.modes.includes("i2v")
          ? {
              i2vAnchorAdvisory:
                "Upstream provider ignores supplied first-frame images and falls back to T2V. Skip generating per-shot first-frame plates for this provider and embed full character/scene identity directly in every prompt, or switch to a provider with effectiveI2vAnchor=true.",
            }
          : {}),
        supportedResolutions: target.supportedResolutions,
        recommendedWorkflow:
          target.supportsDraftToFinal === true ? "draft_then_upscale" : "direct_final",
        defaultDraftResolution: target.defaultDraftResolution,
        defaultFinalResolution: target.defaultFinalResolution,
        highestResolution: highestSupportedResolution(target) ?? target.defaultFinalResolution,
        resourceCard,
        durationRangeSec: target.durationRangeSec,
        ...(target.minDurationSec !== undefined ? { minDurationSec: target.minDurationSec } : {}),
        ...(target.supportedDurations?.length
          ? { supportedDurations: target.supportedDurations }
          : {}),
        supportsNativeAudio: target.supportsNativeAudio,
        ...(target.supportsDraftToFinal !== undefined
          ? { supportsDraftToFinal: target.supportsDraftToFinal }
          : {}),
        ...(target.supportsSeed !== undefined ? { supportsSeed: target.supportsSeed } : {}),
        ...(target.supportsFirstFrameDataUrl !== undefined
          ? { supportsFirstFrameDataUrl: target.supportsFirstFrameDataUrl }
          : {}),
        ...(target.supportsLastFrameDataUrl !== undefined
          ? { supportsLastFrameDataUrl: target.supportsLastFrameDataUrl }
          : {}),
        ...(target.notes ? { notes: target.notes } : {}),
      };
      if (!enabled) {
        return {
          data: {
            providerId: target.id,
            enabled: false,
            probe,
            capabilitiesSupported: Boolean(mod.discoverCapabilities),
            ...capabilityMetadata,
            message: `Video provider '${target.id}' is disabled (enabled=false). Ask for user approval before enabling.`,
          },
        };
      }
      if (!mod.discoverCapabilities) {
        return {
          data: {
            providerId: target.id,
            enabled: true,
            probe,
            capabilitiesSupported: false,
            ...capabilityMetadata,
          },
        };
      }
      const tools = Array.isArray(args.tools)
        ? args.tools.filter((t): t is string => typeof t === "string" && t.trim().length > 0)
        : undefined;
      const report = await mod.discoverCapabilities(target, process.env, {
        includeAccount: args.includeAccount !== false,
        tools,
        signal,
      });
      return {
        data: {
          providerId: target.id,
          enabled: true,
          probe,
          capabilitiesSupported: true,
          ...capabilityMetadata,
          report,
        },
      };
    },
    provider_assets: async (_projectId, args, signal) => {
      const configured = readLegacyConfig().videoProviders;
      const requestedId =
        typeof args.providerId === "string" && args.providerId.trim()
          ? args.providerId.trim()
          : undefined;
      const target = requestedId
        ? configured.find((p) => p.id === requestedId)
        : (configured.find((p) => p.enabled && !isToolDisabled(p.id) && p.isDefault) ??
          configured.find((p) => p.enabled && !isToolDisabled(p.id)));
      if (!target) {
        throw new Error(
          requestedId
            ? `Video provider '${requestedId}' is not registered in videoProviders.`
            : "No enabled video provider is available for provider_assets.",
        );
      }
      if (!target.enabled || isToolDisabled(target.id)) {
        throw new Error(
          `Video provider '${target.id}' is disabled (enabled=false). Enable with explicit user approval first.`,
        );
      }
      const kind =
        args.assetKind === "elements" ||
        args.assetKind === "motions" ||
        args.assetKind === "voices" ||
        args.assetKind === "workflows"
          ? (args.assetKind as VideoProviderAssetKind)
          : "elements";
      const mod = providerRegistry.resolveForProvider(target);
      if (!mod.listProviderAssets) {
        return {
          data: {
            ok: false,
            providerId: target.id,
            kind,
            supported: false,
            items: [],
            reason: `Provider '${target.id}' does not expose '${kind}' asset discovery.`,
          },
        };
      }
      const listed = await mod.listProviderAssets(target, kind, process.env, { signal });
      return { data: { ...listed, supported: true } };
    },
    diffusion_status: async (projectId, args, signal) => {
      const pollTimeoutSec =
        typeof args.pollTimeoutSec === "number" && Number.isFinite(args.pollTimeoutSec)
          ? Math.min(600, Math.max(1, Math.trunc(args.pollTimeoutSec)))
          : 120;
      const timeoutMs = pollTimeoutSec * 1000;
      const registeredDir =
        projectId && workspace.projectExists(projectId)
          ? workspace.getProjectPaths(projectId).projectDir
          : undefined;
      const { rootDir: outDir, projectDir } = resolveDomainOutputRoot({
        dataRoot,
        repoRoot,
        toolName: "media_produce(diffusion_status)",
        projectDir: typeof args.projectDir === "string" ? args.projectDir : undefined,
        outputDir: typeof args.outputDir === "string" ? args.outputDir : undefined,
        registeredProjectDir: registeredDir,
        subDir: "diffusion",
      });
      const ledger = new DiffusionJobLedger(outDir);
      const applyPollResult = async (
        record: DiffusionJobRecord,
        provider: VideoProviderPlugin,
        queried: VideoGenJobResult & { progress?: number },
      ): Promise<{
        job: DiffusionJobRecord;
        skippedBecauseCancelled?: boolean;
        consistencySummary?: DiffusionJobRecord["consistencySummary"];
        clipCritic?: Awaited<ReturnType<typeof runClipVisualCriticGate>>;
        defaultsWriteback?: DiffusionDefaultsWritebackResult;
      }> => {
        if (queried.serverIgnoredFirstFrame === true) {
          const observedProjectDir =
            projectDir ??
            ((projectId || record.sourceProjectId) &&
            workspace.projectExists(projectId || record.sourceProjectId!)
              ? workspace.getProjectPaths(projectId || record.sourceProjectId!).projectDir
              : undefined);
          recordIgnoredFirstFrame(provider.id, observedProjectDir);
        }
        const status =
          queried.status === "succeeded"
            ? "completed"
            : queried.status === "failed" || queried.status === "running"
              ? queried.status
              : "queued";
        const outputPath = queried.outputPath;
        const fileReady =
          outputPath && fs.statSync(outputPath, { throwIfNoEntry: false })?.isFile();
        const { progress, queueElapsedSec, serverIgnoredFirstFrame } = queried;
        const mergeSampleInfo = (previous: DiffusionJobRecord["sampleInfo"]) => {
          if (
            queried.sampleInfo === undefined &&
            progress === undefined &&
            queueElapsedSec === undefined &&
            serverIgnoredFirstFrame !== true
          ) {
            return undefined;
          }
          return {
            ...previous,
            ...queried.sampleInfo,
            ...(progress !== undefined ? { progress } : {}),
            ...(queueElapsedSec !== undefined ? { queueElapsedSec } : {}),
            ...(serverIgnoredFirstFrame === true || previous?.serverIgnoredFirstFrame === true
              ? { serverIgnoredFirstFrame: true }
              : {}),
          };
        };
        const fields = {
          model: queried.model ?? record.model,
          workRef: queried.workRef,
          canUpscaleFinal: queried.canUpscaleFinal,
          creditsConsumed: queried.creditsConsumed,
          videoUrl: queried.videoUrl,
          urlWithoutWatermark: queried.urlWithoutWatermark,
          previewUrl: queried.previewUrl,
        };
        const current = ledger.get(record.jobId);
        if (current?.status === "completed") return { job: current };
        if (status !== "completed" || !fileReady || !outputPath) {
          return ledger.updateFromPoll(record.jobId, {
            ...fields,
            sampleInfo: mergeSampleInfo((current ?? record).sampleInfo),
            status,
            needsReconcile: queried.needsReconcile,
            ...(fileReady && outputPath
              ? { outputPath, outputSha256: sha256FileStream(outputPath).sha256 }
              : {}),
            clearError: status === "completed",
          });
        }

        const generationFinishedAt = new Date().toISOString();
        const outputSha256 = sha256FileStream(outputPath).sha256;
        const approvedDraft = record.sourceDraftJobId
          ? ledger.get(record.sourceDraftJobId)
          : undefined;
        const consistencySummary = await computeDraftFinalConsistencySummary(
          approvedDraft,
          record.stage,
          outputPath,
        );
        const latest = ledger.get(record.jobId);
        if (latest?.status === "completed") return { job: latest };
        const committed = ledger.commitCompletedRun(record.jobId, {
          ...fields,
          sampleInfo: mergeSampleInfo((latest ?? record).sampleInfo),
          seed: queried.seed,
          outputPath,
          outputSha256,
          draftVerdict: record.stage === "draft" ? (record.draftVerdict ?? "pending") : undefined,
          consistencySummary,
        });
        if (committed.skippedBecauseCancelled) return committed;

        const reviewProjectId = projectId || committed.job.sourceProjectId || "";
        const reviewProjectDir =
          projectDir ??
          (reviewProjectId && workspace.projectExists(reviewProjectId)
            ? workspace.getProjectPaths(reviewProjectId).projectDir
            : undefined);
        const referenceRoot = reviewProjectDir ?? path.dirname(outDir);
        const { firstFrameRefPath, lastFrameRefPath } = committed.job;
        const firstFrame = firstFrameRefPath
          ? path.resolve(referenceRoot, firstFrameRefPath)
          : undefined;
        const lastFrame = lastFrameRefPath
          ? path.resolve(referenceRoot, lastFrameRefPath)
          : undefined;
        const ignoredFirstFrame =
          queried.serverIgnoredFirstFrame === true ||
          committed.job.sampleInfo?.serverIgnoredFirstFrame === true;
        let verifySummary: DiffusionJobRecord["verifySummary"];
        if (args.skipVerify !== true) {
          try {
            const report = await verifyClipFile({
              clipPath: outputPath,
              expectedDurationSec: record.durationSec,
              requireSingleTake: args.requireSingleTake === true,
              strictFirstFrameAnchor: true,
              firstFrameRefPath: firstFrame,
              lastFrameRefPath: lastFrame,
              outputDir: path.join(outDir, "verify-strips"),
            });
            const blockingIssues = [...report.blockingIssues];
            if (ignoredFirstFrame && record.mode !== "t2v") {
              blockingIssues.push("Provider reported ignoring the first-frame anchor.");
            }
            verifySummary = {
              passed: report.passed && blockingIssues.length === 0,
              blockingIssues,
              warnings: report.warnings,
              jitterAlert: report.temporal.jitterAlert,
              flickerAlert: report.temporal.flickerAlert,
              firstFrameFidelityScore: report.firstFrameFidelityScore,
              anchorAlignmentCount: report.anchorAlignment.length,
              anchorDropped: report.anchorDropped || ignoredFirstFrame,
              stripPath: report.stripPath,
              clipSha256: outputSha256,
              checkedAt: report.checkedAt,
            };
          } catch (error) {
            verifySummary = {
              passed: false,
              blockingIssues: [`Clip verification failed: ${String(error)}`],
              warnings: [],
              clipSha256: outputSha256,
              checkedAt: new Date().toISOString(),
            };
          }
        }
        let job = updateDiffusionCompletionEvidence(
          ledger,
          committed.job,
          {
            generationFinishedAt,
            ...(verifySummary
              ? {
                  verifySummary,
                  verifiedAt: verifySummary.checkedAt,
                  ...(verifySummary.passed ? {} : { cacheEligible: false }),
                }
              : {}),
          },
          ignoredFirstFrame,
        );
        if (job.status !== "completed" || job.outputSha256 !== outputSha256) return { job };

        const stripPath = verifySummary?.stripPath;
        const clipCritic =
          shouldRunClipVisualCritic(args) &&
          stripPath &&
          !signal?.aborted &&
          fs.statSync(stripPath, { throwIfNoEntry: false })?.isFile()
            ? await runClipVisualCriticGate({
                repoRoot,
                dataRoot,
                workspace,
                projectId: reviewProjectId,
                projectDir: reviewProjectDir,
                readLegacyConfig,
                shotId: job.shotId,
                job,
                stripPath,
                anchorPaths: [firstFrame, lastFrame],
                qcPassed: verifySummary?.passed,
                signal,
              })
            : undefined;
        if (clipCritic?.visualReviewRef) {
          job = updateDiffusionCompletionEvidence(ledger, job, {
            visualReviewRef: clipCritic.visualReviewRef,
            ...(clipCritic.verdict === "revise" ? { cacheEligible: false } : {}),
          });
        }

        let defaultsWriteback: DiffusionDefaultsWritebackResult | undefined;
        if (
          job.status === "completed" &&
          job.outputSha256 === outputSha256 &&
          clipCritic?.verdict !== "revise" &&
          !signal?.aborted &&
          (args.skipVerify === true || verifySummary?.passed === true)
        ) {
          if (job.shotId && isDiffusionJobCacheEligible(job)) {
            ledger.supersedeOlderActiveJobs(job.shotId, job.jobId, { minAgeMs: STALE_ORPHAN_MS });
          }
          defaultsWriteback = writebackPolledDefaults({
            dataRoot,
            projectId,
            projectDir: reviewProjectDir,
            job,
            provider,
            persistGlobalDefaults: args.persistGlobalDefaults === true,
            allowDowngradeDefault: args.allowDowngradeDefault === true,
          });
          job = ledger.attachDefaultsWriteback(job.jobId, defaultsWriteback);
        }
        return { job, consistencySummary, clipCritic, defaultsWriteback };
      };
      const batchIds = Array.isArray(args.jobIds)
        ? args.jobIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0)
        : [];
      if (batchIds.length > 0 && args.poll === true) {
        const records = batchIds
          .map((id) => ledger.get(id.trim()) ?? ledger.findByProviderJobId(id.trim()))
          .filter((r): r is NonNullable<typeof r> => Boolean(r));
        const byProvider = new Map<string, typeof records>();
        for (const rec of records) {
          if (rec.status === "cancelled" || rec.status === "completed" || !rec.providerJobId)
            continue;
          const list = byProvider.get(rec.providerId) ?? [];
          list.push(rec);
          byProvider.set(rec.providerId, list);
        }
        const updatedJobs = [];
        for (const [provId, recs] of byProvider) {
          signal?.throwIfAborted();
          const provider = readLegacyConfig().videoProviders.find((p) => p.id === provId);
          if (!provider?.enabled || isToolDisabled(provider.id)) continue;
          const mod = providerRegistry.resolveForProvider(provider);
          const providerIds = recs.map((r) => r.providerJobId!);
          const results = mod.pollBatchStatus
            ? await mod.pollBatchStatus(provider, providerIds, process.env, {
                outputDir: outDir,
                noWatermark: args.noWatermark === true,
                timeoutMs,
                signal,
              })
            : mod.pollStatus
              ? await Promise.all(
                  recs.map((r) => {
                    const targetPath =
                      r.outputPath ?? r.targetOutputPath ?? path.join(outDir, `${r.jobId}.mp4`);
                    return mod.pollStatus!(provider, r.providerJobId!, process.env, targetPath, {
                      noWatermark: args.noWatermark === true || r.noWatermark === true,
                      timeoutMs,
                      signal,
                      mode: r.mode,
                      submittedAtMs:
                        r.submittedAtMs ??
                        (Number.isFinite(Date.parse(r.createdAt))
                          ? Date.parse(r.createdAt)
                          : undefined),
                      requestedResolution: r.resolution,
                      hasFirstFrame: Boolean(
                        r.firstFrameRefPath || r.refHashes.first_frame || r.refHashes.subject_image,
                      ),
                    });
                  }),
                )
              : [];
          for (const resItem of results) {
            const matched =
              recs.find((r) => r.providerJobId === resItem.jobId) ??
              (recs.length === 1 ? recs[0] : undefined);
            if (!matched) continue;
            const completion = await applyPollResult(matched, provider, resItem);
            updatedJobs.push(completion.job);
          }
        }
        return { data: { jobs: updatedJobs, requested: batchIds.length } };
      }

      const jobId = typeof args.jobId === "string" ? args.jobId.trim() : "";
      if (!jobId) throw new Error("diffusion_status requires 'jobId' (or 'jobIds').");
      const record = ledger.get(jobId) ?? ledger.findByProviderJobId(jobId);
      if (!record) throw new Error(`Diffusion job '${jobId}' not found in ledger.`);
      const provider = readLegacyConfig().videoProviders.find((p) => p.id === record.providerId);
      if (args.poll === true) {
        if (record.status === "cancelled") {
          return {
            data: {
              job: record,
              pollSkipped: true,
              reason: "Job is already cancelled; status poll skipped.",
            },
          };
        }
        if (!provider?.enabled || isToolDisabled(provider.id)) {
          return {
            data: {
              job: record,
              pollSkipped: true,
              reason: `Video provider '${record.providerId}' is disabled or not registered.`,
            },
          };
        }
        const mod = providerRegistry.resolveForProvider(provider);
        if (
          !mod.pollStatus ||
          (mod.id === "mcp-video-default" && !provider.mcpStatusToolName?.trim())
        ) {
          return {
            data: {
              job: record,
              pollSkipped: true,
              reason: `Remote status polling is not configured for provider '${provider.id}' (kind '${provider.kind}').`,
            },
          };
        }
        if (record.providerJobId && record.status !== "completed") {
          signal?.throwIfAborted();
          const targetOutputPath =
            record.outputPath ??
            record.targetOutputPath ??
            path.join(outDir, `${record.jobId}.mp4`);
          const queried = await mod.pollStatus(
            provider,
            record.providerJobId,
            process.env,
            targetOutputPath,
            {
              noWatermark: args.noWatermark === true || record.noWatermark === true,
              timeoutMs,
              signal,
              mode: record.mode,
              submittedAtMs:
                record.submittedAtMs ??
                (Number.isFinite(Date.parse(record.createdAt))
                  ? Date.parse(record.createdAt)
                  : undefined),
              requestedResolution: record.resolution,
              hasFirstFrame: Boolean(
                record.firstFrameRefPath ||
                  record.refHashes.first_frame ||
                  record.refHashes.subject_image,
              ),
            },
          );
          const completion = await applyPollResult(record, provider, queried);
          const { job, consistencySummary, clipCritic, defaultsWriteback } = completion;
          return {
            data: {
              job,
              queried,
              ...(defaultsWriteback ? { defaultsWriteback } : {}),
              ...(consistencySummary ? { consistencySummary } : {}),
              ...(clipCritic ? { clipCritic } : {}),
              ...(completion.skippedBecauseCancelled
                ? {
                    pollSkipped: true,
                    reason: "Job was cancelled concurrently; remote status ignored.",
                  }
                : {}),
            },
          };
        }
      }
      return { data: { job: record } };
    },
    diffusion_cancel: async (projectId, args, signal) => {
      signal?.throwIfAborted();
      const registeredDir =
        projectId && workspace.projectExists(projectId)
          ? workspace.getProjectPaths(projectId).projectDir
          : undefined;
      const outDir = resolveDomainOutputRoot({
        dataRoot,
        repoRoot,
        toolName: "media_produce(diffusion_cancel)",
        projectDir: typeof args.projectDir === "string" ? args.projectDir : undefined,
        outputDir: typeof args.outputDir === "string" ? args.outputDir : undefined,
        registeredProjectDir: registeredDir,
        subDir: "diffusion",
      }).rootDir;
      const ledger = new DiffusionJobLedger(outDir);
      const jobId = typeof args.jobId === "string" ? args.jobId.trim() : "";
      if (!jobId) throw new Error("diffusion_cancel requires 'jobId'.");
      const existing = ledger.get(jobId) ?? ledger.findByProviderJobId(jobId);
      const resolvedJobId = existing?.jobId ?? jobId;
      const activeController =
        activeDiffusionControllers.get(resolvedJobId) ?? activeDiffusionControllers.get(jobId);
      let abortedInFlight = false;
      if (activeController && !activeController.signal.aborted) {
        activeController.abort();
        abortedInFlight = true;
      }
      let remoteCancelSupported = false;
      let remoteCancelled = false;
      let remoteCancelDetail = "No remote provider job ID recorded.";
      if (existing?.providerJobId) {
        const provider = readLegacyConfig().videoProviders.find(
          (p) => p.id === existing.providerId,
        );
        if (provider?.enabled && !isToolDisabled(provider.id)) {
          const mod = providerRegistry.resolveForProvider(provider);
          if (mod.cancelRemote) {
            const rc = await mod.cancelRemote(provider, existing.providerJobId, process.env, {
              signal,
            });
            remoteCancelSupported = rc.supported;
            remoteCancelled = rc.cancelled;
            remoteCancelDetail = rc.detail;
          }
        }
      }
      const updated = ledger.markCancelled(
        resolvedJobId,
        typeof args.notes === "string" ? args.notes : "Cancelled by user.",
      );
      return {
        data: {
          job: updated,
          abortedInFlight,
          remoteCancelSupported,
          remoteCancelled,
          remoteCancelDetail,
        },
      };
    },
  };
}
