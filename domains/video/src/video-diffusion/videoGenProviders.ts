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
import { buildCardInputFromVideoProvider } from "../../../../platform/resources/resourceCard.js";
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
      id: "kling-cli",
      name: "Kling AI Official CLI (kling-plugin CN)",
      kind: "cli_agent",
      enabled: false,
      command: "kling-plugin",
      args: [],
      region: "cn",
      modes: ["t2v", "i2v", "first_last", "full_ref"],
      supportedResolutions: ["480p", "720p", "1080p"],
      defaultDraftResolution: "480p",
      defaultFinalResolution: "1080p",
      supportsNativeAudio: true,
      supportsDraftToFinal: true,
      supportsElements: true,
      supportsMotionControl: true,
      supportsWatermarkFree: true,
      supportsBatchPoll: true,
      durationRangeSec: [3, 45],
      promptCharLimit: 16000,
      negativeCharLimit: 0,
      timeoutSec: 600,
      purpose:
        "Official Kling Plugin CLI (/mcp/plugin, v1.3.5+) supporting Kling 4.5 Preview (3-45s, 480p draft->1080p final), Omni-Ref, Motion Control, Elements, multi-ID query_tasks, and --no-watermark.",
      setupHint:
        "Install @klingai/plugin-cn (China) or @klingai/plugin-global (Global), complete OAuth with 'kling-plugin login', and enable the provider with user approval.",
      notes: "Use the regional CLI package that matches the Kling account.",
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
      mcpArgsTemplate: {
        prompt: "{{prompt}}",
        negative_prompt: "{{negativePrompt}}",
        mode: "{{mode}}",
        resolution: "{{resolution}}",
        stage: "{{stage}}",
        duration_sec: "{{durationSec}}",
        aspect_ratio: "{{aspectRatio}}",
        seed: "{{seed}}",
        workflow_id: "{{workflowId}}",
        first_frame_path: "{{firstFramePath}}",
        last_frame_path: "{{lastFramePath}}",
        reference_video_path: "{{referenceVideoPath}}",
        audio_ref_path: "{{audioRefPath}}",
        wait: true,
        timeout_seconds: 300,
      },
      modes: ["t2v", "i2v", "first_last"],
      supportedResolutions: ["480p", "720p", "1080p"],
      defaultDraftResolution: "480p",
      defaultFinalResolution: "1080p",
      supportsNativeAudio: false,
      durationRangeSec: [2, 16],
      promptCharLimit: 4000,
      negativeCharLimit: 2000,
      timeoutSec: 600,
      purpose:
        "Run local or remote ComfyUI diffusion video workflows (Wan 2.2, LTX 2.x, MiniMax H3) via MCP run_workflow.",
      setupHint:
        "Configure the ComfyUI video workflow and its comfy-mcp endpoint, then enable this provider with user approval.",
      notes: "Video workflows are configured separately from the ComfyUI image provider.",
    },
    {
      id: "muse-video2",
      name: "Muse Video HTTP API (muse-video2)",
      kind: "http_api",
      enabled: false,
      baseUrlEnv: "MUSE_BASE_URL",
      apiKeyEnv: "MUSE_API_KEY",
      modelEnv: "MUSE_VIDEO_MODEL",
      defaultModel: "muse-video2",
      endpointPath: "/videos",
      statusPathTemplate: "/videos/{jobId}",
      contentPathTemplate: "/videos/{jobId}/content",
      modes: ["t2v", "i2v"],
      supportedResolutions: ["480p", "720p", "1080p"],
      defaultDraftResolution: "480p",
      defaultFinalResolution: "1080p",
      supportsNativeAudio: true,
      durationRangeSec: [4, 16],
      minDurationSec: 4,
      supportsDraftToFinal: false,
      supportsSeed: false,
      supportsFirstFrameDataUrl: true,
      supportsLastFrameDataUrl: false,
      promptCharLimit: 8000,
      negativeCharLimit: 2000,
      timeoutSec: 600,
      purpose:
        "Direct HTTP API video generation via OpenAI/Sora-compatible POST /v1/videos and GET /v1/videos/{jobId} polling.",
      setupHint:
        "Set MUSE_BASE_URL and MUSE_API_KEY in .env, then enable the provider with user approval.",
      notes:
        "Generates clips of at least 4s. Supports first-frame data URLs and generates a new clip when changing resolution.",
    },
  ]);

// Storyboard and prompt compilation bind local anchor files.
function localAnchorModes(provider: VideoProviderPlugin): VideoGenMode[] {
  return provider.supportsLastFrameDataUrl === false
    ? provider.modes.filter((mode) => mode !== "first_last")
    : provider.modes;
}

export function videoDiffusionResourceSet(config?: PluginRegistryConfig): ResourceSet {
  const source = config?.videoProviders?.length
    ? config.videoProviders
    : BUILT_IN_VIDEO_PROVIDER_TEMPLATES;
  const providers: ResourceProvider[] = source.map((entry, index) => {
    const modes = localAnchorModes(entry);
    const cardInput = buildCardInputFromVideoProvider({ ...entry, modes });
    return buildResourceProviderFromMeta(
      {
        id: entry.id,
        domain: "video",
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
            ...modes,
            ...(entry.supportsNativeAudio ? ["native_audio"] : []),
            ...(entry.supportsDraftToFinal ? ["draft_to_final"] : []),
            ...(entry.supportsElements ? ["elements"] : []),
            ...(entry.supportsMotionControl ? ["motion_control"] : []),
          ]),
        ],
        outputKinds: ["video_clip"],
        requiredTools: entry.kind === "external_brain_agent" ? [] : [entry.id],
        priority: entry.isDefault ? 120 : Math.max(10, 100 - index * 5),
        estimatedCost: "medium",
        toolId: entry.id,
        notes: entry.notes,
        setupHint: cardInput.setupHint,
        quickCapabilities: cardInput.quickCapabilities,
      },
      entry.enabled,
    );
  });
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
  const modes = localAnchorModes(provider);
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
  executionMode?: "subclip_burst";
  masterGroupId?: string;
  requireAnchorStill: boolean;
  reason: string;
}

export interface ShotMasterRouteContext {
  masterId: string;
  durationSec?: number;
  mode?: string;
  providerId?: string;
}

const diffusionModes = {
  diffusion_t2v: "t2v",
  diffusion_i2v: "i2v",
  diffusion_first_last: "first_last",
  diffusion_full_ref: "full_ref",
} as const;

export function routeShotVisualDriver(
  shot: Pick<
    ShotPromptSpec,
    "id" | "visualDriver" | "requireAnchorStill" | "durationSec" | "references" | "audioIntent"
  >,
  providers: readonly VideoProviderPlugin[],
  masterContext?: ShotMasterRouteContext,
): ShotVisualRouteDecision {
  const { id: shotId, visualDriver: requestedDriver = "auto", durationSec, references = [] } = shot;
  if (
    requestedDriver === "reference_guided_code" ||
    requestedDriver === "code_motion" ||
    requestedDriver === "code_only"
  ) {
    return {
      shotId,
      requestedDriver,
      resolvedDriver: requestedDriver,
      requireAnchorStill:
        shot.requireAnchorStill ??
        (requestedDriver !== "code_only" && requestedDriver !== "code_motion"),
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

  const effectiveDurationSec = durationSec;
  const masterDurationSec = masterContext?.durationSec;
  const matchProviders = (targetDur: number | undefined) =>
    providers.filter((provider) => {
      if (!provider.enabled || isToolDisabled(provider.id)) return false;
      if (!provider.durationRangeSec || targetDur === undefined) return true;
      const [min, max] = provider.durationRangeSec;
      return targetDur >= min && targetDur <= max;
    });

  const pickRoute = (
    available: readonly VideoProviderPlugin[],
    viaMaster: boolean,
  ): ShotVisualRouteDecision | undefined => {
    for (const resolvedDriver of drivers) {
      const videoMode = diffusionModes[resolvedDriver];
      const compatible = available.filter((entry) => localAnchorModes(entry).includes(videoMode));
      const preferredMaster =
        viaMaster && masterContext?.providerId
          ? compatible.find((entry) => entry.id === masterContext.providerId)
          : undefined;
      const provider =
        preferredMaster ?? compatible.find((entry) => entry.isDefault) ?? compatible[0];
      if (!provider) continue;
      return {
        shotId,
        requestedDriver,
        resolvedDriver,
        providerId: provider.id,
        videoMode,
        ...(viaMaster && masterContext
          ? { executionMode: "subclip_burst" as const, masterGroupId: masterContext.masterId }
          : {}),
        requireAnchorStill:
          requestedDriver === "auto" || (shot.requireAnchorStill ?? videoMode !== "t2v"),
        reason:
          viaMaster && masterContext
            ? `Provider '${provider.id}' supports ${videoMode} via masterPlan '${masterContext.masterId}' (${masterDurationSec}s subclip_burst).`
            : `Provider '${provider.id}' supports ${videoMode} for this shot.`,
      };
    }
    return undefined;
  };

  const direct = pickRoute(matchProviders(effectiveDurationSec), false);
  if (direct) return direct;

  if (
    masterContext &&
    masterDurationSec !== undefined &&
    effectiveDurationSec !== undefined &&
    effectiveDurationSec < masterDurationSec
  ) {
    const viaMaster = pickRoute(matchProviders(masterDurationSec), true);
    if (viaMaster) return viaMaster;
  }

  const duration = durationSec === undefined ? "" : ` at ${durationSec}s`;
  return {
    shotId,
    requestedDriver,
    resolvedDriver: "code_motion",
    requireAnchorStill: false,
    reason: `No enabled compatible video provider found for ${drivers.join(" or ")}${duration}. Ask user approval (Option B) to enable a diffusion provider or switch explicitly to pure procedural 'code_motion'.`,
  };
}
