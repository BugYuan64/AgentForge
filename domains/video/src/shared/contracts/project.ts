import { z } from "zod";
import { DiffusionReusableParamsSchema } from "../../../../../platform/contracts/diffusionDefaults.js";
import {
  type BeatSyncEvent,
  BeatSyncEventSchema,
  CameraDirectionSchema,
  ColorDirectionSchema,
  type DiffusionExecutionMode,
  DiffusionExecutionModeSchema,
  type FramingDevice,
  FramingDeviceSchema,
  type MatchCutAxis,
  MatchCutAxisSchema,
  type MotionDesignBible,
  MotionDesignBibleSchema,
  type MusicSection,
  type MusicSectionRole,
  MusicSectionRoleSchema,
  MusicSectionSchema,
  type OpeningPlan,
  OpeningPlanSchema,
  PromptBeatIntentSchema,
  type PromptCameraAngle,
  PromptCameraAngleSchema,
  PromptShotScaleSchema,
  SceneDetailEnrichmentSchema,
  type ScenePaletteEntry,
  ScenePaletteEntrySchema,
  type SegmentRhythmIntent,
  SegmentRhythmIntentSchema,
  type ShotInternalPhase,
  ShotInternalPhaseSchema,
  type ShotNarrativeSpec,
  ShotNarrativeSpecSchema,
  type ShotRole,
  ShotRoleSchema,
  type StoryBlueprint,
  StoryBlueprintSchema,
  type StoryScriptBeat,
  StoryScriptBeatSchema,
  VideoCameraMoveSchema,
  type VideoProductionTrack,
  VideoProductionTrackSchema,
  VideoVisualDriverSchema,
  type WorldEnginePerspectiveRig,
  WorldEnginePerspectiveRigSchema,
  type WorldEngineSceneModule,
  WorldEngineSceneModuleSchema,
  type WorldEngineSpec,
  WorldEngineSpecSchema,
} from "../../../../../platform/contracts/prompt.js";
import {
  type ProposalPacingBlueprint,
  ProposalPacingBlueprintSchema,
} from "../../../../../platform/contracts/proposals.js";
import { RoleProvenanceEntrySchema } from "../../../../../platform/contracts/roles.js";

export {
  type BeatSyncEvent,
  BeatSyncEventSchema,
  type DiffusionExecutionMode,
  DiffusionExecutionModeSchema,
  type FramingDevice,
  FramingDeviceSchema,
  type MatchCutAxis,
  MatchCutAxisSchema,
  type MotionDesignBible,
  MotionDesignBibleSchema,
  type MusicSection,
  type MusicSectionRole,
  MusicSectionRoleSchema,
  MusicSectionSchema,
  type OpeningPlan,
  OpeningPlanSchema,
  type PromptCameraAngle as CameraAngle,
  PromptCameraAngleSchema as CameraAngleSchema,
  type ProposalPacingBlueprint,
  ProposalPacingBlueprintSchema,
  type ScenePaletteEntry,
  ScenePaletteEntrySchema,
  type SegmentRhythmIntent,
  SegmentRhythmIntentSchema,
  type ShotInternalPhase,
  ShotInternalPhaseSchema,
  type ShotNarrativeSpec,
  ShotNarrativeSpecSchema,
  type ShotRole,
  ShotRoleSchema,
  type StoryBlueprint,
  StoryBlueprintSchema,
  type StoryScriptBeat,
  StoryScriptBeatSchema,
  type VideoProductionTrack,
  VideoProductionTrackSchema,
  type WorldEnginePerspectiveRig,
  WorldEnginePerspectiveRigSchema,
  type WorldEngineSceneModule,
  WorldEngineSceneModuleSchema,
  type WorldEngineSpec,
  WorldEngineSpecSchema,
};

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
  "16:9": { width: 3840, height: 2160 },
  "9:16": { width: 2160, height: 3840 },
  "1:1": { width: 2160, height: 2160 },
};

export const TransitionTypeSchema = normalizedEnum(
  [
    "cut",
    "fade",
    "slide_left",
    "zoom",
    "whip_pan",
    "flash_cut",
    "wipe_ink",
    "occlusion_wipe",
    "scroll_wipe",
    "pixel_blinds",
    "curtain",
    "iris",
    "steam_cloud",
    "portal_push",
    "lens_dive",
    "tiny_planet",
    "radial_rush",
    "reverse_ink_mask",
  ],
  {
    none: "cut",
    hard_cut: "cut",
    jump_cut: "cut",
    dissolve: "fade",
    crossfade: "fade",
    cross_dissolve: "fade",
    wipe: "wipe_ink",
    occlusion: "occlusion_wipe",
    wall_wipe: "occlusion_wipe",
    pass_through: "occlusion_wipe",
    scroll: "scroll_wipe",
    scroll_unroll: "scroll_wipe",
    blinds: "pixel_blinds",
    blinds_wipe: "pixel_blinds",
    pixel_wipe: "pixel_blinds",
    curtain_wipe: "curtain",
    circle_iris: "iris",
    iris_wipe: "iris",
    steam: "steam_cloud",
    cloud_wipe: "steam_cloud",
    portal: "portal_push",
    portal_through: "portal_push",
    archway_push: "portal_push",
    droplet_dive: "lens_dive",
    lens_zoom: "lens_dive",
    tiny_planet_warp: "tiny_planet",
    polar_wrap: "tiny_planet",
    planet_warp: "tiny_planet",
    speed_rush: "radial_rush",
    rush_cut: "radial_rush",
    radial_blur: "radial_rush",
    reverse_ink: "reverse_ink_mask",
    ink_loop: "reverse_ink_mask",
    ink_recede: "reverse_ink_mask",
  },
);
export type TransitionType = z.infer<typeof TransitionTypeSchema>;

export const TimingModeSchema = z.enum(["narration", "music_beats", "manual"]);
export type TimingMode = z.infer<typeof TimingModeSchema>;

export const ShotScaleSchema = PromptShotScaleSchema;
export type ShotScale = z.infer<typeof ShotScaleSchema>;

export const BeatIntentSchema = PromptBeatIntentSchema;
export type BeatIntent = z.infer<typeof BeatIntentSchema>;

const SfxCueObjectSchema = z.object({
  id: z.string().min(1).max(64).optional(),
  assetId: z.string().min(1),
  frame: z.number().int().nonnegative(),
  volume: z.number().min(0).max(2).optional(),
  durationSec: z.number().positive().max(30).optional(),
  peakOffsetMs: z.number().min(0).max(2000).optional(),
  compensateAacPriming: z.boolean().optional(),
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

export const BpmCandidateSchema = z.object({
  bpm: z.number().positive(),
  confidence: z.number().min(0).max(1),
  ratioLabel: z.string().min(1).max(32).optional(),
});
export type BpmCandidate = z.infer<typeof BpmCandidateSchema>;

export const AudioMasteringModeSchema = z.enum(["auto", "broadcast_lufs14", "music_preserve"]);
export type AudioMasteringMode = z.infer<typeof AudioMasteringModeSchema>;

export const UnifiedLookPresetSchema = z.enum([
  "none",
  "film_warm",
  "cinema_noir",
  "dreamy_halation",
  "neon_cyber",
  "papercraft_grain",
]);
export type UnifiedLookPreset = z.infer<typeof UnifiedLookPresetSchema>;

export const AudioFrameEnergyEnvelopeSchema = z.object({
  fps: z.number().int().min(15).max(60),
  kick: z.array(z.number().min(0).max(1)).max(24000),
  vocal: z.array(z.number().min(0).max(1)).max(24000),
  hihat: z.array(z.number().min(0).max(1)).max(24000),
  rms: z.array(z.number().min(0).max(1)).max(24000),
});
export type AudioFrameEnergyEnvelope = z.infer<typeof AudioFrameEnergyEnvelopeSchema>;

export const VisualBibleLockSchema = z.object({
  locked: z.boolean().default(true),
  identityTruthRefId: z.string().min(1).max(64).optional(),
  styleReferenceRefId: z.string().min(1).max(64).optional(),
  entityTruths: z
    .array(
      z.object({
        entityId: z.string().min(1).max(64),
        label: z.string().min(1).max(120).optional(),
        refId: z.string().min(1).max(64),
        appearanceLock: z.string().max(400).optional(),
        negativeDriftBans: z.array(z.string().max(120)).max(16).optional(),
      }),
    )
    .max(16)
    .optional(),
  antiDriftNegatives: z.array(z.string().max(160)).max(32).optional(),
  characterDescription: z.string().max(1600).optional(),
  worldStyleNotes: z.string().max(1600).optional(),
  colorPaletteHex: z
    .array(z.string().regex(/^#[0-9a-fA-F]{6}$/))
    .max(16)
    .optional(),
  allowUnanchoredT2v: z.boolean().default(false),
  lockedAt: z.string().optional(),
});
export type VisualBibleLock = z.infer<typeof VisualBibleLockSchema>;

export const AudioAnalysisSchema = z.object({
  assetId: z.string().min(1),
  durationSec: z.number().positive(),
  fps: z.number().int().min(15).max(60),
  estimatedBpm: z.number().nonnegative(),
  bpmConfidence: z.number().min(0).max(1).optional(),
  bpmCandidates: z.array(BpmCandidateSchema).optional(),
  beatPhaseSec: z.number().nonnegative().optional(),
  beatGridFrames: z.array(z.number().int().nonnegative()).optional(),
  analysisMethod: z.string().min(1).max(64).optional(),
  beatFrames: z.array(z.number().int().nonnegative()),
  dropFrames: z.array(z.number().int().nonnegative()),
  sections: z.array(MusicSectionSchema).max(64).optional(),
  frameEnergyEnvelope: AudioFrameEnergyEnvelopeSchema.optional(),
  integratedLufs: z.number().optional(),
  /** Measured EBU R128 true peak (dBTP) of the source audio asset. */
  truePeakDbtp: z.number().finite().optional(),
  audioMasteringRecommendation: z.enum(["broadcast_lufs14", "music_preserve"]).optional(),
  /** Recommended `backgroundAudioVolume` calibrated from measured `integratedLufs` to hit ~-13.8 LUFS cleanly. */
  recommendedBackgroundVolume: z.number().min(0.1).max(2).optional(),
  silenceRanges: z.array(AudioSilenceRangeSchema),
  analysisRelativePath: z.string().min(1),
});
export type AudioAnalysis = z.infer<typeof AudioAnalysisSchema>;

const HexColorSchema = z.string().regex(/^#[0-9a-fA-F]{6}$/);
const ColorGradientPairSchema = z.tuple([HexColorSchema, HexColorSchema]);

export const SubtitleBackdropPresetSchema = z.enum(["none", "ticket", "ribbon", "glass_pill"]);
export type SubtitleBackdropPreset = z.infer<typeof SubtitleBackdropPresetSchema>;

export const SubtitleEditCorrectionSchema = z.object({
  from: z.string().min(1).max(80),
  to: z.string().min(1).max(80),
  triggerOffsetFrames: z.number().int().nonnegative().default(6),
  badge: z.string().max(40).optional(),
  strikeColor: HexColorSchema.optional(),
  replacementColor: HexColorSchema.optional(),
});
export type SubtitleEditCorrection = z.infer<typeof SubtitleEditCorrectionSchema>;

export const SubtitleSpanSchema = z.object({
  text: z.string().min(1).max(240),
  tone: z.string().min(1).max(32).optional(),
  color: HexColorSchema.optional(),
  gradient: ColorGradientPairSchema.optional(),
  scale: z.number().min(0.75).max(2.2).optional(),
  bold: z.boolean().optional(),
  strike: z.boolean().optional(),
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
  backdropPreset: SubtitleBackdropPresetSchema.optional(),
  karaokeSweep: z.boolean().optional(),
  editCorrection: SubtitleEditCorrectionSchema.optional(),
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
  backdropPreset: SubtitleBackdropPresetSchema.optional(),
  karaokeSweep: z.boolean().optional(),
  karaokeHighlightColor: HexColorSchema.optional(),
  karaokeBaseColor: HexColorSchema.optional(),
  accentStripeColor: HexColorSchema.optional(),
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
  /** Intentional local flash / freeze-accent frames (e.g. SpotlightFreeze trigger) excluded from temporal_jitter warnings. */
  flashFrames: z.array(z.number().int().nonnegative()).max(32).optional(),
  letterbox: z.boolean().optional(),
  vignetteStrength: z.number().min(0).max(0.85).optional(),
});
export type ShotImpactProfile = z.infer<typeof ShotImpactProfileSchema>;

const CssColorValueSchema = z.string().min(3).max(48);

/** Runtime Remotion theme overrides (accepts CSS color strings including #RRGGBB and rgba(); more permissive than ProposalThemeOverridesSchema). */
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

export const StructureGrammarSchema = z.enum([
  "sweep_axis",
  "center_out",
  "perimeter_then_core",
  "bottom_up_tiers",
  "element_stagger",
  "split_half",
  "progressive_unknown",
]);
export type StructureGrammar = z.infer<typeof StructureGrammarSchema>;

export const RevealMaskSourceSchema = z.enum([
  "polygon",
  "svg_path",
  "png_alpha",
  "sdf_sweep",
  "non_sky_gate",
]);
export type RevealMaskSource = z.infer<typeof RevealMaskSourceSchema>;

export const RevealBaseGradeSchema = z.enum(["monochrome", "low_key"]);
export type RevealBaseGrade = z.infer<typeof RevealBaseGradeSchema>;

export const RevealLayerSpecSchema = z.object({
  id: z.string().min(1).max(64),
  label: z.string().max(120).optional(),
  maskSource: RevealMaskSourceSchema,
  order: z.number().int().nonnegative().max(64),
  tOnSec: z.number().nonnegative().max(600),
  attackFrames: z.number().int().min(1).max(120).default(6),
  edgeFeatherPx: z.number().min(0).max(32).default(1.5),
  ignitionPulse: z.number().min(0).max(1).default(0.18),
  polygon: z
    .array(z.tuple([z.number().min(-0.2).max(1.2), z.number().min(-0.2).max(1.2)]))
    .min(3)
    .max(64)
    .optional(),
  svgPath: z.string().min(1).max(4000).optional(),
  maskAssetId: z.string().min(1).max(64).optional(),
  sweepAxis: z
    .enum(["left_to_right", "right_to_left", "top_to_bottom", "bottom_to_top", "center_out"])
    .optional(),
  sweepDurationFrames: z.number().int().min(1).max(360).optional(),
});
export type RevealLayerSpec = z.infer<typeof RevealLayerSpecSchema>;

export const RevealChoreographySchema = z.object({
  baseGrade: RevealBaseGradeSchema.default("monochrome"),
  baseExposure: z.number().min(0.1).max(1.5).optional(),
  baseContrast: z.number().min(0.5).max(2.5).optional(),
  structureGrammar: StructureGrammarSchema.optional(),
  layers: z.array(RevealLayerSpecSchema).min(1).max(32),
});
export type RevealChoreography = z.infer<typeof RevealChoreographySchema>;

export const ShotLayerPlanSchema = z.object({
  foreground: z.string().max(180).optional(),
  midground: z.string().max(180).optional(),
  background: z.string().max(180).optional(),
});
export type ShotLayerPlan = z.infer<typeof ShotLayerPlanSchema>;

export const VisualDriverSchema = VideoVisualDriverSchema;
export type VisualDriver = z.infer<typeof VisualDriverSchema>;

export const ShotSideAnnotationSchema = z.object({
  text: z.string().min(1).max(160),
  secondaryText: z.string().max(160).optional(),
  position: z.enum(["top_left", "top_right"]).default("top_left"),
  orientation: z.enum(["vertical", "horizontal"]).default("vertical"),
  accentColor: HexColorSchema.optional(),
  startFrame: z.number().int().nonnegative().optional(),
  endFrame: z.number().int().positive().optional(),
});
export type ShotSideAnnotation = z.infer<typeof ShotSideAnnotationSchema>;

export const ShotEndingMaskOverlaySchema = z.object({
  text: z.string().min(1).max(32),
  startFraction: z.number().min(0).max(0.95).default(0.15),
  solidAtFraction: z.number().min(0.05).max(1).default(0.88),
  color: HexColorSchema.optional(),
});
export type ShotEndingMaskOverlay = z.infer<typeof ShotEndingMaskOverlaySchema>;

/**
 * Diffusion-subdomain staging directives (strictly scoped to `diffusion_cinema` / `video-diffusion`
 * shots; never forced onto procedural `code_motion` shots).
 */
export const DiffusionShotStagingSchema = z.object({
  occlusionEntry: z.string().max(180).optional(),
  occlusionExit: z.string().max(180).optional(),
  foregroundAnchorProp: z.string().max(180).optional(),
  minimalMotionActing: z.boolean().optional(),
  lensGrammar: z
    .enum(["standard", "ultra_wide_fisheye", "macro_detail", "telephoto_compressed"])
    .optional(),
});
export type DiffusionShotStaging = z.infer<typeof DiffusionShotStagingSchema>;

export const LyricStylePresetSchema = z.enum([
  "paper_ticket",
  "karaoke_poster",
  "verse_clean",
  "cinema_letterbox",
  "bilingual_anime",
]);
export type LyricStylePreset = z.infer<typeof LyricStylePresetSchema>;

const ShotBaseSchema = z.object({
  id: ShotIdSchema,
  title: z.string().min(1).max(100),
  durationInFrames: z.number().int().min(6).max(3600),
  audioAssetId: z.string().min(1).optional(),
  captionAssetId: z.string().min(1).optional(),
  narrationText: z.string().max(600).optional(),
  subtitle: z.string().max(360).optional(),
  subtitleCues: z.array(SubtitleCueSchema).max(40).optional(),
  subtitlePolicy: SubtitlePolicySchema.optional(),
  subtitleStyleOverride: SubtitleStyleSchema.optional(),
  sideAnnotation: ShotSideAnnotationSchema.optional(),
  endingMaskOverlay: ShotEndingMaskOverlaySchema.optional(),
  diffusionStaging: DiffusionShotStagingSchema.optional(),
  voiceConfig: VoiceConfigSchema.optional(),
  timingMode: TimingModeSchema.optional(),
  sectionId: z.string().min(1).max(64).optional(),
  sectionRole: MusicSectionRoleSchema.optional(),
  beatEvents: z.array(BeatSyncEventSchema).max(64).optional(),
  singleViewStyle: z.boolean().optional(),
  sceneGroup: z.string().min(1).max(64).optional(),
  metaPrompt: z.string().max(2000).optional(),
  place: z.string().min(1).max(160).optional(),
  view: z.string().min(1).max(120).optional(),
  shotScale: ShotScaleSchema.optional(),
  cameraAngle: PromptCameraAngleSchema.optional(),
  cameraMove: VideoCameraMoveSchema.optional(),
  cameraDirection: CameraDirectionSchema.optional(),
  axisLock: z.enum(["left_to_right", "right_to_left", "neutral"]).optional(),
  shotRole: ShotRoleSchema.optional(),
  framingDevice: FramingDeviceSchema.optional(),
  matchCutAxis: MatchCutAxisSchema.optional(),
  diegeticHudHint: z.string().trim().max(200).optional(),
  beatIntent: BeatIntentSchema.optional(),
  rhythmIntent: SegmentRhythmIntentSchema.optional(),
  internalPhases: z.array(ShotInternalPhaseSchema).max(8).optional(),
  narrativeSpec: ShotNarrativeSpecSchema.optional(),
  diffusionExecutionMode: DiffusionExecutionModeSchema.optional(),
  impactProfile: ShotImpactProfileSchema.optional(),
  visualDriver: VisualDriverSchema.optional(),
  diffusionParams: DiffusionReusableParamsSchema.optional(),
  referenceId: z.string().min(1).max(64).optional(),
  endReferenceId: z.string().min(1).max(64).optional(),
  tensionReferenceId: z.string().min(1).max(64).optional(),
  motifRefId: z.string().min(1).max(64).optional(),
  entityIds: z.array(z.string().min(1).max(64)).max(16).optional(),
  continuityProps: z.array(z.string().min(1).max(120)).max(16).optional(),
  damageState: z.string().max(240).optional(),
  layerPlan: ShotLayerPlanSchema.optional(),
  revealChoreography: RevealChoreographySchema.optional(),
  sceneDetail: SceneDetailEnrichmentSchema.optional(),
  colorDirection: ColorDirectionSchema.optional(),
  lightingMood: z.string().max(160).optional(),
  lightingKey: z.enum(["standard", "low_key", "chiaroscuro"]).optional(),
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

export const UserArtworkMotionPolicySchema = z.enum(["disabled", "user_supplied_only"]);
export type UserArtworkMotionPolicy = z.infer<typeof UserArtworkMotionPolicySchema>;

export const StoryboardSchema = z
  .object({
    schemaVersion: z.literal(1).default(1),
    title: z.string().min(1).max(120),
    category: VideoCategorySchema,
    productionTrack: VideoProductionTrackSchema.optional(),
    userArtworkMotionPolicy: UserArtworkMotionPolicySchema.optional(),
    theme: ThemeIdSchema.default("obsidian-editorial"),
    themeOverrides: ThemeOverridesSchema.optional(),
    fps: z.number().int().min(15).max(60).default(30),
    width: z.number().int().min(320).max(4096).default(3840),
    height: z.number().int().min(320).max(4096).default(2160),
    fontAssetId: z.string().min(1).max(64).optional(),
    sansFontAssetId: z.string().min(1).max(64).optional(),
    monoFontAssetId: z.string().min(1).max(64).optional(),
    backgroundAudioAssetId: z.string().min(1).optional(),
    lyricsAssetId: z.string().min(1).max(64).optional(),
    lyricStylePreset: LyricStylePresetSchema.optional(),
    backgroundAudioLoop: z.boolean().optional(),
    backgroundAudioVolume: z.number().min(0).max(2).optional(),
    backgroundAudioDuckingDb: z.number().min(-40).max(0).optional(),
    timingMode: TimingModeSchema.optional(),
    audioMasteringMode: AudioMasteringModeSchema.optional(),
    allowQuietBoost: z.boolean().optional(),
    lutId: z.string().min(1).max(64).optional(),
    lookPreset: UnifiedLookPresetSchema.optional(),
    lookIntensity: z.number().min(0).max(1).optional(),
    openingPlan: OpeningPlanSchema.optional(),
    singleViewStyle: z.boolean().optional(),
    beatBpm: z.number().positive().max(400).optional(),
    beatPhaseSec: z.number().min(0).max(60).optional(),
    beatFrames: z.array(z.number().int().nonnegative()).max(4000).optional(),
    musicSections: z.array(MusicSectionSchema).max(64).optional(),
    audioEnergyEnvelope: AudioFrameEnergyEnvelopeSchema.optional(),
    visualBibleLock: VisualBibleLockSchema.optional(),
    musicTracks: z.array(MusicTrackSchema).max(16).optional(),
    noBgmConstraint: z.boolean().optional(),
    audioDuckingCues: z.array(AudioDuckingCueSchema).max(64).optional(),
    sfxCues: z.array(SfxCueSchema).max(300).optional(),
    enableCompositionAudio: z.boolean().optional(),
    showProgressBar: z.boolean().optional(),
    subtitleStyle: SubtitleStyleSchema.optional(),
    styleBible: StyleBibleSchema.optional(),
    motionDesignBible: MotionDesignBibleSchema.optional(),
    storyBlueprint: StoryBlueprintSchema.optional(),
    worldEngineSpec: WorldEngineSpecSchema.optional(),
    pacingBlueprint: ProposalPacingBlueprintSchema.optional(),
    diffusionDefaults: DiffusionReusableParamsSchema.optional(),
    proposalBundleId: z.string().min(1).max(80).optional(),
    proposalOptionId: z.string().min(1).max(80).optional(),
    antiDriftNegatives: z.array(z.string().min(1).max(160)).max(32).optional(),
    masterPlan: z
      .array(
        z.object({
          masterId: z.string().min(1),
          durationSec: z.number().positive().optional(),
          mode: z.string().min(1).optional(),
          providerId: z.string().min(1).optional(),
          resolution: z.string().min(1).optional(),
          cuts: z
            .array(
              z.object({
                shotId: ShotIdSchema,
                sourceInSec: z.number().nonnegative().optional(),
                sourceOutSec: z.number().positive().optional(),
                durationInFrames: z.number().int().positive().optional(),
              }),
            )
            .optional(),
        }),
      )
      .optional(),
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
  nativeWidth: z.number().int().positive().optional(),
  nativeHeight: z.number().int().positive().optional(),
  upscaledFromResolution: z.string().min(1).max(32).optional(),
  sampleAspectRatio: z.string().optional(),
  pixFmt: z.string().optional(),
  colorSpace: z.string().optional(),
  colorPrimaries: z.string().optional(),
  colorTransfer: z.string().optional(),
  diffusionProvenance: z.record(z.string(), z.unknown()).optional(),
  sourceUrl: z.string().optional(),
  origin: z.enum(["user_import", "library", "generated_ai", "derived", "system"]).optional(),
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
  kind: z.enum(["shot_preview", "shot_still", "preview_sheet", "final"]),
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
  kind: z.enum(["final", "shot_preview", "preview_sheet"]),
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
  visualBibleLock: VisualBibleLockSchema.optional(),
  references: z.array(ReferenceArtifactSchema).default([]),
  comparisons: z.array(VisualComparisonReportSchema).default([]),
  roleProvenance: z.array(RoleProvenanceEntrySchema).default([]),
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
