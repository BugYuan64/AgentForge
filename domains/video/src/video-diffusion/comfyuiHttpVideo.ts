import type { UnifiedResourceRegistryFile } from "../../../../platform/resources/contracts.js";
import {
  COMFYUI_HTTP_PROVIDER_ID,
  probeComfyHttpProvider,
  resolveComfyWorkflow,
  runComfyProviderWorkflow,
} from "../../../../resources/src/plugins/comfyuiHttpAdapter.js";
import type { VideoGenJobInput, VideoGenProviderModule } from "./videoGenRegistry.js";

function defaultI2vWorkflow(input: VideoGenJobInput, inputImagePath: string | undefined) {
  if (!inputImagePath) {
    throw new Error("The default ComfyUI video workflow requires a local first-frame reference.");
  }
  const frames = 25;
  const fps = frames / (input.durationSec ?? 4);
  return {
    checkpoint: {
      class_type: "ImageOnlyCheckpointLoader",
      inputs: { ckpt_name: input.model ?? "svd_xt.safetensors" },
    },
    image: { class_type: "LoadImage", inputs: { image: "{{inputImage}}" } },
    conditioning: {
      class_type: "SVD_img2vid_Conditioning",
      inputs: {
        clip_vision: ["checkpoint", 1],
        init_image: ["image", 0],
        vae: ["checkpoint", 2],
        width: 1024,
        height: 576,
        video_frames: frames,
        motion_bucket_id: 127,
        fps: Math.max(1, Math.round(fps)),
        augmentation_level: 0,
      },
    },
    model: {
      class_type: "VideoLinearCFGGuidance",
      inputs: { model: ["checkpoint", 0], min_cfg: 1 },
    },
    sampler: {
      class_type: "KSampler",
      inputs: {
        model: ["model", 0],
        positive: ["conditioning", 0],
        negative: ["conditioning", 1],
        latent_image: ["conditioning", 2],
        seed: input.seed ?? 0,
        steps: 28,
        cfg: 2.5,
        sampler_name: "euler",
        scheduler: "karras",
        denoise: 1,
      },
    },
    decoded: {
      class_type: "VAEDecode",
      inputs: { samples: ["sampler", 0], vae: ["checkpoint", 2] },
    },
    video: { class_type: "CreateVideo", inputs: { images: ["decoded", 0], fps } },
    output: {
      class_type: "SaveVideo",
      inputs: { video: ["video", 0], filename_prefix: "AgentForge", format: "mp4", codec: "h264" },
    },
  };
}

export function createComfyUiHttpVideoProviderModule(
  options: { repoRoot?: string; unified?: UnifiedResourceRegistryFile } = {},
): VideoGenProviderModule {
  return {
    id: COMFYUI_HTTP_PROVIDER_ID,
    kind: "http_api",
    probe(provider, env = process.env) {
      const probe = probeComfyHttpProvider({
        ...options,
        provider: { ...provider, endpointUrl: provider.url },
        pool: "videoProviders",
        repoRoot: options.repoRoot ?? env.AGENTFORGE_REPO_ROOT,
        env,
      });
      return {
        ...probe,
        status: probe.status === "blocked" ? "optional_unconfigured" : probe.status,
      };
    },
    async generate(provider, input, env = process.env) {
      const firstFrame =
        input.referencePaths?.find(({ role }) => role.trim().toLowerCase() === "first_frame") ??
        input.referencePaths?.find(({ role }) => role.trim().toLowerCase() === "subject_image");
      const workflow = resolveComfyWorkflow(input.workflow, () =>
        defaultI2vWorkflow(
          { ...input, model: input.model ?? provider.defaultModel },
          firstFrame?.path,
        ),
      );
      const { data } = await runComfyProviderWorkflow(
        {
          ...options,
          provider: { ...provider, endpointUrl: provider.url },
          pool: "videoProviders",
          repoRoot: input.repoRoot ?? options.repoRoot ?? env.AGENTFORGE_REPO_ROOT,
          unified: input.unified ?? options.unified,
          computeSession: input.computeSession,
          env,
        },
        {
          workflow,
          profile: input.stage ?? (input.draftOnly ? "draft" : "final"),
          inputImagePath: firstFrame?.path,
          outputPath: input.outputPath,
          outputKind: "video",
          timeoutMs: (input.pollTimeoutSec ?? provider.timeoutSec) * 1000,
          signal: input.signal,
          onSubmitted: (providerJobId) => input.onSubmitted?.({ providerJobId }),
        },
      );
      return {
        status: "succeeded",
        providerId: provider.id,
        jobId: data.promptId,
        outputPath: input.outputPath,
        model: input.model ?? provider.defaultModel,
      };
    },
  };
}
