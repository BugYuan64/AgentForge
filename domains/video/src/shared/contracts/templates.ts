import { z } from "zod";
import type { BeatIntent } from "./project.js";

export function normalizedEnum<const Values extends [string, ...string[]]>(
  values: Values,
  aliases: Record<string, Values[number]>,
) {
  const base = z.enum(values);
  const schema = z.preprocess((value) => {
    if (typeof value !== "string") return value;
    const key = value
      .trim()
      .toLowerCase()
      .replace(/[\s-]+/g, "_");
    return aliases[key] ?? key;
  }, base);
  return Object.assign(schema, { options: base.options, enum: base.enum });
}

const VIDEO_CATEGORY_ALIASES = {
  narrative_storytelling: "narrative_story",
  storytelling: "narrative_story",
  narrative: "narrative_story",
  short_film: "cinematic_short",
  film: "cinematic_short",
  documentary: "cultural_explainer",
  cultural: "cultural_explainer",
  explainer: "tech_explainer",
  mv: "music_video",
  beat_sync_mv: "music_video",
  audio_mv: "music_video",
  music_mv: "music_video",
} as const;

export const VideoCategorySchema = normalizedEnum(
  [
    "product_promo",
    "ui_demo",
    "tech_explainer",
    "data_viz",
    "motion_poster",
    "marketing_batch",
    "narrative_story",
    "cultural_explainer",
    "cinematic_short",
    "music_video",
  ],
  VIDEO_CATEGORY_ALIASES,
);
export type VideoCategory = z.infer<typeof VideoCategorySchema>;
export type VideoCategoryInput = VideoCategory | keyof typeof VIDEO_CATEGORY_ALIASES;

export const ThemeIdSchema = z.enum([
  "obsidian-editorial",
  "ivory-press",
  "cobalt-tech",
  "emerald-pulse",
  "amber-studio",
]);
export type ThemeId = z.infer<typeof ThemeIdSchema>;

export const ComponentIdSchema = z.enum([
  "title_card",
  "ui_demo",
  "tech_explainer",
  "data_viz",
  "motion_poster",
  "marketing_card",
  "model_3d_showcase",
  "video_clip",
]);
export type ComponentId = z.infer<typeof ComponentIdSchema>;

export const TitleCardPropsSchema = z.object({
  kicker: z.string().min(1).max(60).default("VIDEOCREATOR"),
  headline: z.string().min(1).max(120),
  subtitle: z.string().max(240).default(""),
  highlights: z.array(z.string().min(1).max(60)).max(4).default([]),
  badge: z.string().max(40).optional(),
  alignment: z.enum(["left", "center"]).default("left"),
  accentColor: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .optional(),
  backdropAssetId: z.string().min(1).optional(),
  backdropOpacity: z.number().min(0).max(0.85).default(0.32),
});
export type TitleCardProps = z.infer<typeof TitleCardPropsSchema>;

export const UiDemoCalloutSchema = z.object({
  label: z.string().min(1).max(60),
  x: z.number().min(0).max(1),
  y: z.number().min(0).max(1),
  width: z.number().min(0.05).max(1).default(0.28),
  height: z.number().min(0.05).max(1).default(0.14),
});

export const UiDemoPropsSchema = z.object({
  title: z.string().min(1).max(100),
  caption: z.string().max(220).default(""),
  device: z.enum(["browser", "desktop", "mobile"]).default("browser"),
  urlBar: z.string().max(120).default("https://app.videocreator.local"),
  assetId: z.string().min(1).optional(),
  imageSrc: z.string().min(1).optional(),
  callout: UiDemoCalloutSchema.optional(),
  highlights: z.array(z.string().min(1).max(80)).max(4).default([]),
});
export type UiDemoProps = z.infer<typeof UiDemoPropsSchema>;

export const DiagramNodeSchema = z.object({
  id: z.string().min(1).max(32),
  label: z.string().min(1).max(60),
  detail: z.string().max(90).optional(),
  tone: z.enum(["default", "accent", "success", "warning"]).default("default"),
});

export const CodeSnippetSchema = z.object({
  filename: z.string().min(1).max(80),
  language: z.string().min(1).max(24).default("ts"),
  lines: z.array(z.string().max(120)).min(1).max(16),
  highlightLines: z.array(z.number().int().min(1)).default([]),
});

export const TechExplainerPropsSchema = z.object({
  chapter: z.string().min(1).max(40).default("01 / ARCHITECTURE"),
  title: z.string().min(1).max(100),
  summary: z.string().max(240).default(""),
  diagramNodes: z.array(DiagramNodeSchema).max(6).default([]),
  codeSnippet: CodeSnippetSchema.optional(),
  bullets: z.array(z.string().min(1).max(100)).max(5).default([]),
});
export type TechExplainerProps = z.infer<typeof TechExplainerPropsSchema>;

export const DataPointSchema = z.object({
  label: z.string().min(1).max(40),
  value: z.number().finite(),
  highlight: z.boolean().default(false),
  note: z.string().max(48).optional(),
});

export const DataVizPropsSchema = z.object({
  title: z.string().min(1).max(100),
  subtitle: z.string().max(180).default(""),
  chartType: z.enum(["bar", "line", "leaderboard"]).default("bar"),
  unit: z.string().max(24).default(""),
  series: z.array(DataPointSchema).min(2).max(8),
  footerNote: z.string().max(120).optional(),
});
export type DataVizProps = z.infer<typeof DataVizPropsSchema>;

export const MotionPosterPropsSchema = z.object({
  eyebrow: z.string().min(1).max(60).default("RELEASE 2026"),
  bigLines: z.array(z.string().min(1).max(32)).min(1).max(4),
  subline: z.string().max(180).default(""),
  metaTags: z.array(z.string().min(1).max(36)).max(5).default([]),
  ctaText: z.string().max(60).optional(),
  layout: z.enum(["editorial", "split", "grid"]).default("editorial"),
  backdropAssetId: z.string().min(1).optional(),
  backdropOpacity: z.number().min(0).max(0.85).default(0.32),
});
export type MotionPosterProps = z.infer<typeof MotionPosterPropsSchema>;

export const MarketingCardPropsSchema = z.object({
  brandName: z.string().min(1).max(48).default("VideoCreator"),
  badge: z.string().min(1).max(40).default("FEATURED"),
  headline: z.string().min(1).max(100),
  metricValue: z.string().min(1).max(32),
  metricLabel: z.string().min(1).max(60),
  sellingPoints: z.array(z.string().min(1).max(80)).min(1).max(4),
  ctaText: z.string().min(1).max(48).default("立即体验"),
  productAssetId: z.string().min(1).optional(),
  imageSrc: z.string().min(1).optional(),
});
export type MarketingCardProps = z.infer<typeof MarketingCardPropsSchema>;

export const Model3DShowcasePropsSchema = z.object({
  kicker: z.string().min(1).max(60).default("3D HARDWARE / SCULTA"),
  title: z.string().min(1).max(100),
  subtitle: z.string().max(240).default(""),
  badge: z.string().max(40).optional(),
  modelAssetId: z.string().min(1).optional(),
  blueprintAssetId: z.string().min(1).optional(),
  screenAssetId: z.string().min(1).optional(),
  screenMeshName: z.string().min(1).max(80).optional(),
  hdriAssetId: z.string().min(1).optional(),
  hdriIntensity: z.number().min(0).max(4).default(1),
  lightingPreset: z.enum(["studio", "dramatic", "cyber"]).default("studio"),
  cameraStartDeg: z.number().min(-360).max(360).default(0),
  cameraOrbitDeg: z.number().min(-360).max(360).default(120),
  cameraElevation: z.number().min(0.2).max(5).default(1.35),
  cameraDistance: z.number().min(1.5).max(12).default(4.2),
  animationClip: z.union([z.number().int().min(0), z.string().min(1)]).optional(),
  animationSpeed: z.number().min(0).max(4).default(1),
  enableShadows: z.boolean().default(true),
  showStageGrid: z.boolean().default(false),
  wireframeOverlay: z.boolean().default(false),
  calloutSpecs: z.array(z.string().min(1).max(64)).max(4).default([]),
  accentColor: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .optional(),
});
export type Model3DShowcaseProps = z.infer<typeof Model3DShowcasePropsSchema>;

export const NormalizedCropRectSchema = z
  .object({
    x: z.number().min(0).max(1),
    y: z.number().min(0).max(1),
    width: z.number().gt(0).max(1),
    height: z.number().gt(0).max(1),
  })
  .refine((rect) => rect.x + rect.width <= 1.0001 && rect.y + rect.height <= 1.0001, {
    message: "cropRect x+width and y+height must stay within [0, 1]",
  });
export type NormalizedCropRect = z.infer<typeof NormalizedCropRectSchema>;

export const NormalizedFocalPointSchema = z.object({
  x: z.number().min(0).max(1),
  y: z.number().min(0).max(1),
});
export type NormalizedFocalPoint = z.infer<typeof NormalizedFocalPointSchema>;

export const VideoColorGradeSchema = z.object({
  brightness: z.number().min(0).max(3).optional(),
  contrast: z.number().min(0).max(3).optional(),
  saturate: z.number().min(0).max(3).optional(),
  sepia: z.number().min(0).max(1).optional(),
  hueRotateDeg: z.number().min(-180).max(180).optional(),
});
export type VideoColorGrade = z.infer<typeof VideoColorGradeSchema>;

export const VideoSubclipSchema = z
  .object({
    trimStartSec: z.number().min(0).max(3600),
    trimEndSec: z.number().positive().max(3600).optional(),
    durationInFrames: z.number().int().min(4).max(3600),
    cropRect: NormalizedCropRectSchema.optional(),
    focalPoint: NormalizedFocalPointSchema.optional(),
    playbackRate: z.number().min(0.25).max(4).optional(),
    zoomPunch: z.number().min(0).max(0.3).optional(),
    flashOnCut: z.boolean().optional(),
  })
  .refine(({ trimStartSec, trimEndSec }) => trimEndSec === undefined || trimEndSec > trimStartSec, {
    path: ["trimEndSec"],
    message: "trimEndSec must be greater than trimStartSec",
  });
export type VideoSubclip = z.infer<typeof VideoSubclipSchema>;

export const VideoBeatImpactSchema = z.object({
  enabled: z.boolean().default(true),
  zoomPunch: z.number().min(0).max(0.25).optional(),
  flashOpacity: z.number().min(0).max(0.6).optional(),
  rgbSplitPx: z.number().min(0).max(24).optional(),
  shakePx: z.number().min(0).max(32).optional(),
  useAudioEnergy: z.boolean().optional(),
});
export type VideoBeatImpact = z.infer<typeof VideoBeatImpactSchema>;

export const VideoClipLetterboxAspectSchema = z.enum(["2.39:1", "2.35:1", "2.00:1"]);
export type VideoClipLetterboxAspect = z.infer<typeof VideoClipLetterboxAspectSchema>;

export const VideoClipTimecodeStampSchema = z.object({
  text: z.string().min(1).max(120),
  fadeInStartFrame: z.number().int().nonnegative().optional(),
  fadeInEndFrame: z.number().int().nonnegative().optional(),
  fadeOutStartFrame: z.number().int().nonnegative().optional(),
  fadeOutEndFrame: z.number().int().nonnegative().optional(),
  color: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .optional(),
  fontSizePx: z.number().min(10).max(64).optional(),
});

export const VideoClipEndTitleCardSchema = z.object({
  title: z.string().min(1).max(100),
  subtitle: z.string().max(120).optional(),
  fadeInStartFrame: z.number().int().nonnegative().optional(),
  fadeInEndFrame: z.number().int().nonnegative().optional(),
  fadeOutStartFrame: z.number().int().nonnegative().optional(),
  fadeOutEndFrame: z.number().int().nonnegative().optional(),
  holdToEnd: z.boolean().optional(),
});

export const VideoClipPanCropSchema = z.object({
  scale: z.number().min(1).max(4),
  startXY: z.tuple([z.number().finite(), z.number().finite()]),
  endXY: z.tuple([z.number().finite(), z.number().finite()]).optional(),
});

export const VideoClipPropsSchema = z.object({
  kicker: z.string().max(60).optional(),
  title: z.string().max(100).optional(),
  subtitle: z.string().max(220).optional(),
  badge: z.string().max(40).optional(),
  videoAssetId: z.string().min(1).optional(),
  videoSrc: z.string().min(1).optional(),
  trimStartSec: z.number().min(0).max(3600).default(0),
  trimEndSec: z.number().positive().max(3600).optional(),
  sourceDurationSec: z.number().positive().max(3600).optional(),
  endBehavior: z.enum(["trim", "freeze_last", "loop"]).default("trim"),
  colorGrade: VideoColorGradeSchema.optional(),
  cropRect: NormalizedCropRectSchema.optional(),
  focalPoint: NormalizedFocalPointSchema.optional(),
  flipX: z.boolean().optional(),
  flipY: z.boolean().optional(),
  zoom: z.number().min(0.5).max(4).optional(),
  panX: z.number().min(-1).max(1).optional(),
  panY: z.number().min(-1).max(1).optional(),
  letterboxAspect: VideoClipLetterboxAspectSchema.optional(),
  timecodeStamp: VideoClipTimecodeStampSchema.optional(),
  endTitleCard: VideoClipEndTitleCardSchema.optional(),
  filmGrainOpacity: z.number().min(0).max(0.3).optional(),
  panCrop: VideoClipPanCropSchema.optional(),
  audioSilenceWindow: z
    .tuple([z.number().min(0).max(3600), z.number().positive().max(3600)])
    .refine(([s0, s1]) => s1 > s0, { message: "audioSilenceWindow end must exceed start" })
    .optional(),
  silenceFadeSec: z.number().min(0.01).max(5).optional(),
  playbackRate: z.number().min(0.25).max(4).default(1),
  subclips: z.array(VideoSubclipSchema).max(32).optional(),
  beatImpact: VideoBeatImpactSchema.optional(),
  muted: z.boolean().default(true),
  volume: z.number().min(0).max(2).default(1),
  fit: z.enum(["cover", "contain"]).default("cover"),
  frameStyle: z.enum(["fullbleed", "cinema", "device"]).default("fullbleed"),
  overlayPosition: z.enum(["bottom_left", "top_left", "center", "none"]).default("bottom_left"),
  dimOpacity: z.number().min(0).max(0.8).default(0.22),
  accentColor: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .optional(),
});
export type VideoClipProps = z.infer<typeof VideoClipPropsSchema>;

export const COMPONENT_PROP_SCHEMAS = {
  title_card: TitleCardPropsSchema,
  ui_demo: UiDemoPropsSchema,
  tech_explainer: TechExplainerPropsSchema,
  data_viz: DataVizPropsSchema,
  motion_poster: MotionPosterPropsSchema,
  marketing_card: MarketingCardPropsSchema,
  model_3d_showcase: Model3DShowcasePropsSchema,
  video_clip: VideoClipPropsSchema,
} as const;

export interface ComponentCatalogItem {
  id: ComponentId;
  name: string;
  categories: VideoCategory[];
  description: string;
  requiredProps: string[];
  optionalProps: string[];
  defaultProps: Record<string, unknown>;
}

export const COMPONENT_CATALOG: ComponentCatalogItem[] = [
  {
    id: "title_card",
    name: "Kinetic Title Card",
    categories: [
      "product_promo",
      "tech_explainer",
      "motion_poster",
      "narrative_story",
      "cinematic_short",
      "cultural_explainer",
      "music_video",
    ],
    description:
      "Bold opening or section title card with kicker, animated headline, subtitle, and highlight pills.",
    requiredProps: ["headline"],
    optionalProps: [
      "kicker",
      "subtitle",
      "highlights",
      "badge",
      "alignment",
      "accentColor",
      "backdropAssetId",
      "backdropOpacity",
    ],
    defaultProps: {
      kicker: "VIDEOCREATOR",
      headline: "Deterministic Code Video Pipeline",
      subtitle: "Frame-accurate scenes built with reusable React components and automated QC.",
      highlights: ["Frame-Accurate", "Reusable Templates", "Automated QC"],
      alignment: "left",
    },
  },
  {
    id: "ui_demo",
    name: "UI Device & Capture Showcase",
    categories: ["ui_demo", "product_promo"],
    description:
      "Browser/desktop/mobile device frame displaying a real Playwright capture or static mockup with focus callout.",
    requiredProps: ["title"],
    optionalProps: ["caption", "device", "urlBar", "assetId", "imageSrc", "callout", "highlights"],
    defaultProps: {
      title: "Live Product Walkthrough",
      caption: "Real interface captured directly from your running application.",
      device: "browser",
      urlBar: "https://studio.videocreator.local",
      highlights: ["Zero Fake Mockups", "Crisp 1080p Capture"],
    },
  },
  {
    id: "tech_explainer",
    name: "Technical Architecture & Code Explainer",
    categories: ["tech_explainer", "product_promo"],
    description:
      "Split layout combining chapter header, animated flow diagram nodes, and syntax-highlighted code reveal.",
    requiredProps: ["title"],
    optionalProps: ["chapter", "summary", "diagramNodes", "codeSnippet", "bullets"],
    defaultProps: {
      chapter: "01 / PIPELINE",
      title: "Role-Scoped Multi-Agent Execution",
      summary: "Deterministic core engine separated from stateless role workers.",
      diagramNodes: [
        { id: "brain", label: "External Brain", detail: "MCP Creative Control", tone: "accent" },
        { id: "workers", label: "Stateless Workers", detail: "Shot Isolation", tone: "default" },
        { id: "qc", label: "Machine QC", detail: "ffprobe + Keyframes", tone: "success" },
      ],
      bullets: ["Strict write boundaries", "Zero global config pollution"],
    },
  },
  {
    id: "data_viz",
    name: "Animated Data Visualization",
    categories: ["data_viz", "tech_explainer", "product_promo"],
    description:
      "Bar, line, or leaderboard chart with exact animated numerical counters and clean grid axes.",
    requiredProps: ["title", "series"],
    optionalProps: ["subtitle", "chartType", "unit", "footerNote"],
    defaultProps: {
      title: "Pipeline Render Throughput",
      subtitle: "Batch marketing renders per minute across incremental cache hits",
      chartType: "bar",
      unit: "videos/min",
      series: [
        { label: "Cold Render", value: 12, highlight: false },
        { label: "Shot Cache", value: 38, highlight: false },
        { label: "Batch Template", value: 64, highlight: true, note: "5.3x faster" },
      ],
    },
  },
  {
    id: "motion_poster",
    name: "Editorial Motion Poster",
    categories: ["motion_poster", "product_promo", "marketing_batch"],
    description:
      "High-impact typographic poster with kinetic multi-line display typography, tags, and CTA.",
    requiredProps: ["bigLines"],
    optionalProps: [
      "eyebrow",
      "subline",
      "metaTags",
      "ctaText",
      "layout",
      "backdropAssetId",
      "backdropOpacity",
    ],
    defaultProps: {
      eyebrow: "VIDEOCREATOR STUDIO",
      bigLines: ["BUILD", "CODE", "VIDEO"],
      subline: "Deterministic pipelines orchestrated by your favorite AI agent.",
      metaTags: ["60 FPS", "REMOTION", "MCP"],
      ctaText: "Start Building",
      layout: "editorial",
    },
  },
  {
    id: "marketing_card",
    name: "Batch Marketing & Info-Feed Card",
    categories: ["marketing_batch", "product_promo"],
    description:
      "Structured high-conversion card built for CSV/JSON batch rendering with metric hero, bullets, and CTA.",
    requiredProps: ["headline", "metricValue", "metricLabel", "sellingPoints"],
    optionalProps: ["brandName", "badge", "ctaText", "productAssetId", "imageSrc"],
    defaultProps: {
      brandName: "VideoCreator",
      badge: "LIMITED OFFER",
      headline: "Automate 100 Promo Variants in Minutes",
      metricValue: "10x",
      metricLabel: "Faster Campaign Turnaround",
      sellingPoints: ["Strict brand typography", "Zero text glitches", "Batch CSV ready"],
      ctaText: "Launch Campaign",
    },
  },
  {
    id: "model_3d_showcase",
    name: "3D Model & Blueprint Showcase (Three.js / Sculta)",
    categories: ["product_promo", "tech_explainer", "motion_poster"],
    description:
      "Interactive Three.js WebGL stage displaying a pluggable .glb model (e.g. from Sculta) with orbital camera animation, studio lighting, and optional SVG engineering blueprint HUD.",
    requiredProps: ["title"],
    optionalProps: [
      "kicker",
      "subtitle",
      "badge",
      "modelAssetId",
      "blueprintAssetId",
      "screenAssetId",
      "screenMeshName",
      "hdriAssetId",
      "hdriIntensity",
      "lightingPreset",
      "cameraStartDeg",
      "cameraOrbitDeg",
      "cameraElevation",
      "cameraDistance",
      "animationClip",
      "animationSpeed",
      "enableShadows",
      "showStageGrid",
      "wireframeOverlay",
      "calloutSpecs",
      "accentColor",
    ],
    defaultProps: {
      kicker: "3D MODEL · SCULTA & BLENDER READY",
      title: "Precision Hard-Surface Showcase",
      subtitle:
        "Load any .glb asset (incl. Draco/Meshopt & embedded animations), .hdr HDRI lighting, and .svg blueprint into a deterministic Remotion 3D camera rig.",
      badge: "WEBGL 3D",
      lightingPreset: "studio",
      cameraOrbitDeg: 110,
      calloutSpecs: ["GLB Manifold Ready", "HDRI & Shadows", "Animation Mixer"],
    },
  },
  {
    id: "video_clip",
    name: "Video Clip & Recorded WebGL Scene Compositor",
    categories: ["product_promo", "ui_demo", "tech_explainer", "motion_poster"],
    description:
      "Composite imported .mp4/.webm/.mov clips (recorded WebGL scenes, Blender renders, or B-roll) with fullbleed, cinema, or device framing and optional kinetic title overlays.",
    requiredProps: [],
    optionalProps: [
      "kicker",
      "title",
      "subtitle",
      "badge",
      "videoAssetId",
      "videoSrc",
      "trimStartSec",
      "trimEndSec",
      "cropRect",
      "focalPoint",
      "flipX",
      "flipY",
      "zoom",
      "panX",
      "panY",
      "playbackRate",
      "muted",
      "volume",
      "fit",
      "frameStyle",
      "overlayPosition",
      "dimOpacity",
      "accentColor",
    ],
    defaultProps: {
      kicker: "LIVE CAPTURE",
      title: "Dynamic Scene Showcase",
      subtitle: "Recorded WebGL, Blender, or footage clip composited with frame-accurate timing.",
      frameStyle: "fullbleed",
      fit: "cover",
      overlayPosition: "bottom_left",
      muted: true,
    },
  },
];

export interface TemplatePreset {
  id: string;
  name: string;
  category: VideoCategory;
  track: "template_param" | "component_hybrid";
  theme: ThemeId;
  aspect: "16:9" | "9:16" | "1:1";
  fps: number;
  description: string;
  primaryComponent: ComponentId;
  sampleShots: Array<{
    id: string;
    title: string;
    componentId: ComponentId;
    durationInFrames: number;
    beatIntent?: BeatIntent;
    props: Record<string, unknown>;
    subtitle?: string;
  }>;
}

export const TEMPLATE_PRESETS: TemplatePreset[] = [
  {
    id: "tpl-product-promo",
    name: "Product Launch Promo (16:9)",
    category: "product_promo",
    track: "component_hybrid",
    theme: "obsidian-editorial",
    aspect: "16:9",
    fps: 30,
    description:
      "3-shot product promo combining kinetic hero intro, live UI showcase, and metric proof.",
    primaryComponent: "title_card",
    sampleShots: [
      {
        id: "intro",
        title: "Hero Intro",
        componentId: "title_card",
        durationInFrames: 60,
        props: {
          kicker: "LAUNCH 2026",
          headline: "Ship Video Like Software",
          subtitle: "Versioned storyboards, deterministic renders, and instant QC.",
          highlights: ["Remotion", "MCP Ready", "Multi-Agent"],
          badge: "NEW",
          alignment: "left",
        },
        subtitle: "Ship product videos with the same rigor as production software.",
      },
      {
        id: "ui-showcase",
        title: "Product Interface",
        componentId: "ui_demo",
        durationInFrames: 60,
        props: {
          title: "Real-Time Visual Review",
          caption: "Preview every frame in Studio and patch individual shots cleanly.",
          device: "browser",
          urlBar: "https://studio.videocreator.dev",
          callout: { label: "Single-Shot Cache", x: 0.56, y: 0.28, width: 0.3, height: 0.16 },
          highlights: ["Live Remotion Player", "Contact Sheet QC"],
        },
        subtitle: "Inspect live captures and patch only the shots that need edits.",
      },
      {
        id: "impact-metrics",
        title: "Measured Speedup",
        componentId: "data_viz",
        durationInFrames: 60,
        props: {
          title: "Iteration Speed Comparison",
          subtitle: "Average turnaround from brief to QC-approved MP4",
          chartType: "bar",
          unit: "x faster",
          series: [
            { label: "Manual NLE", value: 1, highlight: false },
            { label: "Prompt-Only AI", value: 2.4, highlight: false },
            { label: "VideoCreator", value: 8.5, highlight: true, note: "Verified QC" },
          ],
        },
        subtitle: "Cut turnaround time while keeping every frame deterministic.",
      },
    ],
  },
  {
    id: "tpl-ui-demo",
    name: "Product UI Walkthrough (16:9)",
    category: "ui_demo",
    track: "component_hybrid",
    theme: "cobalt-tech",
    aspect: "16:9",
    fps: 30,
    description: "Real webpage capture showcase with device framing and focus callout.",
    primaryComponent: "ui_demo",
    sampleShots: [
      {
        id: "ui-hero",
        title: "Feature Overview",
        componentId: "ui_demo",
        durationInFrames: 75,
        props: {
          title: "One-Click Workflow Orchestration",
          caption: "Captured directly via Playwright with zero manual screen recording.",
          device: "browser",
          urlBar: "https://app.example.local/dashboard",
          callout: { label: "Live Pipeline Status", x: 0.14, y: 0.24, width: 0.36, height: 0.18 },
          highlights: ["Playwright Capture", "Exact Callouts"],
        },
      },
    ],
  },
  {
    id: "tpl-tech-explainer",
    name: "Technical Architecture Explainer (16:9)",
    category: "tech_explainer",
    track: "component_hybrid",
    theme: "ivory-press",
    aspect: "16:9",
    fps: 30,
    description: "Structured technical chapter with flow diagram nodes and highlighted code.",
    primaryComponent: "tech_explainer",
    sampleShots: [
      {
        id: "arch-overview",
        title: "Architecture Flow",
        componentId: "tech_explainer",
        durationInFrames: 90,
        props: {
          chapter: "01 / CORE ENGINE",
          title: "How Role-Scoped MCP Protects Renders",
          summary: "Each worker receives only its allowed tools and target shot path.",
          diagramNodes: [
            { id: "n1", label: "Storyboard Zod", detail: "Strict Contract", tone: "accent" },
            { id: "n2", label: "Shot Sandbox", detail: "Single File Write", tone: "default" },
            { id: "n3", label: "ffprobe QC", detail: "Hash + Stale Gate", tone: "success" },
          ],
          codeSnippet: {
            filename: "policy.ts",
            language: "ts",
            lines: [
              "export const ROLE_TOOLS = {",
              '  shot_coder: ["write_custom_shot", "render_shot_preview"],',
              '  visual_reviewer: ["get_keyframes", "submit_review"],',
              "};",
            ],
            highlightLines: [2, 3],
          },
          bullets: ["Zero global config mutation", "Independent machine acceptance"],
        },
      },
    ],
  },
  {
    id: "tpl-data-viz",
    name: "Animated Data Story (16:9)",
    category: "data_viz",
    track: "component_hybrid",
    theme: "emerald-pulse",
    aspect: "16:9",
    fps: 30,
    description: "Data visualization clip supporting bar, line, and leaderboard modes.",
    primaryComponent: "data_viz",
    sampleShots: [
      {
        id: "chart-main",
        title: "Quarterly Adoption",
        componentId: "data_viz",
        durationInFrames: 75,
        props: {
          title: "Automated Video Pipeline Output",
          subtitle: "Monthly QC-verified assets produced by team size",
          chartType: "leaderboard",
          unit: "clips",
          series: [
            { label: "Q1 Pilot", value: 42, highlight: false },
            { label: "Q2 Templates", value: 128, highlight: false },
            { label: "Q3 Multi-Agent", value: 310, highlight: false },
            { label: "Q4 Batch Mode", value: 580, highlight: true, note: "99.4% QC pass" },
          ],
          footerNote: "Measured across deterministic Remotion + ffprobe verification.",
        },
      },
    ],
  },
  {
    id: "tpl-motion-poster",
    name: "Kinetic Motion Poster (9:16)",
    category: "motion_poster",
    track: "template_param",
    theme: "amber-studio",
    aspect: "9:16",
    fps: 30,
    description: "Vertical editorial motion poster for launches, events, and social covers.",
    primaryComponent: "motion_poster",
    sampleShots: [
      {
        id: "poster-main",
        title: "Launch Poster",
        componentId: "motion_poster",
        durationInFrames: 75,
        props: {
          eyebrow: "SPRING EDITION · 2026",
          bigLines: ["CODE", "DRIVEN", "MOTION"],
          subline: "Precision typography and reproducible templates at 30 FPS.",
          metaTags: ["9:16 VERTICAL", "ZERO DRIFT", "BATCH READY"],
          ctaText: "Explore Templates",
          layout: "editorial",
        },
      },
    ],
  },
  {
    id: "tpl-marketing-batch",
    name: "Batch Marketing Info-Feed (9:16)",
    category: "marketing_batch",
    track: "template_param",
    theme: "obsidian-editorial",
    aspect: "9:16",
    fps: 30,
    description:
      "Parameterized vertical marketing template built for CSV/JSON batch_render campaigns.",
    primaryComponent: "marketing_card",
    sampleShots: [
      {
        id: "promo-card",
        title: "Campaign Offer",
        componentId: "marketing_card",
        durationInFrames: 60,
        props: {
          brandName: "VideoCreator",
          badge: "CAMPAIGN TEMPLATE",
          headline: "Scale Product Creatives Without Re-Editing",
          metricValue: "50+",
          metricLabel: "Variants Rendered Per Batch",
          sellingPoints: [
            "Schema-validated copy & pricing",
            "Consistent brand typography",
            "Automatic ffprobe quality check",
          ],
          ctaText: "Start Batch Run",
        },
      },
    ],
  },
  {
    id: "tpl-3d-hardware-showcase",
    name: "3D Hardware & Blueprint Showcase (16:9)",
    category: "product_promo",
    track: "component_hybrid",
    theme: "cobalt-tech",
    aspect: "16:9",
    fps: 30,
    description:
      "3D product showcase built for pluggable .glb models (e.g. Sculta) paired with technical specs and motion typography.",
    primaryComponent: "model_3d_showcase",
    sampleShots: [
      {
        id: "hero-3d",
        title: "3D Hardware Orbit",
        componentId: "model_3d_showcase",
        durationInFrames: 90,
        props: {
          kicker: "3D ENGINEERING · GLB",
          title: "CNC Machined Core Module",
          subtitle:
            "Parametric geometry paired with deterministic Remotion lighting and camera motion.",
          badge: "3D STAGE",
          lightingPreset: "studio",
          cameraOrbitDeg: 135,
          calloutSpecs: ["Watertight GLB", "SVG Blueprint Layer", "30 FPS Orbit"],
        },
      },
    ],
  },
  {
    id: "tpl-narrative-story",
    name: "Narrative Story (16:9)",
    category: "narrative_story",
    track: "component_hybrid",
    theme: "obsidian-editorial",
    aspect: "16:9",
    fps: 30,
    description: "Two centered title cards tell a short story in the first person.",
    primaryComponent: "title_card",
    sampleShots: [
      {
        id: "letter",
        title: "The Letter",
        componentId: "title_card",
        durationInFrames: 90,
        beatIntent: "hook",
        props: {
          kicker: "YESTERDAY",
          headline: "I mailed a letter to my future self.",
          alignment: "center",
        },
      },
      {
        id: "reply",
        title: "The Reply",
        componentId: "title_card",
        durationInFrames: 90,
        beatIntent: "payoff",
        props: { kicker: "THIS MORNING", headline: "I got a reply.", alignment: "center" },
      },
    ],
  },
  {
    id: "tpl-cinematic-short",
    name: "Cinematic Short (16:9)",
    category: "cinematic_short",
    track: "component_hybrid",
    theme: "obsidian-editorial",
    aspect: "16:9",
    fps: 30,
    description: "Two cinematic title cards set the scene and reveal a signal in the dark.",
    primaryComponent: "title_card",
    sampleShots: [
      {
        id: "blackout",
        title: "Blackout",
        componentId: "title_card",
        durationInFrames: 90,
        beatIntent: "hook",
        props: {
          kicker: "MIDNIGHT",
          headline: "Every light in the city went out.",
          alignment: "center",
        },
      },
      {
        id: "signal",
        title: "The Signal",
        componentId: "title_card",
        durationInFrames: 90,
        beatIntent: "payoff",
        props: {
          kicker: "ACROSS THE BAY",
          headline: "One window blinked in Morse code.",
          alignment: "center",
        },
      },
    ],
  },
  {
    id: "tpl-cultural-explainer",
    name: "Cultural Explainer (16:9)",
    category: "cultural_explainer",
    track: "component_hybrid",
    theme: "ivory-press",
    aspect: "16:9",
    fps: 30,
    description: "Two editorial title cards introduce a craft through a question and answer.",
    primaryComponent: "title_card",
    sampleShots: [
      {
        id: "bowl",
        title: "The Broken Bowl",
        componentId: "title_card",
        durationInFrames: 90,
        beatIntent: "hook",
        props: { kicker: "KINTSUGI", headline: "Why do these cracks shine?" },
      },
      {
        id: "repair",
        title: "The Repair",
        componentId: "title_card",
        durationInFrames: 90,
        beatIntent: "payoff",
        props: { kicker: "THE REPAIR", headline: "Gold powder coats the lacquer seams." },
      },
    ],
  },
  {
    id: "tpl-music-video",
    name: "Beat-Sync Music Video (16:9)",
    category: "music_video",
    track: "component_hybrid",
    theme: "obsidian-editorial",
    aspect: "16:9",
    fps: 24,
    description:
      "Audio-first beat-sync MV starter with 0–3s cold-open hook, drop escalation, and payoff beat slots.",
    primaryComponent: "video_clip",
    sampleShots: [
      {
        id: "cold-open",
        title: "Cold Open",
        componentId: "title_card",
        durationInFrames: 64,
        beatIntent: "hook",
        props: {
          kicker: "COLD OPEN",
          headline: "Hit the focal image on frame one.",
          alignment: "center",
        },
      },
      {
        id: "drop-hit",
        title: "Chorus Drop",
        componentId: "title_card",
        durationInFrames: 48,
        beatIntent: "drop",
        props: {
          kicker: "DROP",
          headline: "Escalate pace and visual energy on the drop.",
          alignment: "center",
        },
      },
    ],
  },
];

export function validateComponentProps(
  componentId: ComponentId,
  rawProps: unknown,
): { ok: true; data: Record<string, unknown> } | { ok: false; issues: string[] } {
  const schema = COMPONENT_PROP_SCHEMAS[componentId];
  const parsed = schema.safeParse(rawProps);
  if (parsed.success) {
    const data = parsed.data as Record<string, unknown>;
    if (
      componentId === "video_clip" &&
      typeof data.trimEndSec === "number" &&
      typeof data.trimStartSec === "number" &&
      data.trimEndSec <= data.trimStartSec
    ) {
      return {
        ok: false,
        issues: ["trimEndSec: trimEndSec must be greater than trimStartSec"],
      };
    }
    return { ok: true, data };
  }
  return {
    ok: false,
    issues: parsed.error.issues.map((i) => `${i.path.join(".") || "props"}: ${i.message}`),
  };
}
