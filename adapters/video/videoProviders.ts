import type { ResourceProvider, ResourceSet } from "../../platform/contracts/index.js";

export const VIDEO_RESOURCE_SET_IDS = {
  clip: "video.generate_clip",
  render: "video.render_output",
  image: "video.image",
  compose: "video.compose",
} as const;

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
  ];
}
