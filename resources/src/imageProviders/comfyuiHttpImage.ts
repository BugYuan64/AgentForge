import { REFERENCE_PROTOCOL_VERSION } from "../../../platform/contracts/pluginRegistry.js";
import type {
  ComputeSession,
  UnifiedResourceRegistryFile,
} from "../../../platform/resources/contracts.js";
import {
  COMFYUI_HTTP_PROVIDER_ID,
  probeComfyHttpProvider,
  resolveComfyWorkflow,
  runComfyProviderWorkflow,
} from "../plugins/comfyuiHttpAdapter.js";
import type { ImageProviderModule, ImageProviderProtocolRequest } from "./registry.js";

function defaultImageWorkflow(request: ImageProviderProtocolRequest, hasInputImage: boolean) {
  return {
    checkpoint: {
      class_type: "CheckpointLoaderSimple",
      inputs: { ckpt_name: request.model ?? "v1-5-pruned-emaonly.safetensors" },
    },
    positive: {
      class_type: "CLIPTextEncode",
      inputs: { text: request.prompt, clip: ["checkpoint", 1] },
    },
    negative: {
      class_type: "CLIPTextEncode",
      inputs: { text: request.negativePrompt ?? "", clip: ["checkpoint", 1] },
    },
    ...(hasInputImage
      ? {
          image: { class_type: "LoadImage", inputs: { image: "{{inputImage}}" } },
          latent: {
            class_type: "VAEEncode",
            inputs: { pixels: ["image", 0], vae: ["checkpoint", 2] },
          },
        }
      : {
          latent: {
            class_type: "EmptyLatentImage",
            inputs: { width: request.width, height: request.height, batch_size: 1 },
          },
        }),
    sampler: {
      class_type: "KSampler",
      inputs: {
        model: ["checkpoint", 0],
        positive: ["positive", 0],
        negative: ["negative", 0],
        latent_image: ["latent", 0],
        seed: request.seed ?? 0,
        steps: 28,
        cfg: 7,
        sampler_name: "euler",
        scheduler: "normal",
        denoise: hasInputImage ? 0.6 : 1,
      },
    },
    decoded: {
      class_type: "VAEDecode",
      inputs: { samples: ["sampler", 0], vae: ["checkpoint", 2] },
    },
    output: {
      class_type: "SaveImage",
      inputs: { images: ["decoded", 0], filename_prefix: "AgentForge" },
    },
  };
}

export const comfyuiHttpImageModule: ImageProviderModule = {
  id: COMFYUI_HTTP_PROVIDER_ID,
  kind: "http_protocol",
  name: "ComfyUI HTTP Image",
  description: "Runs ComfyUI API image workflows in a pooled compute session.",
  features: ["http", "workflow", "compute_session"],
  requiredToolsFor: (provider) => [provider.id],
  probe(provider, _registry, env) {
    const probe = probeComfyHttpProvider({ pool: "imageProviders", provider, env });
    return {
      providerId: provider.id,
      ...probe,
      missingTools: probe.available ? undefined : [provider.id],
    };
  },
  async generate({ provider, request, signal, env }) {
    if (request.mediaKind !== "image") {
      throw new Error("ComfyUI HTTP image generation requires an image request.");
    }
    const { extra, referenceImages, referencePaths } = request;
    const inputImagePath = referencePaths?.[0] ?? referenceImages?.[0]?.sourcePath;
    const workflow = resolveComfyWorkflow(extra?.workflow, () =>
      defaultImageWorkflow(
        { ...request, model: request.model ?? provider.defaultModel },
        Boolean(inputImagePath),
      ),
    );
    const { data } = await runComfyProviderWorkflow(
      {
        provider,
        pool: "imageProviders",
        repoRoot: typeof extra?.repoRoot === "string" ? extra.repoRoot : env?.AGENTFORGE_REPO_ROOT,
        unified: extra?.unified as UnifiedResourceRegistryFile | undefined,
        computeSession: extra?.computeSession as ComputeSession | undefined,
        env,
      },
      {
        workflow,
        profile: extra?.stage === "draft" ? "draft" : "final",
        outputPath: request.outputPath,
        outputKind: "image",
        inputImagePath,
        timeoutMs: provider.timeoutSec * 1000,
        signal: signal ?? (extra?.signal instanceof AbortSignal ? extra.signal : undefined),
      },
    );
    const { backendId, promptId, sha256, profile } = data;
    return {
      protocol: REFERENCE_PROTOCOL_VERSION,
      ok: true,
      outputPath: request.outputPath,
      metadata: { backendId, promptId, sha256, profile },
    };
  },
};
