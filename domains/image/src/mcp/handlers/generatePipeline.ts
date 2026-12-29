import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { z } from "zod";
import { isToolDisabled } from "../../../../../platform/config/runtimeContext.js";
import type { DiffusionProviderPlugin } from "../../../../../platform/contracts/index.js";
import { platformShortId, sha256FileStream } from "../../../../../platform/core/hash.js";
import type { ProviderPoolNode } from "../../../../../platform/core/providerPool.js";
import { isUnifiedResourceRegistryOverride } from "../../../../../platform/resources/migration.js";
import { loadUnifiedResourceRegistry } from "../../../../../platform/resources/storage.js";
import {
  parsePixelSize,
  resolveImageRequestResolution,
} from "../../../../../resources/src/imageProviders/resolution.js";
import { computeImageCacheKey } from "../../imageJobLedger.js";
import { runImageMachineQc } from "../../imageQc.js";
import type { ImageAssetRecord, ImageProjectState, ImageQcReport } from "../../imageWorkspace.js";
import { generateImageWithProvider, type ImageReferenceInput } from "../../providers/imageGen.js";
import type { batchGenerateItemArg, structuredReferenceArg } from "../schemas.js";
import {
  type ImageHandlerContext,
  type ImageRegistrySnapshot,
  isTransientImageError,
  StagedImageQcWorkspace,
} from "./context.js";

export function imageProviderPoolMeta(
  ctx: Pick<ImageHandlerContext, "repoRoot">,
  registry: ImageRegistrySnapshot,
) {
  const caps = new Map<string, number>();
  const failoverGroups = new Map<string, string>();
  function addMeta(id: string, maxConcurrency: unknown, failoverGroup: unknown) {
    if (typeof maxConcurrency === "number" && Number.isInteger(maxConcurrency)) {
      caps.set(id, Math.max(1, Math.min(32, maxConcurrency)));
    }
    if (typeof failoverGroup === "string" && failoverGroup.trim()) {
      failoverGroups.set(id, failoverGroup.trim());
    }
  }
  for (const entry of registry.config.pools.imageProviders ?? []) {
    addMeta(entry.id, entry.maxConcurrency, entry.failoverGroup);
  }
  if (registry.sourceMode === "standalone_domain_fallback") {
    return { caps, failoverGroups };
  }

  const readConfig = (file: string) =>
    JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "")) as {
      schemaVersion?: number;
      mergeStrategy?: string;
      diffusionProviders?: Array<{
        id: string;
        maxConcurrency?: unknown;
        failoverGroup?: unknown;
      }>;
      imageProviders?: Array<{
        id: string;
        maxConcurrency?: unknown;
        failoverGroup?: unknown;
      }>;
    };
  const base = readConfig(registry.configPath);
  const local = registry.hasLocalOverride ? readConfig(registry.localOverridePath) : undefined;
  const unifiedOverride = isUnifiedResourceRegistryOverride(local);
  if (base.schemaVersion === 5 && (unifiedOverride || local?.mergeStrategy !== "replace")) {
    const { unified } = loadUnifiedResourceRegistry(ctx.repoRoot, {
      configPath: registry.configPath,
      hydrateContext: false,
    });
    for (const entry of unified.resources) {
      const config = entry.config.raw;
      const rawObj =
        config && typeof config === "object" && !Array.isArray(config)
          ? (config as Record<string, unknown>)
          : undefined;
      addMeta(
        entry.id,
        rawObj ? rawObj.maxConcurrency : entry.config.maxConcurrency,
        rawObj ? rawObj.failoverGroup : entry.config.failoverGroup,
      );
    }
    if (unifiedOverride) return { caps, failoverGroups };
  }
  for (const config of local?.mergeStrategy === "replace" ? [local] : [base, local]) {
    if (!config) continue;
    for (const entry of [...(config.diffusionProviders ?? []), ...(config.imageProviders ?? [])]) {
      if (entry?.id) addMeta(entry.id, entry.maxConcurrency, entry.failoverGroup);
    }
  }
  return { caps, failoverGroups };
}

export function defaultImageProviderCap(
  provider: DiffusionProviderPlugin | undefined,
  caps: ReadonlyMap<string, number>,
): number {
  if (!provider) return 4;
  const configured = provider.maxConcurrency ?? caps.get(provider.id);
  if (configured !== undefined) return Math.max(1, Math.min(32, configured));
  return provider.kind === "agy_cli" ? 1 : 4;
}

export function resolveImagePoolForPrimary(
  providers: readonly DiffusionProviderPlugin[],
  caps: ReadonlyMap<string, number>,
  failoverGroups: ReadonlyMap<string, string>,
  primary: DiffusionProviderPlugin | undefined,
  explicitProviderId: string | undefined,
): {
  nodes: ProviderPoolNode[];
  strictPrimaryId?: string;
  hasMultiNodePool: boolean;
} {
  if (!primary) return { nodes: [], hasMultiNodePool: false };
  const groupId = primary.failoverGroup ?? failoverGroups.get(primary.id);
  const groupMembers = groupId
    ? providers.filter(
        (entry) =>
          entry.enabled &&
          !isToolDisabled(entry.id) &&
          (entry.failoverGroup ?? failoverGroups.get(entry.id)) === groupId,
      )
    : [];
  const members = groupMembers.length > 1 ? groupMembers : [primary];
  const nodes: ProviderPoolNode[] = members.map((entry) => ({
    id: entry.id,
    maxConcurrency: defaultImageProviderCap(entry, caps),
    isDefault: entry.isDefault,
    ...(groupId ? { failoverGroup: groupId } : {}),
  }));
  const hasMultiNodePool = nodes.length > 1;
  return {
    nodes,
    strictPrimaryId: hasMultiNodePool && explicitProviderId ? primary.id : undefined,
    hasMultiNodePool,
  };
}

export function selectImageProvider(
  providers: DiffusionProviderPlugin[],
  requestedId?: string,
  storedProviderId?: string,
) {
  if (requestedId) return providers.find((provider) => provider.id === requestedId);
  const enabled = providers.filter((provider) => provider.enabled && !isToolDisabled(provider.id));
  return (
    enabled.find((provider) => provider.id === storedProviderId) ??
    enabled.find((provider) => provider.isDefault) ??
    enabled[0]
  );
}

export function resolveStructuredReferences(
  ctx: Pick<ImageHandlerContext, "workspace">,
  projectId: string,
  input: {
    references?: Array<z.infer<typeof structuredReferenceArg>>;
    referenceAssetIds?: string[];
    referencePaths?: string[];
    role?: string;
  },
): ImageReferenceInput[] {
  const resolved: ImageReferenceInput[] = [];
  for (const ref of input.references ?? []) {
    const sourcePath = ref.assetId
      ? ctx.workspace.resolveAssetPath(projectId, ref.assetId)
      : path.resolve(ref.sourcePath!);
    resolved.push({
      sourcePath,
      role: ref.role,
      ...(ref.label ? { label: ref.label } : {}),
      ...(ref.gridCell ? { gridCell: ref.gridCell } : {}),
      ...(ref.notes ? { notes: ref.notes } : {}),
    });
  }
  for (const assetId of input.referenceAssetIds ?? []) {
    resolved.push({
      sourcePath: ctx.workspace.resolveAssetPath(projectId, assetId),
      role: input.role ?? "style_reference",
      label: assetId,
    });
  }
  for (const rawPath of input.referencePaths ?? []) {
    resolved.push({
      sourcePath: path.resolve(rawPath),
      role: input.role ?? "style_reference",
    });
  }
  return resolved;
}

export function applyPromptContext(
  ctx: Pick<ImageHandlerContext, "store">,
  project: ImageProjectState,
  item: z.infer<typeof batchGenerateItemArg>,
  width: number,
  height: number,
) {
  const lintWarnings = new Set<string>();
  const pageIndex =
    item.seriesPage ?? project.assets.find((asset) => asset.assetId === item.assetId)?.seriesPage;
  const page = project.series?.pages.find(
    (entry) => entry.pageIndex === pageIndex || (item.assetId && entry.assetId === item.assetId),
  );
  const specId = item.promptSpecId ?? project.promptSpecId;
  const record =
    !item.compiledPromptContext && specId ? ctx.store.getPromptSpec(specId) : undefined;
  const spec = record?.spec.domain === "image" ? record.spec : undefined;
  if (specId && !item.compiledPromptContext && !spec) {
    lintWarnings.add(`Image prompt spec '${specId}' was unavailable.`);
  }
  const additions: string[] = [];
  const normalize = (text: string) => text.trim().replace(/\s+/g, " ").toLowerCase();
  const addCue = (label: string, value: unknown): boolean => {
    const cues = (Array.isArray(value) ? value : [value]).filter(
      (cue): cue is string => typeof cue === "string" && Boolean(cue.trim()),
    );
    let added = false;
    for (const cue of cues) {
      if (normalize([item.prompt, ...additions].join("\n")).includes(normalize(cue))) continue;
      additions.push(`${label}: ${cue.trim()}`);
      added = true;
    }
    return added;
  };

  let usedVisualBible = false;
  let usedSeriesExactCopy = false;
  if (!item.compiledPromptContext) {
    const bible = project.visualBible;
    for (const [label, cue] of [
      [
        "Visual style",
        bible?.styleDirection ?? bible?.style ?? bible?.lookAndCraft ?? bible?.worldMedium,
      ],
      ["Palette", bible?.palette ?? bible?.colorPalette],
    ] as const) {
      usedVisualBible = addCue(label, cue) || usedVisualBible;
    }
    if (spec) {
      addCue("Subject reference", spec.subjectTruth);
      addCue("Spec style", spec.styleDirection);
      addCue("Spec palette", record?.bible?.palette);
      addCue("Layout", spec.layoutIntent);
    }
    if (page?.notes) addCue("Series page notes", page.notes);
    const exactCopy = page?.exactCopy?.length
      ? page.exactCopy
      : spec?.textPolicy === "allow_exact_copy"
        ? spec.exactCopy
        : undefined;
    if (exactCopy?.some((copy) => copy.trim())) {
      const includesExactCopy = exactCopy.every((copy) => item.prompt.includes(copy));
      if (!includesExactCopy || !/exact|verbatim|原文|逐字/i.test(item.prompt)) {
        additions.push(`Render only this exact copy, verbatim: ${JSON.stringify(exactCopy)}.`);
        usedSeriesExactCopy = Boolean(page?.exactCopy?.length);
      }
    }
  }

  const prompt = additions.length
    ? `${item.prompt}\n\nProject context (use where consistent with the prompt above):\n${additions.join("\n")}`
    : item.prompt;
  const compiled = item.compiledPromptContext;
  for (const issue of compiled?.lintIssues ?? record?.latestCompiled?.lintIssues ?? []) {
    lintWarnings.add(issue.message);
  }
  const aspectHints = [spec?.aspectRatio, ...(prompt.match(/\b\d{1,4}\s*:\s*\d{1,4}\b/g) ?? [])];
  for (const hint of aspectHints) {
    if (!hint) continue;
    const [w = 0, h = 0] = hint.split(":").map(Number);
    if (w > 0 && h > 0 && Math.abs((width * h) / (height * w) - 1) > 0.02) {
      lintWarnings.add(
        `Prompt aspect ratio ${hint} conflicts with the requested ${width}x${height} output.`,
      );
    }
  }
  if (
    /\b(?:copy|reproduce|replicate|include)\s+(?:(?:the|all|reference|sample)\s+)*(?:watermarks?|logos?|sample text|reference text)\b/i.test(
      prompt,
    )
  ) {
    lintWarnings.add("The prompt may copy text, logos, or watermarks from a reference image.");
  }
  if (usedSeriesExactCopy && spec?.textPolicy === "no_text_in_image") {
    lintWarnings.add("Series exact copy conflicts with the prompt spec's no-text policy.");
  }
  return {
    prompt,
    negativePrompt: item.negativePrompt ?? compiled?.negativePrompt,
    appliedPromptContext: {
      usedVisualBible,
      usedPromptSpecId: compiled?.specId ?? (spec ? record?.id : null) ?? null,
      usedSeriesExactCopy,
      lintWarnings: [...lintWarnings],
    },
  };
}

export async function executeSingleGenerateItem(
  ctx: Pick<
    ImageHandlerContext,
    "workspace" | "configuredImageProviders" | "defaultsStore" | "jobLedger" | "store"
  >,
  projectId: string,
  item: z.infer<typeof batchGenerateItemArg> & {
    useCache?: boolean;
    persistDefaults?: boolean;
    maxRetries?: number;
    autoVerifyQc?: boolean;
    maxQualityRetries?: number;
  },
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const project = ctx.workspace.loadProject(projectId);
  const providers = ctx.configuredImageProviders();
  const savedDefaults = ctx.defaultsStore.read(projectId);
  const selectedMeta = selectImageProvider(providers, item.providerId, savedDefaults?.providerId);
  const effectiveProviderId = item.providerId ?? selectedMeta?.id;
  const effectiveStage = item.stage ?? "final";
  if (item.sizeOverride !== undefined && !parsePixelSize(item.sizeOverride)) {
    throw new Error("sizeOverride must be a pixel size in WIDTHxHEIGHT format.");
  }
  const explicitDimensions = item.width !== undefined && item.height !== undefined;
  const resolvedDims = resolveImageRequestResolution(
    selectedMeta ?? {
      id: effectiveProviderId ?? "external-brain-image-gen",
      kind: "external_brain_agent",
    },
    {
      width: item.width,
      height: item.height,
      fallbackWidth: project.width,
      fallbackHeight: project.height,
      aspectRatio: project.aspectRatio,
      stage: effectiveStage,
      sizeOverride: item.sizeOverride,
      resolutionTier: explicitDimensions && !item.sizeOverride ? undefined : item.resolutionTier,
      quality: item.quality,
    },
  );
  const { width, height } = resolvedDims;
  const { prompt, negativePrompt, appliedPromptContext } = applyPromptContext(
    ctx,
    project,
    item,
    width,
    height,
  );
  const resolvedResolution = {
    width,
    height,
    size: resolvedDims.size,
    stage: effectiveStage,
    tier: item.resolutionTier ?? resolvedDims.tier,
    quality: resolvedDims.quality,
    source: resolvedDims.source,
  };
  const fitMode = item.fitMode ?? savedDefaults?.fitMode ?? "preserve";
  const model =
    item.model ??
    (!item.providerId && savedDefaults?.providerId === effectiveProviderId
      ? savedDefaults?.model
      : undefined);
  const references = resolveStructuredReferences(ctx, projectId, {
    references: item.references,
    referenceAssetIds: item.referenceAssetIds,
    referencePaths: item.referencePaths,
    role: item.role,
  });

  const selectedDefaultModel = selectedMeta?.defaultModel;

  const baseCacheKey = computeImageCacheKey({
    prompt,
    negativePrompt,
    width,
    height,
    stage: effectiveStage,
    resolutionTier: resolvedResolution.tier,
    quality: resolvedDims.quality,
    seed: item.seed,
    providerId: selectedMeta?.id ?? effectiveProviderId ?? "default",
    model: model ?? selectedDefaultModel,
    fitMode,
    references,
  });
  const cacheKey =
    item.allowDropExcessRefs === undefined
      ? baseCacheKey
      : createHash("sha256")
          .update(`${baseCacheKey}:allowDropExcessRefs=${item.allowDropExcessRefs}`)
          .digest("hex");

  if (item.useCache !== false && selectedMeta?.enabled && !isToolDisabled(selectedMeta.id)) {
    const cachedJob = ctx.jobLedger.findCompletedByCacheKey(
      project.projectDir,
      projectId,
      cacheKey,
    );
    const cachedAsset = cachedJob?.assetId
      ? project.assets.find((a) => a.assetId === cachedJob.assetId)
      : undefined;
    if (cachedJob && cachedAsset) {
      const persistedPath = ctx.workspace.resolveAssetPath(projectId, cachedAsset.assetId);
      const qcReport = item.autoVerifyQc
        ? runImageMachineQc(ctx.workspace, projectId, {
            assetIds: [cachedAsset.assetId],
            persist: false,
          })
        : undefined;
      if (
        qcReport?.passed !== false ||
        !item.maxQualityRetries ||
        item.assetId === cachedAsset.assetId
      ) {
        return {
          status: "completed" as const,
          cacheHit: true,
          cacheHitFromJobId: cachedJob.jobId,
          providerId: cachedJob.providerId,
          promptHash: cachedJob.promptHash,
          outputPath: persistedPath,
          asset: cachedAsset,
          job: cachedJob,
          appliedReferences: cachedJob.appliedReferences ?? [],
          droppedReferences: cachedJob.droppedReferences ?? [],
          fallbackTrail: [],
          resolvedResolution,
          appliedPromptContext,
          ...(qcReport ? { qcReport, qualityRetries: 0 } : {}),
        };
      }
    }
  }

  const promptHash = createHash("sha256")
    .update(
      JSON.stringify({
        prompt,
        negativePrompt: negativePrompt ?? "",
        width,
        height,
        seed: item.seed ?? null,
      }),
    )
    .digest("hex");

  const { derivedDir } = ctx.workspace.getProjectPaths(projectId);
  fs.mkdirSync(derivedDir, { recursive: true });
  const tempDir = fs.mkdtempSync(path.join(derivedDir, ".gen-"));
  let activeJobId: string | undefined;
  try {
    let transportRetries = 0;
    let qualityRetries = 0;
    const generatedAssetId =
      item.assetId ?? (item.autoVerifyQc ? platformShortId("asset") : undefined);
    async function generateCandidate() {
      for (;;) {
        signal?.throwIfAborted();
        const outputPath = path.join(
          tempDir,
          `generated-${qualityRetries}-${transportRetries}.png`,
        );
        const request = {
          projectId,
          prompt,
          negativePrompt,
          providerId: effectiveProviderId,
          width,
          height,
          stage: effectiveStage,
          resolutionTier: resolvedResolution.tier,
          quality: resolvedDims.quality,
          sizeOverride: item.sizeOverride ?? resolvedDims.size,
          model,
          seed: item.seed,
          role: item.role,
          styleAnchorId: item.styleAnchorId,
          assetId: item.assetId,
          references: references.length ? references : undefined,
          allowFallback: item.allowFallback ?? false,
          allowDropExcessRefs: item.allowDropExcessRefs,
          fitMode,
          outputPath,
        };
        try {
          return await generateImageWithProvider(providers, request, { signal });
        } catch (error) {
          signal?.throwIfAborted();
          if (transportRetries >= (item.maxRetries ?? 0) || !isTransientImageError(error)) {
            throw error;
          }
          transportRetries++;
          await delay(1000 * transportRetries, undefined, { signal });
        }
      }
    }

    let qcReport: ImageQcReport | undefined;
    let result = await generateCandidate();
    while (result.status === "completed" && item.autoVerifyQc && generatedAssetId) {
      signal?.throwIfAborted();
      const candidate: ImageAssetRecord = {
        assetId: generatedAssetId,
        relativePath: "assets/staged.png",
        ...sha256FileStream(result.outputPath),
        resolutionMismatch: result.resolutionMismatch,
        createdAt: new Date().toISOString(),
      };
      const qcWorkspace = new StagedImageQcWorkspace(
        ctx.workspace,
        { ...project, assets: [candidate] },
        result.outputPath,
      );
      qcReport = runImageMachineQc(qcWorkspace, projectId, {
        assetIds: [generatedAssetId],
        checkSeries: false,
        persist: false,
      });
      if (qcReport.passed || qualityRetries >= (item.maxQualityRetries ?? 0)) break;
      qualityRetries++;
      result = await generateCandidate();
    }
    signal?.throwIfAborted();

    if (result.status === "delegate_to_brain") {
      const delegatedJob = ctx.jobLedger.createJob(project.projectDir, {
        projectId,
        status: "delegated_pending",
        providerId: result.providerId,
        fallbackTrail: result.fallbackTrail.map((entry) => `${entry.providerId}:${entry.status}`),
        model: result.request.model,
        width,
        height,
        fitMode,
        seed: item.seed,
        role: item.role,
        seriesPage: item.seriesPage,
        promptHash: result.promptHash,
        cacheKey,
        appliedReferences: result.appliedReferences,
        droppedReferences: result.droppedReferences,
      });
      return {
        ...result,
        resolvedResolution,
        appliedPromptContext,
        ...(item.maxRetries !== undefined ? { transportRetries } : {}),
        job: delegatedJob,
        nextArgumentsTemplate: {
          ...result.nextArgumentsTemplate,
          jobId: delegatedJob.jobId,
          ...(item.seriesPage ? { seriesPage: item.seriesPage } : {}),
        },
      };
    }

    const runningJob = ctx.jobLedger.createJob(project.projectDir, {
      projectId,
      status: "running",
      providerId: result.providerId,
      fallbackTrail: result.fallbackTrail.map((entry) => `${entry.providerId}:${entry.status}`),
      model: result.model,
      width,
      height,
      fitMode,
      seed: item.seed,
      role: item.role,
      seriesPage: item.seriesPage,
      promptHash: result.promptHash,
      cacheKey,
      appliedReferences: result.appliedReferences,
      droppedReferences: result.droppedReferences,
    });
    activeJobId = runningJob.jobId;

    const asset = ctx.workspace.importImageAsset(projectId, {
      sourcePath: result.outputPath,
      assetId: generatedAssetId,
      role: item.role,
      providerId: result.providerId,
      promptHash: result.promptHash,
      seed: item.seed,
      styleAnchorId: item.styleAnchorId,
      notes: item.notes,
      jobId: runningJob.jobId,
      seriesPage: item.seriesPage,
      appliedReferences: result.appliedReferences,
      droppedReferences: result.droppedReferences,
      resolutionMismatch: result.resolutionMismatch,
    });

    const persistedPath = ctx.workspace.resolveAssetPath(projectId, asset.assetId);
    const completedJob = ctx.jobLedger.updateJob(project.projectDir, projectId, runningJob.jobId, {
      status: "completed",
      assetId: asset.assetId,
      outputPath: persistedPath,
      outputSha256: asset.sha256,
    });

    if (item.seriesPage && ctx.workspace.loadProject(projectId).series) {
      ctx.workspace.bindSeriesPage(projectId, {
        pageIndex: item.seriesPage,
        assetId: asset.assetId,
        status: "draft",
      });
    }

    if (item.persistDefaults !== false) {
      ctx.defaultsStore.write(
        {
          providerId: result.providerId,
          ...(item.model ? { model: item.model } : {}),
          width,
          height,
          fitMode,
        },
        { stage: effectiveStage, projectId },
      );
    }

    return {
      ...result,
      outputPath: persistedPath,
      cacheHit: false,
      resolvedResolution,
      appliedPromptContext,
      ...(item.maxRetries !== undefined ? { transportRetries } : {}),
      ...(qcReport ? { qcReport, qualityRetries } : {}),
      job: completedJob,
      asset,
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    if (activeJobId) {
      ctx.jobLedger.updateJob(project.projectDir, projectId, activeJobId, {
        status: "failed",
        error: detail.slice(0, 1100),
      });
    } else {
      ctx.jobLedger.createJob(project.projectDir, {
        projectId,
        status: "failed",
        providerId: effectiveProviderId ?? selectedMeta?.id ?? "unknown",
        fallbackTrail: [],
        model,
        width,
        height,
        fitMode,
        seed: item.seed,
        role: item.role,
        seriesPage: item.seriesPage,
        promptHash,
        cacheKey,
        error: detail.slice(0, 1100),
      });
    }
    throw error;
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}
