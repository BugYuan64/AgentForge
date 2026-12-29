import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import {
  loadRootPluginRegistry,
  resolveRuntimeToolCommand,
} from "../../../../../platform/config/index.js";
import type {
  AdapterTaskContext,
  CreationProject,
  DomainPatchOperation,
  PlanTaskRecord,
  StagedOutputFile,
} from "../../../../../platform/contracts/index.js";
import { EntityIdSchema } from "../../../../../platform/contracts/index.js";
import {
  normalizePlatformRelativePath,
  resolveContainedPlatformPath,
} from "../../../../../platform/core/paths.js";
import type { ImageProviderRegistry } from "../../image/imageProviderRegistry.js";
import {
  type PluginRegistryConfig,
  ProjectIdSchema,
  type Shot,
  ShotIdSchema,
  type Storyboard,
  TEMPLATE_PRESETS,
  TemplateShotSchema,
} from "../../shared/contracts/index.js";
import { normalizeSafeRelativePath } from "../../shared/paths.js";
import { buildDefaultPluginRegistry } from "../../shared/pluginRegistry.js";
import type { renderManimScene } from "../../shared/productionPresets.js";
import type { generateReference } from "../../shared/reference.js";
import type { TtsProviderRegistry } from "../../shared/ttsRegistry.js";
import { VideoWorkspace } from "../../shared/workspace.js";
import type { QcVerifier } from "../qc.js";
import type { VideoRenderer } from "../renderer.js";
import {
  type prepareImmutableVideoAsset,
  VideoDomainWorkspaceHandler,
  videoProjectOptions,
} from "../videoWorkspace.js";

const exec = promisify(execFile);

export const videoArgs = ["-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p"];
export const audioArgs = ["-c:a", "aac", "-ar", "48000", "-ac", "2"];
export const silenceInput = ["-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo"];
export const inputArgs = ["-protocol_whitelist", "file", "-i"];
export const inputKey = z.string().min(1);
export const evenDimension = z.number().int().min(2).max(8192).multipleOf(2);
export const geometry = z.object({
  width: evenDimension.optional(),
  height: evenDimension.optional(),
  fps: z.number().min(1).max(120).optional(),
});
export const clipParams = geometry.extend({
  mode: z.enum(["color", "test", "title", "media"]).optional(),
  color: z
    .string()
    .regex(/^(?:[a-z]+|(?:#|0x)?[a-f\d]{6}(?:[a-f\d]{2})?)$/i)
    .default("navy"),
  durationSec: z.number().positive().max(3600).optional(),
  durationInFrames: z.number().int().positive().optional(),
  title: z.string().min(1).max(400).optional(),
  inputKey: inputKey.optional(),
  includeAudio: z.boolean().default(true),
});
export const composeParams = geometry.extend({
  inputKeys: z.array(inputKey).min(1).optional(),
  inputOrder: z.array(inputKey).min(1).optional(),
  audioTrack: inputKey.optional(),
});
export const renderParams = z.object({
  force: z.boolean().optional(),
  scale: z.number().positive().max(16).optional(),
  ensureAudioTrack: z.boolean().optional(),
  frame: z.number().int().nonnegative().optional(),
  transparent: z.boolean().optional(),
  codec: z.enum(["h264", "prores", "vp9"]).optional(),
  lutId: z.string().min(1).max(64).optional(),
  normalizeLoudness: z.boolean().optional(),
  segmented: z.union([z.boolean(), z.literal("auto")]).optional(),
});
export const qcParams = z.object({
  requireAudio: z.boolean().optional(),
  maxBlackFrameRatio: z.number().min(0).max(1).optional(),
  durationToleranceSec: z.number().nonnegative().finite().optional(),
  sampleMode: z.enum(["even", "per_shot"]).optional(),
});
export const assetIdSchema = EntityIdSchema;
export const showcaseShotIdSchema = ShotIdSchema.default("model-showcase");
export const bindClipShotIdSchema = ShotIdSchema.default("clip-shot");
export const attachPatchKind = "attach_asset_and_upsert_shot_patch";

export type AttachedAsset = Parameters<typeof prepareImmutableVideoAsset>[2];
export type InputArtifact = AdapterTaskContext["inputArtifacts"][string];

export interface VideoAdapterDeps {
  repoRoot: string;
  dataRoot: string;
  videoWorkspace: VideoWorkspace;
  renderer: VideoRenderer;
  qcVerifier: QcVerifier;
  getPluginRegistryConfig?: () => PluginRegistryConfig;
  ttsProviderRegistry?: TtsProviderRegistry;
  imageProviderRegistry?: ImageProviderRegistry;
  renderManimSceneFn?: typeof renderManimScene;
  generateReferenceFn?: typeof generateReference;
}

export interface VideoAdapterContext {
  readonly deps: VideoAdapterDeps;
  readonly workspaceKind: "video";
  withShadowWorkspace<T>(
    context: AdapterTaskContext,
    workspaceId: string,
    run: (workspace: VideoWorkspace) => T | Promise<T>,
    patch?: DomainPatchOperation,
  ): Promise<T>;
  ensureShadowProject(
    workspace: VideoWorkspace,
    context: AdapterTaskContext,
    workspaceId: string,
  ): void;
  readPluginRegistryConfig(): PluginRegistryConfig;
  attachAssetPatch(
    workspaceId: string,
    baseRevision: number,
    asset: AttachedAsset,
    shot: Shot,
  ): DomainPatchOperation;
  initialStoryboard(
    project: CreationProject,
    id: string,
    metadata?: Record<string, unknown>,
  ): Pick<Storyboard, "fps" | "shots">;
}

export function createVideoAdapterContext(
  deps: VideoAdapterDeps,
  workspaceKind: "video",
): VideoAdapterContext {
  return {
    deps,
    workspaceKind,
    async withShadowWorkspace<T>(
      context: AdapterTaskContext,
      workspaceId: string,
      run: (workspace: VideoWorkspace) => T | Promise<T>,
      patch?: DomainPatchOperation,
    ): Promise<T> {
      const root = resolveContainedPlatformPath(context.workDir, ".render-shadow");
      fs.mkdirSync(root);
      try {
        const shadow = new VideoWorkspace(root);
        const { videoWorkspace, repoRoot } = deps;
        const source = videoWorkspace.getProjectPaths(workspaceId).projectDir;
        const destination = shadow.getProjectPaths(workspaceId).projectDir;
        if (videoWorkspace.projectExists(workspaceId)) {
          fs.cpSync(source, destination, {
            recursive: true,
            mode: fs.constants.COPYFILE_FICLONE,
            filter: (entry) => {
              const stat = fs.lstatSync(entry);
              if (!stat.isDirectory() && !stat.isFile()) {
                throw new Error(`Unsupported workspace entry '${entry}'`);
              }
              return true;
            },
          });
        }
        if (patch) {
          const { project } = context;
          const metadata = project.workspaceRefs.find(
            (ref) => ref.kind === workspaceKind && ref.workspaceId === workspaceId,
          )?.metadata;
          const handler = new VideoDomainWorkspaceHandler(shadow, repoRoot);
          handler.ensureWorkspace(project, workspaceId, metadata);
          const result = await handler.applyPatch(project, patch);
          if (!result.ok) throw new Error(result.conflict.message);
        }
        context.signal.throwIfAborted();
        return await run(shadow);
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
    ensureShadowProject(
      workspace: VideoWorkspace,
      context: AdapterTaskContext,
      workspaceId: string,
    ): void {
      if (workspace.projectExists(workspaceId)) return;
      const metadata = context.project.workspaceRefs.find(
        (ref) => ref.kind === workspaceKind && ref.workspaceId === workspaceId,
      )?.metadata;
      new VideoDomainWorkspaceHandler(workspace, deps.repoRoot).ensureWorkspace(
        context.project,
        workspaceId,
        metadata,
      );
    },
    readPluginRegistryConfig(): PluginRegistryConfig {
      if (deps.getPluginRegistryConfig) return deps.getPluginRegistryConfig();
      return loadRootPluginRegistry(deps.repoRoot, {
        configPath: "resources/registry/agentforge.resources.json",
        defaultConfig: buildDefaultPluginRegistry,
        hydrateContext: false,
      }).config;
    },
    attachAssetPatch(
      workspaceId: string,
      baseRevision: number,
      asset: AttachedAsset,
      shot: Shot,
    ): DomainPatchOperation {
      return {
        workspaceKind,
        workspaceId,
        patchKind: attachPatchKind,
        baseRevision,
        payload: { asset, shot },
        summary: `Attached asset '${asset.assetId}' and upserted shot '${shot.id}'`,
      };
    },
    initialStoryboard(
      project: CreationProject,
      id: string,
      metadata?: Record<string, unknown>,
    ): Pick<Storyboard, "fps" | "shots"> {
      const options = videoProjectOptions(project, id, metadata);
      const category = options.category ?? "product_promo";
      const preset = TEMPLATE_PRESETS.find((entry) => entry.category === category);
      if (!preset) throw new Error(`No template preset for category '${category}'`);
      return {
        fps: preset.fps,
        shots: preset.sampleShots.map((shot) =>
          TemplateShotSchema.parse({ ...shot, kind: "template" }),
        ),
      };
    },
  };
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function isMissingTool(error: unknown): boolean {
  const failure = error as NodeJS.ErrnoException | undefined;
  return (
    (failure?.code === "ENOENT" || failure?.code === "EPERM" || failure?.code === "EACCES") &&
    Boolean(failure.syscall?.startsWith("spawn"))
  );
}

export function requireFile(filename: string): void {
  const stat = fs.lstatSync(filename, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size === 0)
    throw new Error(`Expected a nonempty file at '${filename}'`);
}

export function stagedOutput(
  context: AdapterTaskContext,
  kind: string,
  defaultFilename: string,
  mimeType: string,
  requestedFilename = context.task.parameters.outputFilename,
) {
  const raw = z
    .string()
    .min(1)
    .max(260)
    .parse(requestedFilename ?? defaultFilename);
  const relative = normalizeSafeRelativePath(normalizePlatformRelativePath(raw));
  const filename = path.posix.basename(relative);
  if (
    filename.length > 180 ||
    relative.split("/").some((segment) => /[<>:"|?*\x00-\x1f]|[. ]$/.test(segment)) ||
    path.extname(filename).toLowerCase() !== path.extname(defaultFilename)
  ) {
    throw new Error(`Invalid output filename '${raw}'`);
  }
  const absolutePath = resolveContainedPlatformPath(context.stagingDir, relative);
  const existing = fs.lstatSync(absolutePath, { throwIfNoEntry: false });
  if (existing && !existing.isFile()) throw new Error(`Expected a staged file at ${relative}`);
  fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
  const output: StagedOutputFile = {
    stagedRelativePath: relative,
    filename,
    kind,
    mimeType,
    metadata: {},
  };
  return { absolutePath, output };
}

export function inputFrom(context: AdapterTaskContext, key: string): InputArtifact {
  const inputs = context.inputArtifacts;
  if (Object.hasOwn(inputs, key)) return inputs[key]!;
  const matches = Object.values(inputs).filter(
    (entry) => entry.artifactId === key || entry.filename === key,
  );
  if (matches.length === 1 && matches[0]) return matches[0];
  throw new Error(`Expected one staged input matching '${key}'`);
}

export function selectInput(
  context: AdapterTaskContext,
  key: string | undefined,
  matches: (input: InputArtifact) => boolean,
  description: string,
): InputArtifact {
  const input = key
    ? inputFrom(context, key)
    : Object.keys(context.inputArtifacts)
        .sort()
        .map((id) => context.inputArtifacts[id]!)
        .find(matches);
  if (!input || !matches(input)) throw new Error(`Expected a staged ${description} input`);
  return input;
}

export function inputPath(context: AdapterTaskContext, input: InputArtifact): string {
  const relative = path.relative(
    path.resolve(context.inputsDir),
    path.resolve(input.stagedInputPath),
  );
  const absolute = resolveContainedPlatformPath(context.inputsDir, relative);
  requireFile(absolute);
  return absolute;
}

export function isVideoInput(input: InputArtifact): boolean {
  return (
    ["video_clip", "video_mp4", "video"].includes(input.kind) ||
    /\.(mp4|mov|webm|mkv)$/i.test(input.filename)
  );
}

export function attachableKind(input: InputArtifact): "model_3d" | "image" | "video" | undefined {
  if (/\.glb$/i.test(input.filename)) return "model_3d";
  if (/\.(png|jpe?g|webp|svg)$/i.test(input.filename)) return "image";
  if (/\.(mp4|mov|webm|mkv)$/i.test(input.filename)) return "video";
  return undefined;
}

export function normalizeVideo(width: number, height: number, fps: number): string {
  return `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=${fps},format=yuv420p`;
}

export async function ffmpeg(context: AdapterTaskContext, args: string[]): Promise<void> {
  context.signal.throwIfAborted();
  await exec(
    resolveRuntimeToolCommand("ffmpeg", "ffmpeg"),
    [
      "-hide_banner",
      "-nostdin",
      "-loglevel",
      "error",
      "-y",
      "-filter_threads",
      "1",
      "-filter_complex_threads",
      "1",
      ...args,
    ],
    { cwd: context.stagingDir, windowsHide: true, signal: context.signal },
  );
  context.signal.throwIfAborted();
}

export function videoWorkspaceId(
  project: CreationProject,
  task: PlanTaskRecord,
  params: Record<string, unknown>,
): string {
  const requested =
    task.workspaceId ?? params.workspaceId ?? params.videoProjectId ?? params.projectId;
  return ProjectIdSchema.parse(
    requested ??
      project.workspaceRefs.find((ref) => ref.kind === "video")?.workspaceId ??
      project.id,
  );
}
