import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { resolveRuntimeToolCommand } from "../../../../../platform/config/index.js";
import {
  type AdapterTaskContext,
  DiffusionStageSchema,
  VideoResolutionSchema,
} from "../../../../../platform/contracts/index.js";
import { atomicWritePlatformFile, copyFileSafeCow } from "../../../../../platform/core/paths.js";
import {
  type Shot,
  TemplateShotSchema,
  VideoClipPropsSchema,
} from "../../shared/contracts/index.js";
import { sha256File } from "../../shared/hash.js";
import { probeMedia } from "../../shared/mediaProbe.js";
import { resolveContainedPath } from "../../shared/paths.js";
import { isStarterShotSource } from "../../shared/workspace.js";
import { prepareImmutableVideoAsset } from "../videoWorkspace.js";
import {
  type AttachedAsset,
  assetIdSchema,
  bindClipShotIdSchema,
  errorMessage,
  inputKey,
  inputPath,
  isVideoInput,
  selectInput,
  stagedOutput,
  type VideoAdapterContext,
  videoWorkspaceId,
} from "./shared.js";

function isUntouchedStarterShot(projectDir: string, customFile: string): boolean {
  try {
    const sourcePath = resolveContainedPath(projectDir, customFile);
    return (
      fs.statSync(sourcePath, { throwIfNoEntry: false })?.isFile() === true &&
      isStarterShotSource(fs.readFileSync(sourcePath, "utf8"))
    );
  } catch {
    return false;
  }
}

export async function executeBindClip(ctx: VideoAdapterContext, context: AdapterTaskContext) {
  const { project, task, signal } = context;
  const params = z
    .object({
      inputKey: inputKey.optional(),
      shotId: bindClipShotIdSchema,
      assetId: assetIdSchema.optional(),
      title: z.string().min(1).max(100).optional(),
      durationInFrames: z.number().int().min(6).max(3600).optional(),
      preserveShotTiming: z.boolean().optional(),
      props: z.record(z.string(), z.unknown()).optional(),
      normalizeStream: z.boolean().default(false),
      normalizeAudio: z.boolean().optional(),
      skipStrictProbe: z.boolean().default(false),
      diffusionProvenance: z.record(z.string(), z.unknown()).optional(),
      outputFilename: z.string().min(1).max(260).optional(),
      manifestFilename: z.string().min(1).max(260).optional(),
    })
    .parse(task.parameters);
  const input = selectInput(context, params.inputKey, isVideoInput, "video clip");
  let effectiveSourcePath = inputPath(context, input);
  let effectiveSha256 = input.sha256;
  const id = videoWorkspaceId(project, task, task.parameters);
  const { videoWorkspace } = ctx.deps;
  const rawExt = path.extname(input.filename).toLowerCase();
  let safeExt = /\.(mp4|mov|webm|mkv)$/i.test(rawExt) ? rawExt : ".mp4";
  const state = videoWorkspace.projectExists(id) ? videoWorkspace.loadProject(id) : undefined;
  const metadata = project.workspaceRefs.find(
    (ref) => ref.kind === ctx.workspaceKind && ref.workspaceId === id,
  )?.metadata;
  const { fps, shots } = state?.storyboard ?? ctx.initialStoryboard(project, id, metadata);
  const existing = shots.find((shot) => shot.id === params.shotId);
  const autoWireStarter =
    existing?.kind === "custom" &&
    state !== undefined &&
    isUntouchedStarterShot(videoWorkspace.getProjectPaths(id).projectDir, existing.customFile);

  let probed: ReturnType<typeof probeMedia> | undefined;
  try {
    const result = probeMedia(effectiveSourcePath);
    if (result.durationSec > 0 && result.width > 0 && result.height > 0) {
      probed = result;
    } else if (!params.skipStrictProbe) {
      throw new Error(
        `Clip '${input.filename}' reported invalid stream metadata (width=${result.width}, height=${result.height}, durationSec=${result.durationSec}).`,
      );
    }
  } catch (error) {
    if (!params.skipStrictProbe) {
      throw new Error(
        `Failed to probe video clip '${input.filename}' before binding: ${errorMessage(error)}. Pass skipStrictProbe=true only for synthetic test clips.`,
      );
    }
  }

  if (params.normalizeStream && probed) {
    const normalizedPath = path.join(context.workDir, `normalized-${input.sha256.slice(0, 8)}.mp4`);
    fs.mkdirSync(context.workDir, { recursive: true });
    const ffmpeg = resolveRuntimeToolCommand("ffmpeg", "ffmpeg");
    let audioArgs = probed.hasAudio ? ["-c:a", "copy"] : ["-an"];
    if (probed.hasAudio && params.normalizeAudio === true) {
      const fadeSec = Math.min(0.025, probed.durationSec / 2);
      const fadeOutStart = probed.durationSec - fadeSec;
      audioArgs = [
        "-af",
        [
          `afade=t=in:d=${fadeSec.toFixed(6)}`,
          `afade=t=out:st=${fadeOutStart.toFixed(6)}:d=${fadeSec.toFixed(6)}`,
          "loudnorm=I=-14:TP=-1.5:LRA=11",
        ].join(","),
        "-c:a",
        "aac",
        "-ar",
        "48000",
      ];
    }
    const normArgs = [
      "-y",
      "-hide_banner",
      "-loglevel",
      "error",
      "-nostdin",
      "-i",
      effectiveSourcePath,
      "-vf",
      "scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,setsar=1," +
        "setparams=range=limited:color_primaries=bt709:color_trc=bt709:colorspace=bt709",
      "-color_range",
      "tv",
      "-colorspace",
      "bt709",
      "-color_primaries",
      "bt709",
      "-color_trc",
      "bt709",
      "-c:v",
      "libx264",
      "-crf",
      "16",
      ...audioArgs,
      "-movflags",
      "+faststart",
      normalizedPath,
    ];
    const normRes = spawnSync(ffmpeg, normArgs, {
      encoding: "utf8",
      windowsHide: true,
      stdio: ["ignore", "ignore", "pipe"],
      maxBuffer: 8 * 1024 * 1024,
    });
    if (normRes.error) throw normRes.error;
    if (normRes.status !== 0) {
      throw new Error(
        `Failed to normalize video clip stream (exit ${normRes.status}): ${String(
          normRes.stderr ?? "",
        )
          .trim()
          .slice(0, 400)}`,
      );
    }
    effectiveSourcePath = normalizedPath;
    safeExt = ".mp4";
    effectiveSha256 = sha256File(normalizedPath).sha256;
    probed = probeMedia(normalizedPath);
  }

  const assetId = params.assetId ?? `clip-${effectiveSha256.slice(0, 20)}`;
  const probedFrames =
    probed && probed.durationSec > 0
      ? Math.min(3600, Math.max(6, Math.round(probed.durationSec * fps)))
      : undefined;
  const durationInFrames =
    params.durationInFrames ??
    (existing && params.preserveShotTiming !== false
      ? existing.durationInFrames
      : (probedFrames ?? existing?.durationInFrames ?? fps * 3));
  const title = params.title ?? existing?.title ?? "Bound video clip";
  const existingClipProps =
    existing?.kind === "template" && existing.componentId === "video_clip"
      ? existing.props
      : undefined;
  const existingPropsTitle = existingClipProps?.title;
  const propsTitle =
    params.props?.title !== undefined
      ? params.props.title
      : params.title !== undefined || !existingClipProps
        ? title
        : existingPropsTitle;
  const { trimStartSec, trimEndSec } = params.props ?? {};
  if (typeof trimStartSec === "number") {
    if (probed && trimStartSec >= probed.durationSec) {
      throw new Error(
        `bind_clip props.trimStartSec (${trimStartSec}s) must be less than the source clip duration (${probed.durationSec}s).`,
      );
    }
    if (
      Number.isFinite(trimStartSec) &&
      typeof trimEndSec === "number" &&
      Number.isFinite(trimEndSec) &&
      trimEndSec <= trimStartSec
    ) {
      throw new Error("bind_clip props.trimEndSec must be greater than props.trimStartSec.");
    }
  }
  const existingTrimStartSec = existingClipProps?.trimStartSec;
  const resetTrimStart =
    trimStartSec === undefined &&
    probed &&
    probed.durationSec > 0 &&
    typeof existingTrimStartSec === "number" &&
    existingTrimStartSec >= probed.durationSec - 0.1;
  const parsedProvenanceResolution = VideoResolutionSchema.safeParse(
    params.diffusionProvenance?.resolution,
  );
  const parsedProvenanceStage = DiffusionStageSchema.safeParse(params.diffusionProvenance?.stage);
  const parsedProvenanceProviderId =
    typeof params.diffusionProvenance?.providerId === "string"
      ? params.diffusionProvenance.providerId.trim()
      : "";
  const parsedProvenanceModel =
    typeof params.diffusionProvenance?.model === "string"
      ? params.diffusionProvenance.model.trim()
      : "";
  const provenancePatch: NonNullable<Shot["diffusionParams"]> = {
    ...(parsedProvenanceProviderId.length > 0 && parsedProvenanceProviderId.length <= 64
      ? { providerId: parsedProvenanceProviderId }
      : {}),
    ...(parsedProvenanceModel.length > 0 && parsedProvenanceModel.length <= 160
      ? { model: parsedProvenanceModel }
      : {}),
    ...(parsedProvenanceResolution.success ? { resolution: parsedProvenanceResolution.data } : {}),
    ...(parsedProvenanceStage.success ? { stage: parsedProvenanceStage.data } : {}),
  };
  const syncedDiffusionParams: Shot["diffusionParams"] =
    Object.keys(provenancePatch).length > 0
      ? { ...existing?.diffusionParams, ...provenancePatch }
      : existing?.diffusionParams;
  const shot: Shot =
    existing?.kind === "custom" && !autoWireStarter
      ? {
          ...existing,
          title,
          durationInFrames,
          ...(syncedDiffusionParams ? { diffusionParams: syncedDiffusionParams } : {}),
          props: {
            ...existing.props,
            ...params.props,
            videoAssetId: assetId,
          },
        }
      : TemplateShotSchema.parse({
          ...existing,
          id: params.shotId,
          title,
          kind: "template",
          componentId: "video_clip",
          durationInFrames,
          ...(syncedDiffusionParams ? { diffusionParams: syncedDiffusionParams } : {}),
          props: VideoClipPropsSchema.parse({
            ...(autoWireStarter
              ? { fit: "cover", frameStyle: "fullbleed", overlayPosition: "none", dimOpacity: 0 }
              : {}),
            ...existingClipProps,
            ...(probed && probed.durationSec > 0 ? { sourceDurationSec: probed.durationSec } : {}),
            ...params.props,
            title: autoWireStarter ? (params.props?.title ?? params.title ?? "") : propsTitle,
            ...(resetTrimStart ? { trimStartSec: 0 } : {}),
            videoAssetId: assetId,
          }),
        });

  const attachment: AttachedAsset = {
    sourcePath: effectiveSourcePath,
    assetId,
    kind: "video",
    filename: `${assetId}${safeExt}`,
    sha256: effectiveSha256,
    ...(probed
      ? {
          durationSec: probed.durationSec,
          ...(probed.width > 0 ? { width: probed.width } : {}),
          ...(probed.height > 0 ? { height: probed.height } : {}),
          ...(probed.sampleAspectRatio ? { sampleAspectRatio: probed.sampleAspectRatio } : {}),
          ...(probed.pixFmt ? { pixFmt: probed.pixFmt } : {}),
          ...(probed.colorSpace ? { colorSpace: probed.colorSpace } : {}),
          ...(probed.colorPrimaries ? { colorPrimaries: probed.colorPrimaries } : {}),
          ...(probed.colorTransfer ? { colorTransfer: probed.colorTransfer } : {}),
        }
      : {}),
    ...(params.diffusionProvenance ? { diffusionProvenance: params.diffusionProvenance } : {}),
    createdAt: new Date().toISOString(),
  };
  const { asset } = prepareImmutableVideoAsset(videoWorkspace, state, attachment);
  const patch = ctx.attachAssetPatch(id, state?.revision ?? 1, attachment, shot);

  const clipMime =
    safeExt === ".webm"
      ? "video/webm"
      : safeExt === ".mov"
        ? "video/quicktime"
        : safeExt === ".mkv"
          ? "video/x-matroska"
          : "video/mp4";
  const clipTarget = stagedOutput(
    context,
    "video_clip",
    `${shot.id}${safeExt}`,
    clipMime,
    params.outputFilename ?? `${shot.id}${safeExt}`,
  );
  const manifestTarget = stagedOutput(
    context,
    "scene_manifest",
    "scene-manifest.json",
    "application/json",
    params.manifestFilename ?? "scene-manifest.json",
  );
  signal.throwIfAborted();
  copyFileSafeCow(effectiveSourcePath, clipTarget.absolutePath);
  clipTarget.output.metadata = {
    workspaceId: id,
    shotId: shot.id,
    assetId,
    bytes: asset.bytes,
    normalizedStream: params.normalizeStream,
    ...(params.diffusionProvenance ? { diffusionProvenance: params.diffusionProvenance } : {}),
    ...(probed
      ? {
          width: probed.width,
          height: probed.height,
          fps: probed.fps,
          durationSec: probed.durationSec,
          hasAudio: probed.hasAudio,
          videoCodec: probed.videoCodec,
          ...(probed.sampleAspectRatio ? { sampleAspectRatio: probed.sampleAspectRatio } : {}),
          ...(probed.pixFmt ? { pixFmt: probed.pixFmt } : {}),
          ...(probed.colorSpace ? { colorSpace: probed.colorSpace } : {}),
        }
      : {}),
  };
  const manifest = {
    schemaVersion: 1,
    videoProjectId: id,
    revision: patch.baseRevision + 1,
    shotId: shot.id,
    shot,
    assetId,
    asset,
    inputArtifactId: input.artifactId,
    clipStagedPath: clipTarget.output.stagedRelativePath,
    ...(probed ? { probe: probed } : {}),
  };
  atomicWritePlatformFile(
    context.stagingDir,
    manifestTarget.absolutePath,
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
  manifestTarget.output.metadata = { workspaceId: id, shotId: shot.id, assetId };
  return { outputs: [clipTarget.output, manifestTarget.output], patch };
}
