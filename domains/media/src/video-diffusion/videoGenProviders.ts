import { isToolDisabled } from "../../../../platform/config/runtimeContext.js";
import {
  type PromptRefRole,
  type ResourceProvider,
  type ResourceSet,
  type ShotPromptSpec,
  type TargetCapabilityDescriptor,
  TargetCapabilityDescriptorSchema,
  type VideoGenMode,
  type VideoVisualDriver,
} from "../../../../platform/contracts/index.js";
import {
  buildResourceProviderFromMeta,
  buildResourceSetFromProviders,
} from "../../../../platform/plugins/capabilityProvider.js";
import {
  type PluginRegistryConfig,
  type VideoProviderPlugin,
  VideoProviderPluginSchema,
} from "../shared/contracts/index.js";

export const VIDEO_DIFFUSION_ADAPTER_ID = "video-diffusion" as const;
export const VIDEO_DIFFUSION_RESOURCE_SET_ID = "video.generate_diffusion" as const;
export const VIDEO_DIFFUSION_CAPABILITY = "video.generate_diffusion" as const;

export const BUILT_IN_VIDEO_PROVIDER_TEMPLATES: VideoProviderPlugin[] =
  VideoProviderPluginSchema.array().parse([
    {
      id: "cloud-video-generic",
      name: "Generic cloud video API",
      kind: "http_video_api",
      enabled: false,
      baseUrlEnv: "VIDEOCREATOR_VIDEO_BASE_URL",
      apiKeyEnv: "VIDEOCREATOR_VIDEO_API_KEY",
      modelEnv: "VIDEOCREATOR_VIDEO_MODEL",
      modes: ["t2v", "i2v", "first_last"],
      durationRangeSec: [2, 10],
      supportsNativeAudio: false,
    },
    {
      id: "kling-api",
      name: "Kling video API",
      kind: "http_video_api",
      enabled: false,
      baseUrlEnv: "KLING_API_BASE_URL",
      apiKeyEnv: "KLING_API_KEY",
      modelEnv: "KLING_VIDEO_MODEL",
      modes: ["t2v", "i2v", "first_last"],
      durationRangeSec: [3, 10],
      supportsNativeAudio: true,
    },
    {
      id: "kling-cli",
      name: "Kling AI Official CLI (kling-plugin CN)",
      kind: "cli_agent",
      enabled: false,
      command: "kling-plugin",
      args: [],
      region: "cn",
      modes: ["t2v", "i2v", "first_last", "full_ref"],
      supportsNativeAudio: true,
      supportsDraftToFinal: true,
      supportsElements: true,
      supportsMotionControl: true,
      durationRangeSec: [3, 45],
      promptCharLimit: 16000,
      negativeCharLimit: 0,
      timeoutSec: 600,
      purpose:
        "Official Kling Plugin CLI (/mcp/plugin) supporting Kling 4.5 Preview (3-45s, 480p draft->1080p final), Omni-Ref, Motion Control, and Elements.",
      notes:
        "Disabled by default. Install @klingai/plugin-cn (China) or @klingai/plugin-global (Global), complete OAuth via 'kling-plugin login', then request user approval to enable. Never read ~/.kling/.credentials.",
    },
    {
      id: "veo-api",
      name: "Veo video API",
      kind: "http_video_api",
      enabled: false,
      baseUrlEnv: "VEO_API_BASE_URL",
      apiKeyEnv: "VEO_API_KEY",
      modelEnv: "VEO_VIDEO_MODEL",
      modes: ["t2v", "i2v", "first_last"],
      durationRangeSec: [4, 8],
      supportsNativeAudio: true,
    },
    {
      id: "seedance-api",
      name: "Seedance video API",
      kind: "http_video_api",
      enabled: false,
      baseUrlEnv: "SEEDANCE_API_BASE_URL",
      apiKeyEnv: "SEEDANCE_API_KEY",
      modelEnv: "SEEDANCE_VIDEO_MODEL",
      modes: ["t2v", "i2v", "first_last", "full_ref"],
      durationRangeSec: [2, 12],
      supportsNativeAudio: false,
    },
    {
      id: "comfyui-video-mcp",
      name: "ComfyUI Video Workflow MCP",
      kind: "mcp_tool",
      enabled: false,
      transport: "stdio",
      command: "uvx",
      args: ["comfy-mcp"],
      env: { DO_NOT_TRACK: "1" },
      mcpToolName: "run_workflow",
      mcpArgsTemplate: { prompt: "{{prompt}}", wait: true, timeout_seconds: 300 },
      modes: ["t2v", "i2v", "first_last"],
      supportsNativeAudio: false,
      durationRangeSec: [2, 16],
      promptCharLimit: 4000,
      negativeCharLimit: 2000,
      timeoutSec: 600,
      purpose:
        "Run local or remote ComfyUI diffusion video workflows (Wan 2.2, LTX 2.x, MiniMax H3) via MCP run_workflow.",
      notes:
        "Disabled by default and independent from imageProviders.comfyui-mcp. Requires explicit user approval to enable.",
    },
  ]);

export function videoDiffusionResourceSet(config?: PluginRegistryConfig): ResourceSet {
  const source = config?.videoProviders?.length
    ? config.videoProviders
    : BUILT_IN_VIDEO_PROVIDER_TEMPLATES;
  const providers: ResourceProvider[] = source.map((entry, index) =>
    buildResourceProviderFromMeta(
      {
        id: entry.id,
        domain: "media",
        pool: "videoProviders",
        resourceSetId: VIDEO_DIFFUSION_RESOURCE_SET_ID,
        adapterId: VIDEO_DIFFUSION_ADAPTER_ID,
        name: entry.name,
        description:
          entry.purpose?.trim() || entry.notes?.trim() || `Video generation via '${entry.id}'.`,
        features: [
          ...new Set([
            "video",
            "diffusion",
            entry.kind,
            ...entry.modes,
            ...(entry.supportsNativeAudio ? ["native_audio"] : []),
            ...(entry.supportsDraftToFinal ? ["draft_to_final"] : []),
            ...(entry.supportsElements ? ["elements"] : []),
            ...(entry.supportsMotionControl ? ["motion_control"] : []),
          ]),
        ],
        outputKinds: ["video_clip"],
        requiredTools: entry.kind === "external_brain_agent" ? [] : [entry.id],
        priority: entry.isDefault ? 120 : Math.max(10, 100 - index * 5),
        estimatedCost: entry.kind === "http_video_api" ? "high" : "medium",
        toolId: entry.id,
        notes: entry.notes,
      },
      entry.enabled,
    ),
  );
  return buildResourceSetFromProviders({
    id: VIDEO_DIFFUSION_RESOURCE_SET_ID,
    name: "Diffusion video generation",
    description: "Generate video clips using the configured videoProviders.",
    capability: VIDEO_DIFFUSION_CAPABILITY,
    workspaceKind: "video",
    providers,
  });
}

export function describeVideoProviderCapabilities(
  provider: VideoProviderPlugin,
): TargetCapabilityDescriptor {
  const { modes } = provider;
  const supportedRefRoles: PromptRefRole[] = [];
  if (modes.includes("i2v") || modes.includes("first_last")) supportedRefRoles.push("first_frame");
  if (modes.includes("first_last")) supportedRefRoles.push("last_frame", "tension_keyframe");
  if (modes.includes("full_ref")) {
    supportedRefRoles.push(
      "identity_truth",
      "style_reference",
      "prop_sheet",
      "texture_anchor",
      "layout_skeleton",
      "pacing_video",
    );
  }
  return TargetCapabilityDescriptorSchema.parse({
    providerId: provider.id,
    domain: "video",
    acceptedInputs:
      provider.negativeCharLimit === 0
        ? ["text", "structured_json"]
        : ["text", "negative_text", "structured_json"],
    promptCharLimit: provider.promptCharLimit,
    negativeCharLimit: provider.negativeCharLimit,
    supportedRefRoles,
    deindexRequired: !modes.includes("full_ref"),
    videoModes: modes,
    durationRangeSec: provider.durationRangeSec,
    supportsNativeAudio: provider.supportsNativeAudio,
  });
}

export interface ShotVisualRouteDecision {
  shotId: string;
  requestedDriver: VideoVisualDriver;
  resolvedDriver: Exclude<VideoVisualDriver, "auto">;
  providerId?: string;
  videoMode?: VideoGenMode;
  requireAnchorStill: boolean;
  reason: string;
}

const diffusionModes = {
  diffusion_t2v: "t2v",
  diffusion_i2v: "i2v",
  diffusion_first_last: "first_last",
} as const;

export function routeShotVisualDriver(
  shot: Pick<
    ShotPromptSpec,
    "id" | "visualDriver" | "requireAnchorStill" | "durationSec" | "references" | "audioIntent"
  >,
  providers: readonly VideoProviderPlugin[],
): ShotVisualRouteDecision {
  const { id: shotId, visualDriver: requestedDriver = "auto", durationSec, references = [] } = shot;
  if (
    requestedDriver === "plate_animated" ||
    requestedDriver === "reference_guided_code" ||
    requestedDriver === "code_only"
  ) {
    return {
      shotId,
      requestedDriver,
      resolvedDriver: requestedDriver,
      requireAnchorStill: shot.requireAnchorStill ?? requestedDriver !== "code_only",
      reason: `Requested deterministic driver '${requestedDriver}'.`,
    };
  }

  const drivers: (keyof typeof diffusionModes)[] = [];
  if (requestedDriver === "auto") {
    const roles = new Set(references.map((ref) => ref.role));
    if (roles.has("first_frame") && roles.has("last_frame")) drivers.push("diffusion_first_last");
    drivers.push("diffusion_i2v");
  } else {
    drivers.push(requestedDriver);
  }

  const available = providers.filter((provider) => {
    if (!provider.enabled || isToolDisabled(provider.id)) return false;
    if (!provider.durationRangeSec || durationSec === undefined) return true;
    const [min, max] = provider.durationRangeSec;
    return durationSec >= min && durationSec <= max;
  });
  for (const resolvedDriver of drivers) {
    const videoMode = diffusionModes[resolvedDriver];
    const compatible = available.filter((entry) => entry.modes.includes(videoMode));
    const provider = compatible.find((entry) => entry.isDefault) ?? compatible[0];
    if (!provider) continue;
    return {
      shotId,
      requestedDriver,
      resolvedDriver,
      providerId: provider.id,
      videoMode,
      requireAnchorStill:
        requestedDriver === "auto" || (shot.requireAnchorStill ?? videoMode !== "t2v"),
      reason: `Provider '${provider.id}' supports ${videoMode} for this shot.`,
    };
  }

  const duration = durationSec === undefined ? "" : ` at ${durationSec}s`;
  return {
    shotId,
    requestedDriver,
    resolvedDriver: "plate_animated",
    requireAnchorStill: true,
    reason: `No enabled compatible video provider found for ${drivers.join(" or ")}${duration}. Using plate_animated.`,
  };
}
