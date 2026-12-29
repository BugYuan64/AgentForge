import path from "node:path";
import { z } from "zod";
import type {
  AdapterTaskContext,
  DomainPatchOperation,
  StagedOutputFile,
} from "../../../../../platform/contracts/index.js";
import { atomicWritePlatformFile, copyFileSafeCow } from "../../../../../platform/core/paths.js";
import {
  Model3DShowcasePropsSchema,
  type Shot,
  ShotIdSchema,
  TemplateShotSchema,
  validateComponentProps,
} from "../../shared/contracts/index.js";
import type { VideoWorkspace } from "../../shared/workspace.js";
import { type RenderOptions, VideoRenderer } from "../renderer.js";
import { prepareImmutableVideoAsset } from "../videoWorkspace.js";
import {
  type AttachedAsset,
  assetIdSchema,
  attachableKind,
  audioArgs,
  ffmpeg,
  type InputArtifact,
  inputArgs,
  inputKey,
  inputPath,
  renderParams,
  selectInput,
  showcaseShotIdSchema,
  silenceInput,
  stagedOutput,
  type VideoAdapterContext,
  videoArgs,
  videoWorkspaceId,
} from "./shared.js";

export function resolveTargetShotId(
  workspace: VideoWorkspace,
  workspaceId: string,
  rawShotId: unknown,
): string {
  if (rawShotId !== undefined && rawShotId !== "") {
    return ShotIdSchema.parse(rawShotId);
  }
  const first = workspace.loadProject(workspaceId).storyboard.shots[0]?.id;
  if (!first) {
    throw new Error(`Video workspace '${workspaceId}' has no shots to render`);
  }
  return first;
}

export function assetProp(shot: Shot, kind: "model_3d" | "image"): string {
  if (kind === "model_3d") return "modelAssetId";
  if (shot.kind === "template") {
    if (shot.componentId === "title_card" || shot.componentId === "motion_poster")
      return "backdropAssetId";
    if (shot.componentId === "marketing_card") return "productAssetId";
    if (shot.componentId === "model_3d_showcase") return "screenAssetId";
  }
  return "assetId";
}

export function attachStillInput(
  ctx: VideoAdapterContext,
  context: AdapterTaskContext,
  workspaceId: string,
  shotId: string,
  assetId: string,
): DomainPatchOperation {
  const { videoWorkspace } = ctx.deps;
  const params = context.task.parameters;
  const isStillAttachable = (entry: InputArtifact): boolean => {
    const kind = attachableKind(entry);
    return kind === "model_3d" || kind === "image";
  };
  const input = selectInput(
    context,
    inputKey.optional().parse(params.inputKey),
    isStillAttachable,
    "GLB or image",
  );
  const kind = attachableKind(input) as "model_3d" | "image";
  const project = videoWorkspace.loadProject(workspaceId);
  const shot = project.storyboard.shots.find((entry) => entry.id === shotId);
  if (!shot) throw new Error(`Unknown shot '${shotId}'`);
  const property = inputKey.optional().parse(params.attachInputProp) ?? assetProp(shot, kind);
  const props = { ...shot.props, [property]: assetId };
  if (shot.kind === "template") {
    const validated = validateComponentProps(shot.componentId, props);
    if (!validated.ok || validated.data[property] !== assetId) {
      throw new Error(`Cannot bind ${kind} to '${property}' on shot '${shotId}'`);
    }
  }
  return ctx.attachAssetPatch(
    workspaceId,
    project.revision,
    {
      sourcePath: inputPath(context, input),
      assetId,
      kind,
      filename: `${assetId}${path.extname(input.filename).toLowerCase()}`,
      sha256: input.sha256,
    },
    { ...shot, props },
  );
}

export async function renderStill(
  ctx: VideoAdapterContext,
  context: AdapterTaskContext,
  renderer: VideoRenderer,
  workspaceId: string,
  shotId: string,
  filename?: string,
): Promise<StagedOutputFile> {
  const params = renderParams.parse(context.task.parameters);
  const target = stagedOutput(context, "image_png", `${shotId}.png`, "image/png", filename);
  context.signal.throwIfAborted();
  const rendered = await renderer.renderShotStill(workspaceId, shotId, {
    repoRoot: ctx.deps.repoRoot,
    imageFormat: "png",
    ...params,
  });
  context.signal.throwIfAborted();
  copyFileSafeCow(rendered.absolutePath, target.absolutePath);
  target.output.metadata = { ...rendered.artifact, workspaceId };
  return target.output;
}

export async function renderMp4(
  ctx: VideoAdapterContext,
  context: AdapterTaskContext,
  renderer: VideoRenderer,
  workspaceId: string,
  shotId?: string,
  filename?: string,
): Promise<StagedOutputFile> {
  const params = renderParams.parse(context.task.parameters);
  const target = stagedOutput(
    context,
    shotId ? "video_clip" : "video_mp4",
    shotId ? `${shotId}.mp4` : "final.mp4",
    "video/mp4",
    filename,
  );
  const { signal } = context;
  const options: RenderOptions = {
    repoRoot: ctx.deps.repoRoot,
    codec: params.codec ?? "h264",
    force: params.force,
    scale: params.scale,
    ensureAudioTrack: params.ensureAudioTrack,
    lutId: params.lutId,
    normalizeLoudness: params.normalizeLoudness,
    segmented: params.segmented,
    cancelSignal: (cancel) => {
      if (signal.aborted) cancel();
      else signal.addEventListener("abort", cancel, { once: true, signal: cleanup.signal });
    },
  };
  const cleanup = new AbortController();
  signal.throwIfAborted();
  try {
    const rendered = shotId
      ? await renderer.renderShotPreview(workspaceId, shotId, options)
      : await renderer.renderFinal(workspaceId, options);
    signal.throwIfAborted();
    copyFileSafeCow(rendered.absolutePath, target.absolutePath);
    target.output.metadata = { ...rendered.artifact, workspaceId };
    return target.output;
  } finally {
    cleanup.abort();
  }
}

export async function executeRenderStillTask(
  ctx: VideoAdapterContext,
  context: AdapterTaskContext,
) {
  const { project, task } = context;
  const params = task.parameters;
  const id = videoWorkspaceId(project, task, params);
  const shotId = resolveTargetShotId(ctx.deps.videoWorkspace, id, params.shotId);
  const assetId = assetIdSchema.optional().parse(params.attachInputAsAssetId);
  const patch = assetId ? attachStillInput(ctx, context, id, shotId, assetId) : undefined;
  const output = await ctx.withShadowWorkspace(
    context,
    id,
    (workspace) => renderStill(ctx, context, new VideoRenderer(workspace), id, shotId),
    patch,
  );
  return { output, patch };
}

export async function renderShowcaseFromFrame(
  ctx: VideoAdapterContext,
  context: AdapterTaskContext,
  renderer: VideoRenderer,
  workspaceId: string,
  shot: Shot,
  fps: number,
  filename?: string,
): Promise<StagedOutputFile> {
  // Remotion renders the GLB. FFmpeg holds the representative frame for the shot duration.
  const target = stagedOutput(
    context,
    "video_clip",
    `${shot.id}.mp4`,
    "video/mp4",
    filename ?? `${shot.id}.mp4`,
  );
  const frame = await renderer.renderShotStill(workspaceId, shot.id, {
    repoRoot: ctx.deps.repoRoot,
    imageFormat: "png",
    ...renderParams.parse(context.task.parameters),
  });
  await ffmpeg(context, [
    "-loop",
    "1",
    "-framerate",
    String(fps),
    ...inputArgs,
    frame.absolutePath,
    ...silenceInput,
    "-map",
    "0:v:0",
    "-map",
    "1:a:0",
    "-vf",
    "pad=ceil(iw/2)*2:ceil(ih/2)*2",
    "-t",
    String(shot.durationInFrames / fps),
    ...videoArgs,
    ...audioArgs,
    "-shortest",
    "-movflags",
    "+faststart",
    target.absolutePath,
  ]);
  return target.output;
}

export async function executeImportModelShowcase(
  ctx: VideoAdapterContext,
  context: AdapterTaskContext,
) {
  const { project, task, signal } = context;
  const params = z
    .object({
      inputKey: inputKey.optional(),
      shotId: showcaseShotIdSchema,
      assetId: assetIdSchema.optional(),
      title: z.string().min(1).max(100).optional(),
      durationInFrames: z.number().int().min(15).max(3600).optional(),
      props: z.record(z.string(), z.unknown()).optional(),
      renderMode: z
        .enum(["none", "manifest", "still", "clip", "remotion", "ffmpeg"])
        .default("none"),
    })
    .parse(task.parameters);
  const input = selectInput(
    context,
    params.inputKey,
    (entry) => attachableKind(entry) === "model_3d",
    "GLB model",
  );
  const sourcePath = inputPath(context, input);
  const target = stagedOutput(context, "scene_manifest", "scene-manifest.json", "application/json");
  const id = videoWorkspaceId(project, task, task.parameters);
  const { videoWorkspace } = ctx.deps;
  const assetId = params.assetId ?? `model-${input.sha256.slice(0, 20)}`;
  const state = videoWorkspace.projectExists(id) ? videoWorkspace.loadProject(id) : undefined;
  const metadata = project.workspaceRefs.find(
    (ref) => ref.kind === ctx.workspaceKind && ref.workspaceId === id,
  )?.metadata;
  const { fps, shots } = state?.storyboard ?? ctx.initialStoryboard(project, id, metadata);
  const existing = shots.find((shot) => shot.id === params.shotId);
  const title = params.title ?? existing?.title ?? "3D model showcase";
  const shot = TemplateShotSchema.parse({
    ...existing,
    id: params.shotId,
    title,
    kind: "template",
    componentId: "model_3d_showcase",
    durationInFrames: params.durationInFrames ?? existing?.durationInFrames ?? fps * 3,
    props: Model3DShowcasePropsSchema.parse({
      ...(existing?.kind === "template" && existing.componentId === "model_3d_showcase"
        ? existing.props
        : {}),
      title,
      ...params.props,
      modelAssetId: assetId,
    }),
  });
  const attachment: AttachedAsset = {
    sourcePath,
    assetId,
    kind: "model_3d",
    filename: `${assetId}.glb`,
    sha256: input.sha256,
    createdAt: new Date().toISOString(),
  };
  const { asset } = prepareImmutableVideoAsset(videoWorkspace, state, attachment);
  const patch = ctx.attachAssetPatch(id, state?.revision ?? 1, attachment, shot);
  const outputs = [target.output];
  const renderName = z.string().optional().parse(task.parameters.renderFilename);
  const { renderMode } = params;
  if (renderMode !== "none" && renderMode !== "manifest") {
    const render = await ctx.withShadowWorkspace(
      context,
      id,
      async (workspace) => {
        const renderer = new VideoRenderer(workspace);
        if (renderMode === "still") {
          return renderStill(ctx, context, renderer, id, shot.id, renderName ?? `${shot.id}.png`);
        }
        if (renderMode === "ffmpeg") {
          return renderShowcaseFromFrame(ctx, context, renderer, id, shot, fps, renderName);
        }
        return renderMp4(ctx, context, renderer, id, shot.id, renderName ?? `${shot.id}.mp4`);
      },
      patch,
    );
    outputs.push(render);
  }
  signal.throwIfAborted();
  const manifest = {
    schemaVersion: 1,
    videoProjectId: id,
    revision: patch.baseRevision + 1,
    shotId: shot.id,
    shot,
    assetId,
    asset,
    inputArtifactId: input.artifactId,
    renders: outputs.slice(1).map((output) => output.stagedRelativePath),
  };
  atomicWritePlatformFile(
    context.stagingDir,
    target.absolutePath,
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
  target.output.metadata = { workspaceId: id, shotId: shot.id, assetId };
  return { outputs, patch };
}
