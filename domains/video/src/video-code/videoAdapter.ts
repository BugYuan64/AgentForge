import "../drivers/index.js";
import {
  type AdapterEnvironmentProbe,
  type AdapterProbeOptions,
  type AdapterTaskContext,
  type AdapterTaskExecutionResult,
  type CapabilityDeclaration,
  type CheckResult,
  type CheckScope,
  type CreationProject,
  type DomainAdapter,
  type DomainPatchOperation,
  type PlanTaskRecord,
  type StagedOutputFile,
  WorkerSubmissionSchema,
} from "../../../../platform/contracts/index.js";
import { resolveContainedPlatformPath } from "../../../../platform/core/paths.js";
import { workspaceClaimKey } from "../../../../platform/core/workspaceRegistry.js";
import type { ImageProviderRegistry } from "../image/imageProviderRegistry.js";
import { type PluginRegistryConfig, ShotIdSchema } from "../shared/contracts/index.js";
import type { renderManimScene } from "../shared/productionPresets.js";
import type { generateReference } from "../shared/reference.js";
import type { TtsProviderRegistry } from "../shared/ttsRegistry.js";
import type { VideoWorkspace } from "../shared/workspace.js";
import { executeBindClip } from "./adapter/bindClipTask.js";
import { executeCompose, executeGenerateClip } from "./adapter/ffmpegTasks.js";
import {
  executeAnalyzeAudio,
  executeAnalyzeReference,
  executeCompareSequence,
  executeGenerateReference,
  executeRenderManim,
  executeTtsSynthesize,
} from "./adapter/mediaProviderTasks.js";
import { probeVideoEnvironment, videoAdapterCapabilities } from "./adapter/probe.js";
import { executeVerifyQcTask, runVideoCheck } from "./adapter/qcChecks.js";
import {
  executeImportModelShowcase,
  executeRenderStillTask,
  renderMp4,
  resolveTargetShotId,
} from "./adapter/remotionAndShowcaseTasks.js";
import {
  bindClipShotIdSchema,
  createVideoAdapterContext,
  requireFile,
  showcaseShotIdSchema,
  type VideoAdapterContext,
  videoWorkspaceId,
} from "./adapter/shared.js";
import type { QcVerifier } from "./qc.js";
import { VideoRenderer } from "./renderer.js";

export class VideoDomainAdapter implements DomainAdapter {
  readonly id = "video";
  readonly workspaceKind = "video" as const;
  private readonly ctx: VideoAdapterContext;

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
      renderManimSceneFn?: typeof renderManimScene;
      generateReferenceFn?: typeof generateReference;
    },
  ) {
    this.ctx = createVideoAdapterContext(this.deps, this.workspaceKind);
  }

  probe(options?: AdapterProbeOptions): AdapterEnvironmentProbe {
    return probeVideoEnvironment(this.deps, this.id, options);
  }

  capabilities(): CapabilityDeclaration[] {
    return videoAdapterCapabilities(this.id);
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

  async executeTask(context: AdapterTaskContext): Promise<AdapterTaskExecutionResult> {
    const { task, attempt, signal } = context;
    signal.throwIfAborted();
    let outputs: StagedOutputFile[];
    const patches: DomainPatchOperation[] = [];
    switch (task.capability) {
      case "video.generate_clip_ffmpeg":
        outputs = [await executeGenerateClip(context)];
        break;
      case "video.compose_ffmpeg":
        outputs = [await executeCompose(context)];
        break;
      case "video.render_still": {
        const { output, patch } = await executeRenderStillTask(this.ctx, context);
        outputs = [output];
        if (patch) patches.push(patch);
        break;
      }
      case "video.render_shot":
      case "video.render_final": {
        const id = videoWorkspaceId(context.project, task, task.parameters);
        outputs = [
          await this.ctx.withShadowWorkspace(context, id, (workspace) => {
            const shotId =
              task.capability === "video.render_shot"
                ? resolveTargetShotId(workspace, id, task.parameters.shotId)
                : undefined;
            return renderMp4(this.ctx, context, new VideoRenderer(workspace), id, shotId);
          }),
        ];
        break;
      }
      case "video.verify_qc":
        outputs = [await executeVerifyQcTask(this.ctx, context)];
        break;
      case "video.import_model_showcase": {
        const showcase = await executeImportModelShowcase(this.ctx, context);
        outputs = showcase.outputs;
        patches.push(showcase.patch);
        break;
      }
      case "video.analyze_audio":
        outputs = [await executeAnalyzeAudio(this.ctx, context)];
        break;
      case "video.render_manim":
        outputs = [await executeRenderManim(this.ctx, context)];
        break;
      case "image.generate_reference":
        outputs = [await executeGenerateReference(this.ctx, context)];
        break;
      case "audio.tts_synthesize":
        outputs = await executeTtsSynthesize(this.ctx, context);
        break;
      case "video.bind_clip": {
        const bound = await executeBindClip(this.ctx, context);
        outputs = bound.outputs;
        patches.push(bound.patch);
        break;
      }
      case "video.analyze_reference":
        outputs = await executeAnalyzeReference(this.ctx, context);
        break;
      case "video.compare_sequence":
        outputs = await executeCompareSequence(context);
        break;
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

  async runCheck(
    input: Parameters<NonNullable<DomainAdapter["runCheck"]>>[0],
  ): Promise<Omit<CheckResult, "id" | "createdAt">> {
    return runVideoCheck(this.ctx, input);
  }
}
