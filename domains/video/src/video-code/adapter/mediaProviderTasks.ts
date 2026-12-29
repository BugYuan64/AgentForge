import fs from "node:fs";
import { z } from "zod";
import type {
  AdapterTaskContext,
  StagedOutputFile,
} from "../../../../../platform/contracts/index.js";
import {
  atomicWritePlatformFile,
  copyFileSafeCow,
  resolveContainedPlatformPath,
} from "../../../../../platform/core/paths.js";
import { analyzeAudioTrack, buildFallbackCaptions } from "../../shared/audio.js";
import {
  PromptBlueprintInputSchema,
  ReferenceImageGenerationOptionsSchema,
  type ReferenceImageInput,
  ReferenceImageInputSchema,
  ReferenceImageRoleSchema,
  ReferenceRoleSchema,
  ShotIdSchema,
  TargetModelModeSchema,
} from "../../shared/contracts/index.js";
import { renderManimScene } from "../../shared/productionPresets.js";
import { generateReference } from "../../shared/reference.js";
import { compareVideoSequences } from "../../shared/sequenceCompare.js";
import { defaultTtsProviderRegistry } from "../../shared/ttsRegistry.js";
import { analyzeReferenceVideo } from "../../shared/videoBreakdown.js";
import {
  attachableKind,
  inputPath,
  stagedOutput,
  type VideoAdapterContext,
  videoWorkspaceId,
} from "./shared.js";

export async function executeAnalyzeAudio(
  ctx: VideoAdapterContext,
  context: AdapterTaskContext,
): Promise<StagedOutputFile> {
  const { project, task } = context;
  const params = z
    .object({
      assetId: z.string().min(1).max(64).optional(),
      fps: z.number().min(1).max(120).optional(),
    })
    .parse(task.parameters);
  const id = videoWorkspaceId(project, task, task.parameters);
  const target = stagedOutput(
    context,
    "audio_analysis_json",
    "audio-analysis.json",
    "application/json",
  );
  const analysis = await ctx.withShadowWorkspace(context, id, (workspace) => {
    const state = workspace.loadProject(id);
    const audioAssetId =
      params.assetId ??
      state.storyboard.musicTracks?.[0]?.assetId ??
      state.storyboard.backgroundAudioAssetId ??
      state.assets.find((a) => a.kind === "audio")?.id;
    if (!audioAssetId) {
      throw new Error(
        `No audio asset found in video workspace '${id}' (pass parameters.assetId or import an audio track first)`,
      );
    }
    return analyzeAudioTrack(workspace, id, audioAssetId, { fps: params.fps });
  });
  context.signal.throwIfAborted();
  atomicWritePlatformFile(
    context.stagingDir,
    target.absolutePath,
    `${JSON.stringify(analysis, null, 2)}\n`,
  );
  target.output.metadata = {
    workspaceId: id,
    assetId: analysis.assetId,
    bpm: analysis.estimatedBpm,
    beatCount: analysis.beatFrames.length,
  };
  return target.output;
}

export async function executeRenderManim(
  ctx: VideoAdapterContext,
  context: AdapterTaskContext,
): Promise<StagedOutputFile> {
  const { project, task } = context;
  const params = z
    .object({
      presetId: z.string().min(1).max(64).default("unit-circle"),
      quality: z.enum(["preview", "high"]).default("preview"),
      assetId: z.string().min(1).max(64).optional(),
    })
    .parse(task.parameters);
  const id = videoWorkspaceId(project, task, task.parameters);
  const target = stagedOutput(context, "video_clip", `${params.presetId}.mp4`, "video/mp4");
  const renderManim = ctx.deps.renderManimSceneFn ?? renderManimScene;
  const rendered = await ctx.withShadowWorkspace(context, id, async (workspace) => {
    ctx.ensureShadowProject(workspace, context, id);
    const res = await renderManim(workspace, ctx.deps.repoRoot, id, params);
    context.signal.throwIfAborted();
    copyFileSafeCow(res.absolutePath, target.absolutePath);
    return { asset: res.asset };
  });
  target.output.metadata = {
    workspaceId: id,
    presetId: params.presetId,
    durationSec: rendered.asset.durationSec,
  };
  return target.output;
}

export async function executeGenerateReference(
  ctx: VideoAdapterContext,
  context: AdapterTaskContext,
): Promise<StagedOutputFile> {
  const { project, task } = context;
  const params = z
    .object({
      prompt: z.string().min(1).max(8000).optional(),
      negativePrompt: z.string().max(2500).optional(),
      blueprint: PromptBlueprintInputSchema.optional(),
      providerId: z.string().min(1).max(64).optional(),
      scope: z.enum(["project", "shot"]).optional(),
      shotId: ShotIdSchema.optional(),
      role: ReferenceRoleSchema.optional(),
      model: z.string().min(1).max(120).optional(),
      seed: z.number().int().optional(),
      notes: z.string().max(600).optional(),
      width: z.number().int().min(256).max(16384).optional(),
      height: z.number().int().min(256).max(16384).optional(),
      ...ReferenceImageGenerationOptionsSchema.shape,
      referenceImages: z.array(ReferenceImageInputSchema).max(8).optional(),
      inheritStyleBible: z.boolean().optional(),
      inheritProjectReferences: z.boolean().optional(),
      allowLintErrors: z.boolean().optional(),
      targetModelMode: TargetModelModeSchema.optional(),
      extra: z.record(z.string(), z.unknown()).optional(),
    })
    .parse(task.parameters);
  const id = videoWorkspaceId(project, task, task.parameters);
  const providerId =
    params.providerId ??
    (typeof task.executorPolicy.providerId === "string"
      ? task.executorPolicy.providerId
      : undefined);
  const stagedRefImages: ReferenceImageInput[] = [];
  if (!params.blueprint && !params.referenceImages?.length) {
    for (const [alias, artifact] of Object.entries(context.inputArtifacts)) {
      if (attachableKind(artifact) !== "image") continue;
      const parsedRole = ReferenceImageRoleSchema.safeParse(alias);
      stagedRefImages.push({
        sourcePath: inputPath(context, artifact),
        role: parsedRole.success ? parsedRole.data : "style_reference",
        label: artifact.filename,
      });
    }
  }
  const target = stagedOutput(context, "image_png", "reference.png", "image/png");
  const registry = ctx.readPluginRegistryConfig();
  if (!ctx.deps.generateReferenceFn) {
    const configuredProviders = registry.imageProviders.filter((p) => p.enabled);
    const selected = providerId
      ? configuredProviders.find((p) => p.id === providerId)
      : (configuredProviders.find((p) => p.isDefault) ?? configuredProviders[0]);
    if (
      selected &&
      (selected.kind === "external_brain_agent" || selected.kind === "external_agent_import")
    ) {
      const receiptTarget = stagedOutput(
        context,
        "delegation_receipt",
        "delegation-receipt.json",
        "application/json",
      );
      const payload = {
        delegated: true,
        status: "delegate_to_brain",
        providerId: selected.id,
        nextTool: "reference_manage(action='import')",
        instruction:
          selected.notes ||
          `Generate the reference image with your External Brain image tool and import it via reference_manage(action='import').`,
      };
      atomicWritePlatformFile(
        context.stagingDir,
        receiptTarget.absolutePath,
        `${JSON.stringify(payload, null, 2)}\n`,
      );
      receiptTarget.output.metadata = payload;
      return receiptTarget.output;
    }
  }
  const runGenerateReference = ctx.deps.generateReferenceFn ?? generateReference;
  const reference = await ctx.withShadowWorkspace(context, id, async (workspace) => {
    ctx.ensureShadowProject(workspace, context, id);
    const artifact = await runGenerateReference(
      workspace,
      registry,
      id,
      {
        ...params,
        providerId,
        mediaKind: "image",
        ...(stagedRefImages.length > 0 ? { referenceImages: stagedRefImages } : {}),
      },
      ctx.deps.repoRoot,
    );
    const { projectDir } = workspace.getProjectPaths(id);
    const sourceFile = resolveContainedPlatformPath(
      projectDir,
      artifact.previewImageRelativePath || artifact.relativePath,
    );
    context.signal.throwIfAborted();
    copyFileSafeCow(sourceFile, target.absolutePath);
    return artifact;
  });
  target.output.metadata = {
    workspaceId: id,
    referenceId: reference.id,
    providerId: reference.providerId,
    scope: reference.scope,
    ...(reference.shotId ? { shotId: reference.shotId } : {}),
    ...(reference.model ? { model: reference.model } : {}),
    width: reference.visualTokens.width,
    height: reference.visualTokens.height,
  };
  return target.output;
}

export async function executeTtsSynthesize(
  ctx: VideoAdapterContext,
  context: AdapterTaskContext,
): Promise<StagedOutputFile[]> {
  const { task, signal } = context;
  const params = z
    .object({
      text: z.string().min(1).max(20000),
      providerId: z.string().min(1).max(64).optional(),
      toolId: z.string().min(1).max(64).optional(),
      voice: z.string().min(1).max(120).optional(),
      rate: z.string().min(1).max(32).optional(),
      pitch: z.string().min(1).max(32).optional(),
      speed: z.number().positive().max(4).optional(),
      instructions: z.string().max(1000).optional(),
      style: z.string().max(120).optional(),
      responseFormat: z.enum(["wav", "mp3", "opus", "flac"]).optional(),
      generateCaptions: z.boolean().default(true),
      captionsFilename: z.string().min(1).max(260).optional(),
    })
    .parse(task.parameters);
  const requestedToolId =
    params.providerId ??
    params.toolId ??
    (typeof task.executorPolicy.providerId === "string"
      ? task.executorPolicy.providerId
      : undefined);
  const registry = ctx.deps.ttsProviderRegistry ?? defaultTtsProviderRegistry;
  const config = ctx.readPluginRegistryConfig();
  const provider = registry.resolveProvider(config, requestedToolId, {
    voice: params.voice,
    rate: params.rate,
    pitch: params.pitch,
    speed: params.speed,
    instructions: params.instructions,
    responseFormat: params.responseFormat,
    repoRoot: ctx.deps.repoRoot,
  });
  signal.throwIfAborted();
  const synthesized = await provider.synthesize(params.text, {
    voice: params.voice,
    rate: params.rate,
    pitch: params.pitch,
    speed: params.speed,
    instructions: params.instructions,
    style: params.style,
    responseFormat: params.responseFormat,
  });
  signal.throwIfAborted();
  if (
    !Number.isFinite(synthesized.durationSec) ||
    synthesized.durationSec <= 0 ||
    synthesized.wavBuffer.length === 0
  ) {
    throw new Error(`TTS provider '${provider.name}' returned invalid or empty audio`);
  }
  const audioTarget = stagedOutput(context, "audio_wav", "narration.wav", "audio/wav");
  atomicWritePlatformFile(context.stagingDir, audioTarget.absolutePath, synthesized.wavBuffer);
  audioTarget.output.metadata = {
    providerId: requestedToolId ?? provider.name,
    providerName: provider.name,
    durationSec: synthesized.durationSec,
    bytes: synthesized.wavBuffer.byteLength,
    ...(params.voice ? { voice: params.voice } : {}),
  };
  const outputs: StagedOutputFile[] = [audioTarget.output];
  const captions =
    synthesized.captions && synthesized.captions.length > 0
      ? synthesized.captions
      : params.generateCaptions
        ? buildFallbackCaptions(params.text, synthesized.durationSec)
        : undefined;
  if (captions && captions.length > 0) {
    const captionsTarget = stagedOutput(
      context,
      "captions",
      "captions.json",
      "application/json",
      params.captionsFilename ?? "captions.json",
    );
    atomicWritePlatformFile(
      context.stagingDir,
      captionsTarget.absolutePath,
      `${JSON.stringify({ captions }, null, 2)}\n`,
    );
    captionsTarget.output.metadata = {
      providerId: requestedToolId ?? provider.name,
      cueCount: captions.length,
      durationSec: synthesized.durationSec,
      native: Boolean(synthesized.captions?.length),
    };
    outputs.push(captionsTarget.output);
  }
  return outputs;
}

export async function executeAnalyzeReference(
  ctx: VideoAdapterContext,
  context: AdapterTaskContext,
): Promise<StagedOutputFile[]> {
  const { task } = context;
  const params = task.parameters;
  const firstVideo = Object.values(context.inputArtifacts).find((art) =>
    /\.(mp4|mov|webm|mkv)$/i.test(art.filename),
  );
  const sourcePath =
    typeof params.sourcePath === "string" && params.sourcePath.trim()
      ? params.sourcePath.trim()
      : firstVideo?.stagedInputPath;
  const jsonOut = stagedOutput(
    context,
    "reference_breakdown",
    "reference-breakdown.json",
    "application/json",
  );
  const sheetOut = stagedOutput(context, "image_png", "contact-sheet.png", "image/png");
  await ctx.withShadowWorkspace(
    context,
    videoWorkspaceId(context.project, task, params),
    async (shadowWs) => {
      const analyzed = await analyzeReferenceVideo(shadowWs, context.project.id, {
        sourcePath,
        sourceAssetId: typeof params.sourceAssetId === "string" ? params.sourceAssetId : undefined,
        sceneThreshold:
          typeof params.sceneThreshold === "number" ? params.sceneThreshold : undefined,
        minSegmentSec: typeof params.minSegmentSec === "number" ? params.minSegmentSec : undefined,
        maxSegments: typeof params.maxSegments === "number" ? params.maxSegments : undefined,
        analyzeAudio: params.analyzeAudio !== false,
        runAsr: params.runAsr === true,
        asrModel: typeof params.asrModel === "string" ? params.asrModel : undefined,
        asrLanguage: typeof params.asrLanguage === "string" ? params.asrLanguage : undefined,
        repoRoot: ctx.deps.repoRoot,
      });
      atomicWritePlatformFile(
        context.stagingDir,
        jsonOut.absolutePath,
        `${JSON.stringify(analyzed.breakdown, null, 2)}\n`,
      );
      copyFileSafeCow(analyzed.contactSheetPath, sheetOut.absolutePath);
    },
  );
  return [jsonOut.output, sheetOut.output];
}

export async function executeCompareSequence(
  context: AdapterTaskContext,
): Promise<StagedOutputFile[]> {
  const { task } = context;
  const params = task.parameters;
  const refArt = context.inputArtifacts.reference;
  const candArt = context.inputArtifacts.candidate;
  const allVideos = Object.values(context.inputArtifacts).filter((art) =>
    /\.(mp4|mov|webm|mkv)$/i.test(art.filename),
  );
  const referenceVideoPath =
    typeof params.referencePath === "string" && params.referencePath.trim()
      ? params.referencePath.trim()
      : (refArt?.stagedInputPath ?? allVideos[0]?.stagedInputPath);
  const candidateVideoPath =
    typeof params.candidatePath === "string" && params.candidatePath.trim()
      ? params.candidatePath.trim()
      : (candArt?.stagedInputPath ??
        allVideos[1]?.stagedInputPath ??
        allVideos[0]?.stagedInputPath);
  if (!candidateVideoPath) {
    throw new Error("video.compare_sequence requires candidatePath or a staged video input.");
  }
  const compareDir = resolveContainedPlatformPath(context.workDir, ".seq-compare");
  fs.mkdirSync(compareDir, { recursive: true });
  const report = await compareVideoSequences({
    referenceVideoPath,
    candidateVideoPath,
    outputDir: compareDir,
    sampleCount: typeof params.sampleCount === "number" ? params.sampleCount : undefined,
    sceneThreshold: typeof params.sceneThreshold === "number" ? params.sceneThreshold : undefined,
  });
  const reportOut = stagedOutput(
    context,
    "sequence_compare_report",
    "sequence-compare.json",
    "application/json",
  );
  atomicWritePlatformFile(
    context.stagingDir,
    reportOut.absolutePath,
    `${JSON.stringify(report, null, 2)}\n`,
  );
  const outputs = [reportOut.output];
  if (
    report.comparisonStripPath &&
    fs.statSync(report.comparisonStripPath, { throwIfNoEntry: false })?.isFile()
  ) {
    const stripOut = stagedOutput(context, "image_png", "comparison-strip.png", "image/png");
    copyFileSafeCow(report.comparisonStripPath, stripOut.absolutePath);
    outputs.push(stripOut.output);
  }
  return outputs;
}
