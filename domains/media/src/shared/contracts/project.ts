import { z } from "zod";
import {
  CameraDirectionSchema,
  ColorDirectionSchema,
  SceneDetailEnrichmentSchema,
  VideoCameraMoveSchema,
} from "../../../../../platform/contracts/prompt.js";
import { ProjectIdSchema, ShotIdSchema } from "./ids.js";
import { StyleBibleSchema } from "./promptBlueprint.js";
import { ReferenceArtifactSchema, VisualComparisonReportSchema } from "./reference.js";
import {
  ComponentIdSchema,
  normalizedEnum,
  ThemeIdSchema,
  VideoCategorySchema,
  validateComponentProps,
} from "./templates.js";

export { ProjectIdSchema, ShotIdSchema };

export const AspectPresetSchema = z.enum(["16:9", "9:16", "1:1"]);
export type AspectPreset = z.infer<typeof AspectPresetSchema>;

export const ASPECT_DIMENSIONS: Record<AspectPreset, { width: number; height: number }> = {
  "16:9": { width: 1920, height: 1080 },
  "9:16": { width: 1080, height: 1920 },
  "1:1": { width: 1080, height: 1080 },
};

export const TransitionTypeSchema = normalizedEnum(
  ["cut", "fade", "slide_left", "zoom", "whip_pan", "flash_cut", "wipe_ink"],
  {
    none: "cut",
    hard_cut: "cut",
    jump_cut: "cut",
    dissolve: "fade",
    crossfade: "fade",
    cross_dissolve: "fade",
    wipe: "wipe_ink",
  },
);
export type TransitionType = z.infer<typeof TransitionTypeSchema>;

export const TimingModeSchema = z.enum(["narration", "music_beats", "manual"]);
export type TimingMode = z.infer<typeof TimingModeSchema>;

export const ShotScaleSchema = normalizedEnum(
  [
    "extreme_wide",
    "wide",
    "medium_wide",
    "medium",
    "medium_close",
    "closeup",
    "extreme_closeup",
    "top_down",
  ],
  {
    close_up: "closeup",
    cu: "closeup",
    extreme_close_up: "extreme_closeup",
    ecu: "extreme_closeup",
    medium_closeup: "medium_close",
    mcu: "medium_close",
    ms: "medium",
    medium_shot: "medium",
    mws: "medium_wide",
    ws: "wide",
    long_shot: "wide",
    full_shot: "wide",
    ls: "wide",
    ews: "extreme_wide",
    establishing: "extreme_wide",
    overhead: "top_down",
    birds_eye: "top_down",
  },
);
export type ShotScale = z.infer<typeof ShotScaleSchema>;

export const BeatIntentSchema = normalizedEnum(
  [
    "hook",
    "setup",
    "establish",
    "escalation",
    "twist",
    "freeze",
    "breathe",
    "silence",
    "montage",
    "drop",
    "payoff",
  ],
  {
    climax: "payoff",
    peak: "payoff",
    resolution: "payoff",
    outro: "payoff",
    intro: "hook",
    opening: "hook",
    build: "escalation",
    rising: "escalation",
    pause: "breathe",
    rest: "breathe",
    turn: "twist",
    reveal: "twist",
  },
);
export type BeatIntent = z.infer<typeof BeatIntentSchema>;

const SfxCueObjectSchema = z.object({
  id: z.string().min(1).max(64).optional(),
  assetId: z.string().min(1),
  frame: z.number().int().nonnegative(),
  volume: z.number().min(0).max(2).optional(),
  durationSec: z.number().positive().max(30).optional(),
});

export const SfxCueSchema = z.preprocess((raw) => {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    if (obj.frame === undefined && obj.startFrame !== undefined) {
      const { startFrame, ...rest } = obj;
      return { ...rest, frame: startFrame };
    }
  }
  return raw;
}, SfxCueObjectSchema);
export type SfxCue = z.infer<typeof SfxCueSchema>;

export const MusicTrackSchema = z
  .object({
    id: z.string().min(1).max(64).optional(),
    assetId: z.string().min(1),
    startFrame: z.number().int().nonnegative().default(0),
    endFrame: z.number().int().positive().optional(),
    sourceTrimStartSec: z.number().min(0).max(7200).optional(),
    sourceTrimEndSec: z.number().positive().max(7200).optional(),
    volume: z.number().min(0).max(2).optional(),
    fadeInFrames: z.number().int().nonnegative().max(600).optional(),
    fadeOutFrames: z.number().int().nonnegative().max(600).optional(),
    fadeInSec: z.number().min(0).max(30).optional(),
    fadeOutSec: z.number().min(0).max(30).optional(),
    loop: z.boolean().optional(),
  })
  .refine((t) => t.endFrame === undefined || t.endFrame > t.startFrame, {
    message: "endFrame must be greater than startFrame",
    path: ["endFrame"],
  })
  .refine(
    (t) => t.sourceTrimEndSec === undefined || t.sourceTrimEndSec > (t.sourceTrimStartSec ?? 0),
    {
      message: "sourceTrimEndSec must be greater than sourceTrimStartSec",
      path: ["sourceTrimEndSec"],
    },
  );
export type MusicTrack = z.infer<typeof MusicTrackSchema>;

export const AudioDuckingCueSchema = z.object({
  startFrame: z.number().int().nonnegative(),
  endFrame: z.number().int().positive(),
  gainDb: z.number().min(-60).max(0),
});
export type AudioDuckingCue = z.infer<typeof AudioDuckingCueSchema>;

export const AudioSilenceRangeSchema = z.object({
  startSec: z.number().nonnegative(),
  endSec: z.number().nonnegative(),
  startFrame: z.number().int().nonnegative(),
  endFrame: z.number().int().nonnegative(),
});
export type AudioSilenceRange = z.infer<typeof AudioSilenceRangeSchema>;

export const AudioAnalysisSchema = z.object({
  assetId: z.string().min(1),
  durationSec: z.number().positive(),
  fps: z.number().int().min(15).max(60),
  estimatedBpm: z.number().nonnegative(),
  beatFrames: z.array(z.number().int().nonnegative()),
  dropFrames: z.array(z.number().int().nonnegative()),
  silenceRanges: z.array(AudioSilenceRangeSchema),
  analysisRelativePath: z.string().min(1),
});
export type AudioAnalysis = z.infer<typeof AudioAnalysisSchema>;

const HexColorSchema = z.string().regex(/^#[0-9a-fA-F]{6}$/);
const ColorGradientPairSchema = z.tuple([HexColorSchema, HexColorSchema]);

export const SubtitleSpanSchema = z.object({
  text: z.string().min(1).max(240),
  tone: z.string().min(1).max(32).optional(),
  color: HexColorSchema.optional(),
  gradient: ColorGradientPairSchema.optional(),
  scale: z.number().min(0.75).max(2.2).optional(),
  bold: z.boolean().optional(),
});
export type SubtitleSpan = z.infer<typeof SubtitleSpanSchema>;

export const SubtitleCueSchema = z.object({
  startFrame: z.number().int().nonnegative(),
  endFrame: z.number().int().positive(),
  text: z.string().max(360).optional(),
  spans: z.array(SubtitleSpanSchema).min(1).max(24).optional(),
  position: z.enum(["bottom", "center", "top"]).optional(),
  scale: z.number().min(0.75).max(2.2).optional(),
  kicker: z.string().max(160).optional(),
});
export type SubtitleCue = z.infer<typeof SubtitleCueSchema>;

export const VoiceConfigSchema = z.object({
  toolId: z.string().min(1).max(64).optional(),
  voice: z.string().min(1).max(120).optional(),
  rate: z.string().max(16).optional(),
  pitch: z.string().max(16).optional(),
  speed: z.number().min(0.25).max(4).optional(),
  instructions: z.string().max(400).optional(),
  style: z.string().max(80).optional(),
  referenceAudioAssetId: z.string().min(1).max(64).optional(),
});
export type VoiceConfig = z.infer<typeof VoiceConfigSchema>;

export const SubtitleStyleSchema = z.object({
  mode: z.enum(["bar", "overlay", "cinema_clean", "hidden"]).optional(),
  fontSize: z.number().min(14).max(108).optional(),
  fontFamily: z.string().min(1).max(160).optional(),
  bottomOffset: z.number().min(0).max(240).optional(),
  highlightColor: HexColorSchema.optional(),
  baseColor: HexColorSchema.optional(),
  emphasisPalette: z.record(z.string().min(1).max(32), HexColorSchema).optional(),
  emphasisGradients: z.record(z.string().min(1).max(32), ColorGradientPairSchema).optional(),
  position: z.enum(["bottom", "center", "top"]).optional(),
  strokeWidth: z.number().min(0).max(8).optional(),
  strokeColor: HexColorSchema.optional(),
  textShadow: z.string().max(200).optional(),
  letterSpacing: z.string().max(24).optional(),
  fontWeight: z.number().int().min(300).max(900).optional(),
});
export type SubtitleStyle = z.infer<typeof SubtitleStyleSchema>;

export const SubtitlePolicySchema = z.enum(["inherit", "hidden", "minimal", "hero_quote"]);
export type SubtitlePolicy = z.infer<typeof SubtitlePolicySchema>;

export const ShotImpactCameraPresetSchema = z.enum([
  "none",
  "still_breathe",
  "slow_push",
  "dramatic_pull",
  "handheld_doc",
  "ken_burns_drift",
  "hit_shake",
]);
export type ShotImpactCameraPreset = z.infer<typeof ShotImpactCameraPresetSchema>;

export const ShotImpactAtmospherePresetSchema = z.enum([
  "none",
  "film_grain",
  "papyrus",
  "rice_paper",
  "dust_motes",
  "embers",
  "snow",
  "volumetric_glow",
  "cinema_letterbox",
  "vignette",
]);
export type ShotImpactAtmospherePreset = z.infer<typeof ShotImpactAtmospherePresetSchema>;

export const ShotImpactProfileSchema = z.object({
  energy: z.number().int().min(1).max(5).optional(),
  cameraPreset: ShotImpactCameraPresetSchema.optional(),
  atmospherePreset: ShotImpactAtmospherePresetSchema.optional(),
  peakFrame: z.number().int().nonnegative().optional(),
  letterbox: z.boolean().optional(),
  vignetteStrength: z.number().min(0).max(0.85).optional(),
});
export type ShotImpactProfile = z.infer<typeof ShotImpactProfileSchema>;

const CssColorValueSchema = z.string().min(3).max(48);

export const ThemeOverridesSchema = z.object({
  bg: CssColorValueSchema.optional(),
  bgAlt: CssColorValueSchema.optional(),
  surface: CssColorValueSchema.optional(),
  surfaceMuted: CssColorValueSchema.optional(),
  border: CssColorValueSchema.optional(),
  text: CssColorValueSchema.optional(),
  textMuted: CssColorValueSchema.optional(),
  accent: CssColorValueSchema.optional(),
  accentSoft: CssColorValueSchema.optional(),
  accentText: CssColorValueSchema.optional(),
  success: CssColorValueSchema.optional(),
  warning: CssColorValueSchema.optional(),
  gridColor: CssColorValueSchema.optional(),
  fontDisplay: z.string().min(1).max(200).optional(),
  fontSans: z.string().min(1).max(200).optional(),
  fontMono: z.string().min(1).max(200).optional(),
});
export type ThemeOverrides = z.infer<typeof ThemeOverridesSchema>;

export const ShotLayerPlanSchema = z.object({
  foreground: z.string().max(180).optional(),
  midground: z.string().max(180).optional(),
  background: z.string().max(180).optional(),
});
export type ShotLayerPlan = z.infer<typeof ShotLayerPlanSchema>;

export const VisualDriverSchema = z.enum([
  "auto",
  "diffusion_t2v",
  "diffusion_i2v",
  "diffusion_first_last",
  "plate_animated",
  "reference_guided_code",
  "code_only",
]);
export type VisualDriver = z.infer<typeof VisualDriverSchema>;

const ShotBaseSchema = z.object({
  id: ShotIdSchema,
  title: z.string().min(1).max(100),
  durationInFrames: z.number().int().min(15).max(3600),
  audioAssetId: z.string().min(1).optional(),
  captionAssetId: z.string().min(1).optional(),
  narrationText: z.string().max(600).optional(),
  subtitle: z.string().max(360).optional(),
  subtitleCues: z.array(SubtitleCueSchema).max(40).optional(),
  subtitlePolicy: SubtitlePolicySchema.optional(),
  subtitleStyleOverride: SubtitleStyleSchema.optional(),
  voiceConfig: VoiceConfigSchema.optional(),
  timingMode: TimingModeSchema.optional(),
  sceneGroup: z.string().min(1).max(64).optional(),
  metaPrompt: z.string().max(2000).optional(),
  place: z.string().min(1).max(160).optional(),
  view: z.string().min(1).max(120).optional(),
  shotScale: ShotScaleSchema.optional(),
  cameraAngle: z
    .enum(["eye_level", "low_angle", "high_angle", "dutch", "over_shoulder", "birds_eye"])
    .optional(),
  cameraMove: VideoCameraMoveSchema.optional(),
  cameraDirection: CameraDirectionSchema.optional(),
  beatIntent: BeatIntentSchema.optional(),
  impactProfile: ShotImpactProfileSchema.optional(),
  visualDriver: VisualDriverSchema.optional(),
  referenceId: z.string().min(1).max(64).optional(),
  endReferenceId: z.string().min(1).max(64).optional(),
  tensionReferenceId: z.string().min(1).max(64).optional(),
  continuityProps: z.array(z.string().min(1).max(120)).max(16).optional(),
  layerPlan: ShotLayerPlanSchema.optional(),
  sceneDetail: SceneDetailEnrichmentSchema.optional(),
  colorDirection: ColorDirectionSchema.optional(),
  lightingMood: z.string().max(160).optional(),
  visualMetaphor: z.string().max(240).optional(),
  transition: TransitionTypeSchema.default("fade"),
  transitionDurationInFrames: z.number().int().min(0).max(60).optional(),
  notes: z.string().max(2000).optional(),
});

export const TemplateShotSchema = ShotBaseSchema.extend({
  kind: z.literal("template"),
  componentId: ComponentIdSchema,
  props: z.record(z.string(), z.unknown()),
});

export const CustomShotSchema = ShotBaseSchema.extend({
  kind: z.literal("custom"),
  customFile: z
    .string()
    .regex(/^shots\/[a-z0-9][a-z0-9_-]{0,47}\.tsx$/, "customFile must match shots/<shot_id>.tsx"),
  props: z.record(z.string(), z.unknown()).default({}),
});

export const ShotSchema = z.discriminatedUnion("kind", [TemplateShotSchema, CustomShotSchema]);
export type Shot = z.infer<typeof ShotSchema>;
export type TemplateShot = z.infer<typeof TemplateShotSchema>;
export type CustomShot = z.infer<typeof CustomShotSchema>;

export const StoryboardSchema = z
  .object({
    schemaVersion: z.literal(1).default(1),
    title: z.string().min(1).max(120),
    category: VideoCategorySchema,
    theme: ThemeIdSchema.default("obsidian-editorial"),
    themeOverrides: ThemeOverridesSchema.optional(),
    stylePackId: z.string().min(1).max(64).optional(),
    fps: z.number().int().min(15).max(60).default(30),
    width: z.number().int().min(320).max(3840).default(1920),
    height: z.number().int().min(320).max(3840).default(1080),
    fontAssetId: z.string().min(1).max(64).optional(),
    sansFontAssetId: z.string().min(1).max(64).optional(),
    monoFontAssetId: z.string().min(1).max(64).optional(),
    backgroundAudioAssetId: z.string().min(1).optional(),
    backgroundAudioLoop: z.boolean().optional(),
    backgroundAudioVolume: z.number().min(0).max(2).optional(),
    backgroundAudioDuckingDb: z.number().min(-40).max(0).optional(),
    timingMode: TimingModeSchema.optional(),
    musicTracks: z.array(MusicTrackSchema).max(16).optional(),
    audioDuckingCues: z.array(AudioDuckingCueSchema).max(64).optional(),
    sfxCues: z.array(SfxCueSchema).max(300).optional(),
    enableCompositionAudio: z.boolean().optional(),
    showProgressBar: z.boolean().optional(),
    subtitleStyle: SubtitleStyleSchema.optional(),
    styleBible: StyleBibleSchema.optional(),
    antiDriftNegatives: z.array(z.string().min(1).max(160)).max(32).optional(),
    shots: z.array(ShotSchema).min(1).max(120),
  })
  .superRefine((sb, ctx) => {
    const seen = new Set<string>();
    for (let idx = 0; idx < sb.shots.length; idx++) {
      const shot = sb.shots[idx]!;
      if (seen.has(shot.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["shots", idx, "id"],
          message: `Duplicate shot id: ${shot.id}`,
        });
      }
      seen.add(shot.id);

      if (shot.kind === "template") {
        const result = validateComponentProps(shot.componentId, shot.props);
        if (!result.ok) {
          for (const issue of result.issues) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["shots", idx, "props"],
              message: `[${shot.componentId}] ${issue}`,
            });
          }
        }
      } else {
        const expectedFile = `shots/${shot.id}.tsx`;
        if (shot.customFile !== expectedFile) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["shots", idx, "customFile"],
            message: `customFile must be ${expectedFile}`,
          });
        }
      }
    }
  });
export type Storyboard = z.infer<typeof StoryboardSchema>;

export const VideoCodecSchema = z.enum(["h264", "vp9", "prores", "gif"]);
export type VideoCodec = z.infer<typeof VideoCodecSchema>;

export const StillImageFormatSchema = z.enum(["png", "jpeg", "webp"]);
export type StillImageFormat = z.infer<typeof StillImageFormatSchema>;

export const AssetRecordSchema = z.object({
  id: z.string().min(1).max(64),
  kind: z.enum([
    "image",
    "audio",
    "video",
    "ui_capture",
    "model_3d",
    "svg_blueprint",
    "captions",
    "env_hdr",
    "font",
  ]),
  relativePath: z.string().min(1),
  sha256: z.string().length(64),
  bytes: z.number().int().nonnegative(),
  durationSec: z.number().nonnegative().optional(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  sourceUrl: z.string().optional(),
  derivedFromAssetId: z.string().min(1).max(64).optional(),
  editOperation: z.string().min(1).max(64).optional(),
  editParams: z.record(z.string(), z.unknown()).optional(),
  createdAt: z.string(),
});
export type AssetRecord = z.infer<typeof AssetRecordSchema>;

export const RenderJobStatusSchema = z.enum([
  "queued",
  "running",
  "completed",
  "failed",
  "cancelled",
]);
export type RenderJobStatus = z.infer<typeof RenderJobStatusSchema>;

export const RenderJobPhaseSchema = z.enum([
  "queued",
  "bundling",
  "rendering",
  "muxing",
  "completed",
  "failed",
  "cancelled",
]);
export type RenderJobPhase = z.infer<typeof RenderJobPhaseSchema>;

export const RenderArtifactRecordSchema = z.object({
  renderId: z.string().min(1),
  kind: z.enum(["shot_preview", "shot_still", "final"]),
  shotId: z.string().optional(),
  frame: z.number().int().nonnegative().optional(),
  relativePath: z.string().min(1),
  sha256: z.string().length(64),
  bytes: z.number().int().nonnegative(),
  durationMs: z.number().nonnegative(),
  cacheHit: z.boolean(),
  inputHash: z.string().length(64),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  fps: z.number().int().positive(),
  segmentStats: z
    .object({
      segmented: z.boolean(),
      cachedSegments: z.number().int().nonnegative(),
      totalSegments: z.number().int().positive(),
    })
    .optional(),
  createdAt: z.string(),
});
export type RenderArtifactRecord = z.infer<typeof RenderArtifactRecordSchema>;

export const RenderJobSchema = z.object({
  jobId: z.string().min(1),
  pid: z.number().int().positive().optional(),
  segmented: z.boolean().optional(),
  cachedSegments: z.number().int().nonnegative().optional(),
  totalSegments: z.number().int().nonnegative().optional(),
  projectId: ProjectIdSchema,
  kind: z.enum(["final", "shot_preview"]),
  shotId: ShotIdSchema.optional(),
  status: RenderJobStatusSchema,
  phase: RenderJobPhaseSchema,
  progress: z.number().min(0).max(1),
  renderedFrames: z.number().int().nonnegative(),
  totalFrames: z.number().int().nonnegative(),
  etaSec: z.number().nonnegative().optional(),
  startedAt: z.string(),
  updatedAt: z.string(),
  completedAt: z.string().optional(),
  artifact: RenderArtifactRecordSchema.optional(),
  absolutePath: z.string().optional(),
  error: z.string().optional(),
});
export type RenderJob = z.infer<typeof RenderJobSchema>;

export const ProjectStatusSchema = z.enum([
  "draft",
  "validated",
  "rendering",
  "qc_passed",
  "qc_failed",
  "stale",
  "approved",
]);
export type ProjectStatus = z.infer<typeof ProjectStatusSchema>;

export const VideoCreationModeSchema = z.enum(["direct_generate", "guided_debug"]);
export type VideoCreationMode = z.infer<typeof VideoCreationModeSchema>;

export const ProjectStateSchema = z.object({
  id: ProjectIdSchema,
  name: z.string().min(1).max(120),
  category: VideoCategorySchema,
  templateId: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  revision: z.number().int().min(1),
  storyboardHash: z.string().length(64),
  contentHash: z.string().length(64),
  status: ProjectStatusSchema,
  creationMode: VideoCreationModeSchema.optional(),
  /** Absolute user project working directory storing build caches and final deliverables. */
  projectDir: z.string().min(1).max(500).optional(),
  storyboard: StoryboardSchema,
  assets: z.array(AssetRecordSchema).default([]),
  customShots: z
    .record(
      z.string(),
      z.object({
        relativePath: z.string(),
        sha256: z.string().length(64),
        updatedAt: z.string(),
      }),
    )
    .default({}),
  shotRenders: z.record(z.string(), RenderArtifactRecordSchema).default({}),
  shotStills: z.record(z.string(), RenderArtifactRecordSchema).default({}),
  latestFinalRender: RenderArtifactRecordSchema.optional(),
  references: z.array(ReferenceArtifactSchema).default([]),
  comparisons: z.array(VisualComparisonReportSchema).default([]),
  latestQcId: z.string().optional(),
  latestReportId: z.string().optional(),
});
export type ProjectState = z.infer<typeof ProjectStateSchema>;

export interface ShotTimelineEntry {
  shot: Shot;
  startFrame: number;
  overlapWithPrev: number;
}

export function effectiveTransitionOverlap(prevShot: Shot, shot: Shot): number {
  const requested = shot.transitionDurationInFrames ?? 0;
  if (requested <= 0 || shot.transition === "cut") return 0;
  const maxOverlap = Math.min(
    Math.floor(prevShot.durationInFrames / 2),
    Math.floor(shot.durationInFrames / 2),
  );
  return Math.max(0, Math.min(requested, maxOverlap));
}

export function computeShotTimeline(storyboard: Storyboard): ShotTimelineEntry[] {
  const entries: ShotTimelineEntry[] = [];
  let cursor = 0;
  for (let idx = 0; idx < storyboard.shots.length; idx++) {
    const shot = storyboard.shots[idx]!;
    const overlapWithPrev =
      idx === 0 ? 0 : effectiveTransitionOverlap(storyboard.shots[idx - 1]!, shot);
    const startFrame = Math.max(0, cursor - overlapWithPrev);
    entries.push({ shot, startFrame, overlapWithPrev });
    cursor = startFrame + shot.durationInFrames;
  }
  return entries;
}

export function totalStoryboardFrames(storyboard: Storyboard): number {
  const timeline = computeShotTimeline(storyboard);
  const last = timeline[timeline.length - 1];
  return last ? last.startFrame + last.shot.durationInFrames : 0;
}
