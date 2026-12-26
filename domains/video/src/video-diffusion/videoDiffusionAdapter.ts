import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { readDiffusionDefaults } from "../../../../platform/config/diffusionDefaultsStore.js";
import type {
  AdapterEnvironmentProbe,
  AdapterProbeOptions,
  AdapterTaskContext,
  AdapterTaskExecutionResult,
  CapabilityDeclaration,
  CreationProject,
  DiffusionReusableParams,
  DomainAdapter,
  PlanTaskRecord,
} from "../../../../platform/contracts/index.js";
import {
  PromptSpecInputSchema,
  VideoGenModeSchema,
  VideoResolutionSchema,
} from "../../../../platform/contracts/index.js";
import { sha256FileStream } from "../../../../platform/core/hash.js";
import { WorkerCircuitBreaker } from "../../../../platform/executors/circuitBreaker.js";
import { withRenderLock } from "../../../../platform/roles/shared/renderLock.js";
import type { PluginRegistryConfig, VideoProviderPlugin } from "../shared/contracts/index.js";
import { shortId } from "../shared/hash.js";
import {
  resolveEffectiveDiffusionParams,
  resolvePreferredProviderId,
} from "./diffusionDefaults.js";
import {
  assertDiffusionBudget,
  assertIsolatedReferenceRole,
  buildDiffusionCacheKeyForRun,
  computeDraftFinalConsistencySummary,
  type DiffusionBudgetConfig,
  ensureDiffusionJobRecordFromStart,
  executeWithDiffusionResilience,
  extractDraftPromotionHint,
  isDraftClipRole,
  isReferenceSheetRole,
  readProjectDiffusionParams,
  resolveDiffusionPromptPackage,
  resolveTargetVideoProvider,
  tryWritebackDiffusionDefaults,
} from "./diffusionService.js";
import { DiffusionJobLedger, type DiffusionJobRecord } from "./jobLedger.js";
import {
  BUILT_IN_VIDEO_PROVIDER_TEMPLATES,
  VIDEO_DIFFUSION_ADAPTER_ID,
  VIDEO_DIFFUSION_CAPABILITY,
} from "./videoGenProviders.js";
import {
  defaultVideoGenProviderRegistry,
  VideoGenExecutionError,
  type VideoGenProviderRegistry,
} from "./videoGenRegistry.js";

const DiffusionTaskParamsSchema = z.object({
  prompt: z.string().max(16000).optional(),
  promptSpec: PromptSpecInputSchema.optional(),
  negativePrompt: z.string().max(4000).optional(),
  mode: VideoGenModeSchema.optional(),
  providerId: z.string().min(1).max(64).optional(),
  shotId: z.string().min(1).max(120).optional(),
  durationSec: z.number().positive().max(120).optional(),
  aspectRatio: z.string().min(1).max(32).optional(),
  seed: z.number().int().optional(),
  model: z.string().max(120).optional(),
  generateAudio: z.boolean().optional(),
  draftOnly: z.boolean().optional(),
  resolution: VideoResolutionSchema.optional(),
  stage: z.enum(["draft", "final"]).optional(),
  poll: z.boolean().optional(),
  pollTimeoutSec: z.number().int().positive().max(1800).optional(),
  noWatermark: z.boolean().optional(),
  hdr: z.enum(["none", "hdr"]).optional(),
  imageCount: z.number().int().min(1).max(4).optional(),
  keepOriginalSound: z.boolean().optional(),
  enableAudio: z.boolean().optional(),
  allowEmptyPrompt: z.boolean().optional(),
  elements: z
    .array(
      z.object({
        id: z.string().min(1),
        bindName: z.string().optional(),
        type: z.string().optional(),
      }),
    )
    .max(15)
    .optional(),
  motionId: z.string().min(1).max(120).optional(),
  motionDirection: z.string().min(1).max(64).optional(),
  namedInputs: z.record(z.string(), z.string()).optional(),
  taskTraceId: z.string().min(1).max(120).optional(),
  rationale: z.string().max(400).optional(),
  draftJobId: z.string().min(1).max(120).optional(),
  sourceWorkRef: z.string().min(1).max(400).optional(),
  workflowId: z.string().min(1).max(120).optional(),
  skipCache: z.boolean().optional(),
  persistDefaults: z.boolean().optional(),
  persistSeed: z.boolean().optional(),
  diffusionDir: z.string().min(1).max(1024).optional(),
  projectDir: z.string().min(1).max(1024).optional(),
  ledgerJobId: z.string().min(1).max(120).optional(),
  maxRetries: z.number().int().min(0).max(3).optional(),
  budget: z
    .object({
      maxTotalJobs: z.number().int().positive().optional(),
      maxDraftJobsPerShot: z.number().int().positive().optional(),
      maxTotalDurationSec: z.number().positive().optional(),
    })
    .optional(),
  outputFilename: z
    .string()
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*\.mp4$/)
    .default("diffusion-clip.mp4"),
  referenceUrls: z
    .array(z.object({ role: z.string().min(1), url: z.string().url() }))
    .max(12)
    .optional(),
});

export interface VideoDiffusionAdapterOptions {
  repoRoot: string;
  dataRoot: string;
  getPluginRegistryConfig?: () => PluginRegistryConfig;
  providerRegistry?: VideoGenProviderRegistry;
  resolveDiffusionDir?: (context: AdapterTaskContext) => string;
  circuitBreaker?: WorkerCircuitBreaker;
  budget?: DiffusionBudgetConfig;
  defaultsStorePath?: string;
}

export class VideoDiffusionDomainAdapter implements DomainAdapter {
  readonly id = VIDEO_DIFFUSION_ADAPTER_ID;
  readonly workspaceKind = "video" as const;
  private readonly getConfig?: () => PluginRegistryConfig;
  private readonly providerRegistry: VideoGenProviderRegistry;
  private readonly resolveDiffusionDirOverride?: (context: AdapterTaskContext) => string;
  readonly circuitBreaker: WorkerCircuitBreaker;
  private readonly defaultBudget?: DiffusionBudgetConfig;
  private readonly defaultsStorePath?: string;

  constructor(options: VideoDiffusionAdapterOptions) {
    this.getConfig = options.getPluginRegistryConfig;
    this.providerRegistry = options.providerRegistry ?? defaultVideoGenProviderRegistry;
    this.resolveDiffusionDirOverride = options.resolveDiffusionDir;
    this.circuitBreaker = options.circuitBreaker ?? new WorkerCircuitBreaker();
    this.defaultBudget = options.budget;
    this.defaultsStorePath = options.defaultsStorePath;
  }

  private providers(): VideoProviderPlugin[] {
    const configured = this.getConfig?.().videoProviders;
    return configured?.length ? configured : BUILT_IN_VIDEO_PROVIDER_TEMPLATES;
  }

  private resolveProjectDir(context: AdapterTaskContext, explicit?: string): string | undefined {
    if (explicit) return path.resolve(explicit);
    const ref = context.project.workspaceRefs.find((r) => r.kind === this.workspaceKind);
    const metaDir =
      typeof ref?.metadata.projectDir === "string" && ref.metadata.projectDir.trim()
        ? ref.metadata.projectDir.trim()
        : undefined;
    if (metaDir) return path.resolve(metaDir);
    if (ref?.rootRelativePath && path.isAbsolute(ref.rootRelativePath)) {
      return path.resolve(ref.rootRelativePath);
    }
    if (ref?.workspaceId) {
      const candidate = path.join(context.dataRoot, "projects", ref.workspaceId);
      if (fs.statSync(path.join(candidate, "state.json"), { throwIfNoEntry: false })?.isFile()) {
        return candidate;
      }
    }
    return undefined;
  }

  private resolveDiffusionDir(
    context: AdapterTaskContext,
    explicit?: string,
    projectDir?: string,
  ): string {
    if (explicit) return path.resolve(explicit);
    if (this.resolveDiffusionDirOverride) return this.resolveDiffusionDirOverride(context);
    if (projectDir) return path.join(projectDir, "diffusion");
    return path.join(context.dataRoot, "projects", context.project.id, "diffusion");
  }

  capabilities(): CapabilityDeclaration[] {
    const configuredIds = [...new Set(this.providers().map((p) => p.id))];
    const optionalTools =
      configuredIds.length > 0 ? configuredIds : ["kling-cli", "comfyui-video-mcp"];
    return [
      {
        adapterId: this.id,
        capability: VIDEO_DIFFUSION_CAPABILITY,
        description:
          "Generate a diffusion video clip (t2v/i2v/first_last/full_ref) through an enabled videoProviders entry.",
        workspaceKind: this.workspaceKind,
        outputKinds: ["video_clip"],
        requiredTools: [],
        optionalTools,
        mutatesWorkspace: true,
        requiredWriteClaims: [],
        supportsWorkers: false,
      },
    ];
  }

  resolveRequiredWriteClaims(project: CreationProject, task: PlanTaskRecord): string[] {
    const shotId =
      typeof task.parameters.shotId === "string" && task.parameters.shotId.trim()
        ? task.parameters.shotId.trim()
        : "default";
    return [`diffusion:${project.id}:${shotId}`];
  }

  probe(options?: AdapterProbeOptions): AdapterEnvironmentProbe {
    const requested = options?.requiredTools?.length ? new Set(options.requiredTools) : undefined;
    const list = this.providers().filter((p) => !requested || requested.has(p.id));
    const tools = list.map((provider) => {
      const result = this.providerRegistry.probeProvider(provider);
      return {
        toolId: provider.id,
        available: result.available,
        required: false,
        resolvedPath: result.resolvedCommand,
        detail: result.detail,
      };
    });
    return {
      adapterId: this.id,
      workspaceKind: this.workspaceKind,
      available: tools.some((tool) => tool.available),
      tools,
      capabilities: this.capabilities(),
      notes:
        "Independent diffusion video sub-domain sharing workspaceKind='video'. All providers default to enabled=false and require explicit user approval (Option B) or explicit switch to code_motion.",
    };
  }

  async executeTask(context: AdapterTaskContext): Promise<AdapterTaskExecutionResult> {
    if (context.task.capability !== VIDEO_DIFFUSION_CAPABILITY) {
      throw new Error(`Unsupported video-diffusion capability '${context.task.capability}'.`);
    }
    const params = DiffusionTaskParamsSchema.parse(context.task.parameters);
    const projectDir = this.resolveProjectDir(context, params.projectDir);
    const diffusionDir = this.resolveDiffusionDir(context, params.diffusionDir, projectDir);
    const ledger = new DiffusionJobLedger(diffusionDir);
    const managedByExternalLedger = Boolean(params.ledgerJobId);
    const jobId = params.ledgerJobId ?? shortId("diff");

    // Extract draft promotion metadata from draft_clip inputArtifacts and never pass MP4s as --image.
    const draftHint = extractDraftPromotionHint(context.inputArtifacts);
    const referencePaths: Array<{ role: string; path: string }> = [];
    const refHashes: Record<string, string> = {};
    for (const [role, artifact] of Object.entries(context.inputArtifacts)) {
      if (isDraftClipRole(role) || isReferenceSheetRole(role)) continue;
      assertIsolatedReferenceRole(role, artifact.stagedInputPath);
      referencePaths.push({ role, path: artifact.stagedInputPath });
      refHashes[role] = artifact.sha256;
    }

    const requestedDraftJobId = params.draftJobId ?? draftHint.draftJobId;
    const requestedSourceWorkRef = params.sourceWorkRef ?? draftHint.sourceWorkRef;
    const defaultsData = readDiffusionDefaults(context.dataRoot, this.defaultsStorePath);
    const projectDiffusion = readProjectDiffusionParams(projectDir, params.shotId);
    const approvedDraft =
      requestedDraftJobId || requestedSourceWorkRef
        ? ledger.assertCanPromoteDraft({
            draftJobId: requestedDraftJobId,
            sourceWorkRef: requestedSourceWorkRef,
          })
        : undefined;

    const isDraftToFinal = Boolean(approvedDraft || requestedSourceWorkRef);
    const effectiveWorkRef = requestedSourceWorkRef ?? approvedDraft?.workRef;

    // Resolve prompt package before choosing provider when shotId can supply inherited providerId/mode/params.
    const provisionalMode = params.mode ?? approvedDraft?.mode ?? "i2v";
    const prePrompt = resolveDiffusionPromptPackage({
      prompt: params.prompt,
      negativePrompt: params.negativePrompt,
      mode: provisionalMode,
      promptSpec: params.promptSpec,
      repoRoot: context.repoRoot,
      projectDir,
      shotId: params.shotId,
    });
    if (projectDir && prePrompt.referenceBindings) {
      for (const [role, sourcePath] of Object.entries(prePrompt.referenceBindings)) {
        if (
          Object.hasOwn(context.inputArtifacts, role) ||
          isDraftClipRole(role) ||
          isReferenceSheetRole(role)
        ) {
          continue;
        }
        const resolved = path.resolve(projectDir, sourcePath);
        if (!fs.statSync(resolved, { throwIfNoEntry: false })?.isFile()) continue;
        assertIsolatedReferenceRole(role, resolved);
        referencePaths.push({ role, path: resolved });
        refHashes[role] = sha256FileStream(resolved).sha256;
      }
    }

    const explicitParams: DiffusionReusableParams = {
      ...(params.providerId ? { providerId: params.providerId } : {}),
      ...(params.model ? { model: params.model } : {}),
      ...(params.mode ? { mode: params.mode } : {}),
      ...(params.durationSec !== undefined ? { durationSec: params.durationSec } : {}),
      ...(params.aspectRatio ? { aspectRatio: params.aspectRatio } : {}),
      ...(params.resolution ? { resolution: params.resolution } : {}),
      ...(params.stage ? { stage: params.stage } : {}),
      ...(params.enableAudio !== undefined || params.generateAudio !== undefined
        ? { enableAudio: params.enableAudio ?? params.generateAudio }
        : {}),
      ...(params.noWatermark !== undefined ? { noWatermark: params.noWatermark } : {}),
      ...(params.hdr ? { hdr: params.hdr } : {}),
      ...(params.imageCount !== undefined ? { imageCount: params.imageCount } : {}),
      ...(params.keepOriginalSound !== undefined
        ? { keepOriginalSound: params.keepOriginalSound }
        : {}),
      ...(params.workflowId ? { workflowId: params.workflowId } : {}),
      ...(params.seed !== undefined ? { seed: params.seed } : {}),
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

    const preferredProvider = resolvePreferredProviderId({
      providers: this.providers(),
      defaults: defaultsData,
      explicitProviderId:
        params.providerId ??
        (typeof context.task.executorPolicy.providerId === "string"
          ? context.task.executorPolicy.providerId
          : undefined),
      approvedDraftProviderId: approvedDraft?.providerId,
      shotProviderId: projectDiffusion.shotParams?.providerId,
      compiledProviderId: prePrompt.inheritedProviderId,
      storyboardProviderId: projectDiffusion.storyboardDefaults?.providerId,
    });
    const provisionalResolvedMode =
      params.mode ??
      approvedDraft?.mode ??
      projectDiffusion.shotParams?.mode ??
      prePrompt.inheritedMode ??
      projectDiffusion.storyboardDefaults?.mode ??
      "i2v";
    const provisionalDuration =
      params.durationSec ??
      approvedDraft?.durationSec ??
      projectDiffusion.shotParams?.durationSec ??
      prePrompt.inheritedParams?.durationSec ??
      projectDiffusion.storyboardDefaults?.durationSec;

    const provider = resolveTargetVideoProvider(
      this.providers(),
      preferredProvider.providerId,
      provisionalResolvedMode,
      {
        durationSec: provisionalDuration,
        resolution: params.resolution,
        requiresDraftToFinal: Boolean(effectiveWorkRef),
      },
    );

    const submittedAtMs = Date.now();
    const resolved = resolveEffectiveDiffusionParams({
      provider,
      defaults: defaultsData,
      explicit: explicitParams,
      approvedDraft: approvedDraftParams,
      shot: projectDiffusion.shotParams,
      compiled: prePrompt.inheritedParams,
      storyboard: projectDiffusion.storyboardDefaults,
      availableRefRoles: referencePaths.map((entry) => entry.role),
      allowModeFallback: !params.mode && !approvedDraft?.mode && !prePrompt.inheritedMode,
      isDraftToFinal,
      draftOnly: params.draftOnly,
      persistDefaults: params.persistDefaults,
      persistSeed: params.persistSeed,
      submittedAtMs,
    });

    const effectiveStage = resolved.stage;
    const effectiveDraftOnly = isDraftToFinal
      ? false
      : typeof params.draftOnly === "boolean"
        ? params.draftOnly
        : effectiveStage === "draft";
    const effectiveMode = resolved.resolvedMode;
    const effectiveResolution = resolved.effective.resolution;
    const effectiveModel = resolved.effective.model;
    const effectiveDurationSec = resolved.effective.durationSec;
    const effectiveAspectRatio = resolved.effective.aspectRatio;
    const effectiveWorkflowId = resolved.effective.workflowId;
    const effectiveSeed = resolved.effective.seed;
    const effectiveEnableAudio = resolved.effective.enableAudio;
    const effectiveNoWatermark = resolved.effective.noWatermark;
    const effectiveHdr = resolved.effective.hdr;
    const effectiveImageCount = resolved.effective.imageCount;
    const effectiveKeepOriginalSound = resolved.effective.keepOriginalSound;

    // Re-compile/strip negativePrompt against the RESOLVED provider (fixes auto mode mismatch).
    const finalPromptPkg = resolveDiffusionPromptPackage({
      prompt: params.prompt || prePrompt.positivePrompt,
      negativePrompt: params.negativePrompt ?? prePrompt.negativePrompt,
      mode: effectiveMode,
      promptSpec: params.promptSpec,
      repoRoot: context.repoRoot,
      projectDir,
      shotId: params.shotId,
      provider,
    });
    const effectivePrompt = finalPromptPkg.positivePrompt.trim();
    if (!effectivePrompt) {
      throw new Error(
        "video.generate_diffusion requires 'prompt', 'promptSpec', or a 'shotId' present in compiled-diffusion-shots.json / compiled-storyboard.json.",
      );
    }
    const effectiveNegative = finalPromptPkg.negativePrompt;

    const cacheKey = buildDiffusionCacheKeyForRun({
      providerId: provider.id,
      model: effectiveModel,
      mode: effectiveMode,
      stage: effectiveStage,
      draftOnly: effectiveDraftOnly,
      resolution: effectiveResolution,
      prompt: effectivePrompt,
      negativePrompt: effectiveNegative,
      durationSec: effectiveDurationSec,
      aspectRatio: effectiveAspectRatio,
      seed: effectiveSeed,
      workflowId: effectiveWorkflowId,
      generateAudio: effectiveEnableAudio,
      refHashes,
      referenceUrls: params.referenceUrls,
      sourceWorkRef: effectiveWorkRef,
    });

    fs.mkdirSync(context.stagingDir, { recursive: true });
    const outputPath = path.join(context.stagingDir, params.outputFilename);
    const durableTargetPath =
      (managedByExternalLedger ? ledger.get(jobId)?.targetOutputPath : undefined) ??
      path.join(diffusionDir, `${jobId}.mp4`);

    if (!params.skipCache && !managedByExternalLedger) {
      const cached = ledger.findCachedCompleted(cacheKey);
      if (cached?.outputPath) {
        fs.copyFileSync(cached.outputPath, outputPath);
        const stat = fs.statSync(outputPath);
        return {
          submission: {
            taskId: context.task.id,
            attemptId: context.attempt.attemptId,
            summary: `Reused cached diffusion video clip '${cached.jobId}' via '${provider.id}'.`,
            outputs: [
              {
                kind: "video_clip",
                filename: params.outputFilename,
                stagedRelativePath: params.outputFilename,
                mimeType: "video/mp4",
                metadata: {
                  size: stat.size,
                  cacheHit: true,
                  providerId: cached.providerId,
                  mode: cached.mode,
                  stage: cached.stage,
                  ...(cached.resolution ? { resolution: cached.resolution } : {}),
                  ...(cached.model ? { model: cached.model } : {}),
                  ...(cached.seed !== undefined ? { seed: cached.seed } : {}),
                  jobId: cached.providerJobId ?? cached.jobId,
                  ledgerJobId: cached.jobId,
                  ...(cached.workRef ? { workRef: cached.workRef } : {}),
                  ...(cached.videoUrl ? { videoUrl: cached.videoUrl } : {}),
                  ...(cached.sampleInfo ? { sampleInfo: cached.sampleInfo } : {}),
                  ...(cached.canUpscaleFinal !== undefined
                    ? { canUpscaleFinal: cached.canUpscaleFinal }
                    : {}),
                },
              },
            ],
            patches: [],
            selfChecks: [
              {
                name: "output_file_exists",
                passed: stat.size > 0,
                detail: `${params.outputFilename} (${stat.size} bytes, cacheHit=true)`,
              },
            ],
          },
        };
      }
    }

    if (!managedByExternalLedger) {
      assertDiffusionBudget(ledger, {
        shotId: params.shotId,
        stage: effectiveStage,
        durationSec: effectiveDurationSec,
        budget: params.budget ?? this.defaultBudget,
      });
    }

    const now = new Date().toISOString();
    let baseRecord: DiffusionJobRecord = ensureDiffusionJobRecordFromStart(ledger, {
      jobId,
      shotId: params.shotId,
      providerId: provider.id,
      model: effectiveModel ?? provider.defaultModel,
      mode: effectiveMode,
      stage: effectiveStage,
      resolution: effectiveResolution,
      durationSec: effectiveDurationSec,
      aspectRatio: effectiveAspectRatio,
      seed: effectiveSeed,
      workflowId: effectiveWorkflowId,
      prompt: effectivePrompt,
      negativePrompt: effectiveNegative,
      refHashes,
      cacheKey,
      workRef: effectiveWorkRef,
      sourceDraftJobId: approvedDraft?.jobId,
      targetOutputPath: durableTargetPath,
      submittedAtMs,
      writebackContext: resolved.writebackContext,
      now,
    });

    const invokeProvider = () =>
      this.providerRegistry.resolveForProvider(provider).generate(provider, {
        prompt: effectivePrompt,
        negativePrompt: effectiveNegative,
        mode: effectiveMode,
        durationSec: effectiveDurationSec,
        aspectRatio: effectiveAspectRatio,
        seed: effectiveSeed,
        model: effectiveModel,
        generateAudio: effectiveEnableAudio,
        draftOnly: effectiveDraftOnly,
        resolution: effectiveResolution,
        stage: effectiveStage,
        poll: params.poll,
        pollTimeoutSec: params.pollTimeoutSec,
        noWatermark: effectiveNoWatermark,
        hdr: effectiveHdr,
        imageCount: effectiveImageCount,
        keepOriginalSound: effectiveKeepOriginalSound,
        enableAudio: effectiveEnableAudio,
        allowEmptyPrompt: params.allowEmptyPrompt,
        elements: params.elements,
        motionId: params.motionId,
        motionDirection: params.motionDirection,
        namedInputs: params.namedInputs,
        taskTraceId: params.taskTraceId,
        rationale: params.rationale,
        sourceWorkRef: effectiveWorkRef,
        workflowId: effectiveWorkflowId,
        referencePaths,
        referenceUrls: params.referenceUrls,
        outputPath,
        signal: context.signal,
        onSubmitted: ({ providerJobId, workRef }) => {
          baseRecord = ledger.upsert({
            ...baseRecord,
            status: "running",
            providerJobId,
            ...(workRef ? { workRef } : {}),
            updatedAt: new Date().toISOString(),
          });
        },
      });

    let result: Awaited<ReturnType<typeof invokeProvider>>;
    try {
      const guardedInvoke = () =>
        executeWithDiffusionResilience(
          provider,
          effectiveModel ?? provider.defaultModel,
          invokeProvider,
          {
            circuitBreaker: this.circuitBreaker,
            operationKind: "submit",
            maxRetries: params.maxRetries ?? 0,
            signal: context.signal,
          },
        );
      result =
        provider.kind === "mcp_tool"
          ? await withRenderLock(
              {
                lockName: "gpu_render",
                maxConcurrency: 1,
                repoRoot: context.repoRoot,
                label: `diffusion_mcp:${provider.id}:${context.project.id}`,
                signal: context.signal,
              },
              guardedInvoke,
            )
          : await guardedInvoke();
    } catch (error) {
      if (context.signal.aborted) {
        ledger.markCancelled(jobId, "Cancelled during diffusion execution.");
      } else {
        const latestRecord = ledger.get(jobId) ?? baseRecord;
        const genErr = error instanceof VideoGenExecutionError ? error : undefined;
        ledger.upsert({
          ...latestRecord,
          status:
            genErr?.details.providerStatus ??
            (latestRecord.providerJobId &&
            (latestRecord.status === "queued" || latestRecord.status === "running")
              ? latestRecord.status
              : "failed"),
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

    if (result.status === "delegate_to_brain") {
      baseRecord = ledger.upsert({
        ...baseRecord,
        status: "queued",
        updatedAt: new Date().toISOString(),
      });
      const receiptFilename = "delegation-receipt.json";
      const receiptPath = path.join(context.stagingDir, receiptFilename);
      const receipt = {
        delegated: true,
        status: "delegate_to_brain",
        providerId: provider.id,
        ledgerJobId: jobId,
        mode: effectiveMode,
        instruction:
          result.logs ||
          `Generate a ${effectiveDurationSec}s ${effectiveMode} video clip with your External Brain video capability and bind it via media_produce(action='bind_clip').`,
      };
      fs.writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`, "utf8");
      return {
        submission: {
          taskId: context.task.id,
          attemptId: context.attempt.attemptId,
          summary: `Delegated diffusion video clip to External Brain via '${provider.id}' (${effectiveMode}).`,
          outputs: [
            {
              kind: "delegation_receipt",
              filename: receiptFilename,
              stagedRelativePath: receiptFilename,
              mimeType: "application/json",
              metadata: receipt,
            },
          ],
          patches: [],
          selfChecks: [],
        },
      };
    }

    if (result.status === "queued" || result.status === "running") {
      ledger.upsert({
        ...baseRecord,
        status: result.status,
        ...(result.model ? { model: result.model } : {}),
        ...(result.jobId ? { providerJobId: result.jobId } : {}),
        ...(result.workRef ? { workRef: result.workRef } : {}),
        ...(result.videoUrl ? { videoUrl: result.videoUrl } : {}),
        ...(result.urlWithoutWatermark ? { urlWithoutWatermark: result.urlWithoutWatermark } : {}),
        ...(result.previewUrl ? { previewUrl: result.previewUrl } : {}),
        ...(result.creditsConsumed !== undefined
          ? { creditsConsumed: result.creditsConsumed }
          : {}),
        ...(result.needsReconcile ? { needsReconcile: true } : {}),
        ...(result.sampleInfo ? { sampleInfo: result.sampleInfo } : {}),
        ...(result.canUpscaleFinal !== undefined
          ? { canUpscaleFinal: result.canUpscaleFinal }
          : {}),
        targetOutputPath: durableTargetPath,
        updatedAt: new Date().toISOString(),
      });
      throw new VideoGenExecutionError(
        `Diffusion video task via '${provider.id}' is still '${result.status}'${result.jobId ? ` (jobId=${result.jobId})` : ""}. Poll via media_produce(action='diffusion_status', jobId='${jobId}', poll=true).`,
        {
          providerId: provider.id,
          jobId: result.jobId,
          workRef: result.workRef,
          providerStatus: result.status,
          stdout: result.logs,
        },
      );
    }

    if (result.status !== "succeeded" || !result.outputPath || !fs.existsSync(result.outputPath)) {
      const message = `Diffusion video task via '${provider.id}' ended with status '${result.status}'${result.jobId ? ` (jobId=${result.jobId})` : ""}${result.logs ? `: ${result.logs.slice(0, 300)}` : ""}.`;
      ledger.upsert({
        ...baseRecord,
        status: "failed",
        ...(result.jobId ? { providerJobId: result.jobId } : {}),
        ...(result.workRef ? { workRef: result.workRef } : {}),
        error: message.slice(0, 1000),
        updatedAt: new Date().toISOString(),
      });
      throw new VideoGenExecutionError(message, {
        providerId: provider.id,
        jobId: result.jobId,
        workRef: result.workRef,
        providerStatus: "failed",
        stdout: result.logs,
      });
    }

    const stat = fs.statSync(result.outputPath);
    let durableOutputPath: string | undefined;
    let consistencySummary: DiffusionJobRecord["consistencySummary"] | undefined;
    if (!managedByExternalLedger) {
      fs.mkdirSync(diffusionDir, { recursive: true });
      durableOutputPath = path.join(diffusionDir, `${jobId}.mp4`);
      fs.copyFileSync(result.outputPath, durableOutputPath);
      consistencySummary = await computeDraftFinalConsistencySummary(
        approvedDraft,
        effectiveStage,
        durableOutputPath,
      );
    }
    const resolvedSeed = effectiveSeed ?? result.seed;
    const resolvedModel = result.model ?? effectiveModel ?? provider.defaultModel;
    const completedRecord = ledger.upsert({
      ...baseRecord,
      providerId: provider.id,
      providerJobId: result.jobId ?? baseRecord.providerJobId,
      model: resolvedModel,
      workRef: result.workRef ?? baseRecord.workRef,
      ...(resolvedSeed !== undefined ? { seed: resolvedSeed } : {}),
      ...(result.creditsConsumed !== undefined ? { creditsConsumed: result.creditsConsumed } : {}),
      canUpscaleFinal: result.canUpscaleFinal,
      sampleInfo: result.sampleInfo,
      videoUrl: result.videoUrl,
      ...(result.urlWithoutWatermark ? { urlWithoutWatermark: result.urlWithoutWatermark } : {}),
      ...(result.previewUrl ? { previewUrl: result.previewUrl } : {}),
      ...(effectiveNoWatermark !== undefined ? { noWatermark: effectiveNoWatermark } : {}),
      ...(params.taskTraceId ? { taskTraceId: params.taskTraceId } : {}),
      ...(durableOutputPath ? { outputPath: durableOutputPath } : {}),
      status: "completed",
      draftVerdict: effectiveStage === "draft" ? "pending" : undefined,
      ...(consistencySummary ? { consistencySummary } : {}),
      updatedAt: new Date().toISOString(),
    });
    const defaultsWriteback = !managedByExternalLedger
      ? tryWritebackDiffusionDefaults({
          dataRoot: context.dataRoot,
          defaultsStorePath: this.defaultsStorePath,
          job: completedRecord,
          resolvedModel,
          resolvedSeed,
          writebackContext: resolved.writebackContext,
        })
      : undefined;
    if (defaultsWriteback) {
      ledger.attachDefaultsWriteback(jobId, defaultsWriteback);
    }

    return {
      submission: {
        taskId: context.task.id,
        attemptId: context.attempt.attemptId,
        summary: `Generated diffusion video clip via '${provider.id}' (${effectiveMode}).`,
        outputs: [
          {
            kind: "video_clip",
            filename: params.outputFilename,
            stagedRelativePath: params.outputFilename,
            mimeType: "video/mp4",
            metadata: {
              size: stat.size,
              providerId: provider.id,
              mode: effectiveMode,
              stage: effectiveStage,
              ledgerJobId: jobId,
              ...(effectiveResolution ? { resolution: effectiveResolution } : {}),
              ...(resolvedModel ? { model: resolvedModel } : {}),
              ...(resolvedSeed !== undefined ? { seed: resolvedSeed } : {}),
              ...(defaultsWriteback ? { defaultsWriteback } : {}),
              ...(result.creditsConsumed !== undefined
                ? { creditsConsumed: result.creditsConsumed }
                : {}),
              ...(result.jobId ? { jobId: result.jobId } : {}),
              ...(result.videoUrl ? { videoUrl: result.videoUrl } : {}),
              ...(result.urlWithoutWatermark
                ? { urlWithoutWatermark: result.urlWithoutWatermark }
                : {}),
              ...(result.previewUrl ? { previewUrl: result.previewUrl } : {}),
              ...(result.sampleInfo ? { sampleInfo: result.sampleInfo } : {}),
              ...(result.canUpscaleFinal !== undefined
                ? { canUpscaleFinal: result.canUpscaleFinal }
                : {}),
              ...(result.workRef ? { workRef: result.workRef } : {}),
              ...(consistencySummary ? { consistencySummary } : {}),
            },
          },
        ],
        patches: [],
        selfChecks: [
          {
            name: "output_file_exists",
            passed: stat.size > 0,
            detail: `${params.outputFilename} (${stat.size} bytes)`,
          },
        ],
      },
      logs: result.logs,
    };
  }
}
