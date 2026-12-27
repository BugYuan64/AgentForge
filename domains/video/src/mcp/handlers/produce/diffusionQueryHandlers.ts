import fs from "node:fs";
import path from "node:path";
import {
  readDiffusionDefaults,
  recordObservedServerIgnoredFirstFrame,
  resolveDiffusionDefaultsPath,
} from "../../../../../../platform/config/diffusionDefaultsStore.js";
import { isToolDisabled } from "../../../../../../platform/config/runtimeContext.js";
import type { DiffusionDefaultsWritebackResult } from "../../../../../../platform/contracts/index.js";
import { sha256FileStream } from "../../../../../../platform/core/hash.js";
import { resolveDomainOutputRoot } from "../../../../../../platform/core/projectRoots.js";
import {
  buildCardInputFromVideoProvider,
  buildResourceCardDetail,
} from "../../../../../../platform/resources/resourceCard.js";
import { highestSupportedResolution } from "../../../video-diffusion/diffusionDefaults.js";
import {
  computeDraftFinalConsistencySummary,
  tryWritebackDiffusionDefaults,
} from "../../../video-diffusion/diffusionService.js";
import { DiffusionJobLedger } from "../../../video-diffusion/jobLedger.js";
import {
  defaultVideoGenProviderRegistry,
  type VideoProviderAssetKind,
} from "../../../video-diffusion/videoGenRegistry.js";
import type { MediaToolOutcome } from "../context.js";
import { updateDiffusionCompletionEvidence } from "./diffusionRunHandlers.js";
import type { MediaProduceHandlerContext } from "./shared.js";

export function createProduceDiffusionQueryHandlers(
  ctx: MediaProduceHandlerContext,
): Record<string, (projectId: string, args: Record<string, unknown>) => Promise<MediaToolOutcome>> {
  const {
    repoRoot,
    dataRoot,
    workspace,
    providerRegistry = defaultVideoGenProviderRegistry,
    readLegacyConfig,
    activeDiffusionControllers,
  } = ctx;
  const recordIgnoredFirstFrame = (providerId: string): void => {
    try {
      recordObservedServerIgnoredFirstFrame(
        resolveDiffusionDefaultsPath(dataRoot),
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
    provider_capabilities: async (_projectId, args) => {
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
    provider_assets: async (_projectId, args) => {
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
      const listed = await mod.listProviderAssets(target, kind, process.env);
      return { data: { ...listed, supported: true } };
    },
    diffusion_status: async (projectId, args) => {
      const pollTimeoutSec =
        typeof args.pollTimeoutSec === "number" && Number.isFinite(args.pollTimeoutSec)
          ? Math.min(600, Math.max(1, Math.trunc(args.pollTimeoutSec)))
          : 120;
      const timeoutMs = pollTimeoutSec * 1000;
      const registeredDir =
        projectId && workspace.projectExists(projectId)
          ? workspace.getProjectPaths(projectId).projectDir
          : undefined;
      const outDir = resolveDomainOutputRoot({
        dataRoot,
        repoRoot,
        toolName: "media_produce(diffusion_status)",
        projectDir: typeof args.projectDir === "string" ? args.projectDir : undefined,
        outputDir: typeof args.outputDir === "string" ? args.outputDir : undefined,
        registeredProjectDir: registeredDir,
        subDir: "diffusion",
      }).rootDir;
      const ledger = new DiffusionJobLedger(outDir);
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
          const provider = readLegacyConfig().videoProviders.find((p) => p.id === provId);
          if (!provider?.enabled || isToolDisabled(provider.id)) continue;
          const mod = providerRegistry.resolveForProvider(provider);
          const providerIds = recs.map((r) => r.providerJobId!);
          const results = mod.pollBatchStatus
            ? await mod.pollBatchStatus(provider, providerIds, process.env, {
                outputDir: outDir,
                noWatermark: args.noWatermark === true,
                timeoutMs,
              })
            : mod.pollStatus
              ? await Promise.all(
                  recs.map((r) => {
                    const targetPath =
                      r.outputPath ?? r.targetOutputPath ?? path.join(outDir, `${r.jobId}.mp4`);
                    return mod.pollStatus!(provider, r.providerJobId!, process.env, targetPath, {
                      noWatermark: args.noWatermark === true || r.noWatermark === true,
                      timeoutMs,
                    });
                  }),
                )
              : [];
          for (const resItem of results) {
            if (resItem.serverIgnoredFirstFrame === true) {
              recordIgnoredFirstFrame(provider.id);
            }
            const matched = recs.find((r) => r.providerJobId === resItem.jobId) ?? recs[0];
            if (!matched) continue;
            const nextStatus =
              resItem.status === "succeeded"
                ? "completed"
                : resItem.status === "failed"
                  ? "failed"
                  : resItem.status === "running"
                    ? "running"
                    : "queued";
            const fileReady =
              resItem.outputPath &&
              fs.statSync(resItem.outputPath, { throwIfNoEntry: false })?.isFile()
                ? resItem.outputPath
                : undefined;
            const generationFinishedAt = fileReady ? new Date().toISOString() : undefined;
            const outputSha256 = fileReady ? sha256FileStream(fileReady).sha256 : undefined;
            const resolvedModel = resItem.model ?? matched.model;
            const approvedDraft =
              matched.sourceDraftJobId && nextStatus === "completed"
                ? ledger.get(matched.sourceDraftJobId)
                : undefined;
            const consistencySummary =
              fileReady && nextStatus === "completed"
                ? await computeDraftFinalConsistencySummary(approvedDraft, matched.stage, fileReady)
                : undefined;
            const pollResult =
              nextStatus === "completed" && fileReady && outputSha256
                ? ledger.commitCompletedRun(matched.jobId, {
                    model: resolvedModel,
                    workRef: resItem.workRef,
                    seed: resItem.seed,
                    canUpscaleFinal: resItem.canUpscaleFinal,
                    creditsConsumed: resItem.creditsConsumed,
                    videoUrl: resItem.videoUrl,
                    urlWithoutWatermark: resItem.urlWithoutWatermark,
                    previewUrl: resItem.previewUrl,
                    sampleInfo: resItem.sampleInfo,
                    outputPath: fileReady,
                    outputSha256,
                    draftVerdict:
                      matched.stage === "draft" ? (matched.draftVerdict ?? "pending") : undefined,
                    ...(consistencySummary ? { consistencySummary } : {}),
                  })
                : ledger.updateFromPoll(matched.jobId, {
                    status: nextStatus,
                    model: resolvedModel,
                    workRef: resItem.workRef,
                    canUpscaleFinal: resItem.canUpscaleFinal,
                    creditsConsumed: resItem.creditsConsumed,
                    videoUrl: resItem.videoUrl,
                    urlWithoutWatermark: resItem.urlWithoutWatermark,
                    previewUrl: resItem.previewUrl,
                    needsReconcile: resItem.needsReconcile,
                    sampleInfo: resItem.sampleInfo,
                    outputPath: fileReady,
                    outputSha256,
                    clearError: nextStatus === "completed",
                  });
            let finalJob = pollResult.job;
            if (!pollResult.skippedBecauseCancelled && nextStatus === "completed" && fileReady) {
              finalJob = updateDiffusionCompletionEvidence(
                ledger,
                finalJob,
                { generationFinishedAt },
                resItem.serverIgnoredFirstFrame,
              );
              const wb = tryWritebackDiffusionDefaults({
                dataRoot,
                job: finalJob,
                provider,
                resolvedModel,
                resolvedSeed: resItem.seed ?? finalJob.seed,
                allowDowngradeDefault: args.allowDowngradeDefault === true,
              });
              finalJob = ledger.attachDefaultsWriteback(matched.jobId, wb);
            }
            updatedJobs.push(finalJob);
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
            },
          );
          if (queried.serverIgnoredFirstFrame === true) {
            recordIgnoredFirstFrame(provider.id);
          }
          const nextStatus =
            queried.status === "succeeded"
              ? "completed"
              : queried.status === "failed"
                ? "failed"
                : queried.status === "running"
                  ? "running"
                  : "queued";
          const fileReady =
            queried.outputPath &&
            fs.statSync(queried.outputPath, { throwIfNoEntry: false })?.isFile()
              ? queried.outputPath
              : undefined;
          const generationFinishedAt = fileReady ? new Date().toISOString() : undefined;
          const outputSha256 = fileReady ? sha256FileStream(fileReady).sha256 : undefined;
          const resolvedModel = queried.model ?? record.model;
          const approvedDraft =
            record.sourceDraftJobId && nextStatus === "completed"
              ? ledger.get(record.sourceDraftJobId)
              : undefined;
          const consistencySummary =
            fileReady && nextStatus === "completed"
              ? await computeDraftFinalConsistencySummary(approvedDraft, record.stage, fileReady)
              : undefined;
          const pollResult =
            nextStatus === "completed" && fileReady && outputSha256
              ? ledger.commitCompletedRun(record.jobId, {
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
                    record.stage === "draft" ? (record.draftVerdict ?? "pending") : undefined,
                  ...(consistencySummary ? { consistencySummary } : {}),
                })
              : ledger.updateFromPoll(record.jobId, {
                  status: nextStatus,
                  model: resolvedModel,
                  workRef: queried.workRef,
                  canUpscaleFinal: queried.canUpscaleFinal,
                  creditsConsumed: queried.creditsConsumed,
                  videoUrl: queried.videoUrl,
                  urlWithoutWatermark: queried.urlWithoutWatermark,
                  previewUrl: queried.previewUrl,
                  needsReconcile: queried.needsReconcile,
                  sampleInfo: queried.sampleInfo,
                  outputPath: fileReady,
                  outputSha256,
                  clearError: nextStatus === "completed",
                });
          let finalJob = pollResult.job;
          let defaultsWriteback: DiffusionDefaultsWritebackResult | undefined;
          if (!pollResult.skippedBecauseCancelled && nextStatus === "completed" && fileReady) {
            finalJob = updateDiffusionCompletionEvidence(
              ledger,
              finalJob,
              { generationFinishedAt },
              queried.serverIgnoredFirstFrame,
            );
            defaultsWriteback = tryWritebackDiffusionDefaults({
              dataRoot,
              job: finalJob,
              provider,
              resolvedModel,
              resolvedSeed: queried.seed ?? finalJob.seed,
              allowDowngradeDefault: args.allowDowngradeDefault === true,
            });
            finalJob = ledger.attachDefaultsWriteback(record.jobId, defaultsWriteback);
          }
          return {
            data: {
              job: finalJob,
              queried,
              ...(defaultsWriteback ? { defaultsWriteback } : {}),
              ...(consistencySummary ? { consistencySummary } : {}),
              ...(pollResult.skippedBecauseCancelled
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
    diffusion_cancel: async (projectId, args) => {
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
            const rc = await mod.cancelRemote(provider, existing.providerJobId, process.env);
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
