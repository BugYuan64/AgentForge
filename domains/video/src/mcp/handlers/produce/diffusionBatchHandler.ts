import fs from "node:fs";
import path from "node:path";
import {
  loadProjectDiffusionDefaults,
  readDiffusionDefaults,
} from "../../../../../../platform/config/diffusionDefaultsStore.js";
import {
  isToolDisabled,
  ResourceDisabledError,
  ResourceFallbackExhaustedError,
} from "../../../../../../platform/config/runtimeContext.js";
import { platformShortId } from "../../../../../../platform/core/hash.js";
import {
  classifyProviderNodeFailure,
  markSharedProviderDegraded,
  markSharedProviderHealthy,
  type ProviderPoolNode,
  ProviderPoolTracker,
} from "../../../../../../platform/core/providerPool.js";
import { extractVideoFrameAsset } from "../../../shared/mediaEdit.js";
import { runThreeStageDiffusionBatch } from "../../../video-diffusion/batchScheduler.js";
import { DiffusionJobLedger, type DiffusionJobRecord } from "../../../video-diffusion/jobLedger.js";
import {
  defaultVideoGenProviderRegistry,
  VideoGenExecutionError,
  type VideoGenJobResult,
} from "../../../video-diffusion/videoGenRegistry.js";
import type { MediaToolOutcome } from "../context.js";
import {
  type BatchResultItem,
  batchItemKey,
  buildBatchDependencyGraph,
  createBatchManifestPersister,
  loadBatchManifest,
  resolveBatchManifestPath,
} from "./diffusionBatchManifest.js";
import {
  createRunState,
  type DiffusionRunData,
  hasAcceptedDiffusionJob,
  isAmbiguousDiffusionError,
  isDiffusionInFlight,
  optionalCount,
} from "./diffusionRunTypes.js";
import type {
  DiffusionRunHandlerContext,
  DiffusionRuntimeSupport,
} from "./diffusionRuntimeSupport.js";
import type { DiffusionSingleRun } from "./diffusionSingleRun.js";

export function createDiffusionBatchHandler(
  ctx: DiffusionRunHandlerContext,
  runtime: DiffusionRuntimeSupport,
  singleRun: DiffusionSingleRun,
): (
  projectId: string,
  args: Record<string, unknown>,
  parentSignal?: AbortSignal,
) => Promise<MediaToolOutcome> {
  const {
    repoRoot,
    dataRoot,
    workspace,
    providerRegistry = defaultVideoGenProviderRegistry,
    readLegacyConfig,
  } = ctx;

  return async (projectId, args, parentSignal) => {
    parentSignal?.throwIfAborted();
    const shotItems = Array.isArray(args.shots)
      ? (args.shots as Array<Record<string, unknown>>)
      : [];
    if (shotItems.length === 0) {
      throw new Error("media_produce(diffusion_batch) requires a non-empty 'shots' array.");
    }
    const registeredBatchProjectDir = runtime.getRegisteredProjectDir(projectId);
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

    const rawManifestPath =
      typeof args.manifestPath === "string" && args.manifestPath.trim()
        ? args.manifestPath.trim()
        : undefined;
    const resumeEnabled =
      args.resume === true || (rawManifestPath !== undefined && args.resume !== false);
    const resolvedManifestPath = resolveBatchManifestPath({
      args,
      dataRoot,
      repoRoot,
      registeredBatchProjectDir,
    });
    const manifestItems = loadBatchManifest(resolvedManifestPath, resumeEnabled);
    const persistManifest = createBatchManifestPersister(
      resolvedManifestPath,
      projectId,
      manifestItems,
    );
    const { shotIdToIndex, depByIndex } = buildBatchDependencyGraph(shotItems);

    const results: BatchResultItem[] = new Array(shotItems.length);
    const completedByShotId = new Map<string, BatchResultItem>();
    const approvalRequests: Array<unknown> = [];
    let resumedCount = 0;
    let chainedCount = 0;

    const runBatch = async (signal?: AbortSignal, batchId = platformShortId("diff-batch")) => {
      const releaseLease = runtime.startLease("diffusion_batch", batchId);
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
            typeof item.shotId === "string" && item.shotId.trim() ? item.shotId.trim() : undefined;
          const depShotId = depByIndex.get(idx);
          const key = batchItemKey(idx, shotId);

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
              const reg = runtime.registerAndBindDiffusionClip(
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
          const outcome = await singleRun.runDiffusionVideo(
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
          manifestItems[batchItemKey(idx, shotId)] = saved;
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
              retryAfterMs: (polled as VideoGenJobResult & { retryAfterMs?: number }).retryAfterMs,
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
                outcome = await singleRun.runDiffusionVideo(projectId, mergedArgs, state);
              } finally {
                delete state.resume;
              }
            }
            outcome = await singleRun.withQualityRepair(projectId, mergedArgs, state, outcome);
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
      ? runtime.startAsync("diffusion_batch", projectId, args, runBatch, parentSignal)
      : runBatch(parentSignal);
  };
}
