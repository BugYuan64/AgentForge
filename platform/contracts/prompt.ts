import { z } from "zod";
import { EntityIdSchema, Sha256Schema } from "./ids.js";

/**
 * Domain-agnostic Prompt IR shared across image, video, modeling, and game workflows.
 * Strictly free of provider, engine, or renderer internals.
 */

export const PromptDomainSchema = z.enum(["image", "video", "modeling", "game"]);
export type PromptDomain = z.infer<typeof PromptDomainSchema>;

export const GenreGrammarSchema = z.enum([
  "narrative_drama",
  "documentary",
  "explainer",
  "poetic",
  "action",
  "poster_series",
  "product_showcase",
  "interactive_game",
]);
export type GenreGrammar = z.infer<typeof GenreGrammarSchema>;

export const PromptRefRoleSchema = z.enum([
  "edit_target",
  "style_reference",
  "layout_skeleton",
  "identity_truth",
  "prop_sheet",
  "texture_anchor",
  "pacing_video",
  "audio_ref",
  "first_frame",
  "last_frame",
  "tension_keyframe",
]);
export type PromptRefRole = z.infer<typeof PromptRefRoleSchema>;

export const PromptRefInputSchema = z
  .object({
    refId: z.string().min(1).max(64).optional(),
    sourcePath: z.string().min(1).max(500).optional(),
    role: PromptRefRoleSchema,
    label: z.string().min(1).max(100).optional(),
    gridCell: z.string().min(1).max(32).optional(),
    notes: z.string().max(300).optional(),
  })
  .refine(
    (entry) => Boolean(entry.refId || entry.sourcePath || entry.label),
    "Prompt reference must supply refId, sourcePath, or label.",
  );
export type PromptRefInput = z.infer<typeof PromptRefInputSchema>;

const PromptHexColorSchema = z.string().regex(/^#[0-9a-fA-F]{6}$/);

export const EntityLedgerEntrySchema = z.object({
  id: z.string().min(1).max(64),
  label: z.string().min(1).max(100).optional(),
  kind: z.enum(["character", "prop", "environment", "ui", "asset"]).default("character"),
  description: z.string().min(1).max(400),
  state: z.string().max(240).optional(),
  forbiddenEffects: z.array(z.string().min(1).max(120)).max(16).default([]),
  noPersistentBodyVfx: z.boolean().optional(),
  allowedTriggerSources: z.array(z.string().min(1).max(120)).max(8).default([]),
});
export type EntityLedgerEntry = z.infer<typeof EntityLedgerEntrySchema>;

export const ColorScriptActSchema = z.object({
  actId: z.string().min(1).max(64),
  label: z.string().min(1).max(100),
  palette: z.array(z.string().min(1).max(40)).min(1).max(8),
  mood: z.string().max(160).optional(),
  lighting: z.string().max(200).optional(),
});
export type ColorScriptAct = z.infer<typeof ColorScriptActSchema>;

export const MotionDesignBibleSchema = z.object({
  designLanguage: z
    .enum([
      "kinetic_typography",
      "geometric_bauhaus",
      "generative_shader_world",
      "procedural_3d_stage",
      "particle_flow_audio",
      "editorial_swiss_grid",
      "liquid_ink_vector",
      "procedural_illustrated_theater",
      "procedural_diorama_3d",
      "generative_ink_canvas",
      "procedural_collage_motion",
    ])
    .optional(),
  colorRoles: z.record(z.string().min(1).max(40), z.string().min(1).max(48)).optional(),
  typographySystem: z
    .object({
      displayFont: z.string().max(160).optional(),
      bodyFont: z.string().max(160).optional(),
      monoFont: z.string().max(160).optional(),
      scaleRatio: z.number().min(1.1).max(4).optional(),
      motionBehavior: z
        .enum(["mask_reveal", "spring_stagger", "kinetic_stretch", "orbital_type"])
        .optional(),
    })
    .optional(),
  motionPhysics: z
    .object({
      personality: z
        .enum(["snappy_editorial", "fluid_organic", "elastic_pop", "monolithic_cinema"])
        .optional(),
      defaultDamping: z.number().min(4).max(80).optional(),
      defaultStiffness: z.number().min(20).max(500).optional(),
      stepOnFrames: z.number().int().min(1).max(4).optional(),
    })
    .optional(),
  signatureMotifs: z.array(z.string().min(1).max(120)).max(10).optional(),
  transitionGrammar: z.array(z.string().min(1).max(120)).max(8).optional(),
});
export type MotionDesignBible = z.infer<typeof MotionDesignBibleSchema>;

export const StoryMotifStateArcSchema = z.object({
  motif: z.string().trim().min(1).max(80),
  states: z.array(z.string().trim().min(1).max(160)).min(2).max(8),
});
export type StoryMotifStateArc = z.infer<typeof StoryMotifStateArcSchema>;

export const StoryBlueprintSchema = z.object({
  premise: z.string().trim().min(4).max(600),
  centralConflictOrQuestion: z.string().trim().min(4).max(400),
  protagonistOrCarrier: z.string().trim().min(2).max(240),
  emotionalArc: z.array(z.string().trim().min(1).max(160)).min(2).max(10),
  turningPoint: z.string().trim().min(4).max(320),
  bookendCallback: z.string().trim().min(4).max(320),
  motifStateArc: z.array(StoryMotifStateArcSchema).max(8).optional(),
});
export type StoryBlueprint = z.infer<typeof StoryBlueprintSchema>;

export const WorldEngineSpecSchema = z.object({
  sharedModuleName: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[a-zA-Z0-9_-]+$/, "sharedModuleName must be a safe basename without extension"),
  renderMedium: z.enum([
    "canvas2d_theater",
    "webgl_shader_world",
    "threejs_procedural_diorama",
    "svg_morph_editorial",
    "mixed_procedural",
  ]),
  depthLayers: z.array(z.string().trim().min(1).max(120)).min(2).max(8),
  reusableEntities: z.array(z.string().trim().min(1).max(120)).min(1).max(12),
  lightingMode: z.string().trim().min(2).max(200),
  proceduralTextures: z.array(z.string().trim().min(1).max(80)).max(8).optional(),
  transitionBrush: z.string().trim().min(2).max(160).optional(),
});
export type WorldEngineSpec = z.infer<typeof WorldEngineSpecSchema>;

export const ShotNarrativeSpecSchema = z.object({
  narrativeFunction: z.enum([
    "cold_open_hook",
    "world_establish",
    "inciting_tension",
    "rising_turn",
    "quiet_before_drop",
    "climax_release",
    "aftermath_echo",
    "bookend_resolution",
  ]),
  storyDelta: z.string().trim().min(4).max(280),
  causalBridgeFromPrev: z.string().trim().max(240).optional(),
  entryVisualState: z.string().trim().max(200).optional(),
  exitVisualState: z.string().trim().max(200).optional(),
});
export type ShotNarrativeSpec = z.infer<typeof ShotNarrativeSpecSchema>;

export const ProjectBibleSchema = z.object({
  worldMedium: z.string().max(600).optional(),
  thematicLens: z.string().max(240).optional(),
  palette: z.array(z.string().min(1).max(40)).max(12).optional(),
  semanticColorPairs: z
    .record(
      z.string().min(1).max(40),
      z.union([PromptHexColorSchema, z.tuple([PromptHexColorSchema, PromptHexColorSchema])]),
    )
    .optional(),
  typographyVoice: z.string().max(200).optional(),
  recurringSymbols: z.array(z.string().min(1).max(80)).max(16).optional(),
  accentRule: z.string().max(240).optional(),
  lightingAndLens: z.string().max(800).optional(),
  microSurface: z.string().max(500).optional(),
  lightingArchitecture: z.string().max(500).optional(),
  opticalLook: z.string().max(400).optional(),
  motionTexture: z.string().max(400).optional(),
  stepOnFrames: z.number().int().min(1).max(4).optional(),
  motionDesignBible: MotionDesignBibleSchema.optional(),
  antiDriftNegatives: z.array(z.string().min(1).max(160)).max(32).optional(),
  genreGrammar: z.array(GenreGrammarSchema).max(6).default([]),
  colorScript: z.array(ColorScriptActSchema).max(12).optional(),
  entityLedger: z.array(EntityLedgerEntrySchema).max(24).optional(),
  soundPalette: z.string().max(300).optional(),
  forbiddenPatterns: z.array(z.string().min(1).max(160)).max(32).optional(),
  notes: z.string().max(1200).optional(),
});
export type ProjectBible = z.infer<typeof ProjectBibleSchema>;

export const SafeZoneIntentSchema = z.object({
  zoneName: z.string().min(1).max(64),
  placement: z.enum([
    "top",
    "bottom",
    "left",
    "right",
    "center",
    "upper_left",
    "upper_right",
    "lower_left",
    "lower_right",
  ]),
  purpose: z.string().max(160).optional(),
  calmLevel: z
    .enum(["low_contrast", "clear_negative_space", "subtle_gradient"])
    .default("low_contrast"),
});
export type SafeZoneIntent = z.infer<typeof SafeZoneIntentSchema>;

export const ImageSeriesQuotaSpecSchema = z.object({
  count: z.number().int().min(2).max(24).default(9),
  closeups: z.number().int().nonnegative().optional(),
  mediums: z.number().int().nonnegative().optional(),
  wides: z.number().int().nonnegative().optional(),
  maxSimilarPoses: z.number().int().min(1).max(6).default(2),
  canaryPages: z.array(z.number().int().min(1).max(24)).max(12).optional(),
});
export type ImageSeriesQuotaSpec = z.infer<typeof ImageSeriesQuotaSpecSchema>;

export const ImagePromptSpecSchema = z.object({
  domain: z.literal("image"),
  title: z.string().max(120).optional(),
  subjectTruth: z.string().min(1).max(1600),
  styleDirection: z.string().max(800).optional(),
  aspectRatio: z.string().max(24).optional(),
  language: z.string().max(32).optional(),
  layoutIntent: z.string().max(400).optional(),
  safeZoneIntents: z.array(SafeZoneIntentSchema).max(8).optional(),
  microSurface: z.string().max(400).optional(),
  lightingArchitecture: z.string().max(400).optional(),
  opticalLook: z.string().max(300).optional(),
  valueGrouping: z.string().max(300).optional(),
  antiDriftNegatives: z.array(z.string().min(1).max(160)).max(32).optional(),
  textPolicy: z.enum(["no_text_in_image", "allow_exact_copy"]).default("no_text_in_image"),
  exactCopy: z.array(z.string().min(1).max(200)).max(12).optional(),
  seriesQuota: ImageSeriesQuotaSpecSchema.optional(),
  references: z.array(PromptRefInputSchema).max(12).default([]),
  negatives: z.array(z.string().min(1).max(160)).max(32).default([]),
});
export type ImagePromptSpec = z.infer<typeof ImagePromptSpecSchema>;

export const VideoCameraMoveSchema = z.enum([
  "static",
  "still_breathe",
  "slow_push",
  "dramatic_pull",
  "pan",
  "tilt",
  "dolly",
  "truck",
  "orbit",
  "crane",
  "rack_focus",
  "handheld",
  "whip_pan",
  "crash_zoom",
]);
export type VideoCameraMove = z.infer<typeof VideoCameraMoveSchema>;

export const VideoProductionTrackSchema = z.enum(["code_motion", "diffusion_cinema"]);
export type VideoProductionTrack = z.infer<typeof VideoProductionTrackSchema>;

export const SegmentRhythmIntentSchema = z.enum([
  "stinger",
  "impact_burst",
  "escalation",
  "narrative_flow",
  "breath_hold",
  "resolution",
]);
export type SegmentRhythmIntent = z.infer<typeof SegmentRhythmIntentSchema>;

export const DiffusionExecutionModeSchema = z.enum([
  "native_single",
  "subclip_burst",
  "chained_extension",
  "speed_ramp_stretch",
]);
export type DiffusionExecutionMode = z.infer<typeof DiffusionExecutionModeSchema>;

export const ShotInternalPhaseSchema = z.object({
  label: z.string().trim().min(1).max(80),
  startFraction: z.number().min(0).max(1),
  endFraction: z.number().min(0).max(1),
  visualAction: z.string().trim().min(1).max(240),
});
export type ShotInternalPhase = z.infer<typeof ShotInternalPhaseSchema>;

export const VideoVisualDriverSchema = z.enum([
  "auto",
  "diffusion_i2v",
  "diffusion_first_last",
  "diffusion_full_ref",
  "diffusion_t2v",
  "reference_guided_code",
  "code_motion",
  "code_only",
]);
export type VideoVisualDriver = z.infer<typeof VideoVisualDriverSchema>;

function normalizedEnum<const T extends readonly [string, ...string[]]>(
  values: T,
  aliases: Readonly<Record<string, T[number]>>,
) {
  const base = z.enum(values);
  const schema = z.preprocess((value) => {
    if (typeof value !== "string") return value;
    const key = value
      .trim()
      .toLowerCase()
      .replace(/[\s-]+/g, "_");
    return Object.hasOwn(aliases, key) ? aliases[key] : key;
  }, base);
  return Object.assign(schema, { options: base.options, enum: base.enum });
}

export const PromptShotScaleSchema = normalizedEnum(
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

export const PromptBeatIntentSchema = normalizedEnum(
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

export const ShotHandoffSchema = z.object({
  inheritEntityIds: z.array(z.string().min(1).max(64)).max(16).optional(),
  screenDirection: z
    .enum(["left_to_right", "right_to_left", "toward_camera", "away_from_camera", "static"])
    .optional(),
  outgoingTransition: normalizedEnum(
    [
      "cut",
      "fade",
      "slide_left",
      "zoom",
      "whip_pan",
      "flash_cut",
      "wipe_ink",
      "curtain",
      "iris",
      "steam_cloud",
      "match_cut",
      "j_cut",
      "l_cut",
    ],
    {
      none: "cut",
      hard_cut: "cut",
      jump_cut: "cut",
      dissolve: "fade",
      crossfade: "fade",
      cross_dissolve: "fade",
      wipe: "wipe_ink",
      curtain_wipe: "curtain",
      circle_iris: "iris",
      iris_wipe: "iris",
      steam: "steam_cloud",
      cloud_wipe: "steam_cloud",
    },
  ).optional(),
  exitStateNote: z.string().max(240).optional(),
  silenceBeforeDropSec: z.number().nonnegative().max(10).optional(),
});
export type ShotHandoff = z.infer<typeof ShotHandoffSchema>;

export const ShotLayerIntentSchema = z.object({
  foreground: z.string().max(200).optional(),
  midground: z.string().max(200).optional(),
  background: z.string().max(200).optional(),
});
export type ShotLayerIntent = z.infer<typeof ShotLayerIntentSchema>;

export const SceneDetailEnrichmentSchema = z.object({
  foreground: z.string().max(240).optional(),
  midground: z.string().max(240).optional(),
  background: z.string().max(240).optional(),
  materials: z.array(z.string().min(1).max(120)).max(12).default([]),
  microSurface: z.string().max(320).optional(),
  environmentLife: z.string().max(240).optional(),
  atmosphere: z.string().max(240).optional(),
  keyLightDirection: z.string().max(160).optional(),
  lightingArchitecture: z.string().max(320).optional(),
  lightContrast: z.enum(["low_key", "soft_balanced", "high_contrast", "silhouette"]).optional(),
  opticalLook: z.string().max(260).optional(),
  valueGrouping: z.string().max(240).optional(),
  motionTexture: z.string().max(260).optional(),
  stepOnFrames: z.number().int().min(1).max(4).optional(),
});
export type SceneDetailEnrichment = z.infer<typeof SceneDetailEnrichmentSchema>;

export const ColorDirectionSchema = z.object({
  dominantColors: z.array(z.string().min(1).max(40)).max(8).default([]),
  accentColor: z.string().min(1).max(40).optional(),
  colorTemperature: z.enum(["cool", "neutral", "warm", "mixed_contrast"]).optional(),
  moodShiftNote: z.string().max(240).optional(),
});
export type ColorDirection = z.infer<typeof ColorDirectionSchema>;

export const CameraDirectionSchema = z.object({
  shotScale: PromptShotScaleSchema.optional(),
  cameraAngle: z
    .enum(["eye_level", "low_angle", "high_angle", "dutch", "over_shoulder", "birds_eye"])
    .optional(),
  cameraMove: VideoCameraMoveSchema.optional(),
  lensMm: z.number().int().min(8).max(400).optional(),
  depthOfField: z.enum(["deep", "medium", "shallow", "macro_tilt"]).optional(),
  focusTarget: z.string().max(160).optional(),
  compositionNote: z.string().max(240).optional(),
});
export type CameraDirection = z.infer<typeof CameraDirectionSchema>;

export const PromptEntryModeSchema = z.enum([
  "auto",
  "open_ideation",
  "guided_ideation",
  "ideation_then_refine",
  "direct_refine",
]);
export type PromptEntryMode = z.infer<typeof PromptEntryModeSchema>;

export const EntryClarityDimensionSchema = z.enum([
  "subject_and_core",
  "visual_aesthetic",
  "color_and_lighting",
  "camera_and_composition",
  "structure_and_pacing",
  "constraints_and_delivery",
]);
export type EntryClarityDimension = z.infer<typeof EntryClarityDimensionSchema>;

export const PromptEntryAssessmentSchema = z.object({
  recommendedMode: z.enum(["direct_refine", "guided_ideation", "open_ideation"]),
  effectiveEntryMode: z.enum(["direct_refine", "ideation_then_refine"]),
  clarityScore: z.number().int().min(0).max(100),
  specifiedDimensions: z.array(EntryClarityDimensionSchema).default([]),
  missingDimensions: z.array(EntryClarityDimensionSchema).default([]),
  preservedUserConstraints: z.array(z.string().min(1).max(320)).max(24).default([]),
  rationale: z.string().min(1).max(600),
});
export type PromptEntryAssessment = z.infer<typeof PromptEntryAssessmentSchema>;

export const MetaPromptBriefSchema = z.object({
  targetDomain: PromptDomainSchema.default("video"),
  userMetaPrompt: z.string().min(1).max(16000),
  entryMode: PromptEntryModeSchema.optional(),
  sceneCountHint: z.number().int().min(1).max(120).optional(),
  totalDurationSec: z.number().positive().max(600).optional(),
  aspectRatio: z.string().max(24).optional(),
  fps: z.number().int().min(12).max(60).optional(),
  audience: z.string().max(240).optional(),
  userStyleNotes: z.string().max(4000).optional(),
  preservedConstraints: z.array(z.string().min(1).max(320)).max(24).optional(),
  requirePerSceneReference: z.boolean().default(true),
  allowCodeOnlyExemption: z.boolean().default(true),
});
export type MetaPromptBrief = z.infer<typeof MetaPromptBriefSchema>;

export const EnrichmentDimensionSchema = z.enum([
  "scene_richness",
  "color_richness",
  "shot_arrangement",
  "pacing_rhythm",
  "camera_angles",
  "reference_isolation",
]);
export type EnrichmentDimension = z.infer<typeof EnrichmentDimensionSchema>;

export const EnrichmentDimensionScoreSchema = z.object({
  dimension: EnrichmentDimensionSchema,
  score: z.number().int().min(0).max(100),
  passed: z.boolean(),
  findings: z.array(z.string().min(1).max(320)).default([]),
  suggestions: z.array(z.string().min(1).max(320)).default([]),
});
export type EnrichmentDimensionScore = z.infer<typeof EnrichmentDimensionScoreSchema>;

export const EnrichmentAuditReportSchema = z.object({
  domain: PromptDomainSchema,
  overallScore: z.number().int().min(0).max(100),
  passed: z.boolean(),
  neutralStyleApplied: z.boolean(),
  dimensions: z.array(EnrichmentDimensionScoreSchema),
  createdAt: z.string(),
});
export type EnrichmentAuditReport = z.infer<typeof EnrichmentAuditReportSchema>;

export const PromptGateModeSchema = z.enum(["strict", "advisory"]);
export type PromptGateMode = z.infer<typeof PromptGateModeSchema>;

export const PromptGateVerdictSchema = z.object({
  mode: PromptGateModeSchema,
  passed: z.boolean(),
  overallScore: z.number().int().min(0).max(100),
  minOverallScore: z.number().int().min(0).max(100),
  minDimensionScore: z.number().int().min(0).max(100),
  blockingDimensions: z.array(EnrichmentDimensionSchema),
  blockers: z.array(z.string()),
});
export type PromptGateVerdict = z.infer<typeof PromptGateVerdictSchema>;

export const OpeningPlanSchema = z.object({
  focalSubject: z.string().min(1).max(240),
  firstReadableFrame: z.number().int().min(0).max(120).default(0),
  openingBeatHitFrame: z.number().int().min(0).max(180).optional(),
  titlePolicy: z.enum(["clean", "none", "diegetic"]).default("clean"),
  notes: z.string().max(400).optional(),
});
export type OpeningPlan = z.infer<typeof OpeningPlanSchema>;

export const MusicSectionRoleSchema = z.enum([
  "cold_open",
  "intro",
  "verse",
  "pre_drop",
  "drop",
  "chorus",
  "bridge",
  "outro",
]);
export type MusicSectionRole = z.infer<typeof MusicSectionRoleSchema>;

export const MusicSectionSchema = z
  .object({
    id: z.string().min(1).max(64),
    role: MusicSectionRoleSchema,
    startFrame: z.number().int().nonnegative(),
    endFrame: z.number().int().positive(),
    targetEnergy: z.number().int().min(1).max(5).default(3),
    recommendedBeatsPerCut: z.tuple([z.number().positive(), z.number().positive()]).optional(),
    meanRmsDb: z.number().optional(),
    lowBandMean: z.number().nonnegative().optional(),
  })
  .refine((section) => section.endFrame > section.startFrame, {
    message: "MusicSection endFrame must be greater than startFrame",
    path: ["endFrame"],
  });
export type MusicSection = z.infer<typeof MusicSectionSchema>;

export const BeatSyncEventSchema = z.object({
  frame: z.number().int().nonnegative(),
  kind: z.enum(["cut", "in_shot_hit", "drop_accent"]),
  anchorId: z.string().min(1).max(64).optional(),
  offsetFrames: z.number().int().min(-12).max(12).optional(),
});
export type BeatSyncEvent = z.infer<typeof BeatSyncEventSchema>;

export const ShotPromptSpecSchema = z.object({
  id: z.string().min(1).max(64),
  title: z.string().max(120).optional(),
  sceneGroup: z.string().max(64).optional(),
  metaPrompt: z.string().max(2000).optional(),
  startFrame: z.number().int().nonnegative().optional(),
  durationInFrames: z.number().int().positive().max(10800).optional(),
  startSec: z.number().nonnegative().optional(),
  durationSec: z.number().positive().max(180).optional(),
  sectionId: z.string().min(1).max(64).optional(),
  sectionRole: MusicSectionRoleSchema.optional(),
  beatEvents: z.array(BeatSyncEventSchema).max(64).optional(),
  shotScale: PromptShotScaleSchema.optional(),
  cameraAngle: z
    .enum(["eye_level", "low_angle", "high_angle", "dutch", "over_shoulder", "birds_eye"])
    .optional(),
  cameraMove: VideoCameraMoveSchema.optional(),
  cameraRule: z.string().max(500).optional(),
  cameraDirection: CameraDirectionSchema.optional(),
  blocking: z.string().max(400).optional(),
  eyeline: z.string().max(160).optional(),
  layerPlan: ShotLayerIntentSchema.optional(),
  sceneDetail: SceneDetailEnrichmentSchema.optional(),
  colorDirection: ColorDirectionSchema.optional(),
  continuityProps: z.array(z.string().min(1).max(120)).max(16).optional(),
  lightingMood: z.string().max(200).optional(),
  visualMetaphor: z.string().max(260).optional(),
  action: z.string().max(1200).optional(),
  impactMacro: z
    .enum(["light", "heavy", "impact_lv1", "impact_lv2", "impact_lv3", "ultimate"])
    .optional(),
  environmentFeedback: z.string().max(600).optional(),
  irreversibleDamageNote: z.string().max(260).optional(),
  audioIntent: z.string().max(300).optional(),
  beatIntent: PromptBeatIntentSchema.optional(),
  rhythmIntent: SegmentRhythmIntentSchema.optional(),
  internalPhases: z.array(ShotInternalPhaseSchema).max(8).optional(),
  narrativeSpec: ShotNarrativeSpecSchema.optional(),
  diffusionExecutionMode: DiffusionExecutionModeSchema.optional(),
  energy: z.number().int().min(1).max(5).default(3),
  subtitlePolicy: z.enum(["inherit", "hidden", "minimal", "hero_quote"]).default("inherit"),
  subtitleText: z.string().max(360).optional(),
  visualDriver: VideoVisualDriverSchema.default("auto"),
  requireAnchorStill: z.boolean().optional(),
  handoff: ShotHandoffSchema.optional(),
  references: z.array(PromptRefInputSchema).max(12).default([]),
});
export type ShotPromptSpec = z.infer<typeof ShotPromptSpecSchema>;

export const VideoPromptSpecSchema = z.object({
  domain: z.literal("video"),
  category: z.string().min(1).max(64).optional(),
  productionTrack: VideoProductionTrackSchema.optional(),
  title: z.string().max(120).optional(),
  totalDurationSec: z.number().positive().max(600).optional(),
  aspectRatio: z.string().max(24).optional(),
  fps: z.number().int().min(15).max(60).optional(),
  sceneLock: z.string().max(800).optional(),
  singleViewStyle: z.boolean().optional(),
  openingPlan: OpeningPlanSchema.optional(),
  storyBlueprint: StoryBlueprintSchema.optional(),
  worldEngineSpec: WorldEngineSpecSchema.optional(),
  beatBpm: z.number().positive().max(400).optional(),
  beatPhaseSec: z.number().min(0).max(60).optional(),
  beatGridFrames: z.array(z.number().int().nonnegative()).max(4000).optional(),
  musicSections: z.array(MusicSectionSchema).max(32).optional(),
  genreGrammar: z.array(GenreGrammarSchema).max(6).optional(),
  shots: z.array(ShotPromptSpecSchema).min(1).max(120),
  references: z.array(PromptRefInputSchema).max(12).default([]),
  negatives: z.array(z.string().min(1).max(160)).max(32).default([]),
  antiDriftNegatives: z.array(z.string().min(1).max(160)).max(32).optional(),
});
export type VideoPromptSpec = z.infer<typeof VideoPromptSpecSchema>;

export const ModelingPurposeModeSchema = z.enum([
  "cad_precision",
  "hero_prop_asset",
  "3d_scene_env",
]);
export type ModelingPurposeMode = z.infer<typeof ModelingPurposeModeSchema>;

export const ModelingTargetDeliverySchema = z.enum([
  "web_threejs",
  "godot_game",
  "blender_still",
  "blender_turntable",
  "blender_animation_video",
  "clay_vs_render_video",
  "interactive_html_showcase",
  "cad_print",
]);
export type ModelingTargetDelivery = z.infer<typeof ModelingTargetDeliverySchema>;

export const ModelingOutputFormatSchema = z.enum([
  "glb",
  "svg_blueprint",
  "blend",
  "png_still",
  "png_turntable",
  "mp4_video",
  "mp4_clay_vs_render",
  "html_showcase",
]);
export type ModelingOutputFormat = z.infer<typeof ModelingOutputFormatSchema>;

export const ModelingAssetRouteSchema = z.enum([
  "cad_sculta",
  "procedural_bpy",
  "hybrid_gen3d_plus_blender",
  "imported_asset_kitbash",
]);
export type ModelingAssetRoute = z.infer<typeof ModelingAssetRouteSchema>;

export const ModelingAnimationPlanSchema = z.object({
  durationSec: z.number().positive().max(600).optional(),
  fps: z.number().int().min(12).max(120).optional(),
  frameStart: z.number().int().min(0).optional(),
  frameEnd: z.number().int().min(1).optional(),
  cameraMotion: z.string().max(320).optional(),
  subjectActions: z.array(z.string().min(1).max(200)).max(12).optional(),
  windOrPhysics: z.string().max(240).optional(),
});
export type ModelingAnimationPlan = z.infer<typeof ModelingAnimationPlanSchema>;

export const ModelingClayVsRenderSpecSchema = z.object({
  mode: z.enum(["hard_cut", "wipe", "diagonal", "side_by_side"]).default("hard_cut"),
  clayDurationSec: z.number().positive().max(300).optional(),
  beautyDurationSec: z.number().positive().max(300).optional(),
  flatClayWater: z.boolean().optional(),
});
export type ModelingClayVsRenderSpec = z.infer<typeof ModelingClayVsRenderSpecSchema>;

export const ModelingBakePolicySchema = z.object({
  required: z.boolean().default(false),
  resolution: z.number().int().positive().max(8192).optional(),
  maps: z
    .array(z.enum(["baseColor", "normal", "roughness", "metallic", "ao"]))
    .max(5)
    .optional(),
});
export type ModelingBakePolicy = z.infer<typeof ModelingBakePolicySchema>;

export const ModelingPromptSpecSchema = z.object({
  domain: z.literal("modeling"),
  title: z.string().max(120).optional(),
  purposeMode: ModelingPurposeModeSchema.optional(),
  targetDelivery: ModelingTargetDeliverySchema.optional(),
  assetRoute: ModelingAssetRouteSchema.optional(),
  subjectTruth: z.string().min(1).max(3200),
  structureKind: z
    .enum(["hard_surface", "organic", "architectural", "assembly"])
    .default("hard_surface"),
  silhouetteAndCraft: z.string().max(1000).optional(),
  proportions: z.string().max(800).optional(),
  dimensionsMm: z
    .tuple([z.number().positive(), z.number().positive(), z.number().positive()])
    .optional(),
  units: z.enum(["m", "cm", "mm"]).optional(),
  upAxis: z.enum(["Y", "Z"]).optional(),
  pivotOrigin: z.string().max(240).optional(),
  watertight: z.boolean().default(true),
  toleranceMm: z.number().positive().optional(),
  materials: z.array(z.string().min(1).max(160)).max(24).default([]),
  pbrMaterialSpecs: z.array(z.string().min(1).max(400)).max(24).optional(),
  uvPolicy: z.string().max(500).optional(),
  bakePolicy: ModelingBakePolicySchema.optional(),
  textureResolutionBudget: z.number().int().positive().max(8192).optional(),
  views: z
    .array(z.enum(["front", "side", "back", "top", "three_quarter", "exploded"]))
    .max(6)
    .default([]),
  polycountBudget: z.number().int().positive().max(10_000_000).optional(),
  lodLevels: z.array(z.number().int().positive().max(10)).max(5).optional(),
  rigAndAnimation: z.string().max(640).optional(),
  animationPlan: ModelingAnimationPlanSchema.optional(),
  clayVsRenderSpec: ModelingClayVsRenderSpecSchema.optional(),
  collisionShape: z.enum(["none", "box", "sphere", "capsule", "convex", "trimesh"]).optional(),
  outputFormats: z.array(ModelingOutputFormatSchema).max(8).optional(),
  lightingMood: z.string().max(400).optional(),
  lookdevLighting: z.string().max(800).optional(),
  references: z.array(PromptRefInputSchema).max(12).default([]),
  negatives: z.array(z.string().min(1).max(160)).max(32).default([]),
  antiDriftNegatives: z.array(z.string().min(1).max(160)).max(32).optional(),
});
export type ModelingPromptSpec = z.infer<typeof ModelingPromptSpecSchema>;

export const GamePromptSpecSchema = z.object({
  domain: z.literal("game"),
  title: z.string().max(120).optional(),
  coreLoop: z.string().min(1).max(1200),
  genre: z.string().max(120).optional(),
  artDirection: z.string().max(600).optional(),
  figureGroundReadability: z.string().max(400).optional(),
  numericEconomy: z.array(z.string().min(1).max(180)).max(16).optional(),
  cameraViewportSpec: z.string().max(320).optional(),
  playerControls: z.array(z.string().min(1).max(160)).max(16).default([]),
  gameFeel: z.array(z.string().min(1).max(160)).max(16).default([]),
  levels: z.array(z.string().min(1).max(240)).max(16).default([]),
  entities: z.array(z.string().min(1).max(160)).max(24).default([]),
  audioCues: z.array(z.string().min(1).max(160)).max(16).default([]),
  winConditions: z.array(z.string().min(1).max(200)).max(8).default([]),
  verificationCriteria: z.array(z.string().min(1).max(200)).max(12).default([]),
  targetEngineId: z.string().min(1).max(64).optional(),
  references: z.array(PromptRefInputSchema).max(12).default([]),
  negatives: z.array(z.string().min(1).max(160)).max(32).default([]),
  antiDriftNegatives: z.array(z.string().min(1).max(160)).max(32).optional(),
});
export type GamePromptSpec = z.infer<typeof GamePromptSpecSchema>;

export const PromptSpecInputSchema = z.discriminatedUnion("domain", [
  ImagePromptSpecSchema,
  VideoPromptSpecSchema,
  ModelingPromptSpecSchema,
  GamePromptSpecSchema,
]);
export type PromptSpecInput = z.infer<typeof PromptSpecInputSchema>;

export const PromptLintIssuePlatformSchema = z.object({
  code: z.string().min(1).max(64),
  severity: z.enum(["error", "warning", "suggestion"]),
  field: z.string().min(1).max(120),
  message: z.string().min(1).max(400),
  suggestedFix: z.string().min(1).max(400),
});
export type PromptLintIssuePlatform = z.infer<typeof PromptLintIssuePlatformSchema>;

export const VideoGenModeSchema = z.enum(["t2v", "i2v", "first_last", "full_ref"]);
export type VideoGenMode = z.infer<typeof VideoGenModeSchema>;

export const TargetCapabilityDescriptorSchema = z.object({
  providerId: z.string().min(1).max(64),
  domain: PromptDomainSchema,
  acceptedInputs: z
    .array(z.enum(["text", "negative_text", "structured_json", "script_brief"]))
    .min(1),
  promptCharLimit: z.number().int().positive().max(64000).default(8000),
  negativeCharLimit: z.number().int().nonnegative().max(16000).default(2500),
  supportedRefRoles: z.array(PromptRefRoleSchema).default([]),
  deindexRequired: z.boolean().default(false),
  videoModes: z.array(VideoGenModeSchema).optional(),
  durationRangeSec: z.tuple([z.number().positive(), z.number().positive()]).optional(),
  supportsNativeAudio: z.boolean().default(false),
  supportsExactTypography: z.boolean().default(false),
  preferredLanguage: z.enum(["zh", "en", "auto"]).default("auto"),
});
export type TargetCapabilityDescriptor = z.infer<typeof TargetCapabilityDescriptorSchema>;

export const ReferenceBindingRecordSchema = z.object({
  role: PromptRefRoleSchema,
  label: z.string().optional(),
  gridCell: z.string().optional(),
  refId: z.string().optional(),
  sourcePath: z.string().optional(),
  included: z.boolean(),
  droppedReason: z.string().optional(),
});
export type ReferenceBindingRecord = z.infer<typeof ReferenceBindingRecordSchema>;

export const ExecutionTokensSchema = z.object({
  forDiffusion: z.object({
    conciseStyleDirectives: z.array(z.string().min(1).max(240)).max(12).default([]),
    antiDriftNegatives: z.array(z.string().min(1).max(160)).max(32).default([]),
  }),
  forRemotion: z.object({
    surfaceOverlay: z.string().max(240).optional(),
    blendMode: z.string().max(80).optional(),
    paletteTokens: z.array(z.string().min(1).max(60)).max(16).default([]),
    typographyVoice: z.string().max(200).optional(),
    motionPhysics: z.string().max(320).optional(),
    stepOnFrames: z.number().int().min(1).max(4).optional(),
  }),
  forBlender: z.object({
    colorManagement: z.string().max(240).optional(),
    bsdfGuidance: z.array(z.string().min(1).max(240)).max(16).default([]),
    lightingSetup: z.string().max(800).optional(),
    compositorLook: z.string().max(260).optional(),
    assetRoute: z.string().max(120).optional(),
    animationPlan: z.string().max(480).optional(),
    clayVsRender: z.string().max(320).optional(),
    bakePolicy: z.string().max(320).optional(),
  }),
  forGodot: z.object({
    worldEnvironment: z.string().max(280).optional(),
    figureGroundRules: z.string().max(360).optional(),
    shaderAndOutline: z.string().max(260).optional(),
    cameraViewport: z.string().max(320).optional(),
    gameFeelTokens: z.array(z.string().min(1).max(180)).max(16).default([]),
    playerControls: z.array(z.string().min(1).max(160)).max(16).optional(),
    winConditions: z.array(z.string().min(1).max(200)).max(8).optional(),
    audioCues: z.array(z.string().min(1).max(160)).max(16).optional(),
    levels: z.array(z.string().min(1).max(240)).max(16).optional(),
    entities: z.array(z.string().min(1).max(160)).max(24).optional(),
    numericEconomy: z.array(z.string().min(1).max(180)).max(16).optional(),
    semanticColorPairs: z.array(z.string().min(1).max(120)).max(16).optional(),
  }),
  forVisualReviewer: z.array(z.string().min(1).max(320)).max(20).default([]),
});
export type ExecutionTokens = z.infer<typeof ExecutionTokensSchema>;

export const CompiledPromptPackageSchema = z.object({
  specId: EntityIdSchema.optional(),
  revision: z.number().int().min(1).optional(),
  domain: PromptDomainSchema,
  targetProviderId: z.string().min(1).max(64).optional(),
  positivePrompt: z.string().min(1),
  negativePrompt: z.string(),
  structuredPayload: z.record(z.string(), z.unknown()).default({}),
  executionTokens: ExecutionTokensSchema.optional(),
  referenceBindings: z.array(ReferenceBindingRecordSchema).default([]),
  lintIssues: z.array(PromptLintIssuePlatformSchema).default([]),
  adaptationsApplied: z.array(z.string().min(1)).default([]),
  createdAt: z.string(),
});
export type CompiledPromptPackage = z.infer<typeof CompiledPromptPackageSchema>;

export const PromptSpecRecordSchema = z.object({
  id: EntityIdSchema,
  projectId: EntityIdSchema,
  domain: PromptDomainSchema,
  title: z.string().min(1).max(140),
  revision: z.number().int().min(1).default(1),
  bible: ProjectBibleSchema.optional(),
  spec: PromptSpecInputSchema,
  latestCompiled: CompiledPromptPackageSchema.optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type PromptSpecRecord = z.infer<typeof PromptSpecRecordSchema>;

export const PromptSpecRevisionSchema = z.object({
  specId: EntityIdSchema,
  revision: z.number().int().min(1),
  author: z.string().min(1).max(80).default("external_brain"),
  reason: z.string().max(400).default(""),
  bible: ProjectBibleSchema.optional(),
  spec: PromptSpecInputSchema,
  compiled: CompiledPromptPackageSchema.optional(),
  artifactHash: Sha256Schema.optional(),
  createdAt: z.string(),
});
export type PromptSpecRevision = z.infer<typeof PromptSpecRevisionSchema>;
