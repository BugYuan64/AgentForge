import { isToolDisabled } from "../../platform/config/runtimeContext.js";
import type { ResourceProvider, ResourceSet } from "../../platform/contracts/index.js";
import { allImageProviders, type PluginRegistryConfig } from "../../video/contracts/index.js";
import { buildDefaultPluginRegistry } from "../../video/core/pluginRegistry.js";
import {
  AUDIO_TTS_RESOURCE_SET_ID,
  defaultTtsProviderRegistry,
  type TtsProviderRegistry,
} from "../../video/core/ttsRegistry.js";

export const VIDEO_RESOURCE_SET_IDS = {
  clip: "video.generate_clip",
  render: "video.render_output",
  image: "video.image",
  imageTypeset: "image.typeset",
  compose: "video.compose",
  audioAnalysis: "video.audio_analysis",
  manim: "video.manim",
} as const;

export const IMAGE_REFERENCE_RESOURCE_SET_ID = "image.generate_reference" as const;
export const IMAGE_REFERENCE_CAPABILITY = "image.generate_reference" as const;
export { AUDIO_TTS_RESOURCE_SET_ID };

function provider(
  resourceSetId: string,
  id: string,
  name: string,
  description: string,
  features: string[],
  requiredTools: string[],
  priority: number,
  estimatedCost: "low" | "medium" | "high",
  outputKinds: string[],
): ResourceProvider {
  return {
    id,
    resourceSetId,
    name,
    description,
    kind: "adapter",
    adapterId: "video",
    features,
    outputKinds,
    requiredTools,
    optionalTools: [],
    priority,
    estimatedCost,
    enabled: true,
    notes: "",
  };
}

export function videoResourceSets(): ResourceSet[] {
  return [
    {
      id: VIDEO_RESOURCE_SET_IDS.clip,
      name: "Video clip generation",
      description: "Create a clip with FFmpeg from a color, test pattern, title, or staged media.",
      capability: "video.generate_clip_ffmpeg",
      workspaceKind: "video",
      providers: [
        provider(
          VIDEO_RESOURCE_SET_IDS.clip,
          "ffmpeg-clip",
          "FFmpeg clip",
          "Fast deterministic media clip generation.",
          ["fast", "deterministic", "media"],
          ["ffmpeg"],
          100,
          "low",
          ["video_clip"],
        ),
      ],
    },
    {
      id: VIDEO_RESOURCE_SET_IDS.render,
      name: "Video rendering",
      description: "Render a complete or shot-level programmatic video.",
      capability: "video.render_final",
      workspaceKind: "video",
      providers: [
        provider(
          VIDEO_RESOURCE_SET_IDS.render,
          "remotion-render-final",
          "Remotion final render",
          "Frame-accurate Remotion storyboard render.",
          ["frame_accurate", "storyboard", "motion"],
          ["chromium", "ffmpeg"],
          110,
          "medium",
          ["video_mp4"],
        ),
      ],
    },
    {
      id: VIDEO_RESOURCE_SET_IDS.image,
      name: "Video still/image generation",
      description: "Create a still image for video composition or inspection.",
      capability: "video.render_still",
      workspaceKind: "video",
      providers: [
        provider(
          VIDEO_RESOURCE_SET_IDS.image,
          "remotion-render-still",
          "Remotion still",
          "Render a deterministic still from a storyboard shot.",
          ["frame_accurate", "storyboard"],
          ["chromium"],
          100,
          "medium",
          ["image_png"],
        ),
      ],
    },
    {
      id: VIDEO_RESOURCE_SET_IDS.compose,
      name: "Video composition",
      description: "Compose staged clips and audio into a final deliverable.",
      capability: "video.compose_ffmpeg",
      workspaceKind: "video",
      providers: [
        provider(
          VIDEO_RESOURCE_SET_IDS.compose,
          "ffmpeg-compose",
          "FFmpeg compose",
          "Concatenate clips with AAC stereo audio.",
          ["fast", "deterministic", "compose"],
          ["ffmpeg"],
          100,
          "low",
          ["video_mp4"],
        ),
      ],
    },
    {
      id: VIDEO_RESOURCE_SET_IDS.imageTypeset,
      name: "Precision HTML image typesetting",
      description: "Render pixel-exact Safe-Zone posters, covers, and cards via HTML templates.",
      capability: "image.render_template",
      workspaceKind: "video",
      providers: [
        provider(
          VIDEO_RESOURCE_SET_IDS.imageTypeset,
          "html-template-poster",
          "HTML Safe-Zone template renderer",
          "Deterministic Chromium typesetting with [data-fit] auto-sizing.",
          ["typography", "safe_zone", "poster", "cover"],
          ["chromium"],
          110,
          "low",
          ["image_png"],
        ),
      ],
    },
    {
      id: VIDEO_RESOURCE_SET_IDS.audioAnalysis,
      name: "Deterministic audio beat & silence analysis",
      description: "Extract BPM, beatFrames, dropFrames, and silenceRanges from an audio asset.",
      capability: "video.analyze_audio",
      workspaceKind: "video",
      providers: [
        provider(
          VIDEO_RESOURCE_SET_IDS.audioAnalysis,
          "ffmpeg-audio-beats",
          "FFmpeg audio beat analyzer",
          "Deterministic RMS/energy envelope onset and silence window analyzer.",
          ["beats", "silence", "deterministic", "audio"],
          ["ffmpeg", "ffprobe"],
          100,
          "low",
          ["audio_analysis_json"],
        ),
      ],
    },
    {
      id: VIDEO_RESOURCE_SET_IDS.manim,
      name: "Manim mathematical animation rendering",
      description: "Render verified Manim math/algorithm scenes to MP4 clips.",
      capability: "video.render_manim",
      workspaceKind: "video",
      providers: [
        provider(
          VIDEO_RESOURCE_SET_IDS.manim,
          "manim-cli",
          "Manim headless CLI",
          "Renders curated mathematical and algorithmic explainer clips.",
          ["math", "science", "formula", "explainer"],
          ["manim"],
          100,
          "medium",
          ["video_clip"],
        ),
      ],
    },
  ];
}

export function imageReferenceResourceSet(config?: PluginRegistryConfig): ResourceSet {
  const effectiveConfig = config ?? buildDefaultPluginRegistry(".");
  const providers: ResourceProvider[] = allImageProviders(effectiveConfig).map((entry, index) => ({
    id: entry.id,
    resourceSetId: IMAGE_REFERENCE_RESOURCE_SET_ID,
    name: entry.name,
    description:
      entry.purpose?.trim() ||
      entry.notes?.trim() ||
      `Reference image generation via '${entry.id}'.`,
    kind: "adapter",
    adapterId: "video",
    features: [...new Set(["image", "reference", entry.kind, ...entry.mediaKinds])],
    outputKinds: entry.mediaKinds.includes("video") ? ["image_png", "video_clip"] : ["image_png"],
    requiredTools: [],
    optionalTools: [],
    priority: entry.isDefault ? 120 : Math.max(10, 100 - index * 5),
    estimatedCost: entry.kind === "mcp_tool" ? "medium" : "low",
    enabled: entry.enabled && !isToolDisabled(entry.id),
    notes: entry.notes ?? "",
  }));
  return {
    id: IMAGE_REFERENCE_RESOURCE_SET_ID,
    name: "Reference image generation",
    description:
      "Independent image generation providers from imageProviders with explicit per-provider enabled governance.",
    capability: IMAGE_REFERENCE_CAPABILITY,
    workspaceKind: "video",
    providers,
  };
}

export function audioTtsResourceSet(
  config?: PluginRegistryConfig,
  registry: TtsProviderRegistry = defaultTtsProviderRegistry,
): ResourceSet {
  return registry.toResourceSet(config);
}

export function projectedMultiProviderResourceSets(
  config?: PluginRegistryConfig,
  ttsRegistry: TtsProviderRegistry = defaultTtsProviderRegistry,
): ResourceSet[] {
  return [imageReferenceResourceSet(config), audioTtsResourceSet(config, ttsRegistry)];
}
