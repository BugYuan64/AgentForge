import "../drivers/index.js";
import { execFile, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import {
  findBrowserExecutable,
  resolveCommandOnPath,
} from "../../../../platform/config/envCheck.js";
import {
  getActiveToolConfig,
  isToolDisabled,
  loadRootPluginRegistry,
  resolveRuntimeToolCommand,
} from "../../../../platform/config/index.js";
import {
  type AdapterEnvironmentProbe,
  type AdapterProbeOptions,
  type AdapterTaskContext,
  type AdapterTaskExecutionResult,
  type AdapterToolProbe,
  type CapabilityDeclaration,
  type CheckResult,
  type CheckScope,
  type CreationProject,
  DiffusionStageSchema,
  type DomainAdapter,
  type DomainPatchOperation,
  EntityIdSchema,
  type PlanTaskRecord,
  type StagedOutputFile,
  VideoResolutionSchema,
  WorkerSubmissionSchema,
} from "../../../../platform/contracts/index.js";
import {
  atomicWritePlatformFile,
  copyFileSafeCow,
  normalizePlatformRelativePath,
  resolveContainedPlatformPath,
} from "../../../../platform/core/paths.js";
import { workspaceClaimKey } from "../../../../platform/core/workspaceRegistry.js";
import { buildSafeSpawnInvocation } from "../../../../platform/executors/processUtils.js";
import { defaultToolDriverRegistry } from "../../../../platform/plugins/toolDriver.js";
import {
  defaultImageProviderRegistry,
  type ImageProviderRegistry,
} from "../image/imageProviderRegistry.js";
import { analyzeAudioTrack, buildFallbackCaptions } from "../shared/audio.js";
import {
  Model3DShowcasePropsSchema,
  type PluginRegistryConfig,
  ProjectIdSchema,
  PromptBlueprintInputSchema,
  type QcReport,
  ReferenceImageGenerationOptionsSchema,
  type ReferenceImageInput,
  ReferenceImageInputSchema,
  ReferenceImageRoleSchema,
  ReferenceRoleSchema,
  type Shot,
  ShotIdSchema,
  type Storyboard,
  TargetModelModeSchema,
  TEMPLATE_PRESETS,
  TemplateShotSchema,
  VideoClipPropsSchema,
  validateComponentProps,
} from "../shared/contracts/index.js";
import { sha256File } from "../shared/hash.js";
import { normalizeSafeRelativePath } from "../shared/paths.js";
import { buildDefaultPluginRegistry } from "../shared/pluginRegistry.js";
import { renderImageTemplate, renderManimScene } from "../shared/productionPresets.js";
import { generateReference } from "../shared/reference.js";
import { compareVideoSequences } from "../shared/sequenceCompare.js";
import { defaultTtsProviderRegistry, type TtsProviderRegistry } from "../shared/ttsRegistry.js";
import { analyzeReferenceVideo } from "../shared/videoBreakdown.js";
import { VideoWorkspace } from "../shared/workspace.js";
import { probeMedia, QcVerifier } from "./qc.js";
import { type RenderOptions, VideoRenderer } from "./renderer.js";
import {
  prepareImmutableVideoAsset,
  VideoDomainWorkspaceHandler,
  videoProjectOptions,
  withCandidateVideoWorkspace,
} from "./videoWorkspace.js";

const exec = promisify(execFile);
const videoArgs = ["-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p"];
const audioArgs = ["-c:a", "aac", "-ar", "48000", "-ac", "2"];
const silenceInput = ["-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo"];
const inputArgs = ["-protocol_whitelist", "file", "-i"];
const inputKey = z.string().min(1);
const evenDimension = z.number().int().min(2).max(8192).multipleOf(2);
const geometry = z.object({
  width: evenDimension.optional(),
  height: evenDimension.optional(),
  fps: z.number().min(1).max(120).optional(),
});
const clipParams = geometry.extend({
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
const composeParams = geometry.extend({
  inputKeys: z.array(inputKey).min(1).optional(),
  inputOrder: z.array(inputKey).min(1).optional(),
  audioTrack: inputKey.optional(),
});
const renderParams = z.object({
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
const qcParams = z.object({
  requireAudio: z.boolean().optional(),
  maxBlackFrameRatio: z.number().min(0).max(1).optional(),
  durationToleranceSec: z.number().nonnegative().finite().optional(),
  sampleMode: z.enum(["even", "per_shot"]).optional(),
});
const assetIdSchema = EntityIdSchema;
const showcaseShotIdSchema = ShotIdSchema.default("model-showcase");
const bindClipShotIdSchema = ShotIdSchema.default("clip-shot");
const attachPatchKind = "attach_asset_and_upsert_shot_patch";
type AttachedAsset = Parameters<typeof prepareImmutableVideoAsset>[2];

type InputArtifact = AdapterTaskContext["inputArtifacts"][string];

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isMissingTool(error: unknown): boolean {
  const failure = error as NodeJS.ErrnoException | undefined;
  return (
    (failure?.code === "ENOENT" || failure?.code === "EPERM" || failure?.code === "EACCES") &&
    Boolean(failure.syscall?.startsWith("spawn"))
  );
}

function probeChromium(): AdapterToolProbe {
  if (isToolDisabled("chromium")) {
    return {
      toolId: "chromium",
      available: false,
      required: false,
      detail: "Resource 'chromium' is disabled in plugin registry (enabled: false)",
    };
  }
  const configured = resolveRuntimeToolCommand("chromium", "");
  const resolvedPath =
    (configured
      ? path.isAbsolute(configured)
        ? fs.statSync(configured, { throwIfNoEntry: false })?.isFile()
          ? configured
          : undefined
        : resolveCommandOnPath(configured)
      : undefined) ?? findBrowserExecutable();
  return {
    toolId: "chromium",
    available: Boolean(resolvedPath),
    required: false,
    resolvedPath,
    detail: resolvedPath
      ? `Browser executable ready at ${resolvedPath}`
      : "No Chromium/Chrome executable found",
  };
}

function probeOptionalBinary(toolId: string, defaultCmd: string): AdapterToolProbe {
  if (isToolDisabled(toolId)) {
    return {
      toolId,
      available: false,
      required: false,
      detail: `Resource '${toolId}' is disabled in plugin registry (enabled: false)`,
    };
  }
  const command = resolveRuntimeToolCommand(toolId, "");
  if (!command) {
    return {
      toolId,
      available: false,
      required: false,
      detail: `Optional tool '${toolId}' is disabled or not configured`,
    };
  }
  const resolvedPath = path.isAbsolute(command)
    ? fs.statSync(command, { throwIfNoEntry: false })?.isFile()
      ? command
      : undefined
    : resolveCommandOnPath(command || defaultCmd);
  return {
    toolId,
    available: Boolean(resolvedPath),
    required: false,
    resolvedPath,
    detail: resolvedPath
      ? `${toolId} resolved at ${resolvedPath}`
      : `${toolId} command '${command}' not found`,
  };
}

function probeOpenAiTts(): AdapterToolProbe {
  if (isToolDisabled("openai-tts")) {
    return {
      toolId: "openai-tts",
      available: false,
      required: false,
      detail: "Resource 'openai-tts' is disabled in plugin registry (enabled: false)",
    };
  }
  const slot = getActiveToolConfig("openai-tts");
  const hasBase = Boolean(slot?.baseUrlEnv && process.env[slot.baseUrlEnv]?.trim());
  const hasKey = Boolean(slot?.apiKeyEnv && process.env[slot.apiKeyEnv]?.trim());
  const available = Boolean(slot?.enabled && hasBase && hasKey);
  return {
    toolId: "openai-tts",
    available,
    required: false,
    detail: available
      ? "OpenAI-compatible cloud TTS env configured"
      : "Optional cloud TTS endpoint not configured or disabled",
  };
}

function probeTool(toolId: "ffmpeg" | "ffprobe"): AdapterToolProbe {
  if (isToolDisabled(toolId)) {
    return {
      toolId,
      available: false,
      required: true,
      detail: `Resource '${toolId}' is disabled in plugin registry (enabled: false)`,
    };
  }
  const command = resolveRuntimeToolCommand(toolId, toolId);
  const result = spawnSync(command, ["-version"], {
    encoding: "utf8",
    timeout: 5000,
    windowsHide: true,
  });
  const available = result.status === 0 && !result.error;
  const banner = result.stdout?.split(/\r?\n/, 1)[0]?.trim();
  return {
    toolId,
    available,
    required: true,
    resolvedPath: path.isAbsolute(command) ? command : resolveCommandOnPath(command),
    version: available ? banner?.match(/^\S+ version (\S+)/)?.[1] : undefined,
    detail: available
      ? banner || `${toolId} -version succeeded`
      : (result.error?.message ?? result.stderr?.trim()) ||
        `${toolId} exited with ${result.status}`,
  };
}

function requireFile(filename: string): void {
  const stat = fs.lstatSync(filename, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size === 0)
    throw new Error(`Expected a nonempty file at '${filename}'`);
}

function stagedOutput(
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

function inputFrom(context: AdapterTaskContext, key: string): InputArtifact {
  const inputs = context.inputArtifacts;
  if (Object.hasOwn(inputs, key)) return inputs[key]!;
  const matches = Object.values(inputs).filter(
    (entry) => entry.artifactId === key || entry.filename === key,
  );
  if (matches.length === 1 && matches[0]) return matches[0];
  throw new Error(`Expected one staged input matching '${key}'`);
}

function selectInput(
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

function inputPath(context: AdapterTaskContext, input: InputArtifact): string {
  const relative = path.relative(
    path.resolve(context.inputsDir),
    path.resolve(input.stagedInputPath),
  );
  const absolute = resolveContainedPlatformPath(context.inputsDir, relative);
  requireFile(absolute);
  return absolute;
}

function isVideoInput(input: InputArtifact): boolean {
  return (
    ["video_clip", "video_mp4", "video"].includes(input.kind) ||
    /\.(mp4|mov|webm|mkv)$/i.test(input.filename)
  );
}

function attachableKind(input: InputArtifact): "model_3d" | "image" | "video" | undefined {
  if (/\.glb$/i.test(input.filename)) return "model_3d";
  if (/\.(png|jpe?g|webp|svg)$/i.test(input.filename)) return "image";
  if (/\.(mp4|mov|webm|mkv)$/i.test(input.filename)) return "video";
  return undefined;
}

function normalizeVideo(width: number, height: number, fps: number): string {
  return `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=${fps},format=yuv420p`;
}

async function ffmpeg(context: AdapterTaskContext, args: string[]): Promise<void> {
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

function videoWorkspaceId(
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

export class VideoDomainAdapter implements DomainAdapter {
  readonly id = "video";
  readonly workspaceKind = "video" as const;

  constructor(
    private readonly deps: {
      repoRoot: string;
      dataRoot: string;
      videoWorkspace: VideoWorkspace;
      renderer: VideoRenderer;
      qcVerifier: QcVerifier;
      getPluginRegistryConfig?: () => PluginRegistryConfig;
      ttsProviderRegistry?: TtsProviderRegistry;
      imageProviderRegistry?: ImageProviderRegistry;
      renderImageTemplateFn?: typeof renderImageTemplate;
      renderManimSceneFn?: typeof renderManimScene;
      generateReferenceFn?: typeof generateReference;
    },
  ) {}

  probe(options?: AdapterProbeOptions): AdapterEnvironmentProbe {
    const requested = options?.requiredTools?.length ? new Set(options.requiredTools) : undefined;
    const include = (toolId: string) => !requested || requested.has(toolId);
    const requiredTools = (["ffmpeg", "ffprobe"] as const)
      .filter((id) => include(id))
      .map((id) => probeTool(id));
    const optionalTools: AdapterToolProbe[] = [];
    if (include("chromium")) optionalTools.push(probeChromium());
    if (include("manim")) optionalTools.push(probeOptionalBinary("manim", "manim"));
    if (include("edge-tts")) optionalTools.push(probeOptionalBinary("edge-tts", "edge-tts"));
    if (include("kokoro-local")) {
      if (isToolDisabled("kokoro-local")) {
        optionalTools.push({
          toolId: "kokoro-local",
          available: false,
          required: false,
          detail: "Resource 'kokoro-local' is disabled in plugin registry (enabled: false)",
        });
      } else {
        const scriptPath = path.join(this.deps.repoRoot, "domains/video/tools/kokoro_tts.py");
        const pyCmd = resolveRuntimeToolCommand("kokoro-local", "python");
        if (!fs.statSync(scriptPath, { throwIfNoEntry: false })?.isFile()) {
          optionalTools.push({
            toolId: "kokoro-local",
            available: false,
            required: false,
            detail: "Kokoro TTS script 'domains/video/tools/kokoro_tts.py' not found.",
          });
        } else {
          const inv = buildSafeSpawnInvocation(pyCmd, [scriptPath, "--probe"]);
          const res = spawnSync(inv.command, inv.args, {
            encoding: "utf8",
            windowsHide: true,
            windowsVerbatimArguments: inv.windowsVerbatimArguments,
            timeout: 8_000,
          });
          optionalTools.push({
            toolId: "kokoro-local",
            available: !res.error && res.status === 0,
            required: false,
            resolvedPath: pyCmd,
            detail:
              !res.error && res.status === 0
                ? res.stdout.trim().split(/\r?\n/, 1)[0] || "kokoro-local ready"
                : (
                    res.stderr.trim() ||
                    res.stdout.trim() ||
                    res.error?.message ||
                    "kokoro-local unavailable"
                  ).slice(0, 200),
          });
        }
      }
    }
    if (include("openai-tts")) optionalTools.push(probeOpenAiTts());
    for (const driverId of ["asr-whisper", "imagemagick", "sox"] as const) {
      if (!requested?.has(driverId)) continue;
      const driver = defaultToolDriverRegistry.get(driverId);
      if (!driver) continue;
      const probed = driver.probe(undefined, { repoRoot: this.deps.repoRoot });
      if (!("then" in probed)) {
        optionalTools.push({
          toolId: driverId,
          available: probed.available,
          required: false,
          resolvedPath: probed.resolvedPath,
          detail: probed.detail,
        });
      }
    }

    const imageRegistry = this.deps.imageProviderRegistry ?? defaultImageProviderRegistry;
    const regConfig =
      this.deps.getPluginRegistryConfig?.() ?? buildDefaultPluginRegistry(this.deps.repoRoot);
    for (const imgProvider of regConfig.imageProviders) {
      if (
        imgProvider.kind === "external_brain_agent" ||
        imgProvider.kind === "external_agent_import"
      ) {
        continue;
      }
      if (!include(imgProvider.id)) continue;
      const probed = imageRegistry.probeProvider(imgProvider, regConfig);
      optionalTools.push({
        toolId: imgProvider.id,
        available: probed.available,
        required: false,
        resolvedPath: probed.resolvedCommand,
        detail: probed.detail,
      });
    }

    const tools = [...requiredTools, ...optionalTools];
    return {
      adapterId: this.id,
      workspaceKind: this.workspaceKind,
      available: requiredTools.every((tool) => tool.available),
      tools,
      capabilities: this.capabilities(),
      notes:
        "FFmpeg/FFprobe checked with -version; Chromium, optional Manim, TTS, and independent image providers probed cleanly with scoped requiredTools filtering.",
    };
  }

  capabilities(): CapabilityDeclaration[] {
    const declare = (
      capability: string,
      description: string,
      outputKinds: string[],
      requiredTools: string[],
      optionalTools: string[] = [],
      mutatesWorkspace = false,
    ): CapabilityDeclaration => ({
      capability,
      adapterId: this.id,
      workspaceKind: this.workspaceKind,
      description,
      outputKinds,
      requiredTools,
      optionalTools,
      mutatesWorkspace,
      requiredWriteClaims: [],
      supportsWorkers: false,
    });
    return [
      declare(
        "video.generate_clip_ffmpeg",
        "Encode a color, test pattern, title, or staged media clip.",
        ["video_clip"],
        ["ffmpeg"],
      ),
      declare(
        "video.compose_ffmpeg",
        "Concatenate ordered clips into an MP4 with stereo AAC.",
        ["video_mp4"],
        ["ffmpeg"],
        ["ffprobe"],
      ),
      declare(
        "video.render_still",
        "Render a PNG frame from a VideoCreator shot.",
        ["image_png"],
        ["chromium"],
      ),
      declare(
        "video.render_shot",
        "Render a VideoCreator shot preview MP4.",
        ["video_clip"],
        ["chromium"],
        ["ffmpeg"],
      ),
      declare(
        "video.render_final",
        "Render the full VideoCreator storyboard to MP4.",
        ["video_mp4"],
        ["chromium"],
        ["ffmpeg"],
      ),
      declare(
        "video.verify_qc",
        "Check video against a storyboard and stage the QC report.",
        ["qc_report"],
        ["ffmpeg", "ffprobe"],
      ),
      declare(
        "video.import_model_showcase",
        "Import a GLB, bind a 3D showcase shot, and stage its manifest and optional render.",
        ["scene_manifest", "image_png", "video_clip"],
        [],
        ["chromium", "ffmpeg"],
        true,
      ),
      declare(
        "image.render_template",
        "Render a precision HTML Safe-Zone poster/cover PNG from a catalog image template.",
        ["image_png"],
        ["chromium"],
      ),
      declare(
        "video.analyze_audio",
        "Deterministically analyze an audio track for BPM, beatFrames, dropFrames, and silenceRanges.",
        ["audio_analysis_json"],
        ["ffmpeg", "ffprobe"],
      ),
      declare(
        "video.render_manim",
        "Render a verified catalog Manim mathematical animation clip to MP4.",
        ["video_clip"],
        ["manim"],
        ["ffmpeg", "ffprobe"],
      ),
      declare(
        "image.generate_reference",
        "Generate or import a scene/style reference plate through an enabled independent imageProvider.",
        ["image_png"],
        [],
      ),
      declare(
        "audio.tts_synthesize",
        "Synthesize voiceover narration and optional word-level captions through an enabled independent TTS provider.",
        ["audio_wav", "captions"],
        [],
        ["edge-tts", "kokoro-local", "openai-tts"],
      ),
      declare(
        "video.bind_clip",
        "Verify a staged video clip, import it as an immutable video asset, and bind it to a video_clip storyboard shot.",
        ["video_clip", "scene_manifest"],
        [],
        ["ffprobe"],
        true,
      ),
      declare(
        "video.analyze_reference",
        "Decompose a reference video into scdet segments, isolated keyframes, contact sheet, and audio BPM/beats (optional ASR).",
        ["reference_breakdown", "image_png"],
        ["ffmpeg", "ffprobe"],
        ["asr-whisper"],
      ),
      declare(
        "video.compare_sequence",
        "Compare a candidate video sequence against a reference video or breakdown JSON and render a comparison strip.",
        ["sequence_compare_report", "image_png"],
        ["ffmpeg", "ffprobe"],
      ),
    ];
  }

  resolveRequiredWriteClaims(project: CreationProject, task: PlanTaskRecord): string[] {
    const params = task.parameters;
    const showcase = task.capability === "video.import_model_showcase";
    const bindClip = task.capability === "video.bind_clip";
    const attachesInput =
      task.capability === "video.render_still" && params.attachInputAsAssetId !== undefined;
    if (!showcase && !bindClip && !attachesInput) return [];
    const id = videoWorkspaceId(project, task, params);
    const shotId = (
      showcase ? showcaseShotIdSchema : bindClip ? bindClipShotIdSchema : ShotIdSchema
    ).parse(params.shotId);
    return [workspaceClaimKey(project.id, this.workspaceKind, id), `video:shot:${shotId}`];
  }

  getCheckScope(checkerId: string, artifactPath?: string): CheckScope {
    return checkerId === "video.verify_qc" && !artifactPath ? "workspace" : "artifact";
  }

  private async withShadowWorkspace<T>(
    context: AdapterTaskContext,
    workspaceId: string,
    run: (workspace: VideoWorkspace) => T | Promise<T>,
    patch?: DomainPatchOperation,
  ): Promise<T> {
    const root = resolveContainedPlatformPath(context.workDir, ".render-shadow");
    fs.mkdirSync(root);
    try {
      const shadow = new VideoWorkspace(root);
      const { videoWorkspace, repoRoot } = this.deps;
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
          (ref) => ref.kind === this.workspaceKind && ref.workspaceId === workspaceId,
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
  }

  private attachAssetPatch(
    workspaceId: string,
    baseRevision: number,
    asset: AttachedAsset,
    shot: Shot,
  ): DomainPatchOperation {
    return {
      workspaceKind: this.workspaceKind,
      workspaceId,
      patchKind: attachPatchKind,
      baseRevision,
      payload: { asset, shot },
      summary: `Attached asset '${asset.assetId}' and upserted shot '${shot.id}'`,
    };
  }

  async executeTask(context: AdapterTaskContext): Promise<AdapterTaskExecutionResult> {
    const { task, attempt, signal } = context;
    signal.throwIfAborted();
    let outputs: StagedOutputFile[];
    const patches: DomainPatchOperation[] = [];
    switch (task.capability) {
      case "video.generate_clip_ffmpeg":
        outputs = [await this.generateClip(context)];
        break;
      case "video.compose_ffmpeg":
        outputs = [await this.compose(context)];
        break;
      case "video.render_still": {
        const { output, patch } = await this.renderStillTask(context);
        outputs = [output];
        if (patch) patches.push(patch);
        break;
      }
      case "video.render_shot":
      case "video.render_final": {
        const id = videoWorkspaceId(context.project, task, task.parameters);
        outputs = [
          await this.withShadowWorkspace(context, id, (workspace) => {
            const shotId =
              task.capability === "video.render_shot"
                ? this.resolveTargetShotId(workspace, id, task.parameters.shotId)
                : undefined;
            return this.renderMp4(context, new VideoRenderer(workspace), id, shotId);
          }),
        ];
        break;
      }
      case "video.verify_qc":
        outputs = [await this.verifyTask(context)];
        break;
      case "video.import_model_showcase": {
        const showcase = await this.importModelShowcase(context);
        outputs = showcase.outputs;
        patches.push(showcase.patch);
        break;
      }
      case "image.render_template":
        outputs = [await this.renderImageTemplateTask(context)];
        break;
      case "video.analyze_audio":
        outputs = [await this.analyzeAudioTask(context)];
        break;
      case "video.render_manim":
        outputs = [await this.renderManimTask(context)];
        break;
      case "image.generate_reference": {
        const refResult = await this.generateReferenceTask(context);
        if ("delegated" in refResult) {
          const receiptTarget = stagedOutput(
            context,
            "delegation_receipt",
            "delegation-receipt.json",
            "application/json",
          );
          const payload = {
            delegated: true,
            status: "delegate_to_brain",
            providerId: refResult.providerId,
            nextTool: "reference_manage(action='import')",
            instruction: refResult.instruction,
          };
          atomicWritePlatformFile(
            context.stagingDir,
            receiptTarget.absolutePath,
            `${JSON.stringify(payload, null, 2)}\n`,
          );
          receiptTarget.output.metadata = payload;
          outputs = [receiptTarget.output];
          break;
        }
        outputs = [refResult];
        break;
      }
      case "audio.tts_synthesize":
        outputs = await this.ttsSynthesizeTask(context);
        break;
      case "video.bind_clip": {
        const bound = await this.bindClipTask(context);
        outputs = bound.outputs;
        patches.push(bound.patch);
        break;
      }
      case "video.analyze_reference": {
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
        await this.withShadowWorkspace(
          context,
          videoWorkspaceId(context.project, task, params),
          async (shadowWs) => {
            const analyzed = await analyzeReferenceVideo(shadowWs, context.project.id, {
              sourcePath,
              sourceAssetId:
                typeof params.sourceAssetId === "string" ? params.sourceAssetId : undefined,
              sceneThreshold:
                typeof params.sceneThreshold === "number" ? params.sceneThreshold : undefined,
              minSegmentSec:
                typeof params.minSegmentSec === "number" ? params.minSegmentSec : undefined,
              maxSegments: typeof params.maxSegments === "number" ? params.maxSegments : undefined,
              analyzeAudio: params.analyzeAudio !== false,
              runAsr: params.runAsr === true,
              asrModel: typeof params.asrModel === "string" ? params.asrModel : undefined,
              asrLanguage: typeof params.asrLanguage === "string" ? params.asrLanguage : undefined,
              repoRoot: this.deps.repoRoot,
            });
            atomicWritePlatformFile(
              context.stagingDir,
              jsonOut.absolutePath,
              `${JSON.stringify(analyzed.breakdown, null, 2)}\n`,
            );
            copyFileSafeCow(analyzed.contactSheetPath, sheetOut.absolutePath);
          },
        );
        outputs = [jsonOut.output, sheetOut.output];
        break;
      }
      case "video.compare_sequence": {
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
          sceneThreshold:
            typeof params.sceneThreshold === "number" ? params.sceneThreshold : undefined,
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
        outputs = [reportOut.output];
        if (
          report.comparisonStripPath &&
          fs.statSync(report.comparisonStripPath, { throwIfNoEntry: false })?.isFile()
        ) {
          const stripOut = stagedOutput(context, "image_png", "comparison-strip.png", "image/png");
          copyFileSafeCow(report.comparisonStripPath, stripOut.absolutePath);
          outputs.push(stripOut.output);
        }
        break;
      }
      default:
        throw new Error(`Unsupported video capability '${task.capability}'`);
    }
    signal.throwIfAborted();
    for (const output of outputs)
      requireFile(resolveContainedPlatformPath(context.stagingDir, output.stagedRelativePath));
    return {
      submission: WorkerSubmissionSchema.parse({
        attemptId: attempt.attemptId,
        taskId: task.id,
        summary: `Completed ${task.capability}`,
        outputs,
        patches,
      }),
    };
  }

  private async generateClip(context: AdapterTaskContext): Promise<StagedOutputFile> {
    const params = clipParams.parse(context.task.parameters);
    const { width = 640, height = 360, fps = 30, title, color, includeAudio } = params;
    const duration =
      params.durationSec ??
      (params.durationInFrames === undefined ? 1 : params.durationInFrames / fps);
    if (duration < 1 / fps || duration > 3600)
      throw new Error("Clip duration must be at least one frame and at most one hour");
    const mode = params.mode ?? (params.inputKey ? "media" : title ? "title" : "color");
    const target = stagedOutput(context, "video_clip", "clip.mp4", "video/mp4");
    let source: string[];
    let filters: string[] = [];
    if (mode === "media") {
      const media = selectInput(
        context,
        params.inputKey,
        (entry) => isVideoInput(entry) || attachableKind(entry) === "image",
        "video or image",
      );
      source = [
        ...(attachableKind(media) === "image" ? ["-loop", "1", "-framerate", String(fps)] : []),
        ...inputArgs,
        inputPath(context, media),
      ];
      filters = [normalizeVideo(width, height, fps)];
    } else {
      const sizeAndRate = `s=${width}x${height}:d=${duration.toFixed(9)}:r=${fps}`;
      const generator =
        mode === "test" ? `testsrc2=${sizeAndRate}` : `color=c=${color}:${sizeAndRate}`;
      source = ["-f", "lavfi", "-i", generator];
    }
    // A text file and expansion=none keep titles literal through both FFmpeg parsers.
    const titleFilename = "clip-title.txt";
    const titlePath = resolveContainedPlatformPath(context.stagingDir, titleFilename);
    if (mode === "title" || title) {
      const text = z.string().min(1).max(400).parse(title);
      fs.writeFileSync(titlePath, text, { flag: "wx" });
      filters.push(
        `drawtext=textfile=${titleFilename}:expansion=none:fontcolor=white:fontsize=h/10:x=(w-tw)/2:y=(h-th)/2`,
      );
    }
    try {
      await ffmpeg(context, [
        ...source,
        ...(includeAudio ? silenceInput : []),
        "-map",
        "0:v:0",
        ...(includeAudio ? ["-map", "1:a:0"] : []),
        ...(filters.length > 0 ? ["-vf", filters.join(",")] : []),
        "-t",
        String(duration),
        ...videoArgs,
        ...(includeAudio ? [...audioArgs, "-shortest"] : ["-an"]),
        "-movflags",
        "+faststart",
        target.absolutePath,
      ]);
    } finally {
      if (mode === "title" || title) fs.rmSync(titlePath, { force: true });
    }
    target.output.metadata = { width, height, fps };
    return target.output;
  }

  private async compose(context: AdapterTaskContext): Promise<StagedOutputFile> {
    const params = composeParams.parse(context.task.parameters);
    const keys =
      params.inputKeys ??
      params.inputOrder ??
      Object.keys(context.inputArtifacts)
        .sort()
        .filter((key) => isVideoInput(inputFrom(context, key)));
    if (keys.length === 0) throw new Error("Composition requires at least one video clip");
    const clips = keys.map((key) =>
      inputPath(context, selectInput(context, key, isVideoInput, "video clip")),
    );
    const target = stagedOutput(context, "video_mp4", "final.mp4", "video/mp4");
    let width = params.width;
    let height = params.height;
    let fps = params.fps;
    if (width === undefined || height === undefined || fps === undefined) {
      try {
        const first = probeMedia(clips[0]!);
        width ??= evenDimension.parse(Math.ceil(first.width / 2) * 2);
        height ??= evenDimension.parse(Math.ceil(first.height / 2) * 2);
        fps ??= geometry.shape.fps.unwrap().parse(first.fps);
      } catch (error) {
        if (!isMissingTool(error)) throw error;
      }
    }
    width ??= 640;
    height ??= 360;
    fps ??= 30;
    const audio = params.audioTrack
      ? inputPath(context, inputFrom(context, params.audioTrack))
      : undefined;
    const videoFilters = clips.map(
      (_, index) =>
        `[${index}:v:0]${normalizeVideo(width, height, fps)},settb=AVTB,setpts=PTS-STARTPTS[v${index}]`,
    );
    const clipLabels = clips.map((_, index) => `[v${index}]`).join("");
    const graph = `${videoFilters.join(";")};${clipLabels}concat=n=${clips.length}:v=1:a=0[outv];[${clips.length}:a:0]aresample=48000,asetpts=PTS-STARTPTS,apad[outa]`;
    await ffmpeg(context, [
      ...clips.flatMap((filename) => [...inputArgs, filename]),
      ...(audio ? [...inputArgs, audio] : silenceInput),
      "-filter_complex",
      graph,
      "-map",
      "[outv]",
      "-map",
      "[outa]",
      ...videoArgs,
      ...audioArgs,
      "-shortest",
      "-movflags",
      "+faststart",
      target.absolutePath,
    ]);
    target.output.metadata = { width, height, fps, inputCount: clips.length };
    return target.output;
  }

  private resolveTargetShotId(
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

  private async renderStillTask(context: AdapterTaskContext) {
    const { project, task } = context;
    const params = task.parameters;
    const id = videoWorkspaceId(project, task, params);
    const shotId = this.resolveTargetShotId(this.deps.videoWorkspace, id, params.shotId);
    const assetId = assetIdSchema.optional().parse(params.attachInputAsAssetId);
    const patch = assetId ? this.attachStillInput(context, id, shotId, assetId) : undefined;
    const output = await this.withShadowWorkspace(
      context,
      id,
      (workspace) => this.renderStill(context, new VideoRenderer(workspace), id, shotId),
      patch,
    );
    return { output, patch };
  }

  private readPluginRegistryConfig(): PluginRegistryConfig {
    if (this.deps.getPluginRegistryConfig) return this.deps.getPluginRegistryConfig();
    return loadRootPluginRegistry(this.deps.repoRoot, {
      configPath: "resources/registry/agentforge.resources.json",
      defaultConfig: buildDefaultPluginRegistry,
      hydrateContext: false,
    }).config;
  }

  private ensureShadowProject(
    workspace: VideoWorkspace,
    context: AdapterTaskContext,
    workspaceId: string,
  ): void {
    if (workspace.projectExists(workspaceId)) return;
    const metadata = context.project.workspaceRefs.find(
      (ref) => ref.kind === this.workspaceKind && ref.workspaceId === workspaceId,
    )?.metadata;
    new VideoDomainWorkspaceHandler(workspace, this.deps.repoRoot).ensureWorkspace(
      context.project,
      workspaceId,
      metadata,
    );
  }

  private async renderImageTemplateTask(context: AdapterTaskContext): Promise<StagedOutputFile> {
    const { project, task } = context;
    const params = z
      .object({
        presetId: z.string().min(1).max(64).default("launch-orbit"),
        props: z.record(z.string(), z.string()).optional(),
        imageAssetId: z.string().min(1).max(64).optional(),
        inputKey: inputKey.optional(),
        fontId: z.string().min(1).max(64).optional(),
        assetId: z.string().min(1).max(64).optional(),
      })
      .parse(task.parameters);
    const id = videoWorkspaceId(project, task, task.parameters);
    const target = stagedOutput(context, "image_png", `${params.presetId}.png`, "image/png");
    const renderTemplate = this.deps.renderImageTemplateFn ?? renderImageTemplate;
    const rendered = await this.withShadowWorkspace(context, id, async (workspace) => {
      this.ensureShadowProject(workspace, context, id);
      let imageAssetId = params.imageAssetId;
      if (!imageAssetId) {
        const stagedImage = params.inputKey
          ? selectInput(context, params.inputKey, (e) => attachableKind(e) === "image", "image")
          : Object.values(context.inputArtifacts).find((e) => attachableKind(e) === "image");
        if (stagedImage) {
          const imported = workspace.registerAssetFromFile(id, inputPath(context, stagedImage), {
            kind: "image",
            filename: stagedImage.filename,
          });
          imageAssetId = imported.asset.id;
        }
      }
      const res = await renderTemplate(workspace, this.deps.repoRoot, id, {
        presetId: params.presetId,
        props: params.props,
        imageAssetId,
        fontId: params.fontId,
        assetId: params.assetId,
      });
      const renderedPath = workspace.resolveAssetAbsolutePath(id, res.asset.id);
      context.signal.throwIfAborted();
      copyFileSafeCow(renderedPath, target.absolutePath);
      return { asset: res.asset };
    });
    target.output.metadata = {
      workspaceId: id,
      presetId: params.presetId,
      width: rendered.asset.width,
      height: rendered.asset.height,
    };
    return target.output;
  }

  private async analyzeAudioTask(context: AdapterTaskContext): Promise<StagedOutputFile> {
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
    const analysis = await this.withShadowWorkspace(context, id, (workspace) => {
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

  private async renderManimTask(context: AdapterTaskContext): Promise<StagedOutputFile> {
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
    const renderManim = this.deps.renderManimSceneFn ?? renderManimScene;
    const rendered = await this.withShadowWorkspace(context, id, async (workspace) => {
      this.ensureShadowProject(workspace, context, id);
      const res = await renderManim(workspace, this.deps.repoRoot, id, params);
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

  private async generateReferenceTask(
    context: AdapterTaskContext,
  ): Promise<StagedOutputFile | { delegated: true; providerId: string; instruction: string }> {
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
    const registry = this.readPluginRegistryConfig();
    if (!this.deps.generateReferenceFn) {
      const configuredProviders = registry.imageProviders.filter((p) => p.enabled);
      const selected = providerId
        ? configuredProviders.find((p) => p.id === providerId)
        : (configuredProviders.find((p) => p.isDefault) ?? configuredProviders[0]);
      if (
        selected &&
        (selected.kind === "external_brain_agent" || selected.kind === "external_agent_import")
      ) {
        return {
          delegated: true,
          providerId: selected.id,
          instruction:
            selected.notes ||
            `Generate the reference image with your External Brain image tool and import it via reference_manage(action='import').`,
        };
      }
    }
    const runGenerateReference = this.deps.generateReferenceFn ?? generateReference;
    const reference = await this.withShadowWorkspace(context, id, async (workspace) => {
      this.ensureShadowProject(workspace, context, id);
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
        this.deps.repoRoot,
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

  private async ttsSynthesizeTask(context: AdapterTaskContext): Promise<StagedOutputFile[]> {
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
    const registry = this.deps.ttsProviderRegistry ?? defaultTtsProviderRegistry;
    const config = this.readPluginRegistryConfig();
    const provider = registry.resolveProvider(config, requestedToolId, {
      voice: params.voice,
      rate: params.rate,
      pitch: params.pitch,
      speed: params.speed,
      instructions: params.instructions,
      responseFormat: params.responseFormat,
      repoRoot: this.deps.repoRoot,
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

  private async bindClipTask(context: AdapterTaskContext) {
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
    const { videoWorkspace } = this.deps;
    const rawExt = path.extname(input.filename).toLowerCase();
    let safeExt = /\.(mp4|mov|webm|mkv)$/i.test(rawExt) ? rawExt : ".mp4";
    const state = videoWorkspace.projectExists(id) ? videoWorkspace.loadProject(id) : undefined;
    const metadata = project.workspaceRefs.find(
      (ref) => ref.kind === this.workspaceKind && ref.workspaceId === id,
    )?.metadata;
    const { fps, shots } = state?.storyboard ?? this.initialStoryboard(project, id, metadata);
    const existing = shots.find((shot) => shot.id === params.shotId);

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
      const normalizedPath = path.join(
        context.workDir,
        `normalized-${input.sha256.slice(0, 8)}.mp4`,
      );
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
      ...(parsedProvenanceResolution.success
        ? { resolution: parsedProvenanceResolution.data }
        : {}),
      ...(parsedProvenanceStage.success ? { stage: parsedProvenanceStage.data } : {}),
    };
    const syncedDiffusionParams: Shot["diffusionParams"] =
      Object.keys(provenancePatch).length > 0
        ? { ...existing?.diffusionParams, ...provenancePatch }
        : existing?.diffusionParams;
    const shot: Shot =
      existing?.kind === "custom"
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
              ...existingClipProps,
              ...(probed && probed.durationSec > 0
                ? { sourceDurationSec: probed.durationSec }
                : {}),
              ...params.props,
              title: propsTitle,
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
    const patch = this.attachAssetPatch(id, state?.revision ?? 1, attachment, shot);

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

  private attachStillInput(
    context: AdapterTaskContext,
    workspaceId: string,
    shotId: string,
    assetId: string,
  ): DomainPatchOperation {
    const { videoWorkspace } = this.deps;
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
    const property =
      inputKey.optional().parse(params.attachInputProp) ?? this.assetProp(shot, kind);
    const props = { ...shot.props, [property]: assetId };
    if (shot.kind === "template") {
      const validated = validateComponentProps(shot.componentId, props);
      if (!validated.ok || validated.data[property] !== assetId) {
        throw new Error(`Cannot bind ${kind} to '${property}' on shot '${shotId}'`);
      }
    }
    return this.attachAssetPatch(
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

  private assetProp(shot: Shot, kind: "model_3d" | "image"): string {
    if (kind === "model_3d") return "modelAssetId";
    if (shot.kind === "template") {
      if (shot.componentId === "title_card" || shot.componentId === "motion_poster")
        return "backdropAssetId";
      if (shot.componentId === "marketing_card") return "productAssetId";
      if (shot.componentId === "model_3d_showcase") return "screenAssetId";
    }
    return "assetId";
  }

  private async renderStill(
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
      repoRoot: this.deps.repoRoot,
      imageFormat: "png",
      ...params,
    });
    context.signal.throwIfAborted();
    copyFileSafeCow(rendered.absolutePath, target.absolutePath);
    target.output.metadata = { ...rendered.artifact, workspaceId };
    return target.output;
  }

  private async renderMp4(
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
      repoRoot: this.deps.repoRoot,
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

  private async verifyTask(context: AdapterTaskContext): Promise<StagedOutputFile> {
    const { project, task, signal } = context;
    const params = task.parameters;
    const id = videoWorkspaceId(project, task, params);
    const key = inputKey.optional().parse(params.inputKey);
    const input = key
      ? selectInput(context, key, isVideoInput, "video")
      : Object.values(context.inputArtifacts).find(isVideoInput);
    const target = stagedOutput(context, "qc_report", "qc.json", "application/json");
    const report = await this.withShadowWorkspace(context, id, (workspace) => {
      const qc = new QcVerifier(workspace).verifyProject(id, {
        ...qcParams.parse(params),
        videoPath: input && inputPath(context, input),
      });
      const { projectDir } = workspace.getProjectPaths(id);
      for (const relative of [...qc.keyframeRelativePaths, qc.contactSheetRelativePath]) {
        const source = resolveContainedPlatformPath(projectDir, relative);
        if (fs.existsSync(source)) {
          const destination = resolveContainedPlatformPath(context.stagingDir, relative);
          if (destination === target.absolutePath)
            throw new Error(`QC output conflicts with '${relative}'`);
          copyFileSafeCow(source, destination);
        }
      }
      return qc;
    });
    signal.throwIfAborted();
    atomicWritePlatformFile(
      context.stagingDir,
      target.absolutePath,
      `${JSON.stringify(report, null, 2)}\n`,
    );
    target.output.metadata = { workspaceId: id, qcId: report.qcId, state: report.state };
    return target.output;
  }

  private async importModelShowcase(context: AdapterTaskContext) {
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
    const target = stagedOutput(
      context,
      "scene_manifest",
      "scene-manifest.json",
      "application/json",
    );
    const id = videoWorkspaceId(project, task, task.parameters);
    const { videoWorkspace } = this.deps;
    const assetId = params.assetId ?? `model-${input.sha256.slice(0, 20)}`;
    const state = videoWorkspace.projectExists(id) ? videoWorkspace.loadProject(id) : undefined;
    const metadata = project.workspaceRefs.find(
      (ref) => ref.kind === this.workspaceKind && ref.workspaceId === id,
    )?.metadata;
    const { fps, shots } = state?.storyboard ?? this.initialStoryboard(project, id, metadata);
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
    const patch = this.attachAssetPatch(id, state?.revision ?? 1, attachment, shot);
    const outputs = [target.output];
    const renderName = z.string().optional().parse(task.parameters.renderFilename);
    const { renderMode } = params;
    if (renderMode !== "none" && renderMode !== "manifest") {
      const render = await this.withShadowWorkspace(
        context,
        id,
        async (workspace) => {
          const renderer = new VideoRenderer(workspace);
          if (renderMode === "still") {
            return this.renderStill(context, renderer, id, shot.id, renderName ?? `${shot.id}.png`);
          }
          if (renderMode === "ffmpeg") {
            return this.renderShowcaseFromFrame(context, renderer, id, shot, fps, renderName);
          }
          return this.renderMp4(context, renderer, id, shot.id, renderName ?? `${shot.id}.mp4`);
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

  private initialStoryboard(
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
  }

  private async renderShowcaseFromFrame(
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
      repoRoot: this.deps.repoRoot,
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

  async runCheck(
    input: Parameters<NonNullable<DomainAdapter["runCheck"]>>[0],
  ): Promise<Omit<CheckResult, "id" | "createdAt">> {
    const { checkerId, project, task, attempt, artifactPath } = input;
    const base: Omit<CheckResult, "id" | "createdAt"> = {
      checkerId,
      projectId: project.id,
      planId: task.planId,
      taskId: task.id,
      attemptId: attempt.attemptId,
      kind: "automatic",
      verdict: "unavailable",
      blocking: true,
      summary: "",
      metrics: {},
      evidence: [],
    };
    if (checkerId !== "video.ffprobe_qc" && checkerId !== "video.verify_qc") {
      return { ...base, summary: `Unknown video check '${checkerId}'`.slice(0, 600) };
    }
    try {
      const probe = probeTool("ffprobe");
      if (!probe.available)
        return { ...base, summary: `FFprobe unavailable: ${probe.detail}`.slice(0, 600) };
      if (checkerId === "video.ffprobe_qc") {
        if (!artifactPath)
          return { ...base, verdict: "failed", summary: "Video artifact is missing" };
        const metrics = probeMedia(artifactPath);
        const valid =
          metrics.fileBytes > 0 &&
          metrics.videoCodec !== "unknown" &&
          metrics.width > 0 &&
          metrics.height > 0 &&
          metrics.fps > 0 &&
          metrics.durationSec > 0;
        return {
          ...base,
          metrics,
          verdict: valid ? "passed" : "failed",
          summary: valid
            ? `Verified ${metrics.width}×${metrics.height} ${metrics.videoCodec} video at ${metrics.fps} fps for ${metrics.durationSec}s`
            : "Video stream, dimensions, frame rate, or duration is invalid",
        };
      }
      const ffmpeg = probeTool("ffmpeg");
      if (!ffmpeg.available)
        return { ...base, summary: `FFmpeg unavailable: ${ffmpeg.detail}`.slice(0, 600) };
      const params = { ...task.parameters, ...input.params };
      const workspaceId = videoWorkspaceId(project, task, params);
      const options = { ...qcParams.parse(params), videoPath: artifactPath };
      // The pre-commit runner can supply a primary video artifact to a workspace check.
      if (input.workspaceRootOverride && (!artifactPath || input.candidateWorkspaceRoots)) {
        const root = path.resolve(input.workspaceRootOverride);
        const report = withCandidateVideoWorkspace(root, workspaceId, (workspace) =>
          new QcVerifier(workspace).verifyProject(workspaceId, options),
        );
        return this.qcCheckResult(base, root, report);
      }
      const report = this.deps.qcVerifier.verifyProject(workspaceId, options);
      const { projectDir } = this.deps.videoWorkspace.getProjectPaths(workspaceId);
      return this.qcCheckResult(base, projectDir, report);
    } catch (error) {
      return {
        ...base,
        verdict: isMissingTool(error) ? "unavailable" : "failed",
        summary: errorMessage(error).slice(0, 600),
      };
    }
  }

  private qcCheckResult(
    base: Omit<CheckResult, "id" | "createdAt">,
    projectDir: string,
    report: QcReport,
  ): Omit<CheckResult, "id" | "createdAt"> {
    const failed = report.checks.filter((check) => !check.passed && check.severity !== "warning");
    const evidence: CheckResult["evidence"] = [];
    if (report.keyframeRelativePaths.length > 0) {
      const sheetPath = resolveContainedPlatformPath(projectDir, report.contactSheetRelativePath);
      const relative = path
        .relative(path.resolve(this.deps.dataRoot), sheetPath)
        .replaceAll("\\", "/");
      evidence.push({
        label: "QC contact sheet",
        sha256: report.contactSheetSha256,
        relativePath: relative.startsWith("..") || path.isAbsolute(relative) ? undefined : relative,
        detail: "Generated from the verified video",
      });
    }
    return {
      ...base,
      verdict:
        report.state === "error"
          ? "unavailable"
          : report.state === "stale"
            ? "failed"
            : report.state,
      summary:
        report.state === "passed"
          ? "Video passed storyboard QC"
          : `Video QC failed: ${failed.map((check) => check.name).join(", ")}`.slice(0, 600),
      metrics: {
        ...report.probe,
        qcId: report.qcId,
        blackFrameRatio: report.blackFrameRatio,
        checks: report.checks,
      },
      evidence,
    };
  }
}
