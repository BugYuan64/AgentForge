import {
  removeActiveJobLease,
  writeActiveJobLease,
} from "../../../../../platform/core/activeJobs.js";
import { platformShortId } from "../../../../../platform/core/hash.js";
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
} from "../../../../../platform/core/providerPool.js";
import { defaultBrainGatePort } from "../../../../../platform/roles/index.js";
import { composeContactSheet, renderHtmlToImage } from "../../imageEdit.js";
import {
  ImageRenderTemplateOptionsSchema,
  renderImageTemplateAsset,
} from "../../imageTemplates.js";
import { dispatchImageTemplateWorkerBatch } from "../../imageWorkers.js";
import { recordImageRoleProvenance } from "../../imageWorkspace.js";
import { nonempty, schemas } from "../schemas.js";
import type { ImageHandler, ImageHandlerContext } from "./context.js";
import {
  defaultImageProviderCap,
  executeSingleGenerateItem,
  imageProviderPoolMeta,
  resolveImagePoolForPrimary,
  selectImageProvider,
} from "./generatePipeline.js";

export function createGenerateHandlers(
  ctx: ImageHandlerContext,
): Pick<Record<keyof typeof schemas, ImageHandler>, "image_generate"> {
  const image_generate: ImageHandler = async (raw, signal) => {
    const args = schemas.image_generate.parse(raw);
    const project = ctx.loadProject(args);
    const { projectId, projectDir } = project;
    switch (args.action) {
      case "import": {
        const asset = ctx.workspace.importImageAsset(projectId, {
          sourcePath: nonempty.parse(args.sourcePath),
          assetId: args.assetId,
          role: args.role,
          providerId: args.providerId,
          promptHash: args.promptHash,
          seed: args.seed,
          styleAnchorId: args.styleAnchorId,
          notes: args.notes,
          jobId: args.jobId,
          seriesPage: args.seriesPage,
          appliedReferences: args.appliedReferences,
          droppedReferences: args.droppedReferences,
        });
        const persistedPath = ctx.workspace.resolveAssetPath(projectId, asset.assetId);
        const reconciledJob = ctx.jobLedger.reconcileDelegatedImport(projectDir, projectId, {
          promptHash: args.promptHash,
          jobId: args.jobId,
          assetId: asset.assetId,
          outputPath: persistedPath,
          sha256: asset.sha256,
        });
        if (args.seriesPage && ctx.workspace.loadProject(projectId).series) {
          ctx.workspace.bindSeriesPage(projectId, {
            pageIndex: args.seriesPage,
            assetId: asset.assetId,
            status: "draft",
          });
        }
        return ctx.assetOutcome(
          projectId,
          args.returnImage,
          asset,
          reconciledJob ? { reconciledJob } : undefined,
        );
      }
      case "render_html": {
        const asset = await renderHtmlToImage(
          ctx.workspace,
          projectId,
          {
            htmlContent: args.htmlContent,
            url: args.url,
            width: args.width,
            height: args.height,
            deviceScaleFactor: args.deviceScaleFactor,
            omitBackground: args.omitBackground,
            waitMs: args.waitMs,
            assetId: args.assetId,
            filename: args.filename,
          },
          signal,
        );
        if (args.seriesPage && ctx.workspace.loadProject(projectId).series) {
          ctx.workspace.bindSeriesPage(projectId, {
            pageIndex: args.seriesPage,
            assetId: asset.assetId,
            status: "draft",
          });
        }
        const projectDir = ctx.workspace.getProjectPaths(projectId).projectDir;
        const workerState = ctx.resolveReadyImageRoleExecutors("workers");
        const workerRunId = args.workerRunId?.trim() || undefined;
        const gateRes = defaultBrainGatePort.evaluateRoleDispatchGate({
          projectId,
          role: "worker",
          roleInstance: "image_template_coder",
          action: "image_generate(render_html)",
          roleEnabled: workerState.enabled,
          readyExecutorIds: workerState.readyExecutorIds,
          usedPlatformRole: Boolean(workerRunId),
          runId: workerRunId,
          bypassReason: args.bypassReason?.trim() || args.bypassRoleReason?.trim(),
          failedRunId: args.failedRunId?.trim(),
          verifyFailedRunId: ctx.makeImageFailedRunVerifier(projectId, projectDir),
        });
        recordImageRoleProvenance(projectDir, gateRes.provenance);
        return ctx.assetOutcome(projectId, args.returnImage, asset, {
          roleProvenance: gateRes.provenance,
          ...(gateRes.advisory ? { roleDispatchAdvisory: gateRes.advisory } : {}),
        });
      }
      case "render_template": {
        ctx.loadRegistry();
        const rendered = await renderImageTemplateAsset(
          ctx.workspace,
          ctx.repoRoot,
          projectId,
          ImageRenderTemplateOptionsSchema.parse({
            presetId: args.presetId,
            props: args.props,
            imageAssetId: args.imageAssetId,
            fontId: args.fontId,
            width: args.width,
            height: args.height,
            deviceScaleFactor: args.deviceScaleFactor,
            omitBackground: args.omitBackground,
            assetId: args.assetId,
            filename: args.filename,
            seriesPage: args.seriesPage,
          }),
          signal,
        );
        if (args.seriesPage && ctx.workspace.loadProject(projectId).series) {
          ctx.workspace.bindSeriesPage(projectId, {
            pageIndex: args.seriesPage,
            assetId: rendered.asset.assetId,
            status: "draft",
          });
        }
        return ctx.assetOutcome(projectId, args.returnImage, rendered.asset, {
          templateId: rendered.template.id,
          usedFontId: rendered.usedFontId,
          usedImageSource: rendered.usedImageSource,
        });
      }
      case "author_batch": {
        const tasks = args.tasks;
        if (!tasks?.length) throw new Error("author_batch requires at least one task");
        if (args.async === true && !args.dryRun) {
          return ctx.enqueueAsyncImageRoleJob(
            "image_template_coder",
            projectId,
            undefined,
            async (jobSignal) => (await image_generate({ ...raw, async: false }, jobSignal)).data,
          );
        }
        const result = await dispatchImageTemplateWorkerBatch({
          repoRoot: ctx.repoRoot,
          dataRoot: ctx.dataRoot,
          workspace: ctx.workspace,
          projectId,
          tasks,
          configPath: ctx.configPath,
          allocationOverride: args.allocationOverride,
          maxConcurrency: args.maxConcurrency,
          dryRun: args.dryRun,
          stageOnDryRun: args.stageOnDryRun,
          signal,
        });
        if (!args.dryRun) {
          const gateRes = defaultBrainGatePort.evaluateRoleDispatchGate({
            projectId,
            role: "worker",
            roleInstance: "image_template_coder",
            action: "image_generate(author_batch)",
            roleEnabled: true,
            readyExecutorIds: [],
            usedPlatformRole: true,
            outcome: result.ok ? "succeeded" : "failed",
          });
          recordImageRoleProvenance(
            ctx.workspace.getProjectPaths(projectId).projectDir,
            gateRes.provenance,
          );
        }
        return { data: result };
      }
      case "batch_generate": {
        const items = args.items;
        if (!items?.length) throw new Error("batch_generate requires at least one item");
        const registry = ctx.loadRegistry();
        const providers = ctx.configuredImageProviders(registry);
        const savedProviderId = ctx.defaultsStore.read(projectId)?.providerId;
        const { caps: providerCaps, failoverGroups } = imageProviderPoolMeta(ctx, registry);

        const allPoolNodesById = new Map<string, ProviderPoolNode>();
        let anyMultiNodePool = false;
        const itemStates = items.map((item, index) => {
          const explicitProviderId = item.providerId ?? args.providerId;
          const primary = selectImageProvider(providers, explicitProviderId, savedProviderId);
          const resolvedPool = resolveImagePoolForPrimary(
            providers,
            providerCaps,
            failoverGroups,
            primary,
            explicitProviderId,
          );
          const allowItemFailover = (item.allowFallback ?? args.allowFallback) !== false;
          const effectiveNodes =
            resolvedPool.hasMultiNodePool && !allowItemFailover && primary
              ? [
                  {
                    id: primary.id,
                    maxConcurrency: defaultImageProviderCap(primary, providerCaps),
                    isDefault: primary.isDefault,
                  },
                ]
              : resolvedPool.nodes;
          if (effectiveNodes.length > 1) anyMultiNodePool = true;
          for (const node of effectiveNodes) {
            if (!allPoolNodesById.has(node.id)) allPoolNodesById.set(node.id, node);
          }
          return {
            index,
            item,
            explicitProviderId,
            primaryId: primary?.id,
            nodes: effectiveNodes,
            strictPrimaryId: effectiveNodes.length > 1 ? resolvedPool.strictPrimaryId : undefined,
            allowItemFailover,
            triedProviders: new Set<string>(),
            lastError: undefined as unknown,
            status: "pending" as "pending" | "running" | "done",
          };
        });

        const totalPoolCap = Math.max(
          1,
          [...allPoolNodesById.values()].reduce((sum, node) => sum + node.maxConcurrency, 0),
        );
        const nominalStrictCap = itemStates.every((st) => st.strictPrimaryId)
          ? Math.max(
              1,
              [...new Set(itemStates.map((st) => st.strictPrimaryId!))].reduce(
                (sum, id) => sum + (allPoolNodesById.get(id)?.maxConcurrency ?? 4),
                0,
              ),
            )
          : totalPoolCap;
        const concurrencyCap = Math.min(32, nominalStrictCap);
        const requestedConcurrency = args.maxConcurrency ?? concurrencyCap;
        const concurrency = Math.max(1, Math.min(concurrencyCap, requestedConcurrency));
        const effectiveConcurrency = Math.min(concurrency, items.length);
        const dispatchCap = Math.max(concurrency, Math.min(32, totalPoolCap));

        const poolTracker = new ProviderPoolTracker([...allPoolNodesById.values()]);
        const nodeRuntimes = new Map<
          string,
          { inFlight: number; degraded: boolean; consecutiveRateLimits: number }
        >();
        for (const node of allPoolNodesById.values()) {
          nodeRuntimes.set(node.id, { inFlight: 0, degraded: false, consecutiveRateLimits: 0 });
        }

        const results: Array<{
          index: number;
          ok: boolean;
          status: "completed" | "delegate_to_brain" | "failed";
          providerId?: string;
          result?: unknown;
          assetId?: string;
          error?: string;
        }> = new Array(items.length);

        let totalInFlight = 0;
        let completedCount = 0;
        let wake: (() => void) | undefined;
        const notify = () => wake?.();

        const getEligibleNodes = (st: (typeof itemStates)[number]): ProviderPoolNode[] => {
          const untried = st.nodes.filter((node) => !st.triedProviders.has(node.id));
          if (st.strictPrimaryId) {
            const strictRt = nodeRuntimes.get(st.strictPrimaryId);
            if (
              strictRt &&
              !strictRt.degraded &&
              !st.triedProviders.has(st.strictPrimaryId) &&
              untried.some((node) => node.id === st.strictPrimaryId)
            ) {
              return untried.filter((node) => node.id === st.strictPrimaryId);
            }
          }
          return untried;
        };

        const runItemOnNode = async (
          st: (typeof itemStates)[number],
          chosenNode: ProviderPoolNode | undefined,
        ) => {
          const providerId = chosenNode?.id;
          const rt = providerId ? nodeRuntimes.get(providerId) : undefined;
          const releaseShared = providerId
            ? acquireSharedProviderSlot("image", providerId)
            : undefined;
          st.status = "running";
          totalInFlight += 1;
          if (rt) rt.inFlight += 1;
          if (providerId) poolTracker.recordAttempt(providerId);
          const useNodeOverride = st.nodes.length > 1 && providerId !== undefined;
          try {
            const outcome = await executeSingleGenerateItem(
              ctx,
              projectId,
              {
                ...st.item,
                providerId: useNodeOverride ? providerId : (st.item.providerId ?? args.providerId),
                model:
                  useNodeOverride && st.explicitProviderId && providerId !== st.explicitProviderId
                    ? undefined
                    : st.item.model,
                promptSpecId: st.item.promptSpecId ?? args.promptSpecId,
                compiledPromptContext: st.item.compiledPromptContext ?? args.compiledPromptContext,
                stage: st.item.stage ?? args.stage,
                resolutionTier: st.item.resolutionTier ?? args.resolutionTier,
                quality: st.item.quality ?? args.quality,
                sizeOverride: st.item.sizeOverride ?? args.sizeOverride,
                fitMode: st.item.fitMode ?? args.fitMode,
                allowFallback: useNodeOverride
                  ? false
                  : (st.item.allowFallback ?? args.allowFallback),
                allowDropExcessRefs: st.item.allowDropExcessRefs ?? args.allowDropExcessRefs,
                seriesPage: st.item.seriesPage ?? args.seriesPage,
                useCache: args.useCache,
                persistDefaults: args.persistDefaults,
                maxRetries: args.maxRetries,
                autoVerifyQc: args.autoVerifyQc,
                maxQualityRetries: args.maxQualityRetries,
              },
              signal,
            );
            if (providerId) {
              markSharedProviderHealthy("image", providerId);
              poolTracker.recordSuccess(providerId);
            }
            st.status = "done";
            completedCount += 1;
            results[st.index] = {
              index: st.index,
              ok: true,
              status: outcome.status,
              ...(providerId ? { providerId } : {}),
              result: outcome,
              ...(outcome.status === "completed" ? { assetId: outcome.asset.assetId } : {}),
            };
          } catch (error) {
            const errMsg = error instanceof Error ? error.message : String(error);
            st.lastError = error;
            if (providerId && rt && st.nodes.length > 1 && !signal?.aborted) {
              const classified = classifyProviderNodeFailure(error);
              if (classified.isNodeFailure) {
                markSharedProviderDegraded(
                  "image",
                  providerId,
                  classified.reason,
                  classified.cooldownMs,
                );
                if (classified.isHardOutage || !classified.isRateLimited) {
                  rt.degraded = true;
                } else {
                  rt.consecutiveRateLimits += 1;
                  if (rt.consecutiveRateLimits >= 2) rt.degraded = true;
                }
              }
              poolTracker.recordFailure(providerId, classified.reason, rt.degraded);
              st.triedProviders.add(providerId);
              const peer =
                classified.isNodeFailure && st.allowItemFailover
                  ? selectLeastUtilizedProvider(
                      st.nodes.filter((n) => !st.triedProviders.has(n.id)),
                      {
                        getInFlight: (id) => nodeRuntimes.get(id)?.inFlight ?? 0,
                        isDegraded: (id) => nodeRuntimes.get(id)?.degraded === true,
                        requireCapacity: false,
                      },
                    )
                  : undefined;
              if (peer) {
                poolTracker.recordFailover({
                  itemKey: st.item.assetId ?? `idx_${st.index}`,
                  fromProviderId: providerId,
                  toProviderId: peer.id,
                  reason: classified.reason,
                  stage: "generate",
                });
                st.status = "pending";
                return;
              }
            } else if (providerId) {
              poolTracker.recordFailure(providerId, errMsg, false);
            }
            st.status = "done";
            completedCount += 1;
            results[st.index] = {
              index: st.index,
              ok: false,
              status: "failed",
              ...(providerId ? { providerId } : {}),
              error: errMsg,
            };
          } finally {
            releaseShared?.();
            totalInFlight -= 1;
            if (rt) rt.inFlight -= 1;
            notify();
          }
        };

        const batchId = platformShortId("image-batch");
        const lease = { domain: "image", kind: "batch_generate", jobId: batchId };
        writeActiveJobLease(ctx.dataRoot, { ...lease, status: "running" });
        let leaseRefreshError: unknown;
        const leaseRefresh = setInterval(() => {
          try {
            writeActiveJobLease(ctx.dataRoot, { ...lease, status: "running" });
            leaseRefreshError = undefined;
          } catch (error) {
            leaseRefreshError = error;
          }
        }, 5 * 60_000).unref();

        try {
          while (completedCount < itemStates.length) {
            signal?.throwIfAborted();
            let dispatched = false;
            for (const st of itemStates) {
              if (st.status !== "pending") continue;
              if (st.nodes.length === 0) {
                dispatched = true;
                void runItemOnNode(st, undefined);
                continue;
              }
              const eligible = getEligibleNodes(st);
              const healthy = eligible.filter((n) => !nodeRuntimes.get(n.id)?.degraded);
              if (healthy.length === 0) {
                st.status = "done";
                completedCount += 1;
                const err = st.lastError;
                results[st.index] = {
                  index: st.index,
                  ok: false,
                  status: "failed",
                  error:
                    err instanceof Error
                      ? err.message
                      : `No healthy image provider left for item #${st.index}.`,
                };
                dispatched = true;
                continue;
              }
              if (totalInFlight >= dispatchCap) continue;
              const readyNow = healthy.filter((n) => {
                const rt = nodeRuntimes.get(n.id)!;
                return rt.inFlight < n.maxConcurrency;
              });
              if (readyNow.length === 0) continue;
              const chosen = selectLeastUtilizedProvider(readyNow, {
                getInFlight: (id) => nodeRuntimes.get(id)?.inFlight ?? 0,
                isDegraded: (id) => nodeRuntimes.get(id)?.degraded === true,
              });
              if (chosen) {
                dispatched = true;
                void runItemOnNode(st, chosen);
              }
            }
            if (completedCount >= itemStates.length) break;
            if (dispatched) continue;
            await new Promise<void>((resolve) => {
              const resume = () => {
                wake = undefined;
                signal?.removeEventListener("abort", resume);
                resolve();
              };
              wake = resume;
              signal?.addEventListener("abort", resume, { once: true });
              if (signal?.aborted) resume();
            });
          }
          signal?.throwIfAborted();

          const completedAssetIds = results
            .filter((r) => r.status === "completed" && r.assetId)
            .map((r) => r.assetId!);
          const contactSheet =
            args.buildContactSheet && completedAssetIds.length > 0
              ? await composeContactSheet(
                  ctx.workspace,
                  projectId,
                  { assetIds: completedAssetIds },
                  signal,
                )
              : undefined;

          if (leaseRefreshError) throw leaseRefreshError;
          const poolSummary =
            anyMultiNodePool || poolTracker.hasFailoverOrDegradation()
              ? poolTracker.buildSummary()
              : undefined;
          const payload = {
            projectId,
            total: items.length,
            completed: results.filter((r) => r.status === "completed").length,
            delegated: results.filter((r) => r.status === "delegate_to_brain").length,
            failed: results.filter((r) => r.status === "failed").length,
            concurrency,
            requestedConcurrency,
            effectiveConcurrency,
            ...(requestedConcurrency > concurrency
              ? {
                  concurrencyNotice: `Requested concurrency ${requestedConcurrency} was capped at ${concurrency}.`,
                }
              : {}),
            ...(poolSummary ? poolSummary : {}),
            results,
            ...(contactSheet ? { contactSheet } : {}),
          };
          return ctx.withImages(
            payload,
            args.returnImage,
            contactSheet ? [contactSheet.outputPath] : [],
          );
        } finally {
          clearInterval(leaseRefresh);
          removeActiveJobLease(ctx.dataRoot, lease);
        }
      }
      case "generate": {
        const registry = ctx.loadRegistry();
        const providers = ctx.configuredImageProviders(registry);
        const savedProviderId = ctx.defaultsStore.read(projectId)?.providerId;
        const { caps: providerCaps, failoverGroups } = imageProviderPoolMeta(ctx, registry);
        const primary = selectImageProvider(providers, args.providerId, savedProviderId);
        const pool = resolveImagePoolForPrimary(
          providers,
          providerCaps,
          failoverGroups,
          primary,
          args.providerId,
        );
        const usePoolFailover = pool.hasMultiNodePool && args.allowFallback !== false;

        let result: Awaited<ReturnType<typeof executeSingleGenerateItem>>;
        let poolSummary: ReturnType<ProviderPoolTracker["buildSummary"]> | undefined;
        if (!usePoolFailover) {
          result = await executeSingleGenerateItem(
            ctx,
            projectId,
            {
              prompt: nonempty.parse(args.prompt),
              promptSpecId: args.promptSpecId,
              compiledPromptContext: args.compiledPromptContext,
              negativePrompt: args.negativePrompt,
              providerId: args.providerId,
              width: args.width,
              height: args.height,
              stage: args.stage,
              resolutionTier: args.resolutionTier,
              quality: args.quality,
              sizeOverride: args.sizeOverride,
              model: args.model,
              seed: args.seed,
              role: args.role,
              styleAnchorId: args.styleAnchorId,
              assetId: args.assetId,
              referenceAssetIds: args.referenceAssetIds,
              referencePaths: args.referencePaths,
              references: args.references,
              allowFallback: args.allowFallback,
              allowDropExcessRefs: args.allowDropExcessRefs,
              fitMode: args.fitMode,
              seriesPage: args.seriesPage,
              notes: args.notes,
              useCache: args.useCache,
              persistDefaults: args.persistDefaults,
            },
            signal,
          );
        } else {
          const tracker = new ProviderPoolTracker(pool.nodes);
          const tried = new Set<string>();
          let lastError: unknown;
          let succeededResult: Awaited<ReturnType<typeof executeSingleGenerateItem>> | undefined;
          while (tried.size < pool.nodes.length) {
            signal?.throwIfAborted();
            const eligible = pool.nodes.filter((n) => !tried.has(n.id));
            const chosen =
              tried.size === 0 && args.providerId
                ? eligible.find((n) => n.id === args.providerId)
                : (selectLeastUtilizedProvider(eligible, {
                    getInFlight: (id) => getSharedProviderInFlight("image", id),
                    isDegraded: (id) => isSharedProviderDegraded("image", id).degraded,
                    requireCapacity: false,
                  }) ?? eligible[0]);
            if (!chosen) break;
            tried.add(chosen.id);
            const releaseShared = acquireSharedProviderSlot("image", chosen.id);
            tracker.recordAttempt(chosen.id);
            try {
              succeededResult = await executeSingleGenerateItem(
                ctx,
                projectId,
                {
                  prompt: nonempty.parse(args.prompt),
                  promptSpecId: args.promptSpecId,
                  compiledPromptContext: args.compiledPromptContext,
                  negativePrompt: args.negativePrompt,
                  providerId: chosen.id,
                  width: args.width,
                  height: args.height,
                  stage: args.stage,
                  resolutionTier: args.resolutionTier,
                  quality: args.quality,
                  sizeOverride: args.sizeOverride,
                  model: args.providerId && chosen.id !== args.providerId ? undefined : args.model,
                  seed: args.seed,
                  role: args.role,
                  styleAnchorId: args.styleAnchorId,
                  assetId: args.assetId,
                  referenceAssetIds: args.referenceAssetIds,
                  referencePaths: args.referencePaths,
                  references: args.references,
                  allowFallback: false,
                  allowDropExcessRefs: args.allowDropExcessRefs,
                  fitMode: args.fitMode,
                  seriesPage: args.seriesPage,
                  notes: args.notes,
                  useCache: args.useCache,
                  persistDefaults: args.persistDefaults,
                },
                signal,
              );
              markSharedProviderHealthy("image", chosen.id);
              tracker.recordSuccess(chosen.id);
              break;
            } catch (error) {
              lastError = error;
              if (signal?.aborted) throw error;
              const classified = classifyProviderNodeFailure(error);
              if (classified.isNodeFailure) {
                markSharedProviderDegraded(
                  "image",
                  chosen.id,
                  classified.reason,
                  classified.cooldownMs,
                );
              }
              tracker.recordFailure(chosen.id, classified.reason, classified.isNodeFailure);
              const remaining = pool.nodes.filter((n) => !tried.has(n.id));
              if (!classified.isNodeFailure || remaining.length === 0) throw error;
              const peer =
                selectLeastUtilizedProvider(remaining, {
                  getInFlight: (id) => getSharedProviderInFlight("image", id),
                  isDegraded: (id) => isSharedProviderDegraded("image", id).degraded,
                  requireCapacity: false,
                }) ?? remaining[0]!;
              tracker.recordFailover({
                itemKey: args.assetId ?? "generate",
                fromProviderId: chosen.id,
                toProviderId: peer.id,
                reason: classified.reason,
                stage: "generate",
              });
            } finally {
              releaseShared();
            }
          }
          if (!succeededResult) {
            throw lastError ?? new Error("All image providers in failoverGroup failed.");
          }
          result = succeededResult;
          if (tracker.hasFailoverOrDegradation()) {
            poolSummary = tracker.buildSummary();
          }
        }
        const finalResult = poolSummary ? { ...result, ...poolSummary } : result;
        if (finalResult.status === "delegate_to_brain") {
          return { data: finalResult };
        }
        return ctx.withImages(
          finalResult,
          args.returnImage,
          args.returnImage === false ? [] : [finalResult.outputPath],
        );
      }
    }
  };

  return { image_generate };
}
