import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { z } from "zod";
import { isToolDisabled } from "../../../../../platform/config/runtimeContext.js";
import {
  CreationProjectSchema,
  PlanTaskRecordSchema,
  type ProjectBibleSchema,
  type PromptSpecInput,
  PromptSpecInputSchema,
  type VideoGenMode,
  type VideoResolution,
} from "../../../../../platform/contracts/index.js";
import { platformShortId, sha256FileStream } from "../../../../../platform/core/hash.js";
import { resolveDomainOutputRoot } from "../../../../../platform/core/projectRoots.js";
import type { PlatformStore } from "../../../../../platform/core/store.js";
import { verifyClipFile } from "../../shared/clipVerify.js";
import type { PluginRegistryConfig } from "../../shared/contracts/index.js";
import {
  renderImageTemplate,
  renderManimScene,
  renderShader,
} from "../../shared/productionPresets.js";
import { styleBibleToProjectBible } from "../../shared/promptBridge.js";
import type { VideoWorkspace } from "../../shared/workspace.js";
import type { VideoDomainAdapter } from "../../video-code/videoAdapter.js";
import { VideoDomainWorkspaceHandler } from "../../video-code/videoWorkspace.js";
import {
  assertDiffusionBudget,
  buildDiffusionCacheKeyForRun,
  computeDraftFinalConsistencySummary,
  type DiffusionBudgetConfig,
  ensureDiffusionJobRecordFromStart,
  normalizeReferenceUrls,
  readCompiledShotPromptInfo,
  resolveDiffusionPromptPackage,
  resolveTargetVideoProvider,
  stageDiffusionReferences,
} from "../../video-diffusion/diffusionService.js";
import { DiffusionJobLedger } from "../../video-diffusion/jobLedger.js";
import type { VideoDiffusionDomainAdapter } from "../../video-diffusion/videoDiffusionAdapter.js";
import {
  defaultVideoGenProviderRegistry,
  VideoGenExecutionError,
  type VideoGenProviderRegistry,
  type VideoProviderAssetKind,
} from "../../video-diffusion/videoGenRegistry.js";
import type { MediaToolOutcome } from "../server.js";

export interface MediaProduceHandlerContext {
  repoRoot: string;
  dataRoot: string;
  workspace: VideoWorkspace;
  store: PlatformStore;
  videoAdapter: VideoDomainAdapter;
  diffusionAdapter: VideoDiffusionDomainAdapter;
  providerRegistry?: VideoGenProviderRegistry;
  readLegacyConfig: () => PluginRegistryConfig;
  activeDiffusionControllers: Map<string, AbortController>;
}

export function createMediaProduceHandler(ctx: MediaProduceHandlerContext) {
  const {
    repoRoot,
    dataRoot,
    workspace,
    store,
    videoAdapter,
    diffusionAdapter,
    providerRegistry = defaultVideoGenProviderRegistry,
    readLegacyConfig,
    activeDiffusionControllers,
  } = ctx;

  return async (args: Record<string, unknown>): Promise<MediaToolOutcome> => {
    const action = String(args.action ?? "image_template");
    const projectId = String(args.projectId ?? "");
    if (action === "image_template") {
      const res = await renderImageTemplate(workspace, repoRoot, projectId, {
        presetId: String(args.presetId ?? "launch-orbit"),
        props: args.props as Record<string, string> | undefined,
        imageAssetId: typeof args.imageAssetId === "string" ? args.imageAssetId : undefined,
        fontId: typeof args.fontId === "string" ? args.fontId : undefined,
        assetId: typeof args.assetId === "string" ? args.assetId : undefined,
      });
      const abs = workspace.resolveAssetAbsolutePath(projectId, res.asset.id);
      return {
        data: res,
        inlineImages:
          args.returnImage !== false ? [{ path: abs, mimeType: "image/png" }] : undefined,
      };
    }
    if (action === "shader") {
      const res = await renderShader(workspace, repoRoot, projectId, args as any);
      const abs = workspace.resolveAssetAbsolutePath(projectId, res.asset.id);
      return {
        data: res,
        inlineImages:
          args.returnImage !== false && res.asset.kind === "image" && fs.existsSync(abs)
            ? [{ path: abs, mimeType: "image/png" }]
            : undefined,
      };
    }
    if (action === "manim") {
      return { data: await renderManimScene(workspace, repoRoot, projectId, args as any) };
    }
    if (action === "verify_clip") {
      const registeredDir =
        projectId && workspace.projectExists(projectId)
          ? workspace.getProjectPaths(projectId).projectDir
          : undefined;
      const outDir = resolveDomainOutputRoot({
        dataRoot,
        repoRoot,
        toolName: "media_produce(verify_clip)",
        projectDir: typeof args.projectDir === "string" ? args.projectDir : undefined,
        outputDir: typeof args.outputDir === "string" ? args.outputDir : undefined,
        registeredProjectDir: registeredDir,
        subDir: "diffusion",
      }).rootDir;
      const ledger = new DiffusionJobLedger(outDir);
      const requestedJobId = typeof args.jobId === "string" ? args.jobId.trim() : "";
      const targetJob = requestedJobId ? ledger.get(requestedJobId) : undefined;
      if (requestedJobId && !targetJob) {
        throw new Error(`verify_clip could not find diffusion job '${requestedJobId}' in ledger.`);
      }
      const clipPath =
        typeof args.clipPath === "string" && args.clipPath.trim()
          ? path.resolve(args.clipPath.trim())
          : targetJob?.outputPath;
      if (!clipPath) {
        throw new Error("verify_clip requires 'clipPath' or a 'jobId' with an outputPath.");
      }
      if (!fs.statSync(clipPath, { throwIfNoEntry: false })?.isFile()) {
        throw new Error(`verify_clip clip file not found: '${clipPath}'.`);
      }
      const clipSha256 = sha256FileStream(clipPath).sha256;
      if (targetJob) {
        if (targetJob.outputSha256 && clipSha256 !== targetJob.outputSha256) {
          throw new Error(
            `verify_clip rejected '${clipPath}': SHA-256 does not match job '${targetJob.jobId}' outputSha256.`,
          );
        }
        if (
          !targetJob.outputSha256 &&
          targetJob.outputPath &&
          (process.platform === "win32" || process.platform === "darwin"
            ? path.resolve(clipPath).toLowerCase() !==
              path.resolve(targetJob.outputPath).toLowerCase()
            : path.resolve(clipPath) !== path.resolve(targetJob.outputPath))
        ) {
          throw new Error(
            `verify_clip rejected '${clipPath}': path does not match job '${targetJob.jobId}' outputPath.`,
          );
        }
      }
      const effectiveShotId =
        typeof args.shotId === "string" && args.shotId.trim()
          ? args.shotId.trim()
          : targetJob?.shotId;
      const loadedProj =
        projectId && workspace.projectExists(projectId)
          ? workspace.loadProject(projectId)
          : undefined;
      const shotObj = effectiveShotId
        ? loadedProj?.storyboard.shots.find((s) => s.id === effectiveShotId)
        : undefined;
      const compiledInfo =
        registeredDir && effectiveShotId
          ? readCompiledShotPromptInfo(registeredDir, effectiveShotId)?.info
          : undefined;
      const resolveOptionalRef = (explicit: unknown, role: string): string | undefined => {
        if (typeof explicit === "string" && explicit.trim()) return path.resolve(explicit.trim());
        const bound = compiledInfo?.referenceBindings?.[role];
        if (bound && registeredDir) {
          const candidate = path.isAbsolute(bound) ? bound : path.resolve(registeredDir, bound);
          if (fs.statSync(candidate, { throwIfNoEntry: false })?.isFile()) return candidate;
        }
        return undefined;
      };
      const expectedDurationSec =
        typeof args.expectedDurationSec === "number"
          ? args.expectedDurationSec
          : (targetJob?.durationSec ??
            (shotObj && loadedProj
              ? shotObj.durationInFrames / loadedProj.storyboard.fps
              : undefined));
      const expectedFps = typeof args.expectedFps === "number" ? args.expectedFps : undefined;
      const report = await verifyClipFile({
        clipPath,
        expectedDurationSec,
        expectedWidth: typeof args.expectedWidth === "number" ? args.expectedWidth : undefined,
        expectedHeight: typeof args.expectedHeight === "number" ? args.expectedHeight : undefined,
        expectedFps,
        requireAudio: args.requireAudio === true,
        firstFrameRefPath: resolveOptionalRef(args.firstFrameRefPath, "first_frame"),
        lastFrameRefPath: resolveOptionalRef(args.lastFrameRefPath, "last_frame"),
        outputDir: path.join(outDir, "verify-strips"),
        skipStrip: args.skipStrip === true,
      });
      if (targetJob) {
        ledger.attachVerifyReport(targetJob.jobId, {
          passed: report.passed,
          blockingIssues: report.blockingIssues,
          warnings: report.warnings,
          jitterAlert: report.temporal.jitterAlert,
          flickerAlert: report.temporal.flickerAlert,
          ...(report.stripPath ? { stripPath: report.stripPath } : {}),
          clipSha256,
          checkedAt: report.checkedAt,
        });
      }
      return {
        data: { report, ...(targetJob ? { jobId: targetJob.jobId } : {}) },
        ...(args.returnImage !== false && report.stripPath
          ? { inlineImages: [{ path: report.stripPath }] }
          : {}),
      };
    }
    if (action === "approve_draft") {
      const registeredDir =
        projectId && workspace.projectExists(projectId)
          ? workspace.getProjectPaths(projectId).projectDir
          : undefined;
      const outDir = resolveDomainOutputRoot({
        dataRoot,
        repoRoot,
        toolName: "media_produce(approve_draft)",
        projectDir: typeof args.projectDir === "string" ? args.projectDir : undefined,
        outputDir: typeof args.outputDir === "string" ? args.outputDir : undefined,
        registeredProjectDir: registeredDir,
        subDir: "diffusion",
      }).rootDir;
      const ledger = new DiffusionJobLedger(outDir);
      const jobId = typeof args.jobId === "string" ? args.jobId.trim() : "";
      if (!jobId) throw new Error("approve_draft requires 'jobId'.");
      if (
        args.verdict !== "approved" &&
        args.verdict !== "rejected" &&
        args.verdict !== "pending"
      ) {
        throw new Error(
          "approve_draft requires explicit 'verdict' ('approved', 'rejected', or 'pending').",
        );
      }
      const verdict = args.verdict;
      const notes = typeof args.notes === "string" ? args.notes : undefined;
      const existingJob = ledger.get(jobId);
      let stripSha256 =
        typeof args.stripSha256 === "string" && /^[a-f0-9]{64}$/i.test(args.stripSha256)
          ? args.stripSha256.toLowerCase()
          : undefined;
      if (
        !stripSha256 &&
        existingJob?.verifySummary?.stripPath &&
        fs.statSync(existingJob.verifySummary.stripPath, { throwIfNoEntry: false })?.isFile()
      ) {
        stripSha256 = sha256FileStream(existingJob.verifySummary.stripPath).sha256;
      }
      const visualReviewRef =
        typeof args.visualReviewId === "string" || stripSha256
          ? {
              ...(typeof args.visualReviewId === "string" && args.visualReviewId.trim()
                ? { reviewId: args.visualReviewId.trim() }
                : {}),
              ...(stripSha256 ? { stripSha256 } : {}),
              ...(notes ? { notes } : {}),
              reviewedAt: new Date().toISOString(),
            }
          : undefined;
      const updated = ledger.updateDraftVerdict(jobId, verdict, notes, visualReviewRef);
      return { data: { job: updated } };
    }
    if (action === "diffusion_list") {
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
    }
    if (action === "provider_capabilities") {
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
      if (!target.enabled || isToolDisabled(target.id)) {
        return {
          data: {
            providerId: target.id,
            enabled: false,
            probe,
            capabilitiesSupported: Boolean(mod.discoverCapabilities),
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
            modes: target.modes,
            supportedResolutions: target.supportedResolutions,
            durationRangeSec: target.durationRangeSec,
            supportsNativeAudio: target.supportsNativeAudio,
            supportsDraftToFinal: target.supportsDraftToFinal,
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
        data: { providerId: target.id, enabled: true, probe, capabilitiesSupported: true, report },
      };
    }
    if (action === "provider_assets") {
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
    }
    if (action === "diffusion_status") {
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
              })
            : mod.pollStatus
              ? await Promise.all(
                  recs.map((r) =>
                    mod.pollStatus!(provider, r.providerJobId!, process.env, r.outputPath, {
                      noWatermark: args.noWatermark === true,
                    }),
                  ),
                )
              : [];
          for (const resItem of results) {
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
            const pollResult = ledger.updateFromPoll(matched.jobId, {
              status: nextStatus,
              workRef: resItem.workRef,
              canUpscaleFinal: resItem.canUpscaleFinal,
              creditsConsumed: resItem.creditsConsumed,
              videoUrl: resItem.videoUrl,
              urlWithoutWatermark: resItem.urlWithoutWatermark,
              previewUrl: resItem.previewUrl,
              needsReconcile: resItem.needsReconcile,
              sampleInfo: resItem.sampleInfo,
              outputPath: resItem.outputPath,
            });
            updatedJobs.push(pollResult.job);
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
          const queried = await mod.pollStatus(
            provider,
            record.providerJobId,
            process.env,
            record.outputPath,
            {
              noWatermark: args.noWatermark === true || record.noWatermark === true,
              timeoutMs: 60_000,
            },
          );
          const nextStatus =
            queried.status === "succeeded"
              ? "completed"
              : queried.status === "failed"
                ? "failed"
                : queried.status === "running"
                  ? "running"
                  : "queued";
          const pollResult = ledger.updateFromPoll(record.jobId, {
            status: nextStatus,
            workRef: queried.workRef,
            canUpscaleFinal: queried.canUpscaleFinal,
            creditsConsumed: queried.creditsConsumed,
            videoUrl: queried.videoUrl,
            urlWithoutWatermark: queried.urlWithoutWatermark,
            previewUrl: queried.previewUrl,
            needsReconcile: queried.needsReconcile,
            sampleInfo: queried.sampleInfo,
            outputPath: queried.outputPath,
          });
          return {
            data: {
              job: pollResult.job,
              queried,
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
    }
    if (action === "diffusion_cancel") {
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
    }
    if (action === "diffusion_video") {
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
        const { inputArtifacts, refHashes } =
          args.referencePaths && typeof args.referencePaths === "object"
            ? stageDiffusionReferences(
                args.referencePaths as Record<string, string>,
                inputsDir,
                () => platformShortId("art"),
              )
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
        const effectiveDraftOnly = approvedDraft
          ? false
          : typeof args.draftOnly === "boolean"
            ? args.draftOnly
            : undefined;
        const effectiveStage: "draft" | "final" = approvedDraft
          ? "final"
          : args.stage === "draft" || args.stage === "final"
            ? args.stage
            : effectiveDraftOnly
              ? "draft"
              : "final";
        const effectiveSeed = typeof args.seed === "number" ? args.seed : approvedDraft?.seed;
        const effectiveWorkRef = requestedSourceWorkRef ?? approvedDraft?.workRef;
        const effectiveModel = typeof args.model === "string" ? args.model : approvedDraft?.model;
        const effectiveDurationSec =
          typeof args.durationSec === "number" ? args.durationSec : approvedDraft?.durationSec;
        const effectiveAspectRatio =
          typeof args.aspectRatio === "string" ? args.aspectRatio : approvedDraft?.aspectRatio;
        const effectiveWorkflowId =
          typeof args.workflowId === "string" ? args.workflowId : approvedDraft?.workflowId;
        const provisionalMode = (
          typeof args.mode === "string" ? args.mode : (approvedDraft?.mode ?? "i2v")
        ) as VideoGenMode;
        let parsedSpec: PromptSpecInput | undefined;
        let savedBible: z.infer<typeof ProjectBibleSchema> | undefined;
        let loadedStyleBible:
          | ReturnType<typeof workspace.loadProject>["storyboard"]["styleBible"]
          | undefined;
        if (registeredProjectDir) {
          try {
            loadedStyleBible = workspace.loadProject(projectId).storyboard.styleBible;
          } catch {
            loadedStyleBible = undefined;
          }
        }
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
          repoRoot,
          projectDir: registeredProjectDir,
          shotId: typeof args.shotId === "string" ? args.shotId : undefined,
        });
        const effectiveMode = (
          typeof args.mode === "string"
            ? args.mode
            : (approvedDraft?.mode ?? prePrompt.inheritedMode ?? "i2v")
        ) as VideoGenMode;
        const requestedProviderId =
          typeof args.providerId === "string"
            ? args.providerId
            : (approvedDraft?.providerId ?? prePrompt.inheritedProviderId);
        const configuredVideoProviders = readLegacyConfig().videoProviders;
        const resolvedProvider = resolveTargetVideoProvider(
          configuredVideoProviders,
          requestedProviderId,
          effectiveMode,
          {
            durationSec: effectiveDurationSec,
            resolution:
              typeof args.resolution === "string"
                ? (args.resolution as VideoResolution)
                : undefined,
            requiresDraftToFinal: Boolean(effectiveWorkRef),
          },
        );
        const effectiveResolution =
          typeof args.resolution === "string"
            ? (args.resolution as VideoResolution)
            : effectiveDraftOnly
              ? (resolvedProvider.defaultDraftResolution ?? "480p")
              : approvedDraft
                ? (resolvedProvider.defaultFinalResolution ?? "1080p")
                : undefined;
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
          generateAudio: typeof args.generateAudio === "boolean" ? args.generateAudio : undefined,
          refHashes,
          referenceUrls: normalizedRefUrls,
          sourceWorkRef: effectiveWorkRef,
        });
        if (args.skipCache !== true) {
          const cached = ledger.findCachedCompleted(cacheKey);
          if (cached) {
            return {
              data: {
                cacheHit: true,
                jobId: cached.jobId,
                outputPath: cached.outputPath,
                job: cached,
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
          now,
        });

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
            noWatermark: typeof noWatermarkVal === "boolean" ? noWatermarkVal : undefined,
            hdr: hdrVal === "none" || hdrVal === "hdr" ? hdrVal : undefined,
            imageCount: typeof imageCountVal === "number" ? imageCountVal : undefined,
            keepOriginalSound:
              typeof keepOriginalSoundVal === "boolean" ? keepOriginalSoundVal : undefined,
            enableAudio: typeof enableAudioVal === "boolean" ? enableAudioVal : undefined,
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
            diffusionDir: outDir,
            projectDir: registeredProjectDir,
            ledgerJobId: internalJobId,
            maxRetries: typeof args.maxRetries === "number" ? args.maxRetries : undefined,
            referenceUrls: normalizedRefUrls,
            generateAudio: typeof args.generateAudio === "boolean" ? args.generateAudio : undefined,
            outputFilename:
              typeof args.outputFilename === "string"
                ? args.outputFilename
                : `${internalJobId}.mp4`,
          },
          outputSpec: { kind: "video_clip" },
          status: "running",
          attemptCount: 1,
          createdAt: now,
          updatedAt: now,
        });
        let res: Awaited<ReturnType<typeof diffusionAdapter.executeTask>>;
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
              attemptNumber: 1,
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
        } catch (error) {
          if (abortController.signal.aborted) {
            ledger.markCancelled(internalJobId, "Cancelled by user.");
          } else {
            const genErr = error instanceof VideoGenExecutionError ? error : undefined;
            const nextStatus =
              genErr?.details.providerStatus === "queued" ||
              genErr?.details.providerStatus === "running"
                ? genErr.details.providerStatus
                : "failed";
            ledger.upsert({
              ...baseRecord,
              status: nextStatus,
              ...(genErr?.details.jobId ? { providerJobId: genErr.details.jobId } : {}),
              ...(genErr?.details.workRef ? { workRef: genErr.details.workRef } : {}),
              ...(genErr?.details.providerId ? { providerId: genErr.details.providerId } : {}),
              ...(genErr?.details.needsReconcile ? { needsReconcile: true } : {}),
              error: error instanceof Error ? error.message.slice(0, 1000) : String(error),
              updatedAt: new Date().toISOString(),
            });
          }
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
        const committed = ledger.commitCompletedRun(internalJobId, {
          providerId:
            typeof outMeta.providerId === "string" ? outMeta.providerId : persisted.providerId,
          providerJobId:
            typeof outMeta.jobId === "string" ? outMeta.jobId : persisted.providerJobId,
          workRef: typeof outMeta.workRef === "string" ? outMeta.workRef : persisted.workRef,
          seed: typeof outMeta.seed === "number" ? outMeta.seed : persisted.seed,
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
          ...(typeof noWatermarkVal === "boolean" ? { noWatermark: noWatermarkVal } : {}),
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
        const completedRecord = committed.job;
        return {
          data: {
            jobId: completedRecord.jobId,
            outputPath: finalPath,
            cacheHit: false,
            job: completedRecord,
            ...(consistencySummary ? { consistencySummary } : {}),
            submission: res.submission,
          },
        };
      } finally {
        activeDiffusionControllers.delete(internalJobId);
        fs.rmSync(workDir, { recursive: true, force: true });
      }
    }
    if (action === "bind_clip") {
      const clipPath = path.resolve(String(args.clipPath ?? ""));
      if (!fs.statSync(clipPath, { throwIfNoEntry: false })?.isFile()) {
        throw new Error(`bind_clip clip file not found: '${clipPath}'.`);
      }
      const actualClipSha256 = sha256FileStream(clipPath).sha256;
      const explicitJobId = typeof args.jobId === "string" ? args.jobId.trim() : "";
      const shotId = String(args.shotId ?? platformShortId("clip"));
      const allowUnverified = args.allowUnverified === true;
      const registeredDir =
        projectId && workspace.projectExists(projectId)
          ? workspace.getProjectPaths(projectId).projectDir
          : undefined;
      let diffusionProvenance: Record<string, unknown> | undefined;
      if (registeredDir) {
        const diffDir = path.join(registeredDir, "diffusion");
        const ledgerExists = fs
          .statSync(path.join(diffDir, "jobs.json"), { throwIfNoEntry: false })
          ?.isFile();
        if (explicitJobId && !ledgerExists) {
          throw new Error(
            `bind_clip could not find diffusion/jobs.json for job '${explicitJobId}'.`,
          );
        }
        if (ledgerExists) {
          const ledger = new DiffusionJobLedger(diffDir);
          const matchedJob = explicitJobId
            ? ledger.get(explicitJobId)
            : ledger
                .list()
                .find(
                  (j) =>
                    j.outputPath &&
                    path.resolve(j.outputPath).toLowerCase() === clipPath.toLowerCase(),
                );
          if (explicitJobId && !matchedJob) {
            throw new Error(`bind_clip could not find diffusion job '${explicitJobId}' in ledger.`);
          }
          if (matchedJob) {
            if (!allowUnverified) {
              if (matchedJob.status === "cancelled") {
                throw new Error(
                  `Refusing to bind cancelled diffusion job '${matchedJob.jobId}'. Pass allowUnverified=true to override.`,
                );
              }
              if (matchedJob.outputSha256 && actualClipSha256 !== matchedJob.outputSha256) {
                throw new Error(
                  `Refusing to bind '${clipPath}': SHA-256 does not match job '${matchedJob.jobId}' outputSha256.`,
                );
              }
              if (
                matchedJob.verifySummary?.clipSha256 &&
                actualClipSha256 !== matchedJob.verifySummary.clipSha256
              ) {
                throw new Error(
                  `Refusing to bind '${clipPath}': SHA-256 does not match verified clipSha256 for job '${matchedJob.jobId}'.`,
                );
              }
              if (
                explicitJobId &&
                !matchedJob.outputSha256 &&
                !matchedJob.verifySummary?.clipSha256 &&
                (!matchedJob.outputPath ||
                  (process.platform === "win32" || process.platform === "darwin"
                    ? path.resolve(clipPath).toLowerCase() !==
                      path.resolve(matchedJob.outputPath).toLowerCase()
                    : path.resolve(clipPath) !== path.resolve(matchedJob.outputPath)))
              ) {
                throw new Error(
                  `Refusing to bind '${clipPath}': path does not match job '${matchedJob.jobId}' outputPath.`,
                );
              }
              if (matchedJob.stage === "draft" && !matchedJob.verifySummary?.passed) {
                throw new Error(
                  `Refusing to bind unverified draft clip '${matchedJob.jobId}'. Run media_produce(action='verify_clip', jobId='${matchedJob.jobId}') first or pass allowUnverified=true.`,
                );
              }
              if (
                matchedJob.stage === "final" &&
                matchedJob.consistencySummary &&
                !matchedJob.consistencySummary.consistent
              ) {
                throw new Error(
                  `Refusing to bind inconsistent final diffusion clip '${matchedJob.jobId}' (${matchedJob.consistencySummary.blockingIssues.join("; ")}). Pass allowUnverified=true to override.`,
                );
              }
            }
            diffusionProvenance = {
              jobId: matchedJob.jobId,
              providerId: matchedJob.providerId,
              model: matchedJob.model,
              mode: matchedJob.mode,
              stage: matchedJob.stage,
              resolution: matchedJob.resolution,
              seed: matchedJob.seed,
              workRef: matchedJob.workRef,
              sourceDraftJobId: matchedJob.sourceDraftJobId,
              clipSha256: actualClipSha256,
              verifyPassed: matchedJob.verifySummary?.passed,
              consistent: matchedJob.consistencySummary?.consistent,
            };
          }
        }
      }
      const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "af-media-bind-"));
      const inputsDir = path.join(workDir, "inputs");
      const stagingDir = path.join(workDir, "staging");
      fs.mkdirSync(inputsDir, { recursive: true });
      fs.mkdirSync(stagingDir, { recursive: true });
      try {
        const stagedIn = path.join(inputsDir, path.basename(clipPath));
        fs.copyFileSync(clipPath, stagedIn);
        const now = new Date().toISOString();
        const project = CreationProjectSchema.parse({
          id: projectId,
          name: projectId,
          goal: "Bind clip",
          workspaceKinds: ["video"],
          createdAt: now,
          updatedAt: now,
        });
        const task = PlanTaskRecordSchema.parse({
          id: platformShortId("task"),
          planId: "plan-direct",
          projectId,
          planRevision: 1,
          title: "video.bind_clip",
          objective: "Bind video clip to shot",
          workspaceKind: "video",
          workspaceId: projectId,
          capability: "video.bind_clip",
          parameters: {
            shotId,
            assetId: typeof args.assetId === "string" ? args.assetId : undefined,
            title: typeof args.title === "string" ? args.title : undefined,
            durationInFrames:
              typeof args.durationInFrames === "number" ? args.durationInFrames : undefined,
            props:
              args.props && typeof args.props === "object"
                ? (args.props as Record<string, unknown>)
                : undefined,
            normalizeStream: args.normalizeStream === true,
            skipStrictProbe: args.skipStrictProbe === true,
            diffusionProvenance,
          },
          outputSpec: { kind: "video_clip" },
          status: "running",
          attemptCount: 1,
          createdAt: now,
          updatedAt: now,
        });
        const res = await videoAdapter.executeTask({
          repoRoot,
          dataRoot,
          project,
          task,
          attempt: {
            attemptId: platformShortId("att"),
            projectId,
            planId: "plan-direct",
            planRevision: 1,
            taskId: task.id,
            attemptNumber: 1,
            ownerId: "media-mcp",
            executorId: videoAdapter.id,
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
          inputArtifacts: {
            clip: {
              artifactId: platformShortId("art"),
              kind: "video_clip",
              filename: path.basename(clipPath),
              sha256: sha256FileStream(stagedIn).sha256,
              stagedInputPath: stagedIn,
              metadata: {},
            },
          },
          signal: new AbortController().signal,
        });
        const handler = new VideoDomainWorkspaceHandler(workspace, repoRoot);
        for (const patch of res.submission.patches) {
          const applied = await handler.applyPatch(project, patch);
          if (!applied.ok) throw new Error(applied.conflict.message);
        }
        return {
          data: {
            bound: true,
            shotId,
            ...(diffusionProvenance ? { diffusionProvenance } : {}),
            submission: res.submission,
          },
        };
      } finally {
        fs.rmSync(workDir, { recursive: true, force: true });
      }
    }
    throw new Error(`Unknown media_produce action '${action}'`);
  };
}
