import { z } from "zod";
import { VISUAL_REVIEW_CHECK_MAX_CHARS, VISUAL_REVIEW_CHECK_MAX_COUNT } from "./expertSlots.js";
import { EntityIdSchema, Sha256Schema } from "./ids.js";

/**
 * Domain-agnostic Prompt IR shared across image, video, modeling, and game workflows.
 * Strictly free of provider, engine, or renderer internals.
 */

export const PromptDomainSchema = z.enum(["image", "video", "modeling", "game"]);
export type PromptDomain = z.infer<typeof PromptDomainSchema>;

export const WorkflowTierSchema = z.enum(["auto", "fast", "full"]);
export type WorkflowTier = z.infer<typeof WorkflowTierSchema>;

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

export const ShotRoleSchema = normalizedEnum(
  [
    "establishing",
    "hero_action",
    "detail_insert",
    "reaction_closeup",
    "memory_flashback",
    "spatial_bridge",
    "diegetic_ui_beat",
    "motif_callback",
  ],
  {
    insert: "detail_insert",
    closeup_insert: "detail_insert",
    macro_insert: "detail_insert",
    reaction: "reaction_closeup",
    flashback: "memory_flashback",
    memory: "memory_flashback",
    bridge: "spatial_bridge",
    ui_beat: "diegetic_ui_beat",
    hud_beat: "diegetic_ui_beat",
    callback: "motif_callback",
  },
);
export type ShotRole = z.infer<typeof ShotRoleSchema>;

export const FramingDeviceSchema = normalizedEnum(
  [
    "none",
    "frame_within_frame",
    "window_interior",
    "archway_portal",
    "foreground_foliage",
    "split_reflection",
    "polaroid_card",
    "moon_gate",
    "overworld_map",
  ],
  {
    window: "window_interior",
    train_window: "window_interior",
    archway: "archway_portal",
    foliage: "foreground_foliage",
    puddle_reflection: "split_reflection",
    reflection: "split_reflection",
    polaroid: "polaroid_card",
    photo_card: "polaroid_card",
    map: "overworld_map",
  },
);
export type FramingDevice = z.infer<typeof FramingDeviceSchema>;

export const MatchCutAxisSchema = normalizedEnum(
  [
    "none",
    "walk_direction",
    "eye_line",
    "prop_shape",
    "color_flash",
    "scale_zoom",
    "ripple_portal",
  ],
  {
    walk: "walk_direction",
    eyeline: "eye_line",
    prop: "prop_shape",
    flash: "color_flash",
    zoom: "scale_zoom",
    ripple: "ripple_portal",
  },
);
export type MatchCutAxis = z.infer<typeof MatchCutAxisSchema>;

export const PromptCameraAngleSchema = normalizedEnum(
  [
    "eye_level",
    "low_angle",
    "high_angle",
    "dutch",
    "over_shoulder",
    "birds_eye",
    "first_person_pov",
    "back_silhouette",
    "worms_eye",
    "top_down",
  ],
  {
    pov: "first_person_pov",
    first_person: "first_person_pov",
    interior_pov: "first_person_pov",
    back: "back_silhouette",
    back_view: "back_silhouette",
    over_back: "back_silhouette",
    overhead: "top_down",
    flat_lay: "top_down",
    topdown: "top_down",
    worm_eye: "worms_eye",
    ots: "over_shoulder",
  },
);
export type PromptCameraAngle = z.infer<typeof PromptCameraAngleSchema>;

export const ScenePaletteEntrySchema = z.object({
  sceneId: z.string().trim().min(1).max(64),
  name: z.string().trim().min(1).max(100),
  role: z
    .enum([
      "primary_world",
      "contrast_world",
      "intimate_interior",
      "memory_space",
      "abstract_void",
      "macro_tabletop",
      "map_overview",
    ])
    .default("primary_world"),
  lightingAndPalette: z.string().trim().min(2).max(200),
  signatureProps: z.array(z.string().trim().min(1).max(80)).max(6).optional(),
  revisitIntent: z.string().trim().max(160).optional(),
});
export type ScenePaletteEntry = z.infer<typeof ScenePaletteEntrySchema>;

export const StoryScriptBeatSchema = z.object({
  beatId: z.string().trim().min(1).max(40),
  timeRangeHintSec: z.tuple([z.number().nonnegative(), z.number().positive()]).optional(),
  musicalSectionRole: z.string().trim().max(32).optional(),
  lyricOrLineAnchor: z.string().trim().max(200).optional(),
  dramaticAction: z.string().trim().min(4).max(280),
  visualMetaphorOrGag: z.string().trim().max(200).optional(),
  preferredShotRoles: z.array(ShotRoleSchema).max(4).optional(),
  sceneId: z.string().trim().max(64).optional(),
  diegeticCue: z.string().trim().max(160).optional(),
});
export type StoryScriptBeat = z.infer<typeof StoryScriptBeatSchema>;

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
  scenePalette: z.array(ScenePaletteEntrySchema).max(12).optional(),
  scriptBeats: z.array(StoryScriptBeatSchema).max(24).optional(),
  externalHookNote: z.string().trim().max(240).optional(),
});
export type StoryBlueprint = z.infer<typeof StoryBlueprintSchema>;

export const WorldEngineSceneModuleSchema = z.object({
  id: z.string().trim().min(1).max(64),
  label: z.string().trim().min(1).max(100),
  drawRole: z.string().trim().min(2).max(200),
  defaultPalette: z.array(z.string().trim().min(1).max(40)).max(6).optional(),
});
export type WorldEngineSceneModule = z.infer<typeof WorldEngineSceneModuleSchema>;

export const WorldEnginePerspectiveRigSchema = z.enum([
  "side_parallax",
  "low_angle_up",
  "high_angle_iso",
  "top_down_flat",
  "first_person_pov",
  "macro_ecu_insert",
  "frame_within_frame",
  "exponential_pullout",
  "tracking_drop",
  "portal_flythrough",
  "tiny_planet_wrap",
]);
export type WorldEnginePerspectiveRig = z.infer<typeof WorldEnginePerspectiveRigSchema>;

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
  sceneModules: z.array(WorldEngineSceneModuleSchema).max(10).optional(),
  cameraPerspectiveRigs: z.array(WorldEnginePerspectiveRigSchema).max(8).optional(),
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
  "follow_track",
  "dive_drop",
  "fly_through",
  "arc_reveal",
  "orbital_planet",
  "pull_back_reveal",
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

export const CameraPathKindSchema = z.enum([
  "linear",
  "bezier_arc",
  "exponential_dolly",
  "crane_drop",
  "portal_dive",
  "polar_wrap",
]);
export type CameraPathKind = z.infer<typeof CameraPathKindSchema>;

export const CameraMotionBlurPolicySchema = z.enum([
  "none",
  "subtle_180deg",
  "directional_whip",
  "radial_rush",
]);
export type CameraMotionBlurPolicy = z.infer<typeof CameraMotionBlurPolicySchema>;

export const CameraDofTransitionSchema = z.enum([
  "locked",
  "rack_focus",
  "macro_to_wide",
  "wide_to_macro",
]);
export type CameraDofTransition = z.infer<typeof CameraDofTransitionSchema>;

export const CameraDirectionSchema = z.object({
  shotScale: PromptShotScaleSchema.optional(),
  cameraAngle: PromptCameraAngleSchema.optional(),
  cameraMove: VideoCameraMoveSchema.optional(),
  lensMm: z.number().int().min(8).max(400).optional(),
  depthOfField: z.enum(["deep", "medium", "shallow", "macro_tilt"]).optional(),
  focusTarget: z.string().max(160).optional(),
  compositionNote: z.string().max(240).optional(),
  trackingTarget: z.string().trim().min(1).max(200).optional(),
  cameraPathKind: CameraPathKindSchema.optional(),
  parallaxLayers: z.number().int().min(2).max(16).optional(),
  motionBlurPolicy: CameraMotionBlurPolicySchema.optional(),
  dofTransition: CameraDofTransitionSchema.optional(),
  endRevealAnchor: z.string().trim().min(1).max(200).optional(),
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
  cameraAngle: PromptCameraAngleSchema.optional(),
  cameraMove: VideoCameraMoveSchema.optional(),
  cameraRule: z.string().max(500).optional(),
  cameraDirection: CameraDirectionSchema.optional(),
  shotRole: ShotRoleSchema.optional(),
  framingDevice: FramingDeviceSchema.optional(),
  matchCutAxis: MatchCutAxisSchema.optional(),
  diegeticHudHint: z.string().trim().max(200).optional(),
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
  axisLock: z.enum(["left_to_right", "right_to_left", "neutral"]).optional(),
  damageState: z.string().max(240).optional(),
  motifRefId: z.string().min(1).max(64).optional(),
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

export const ModelingAnimationBeatSchema = z.object({
  id: z.string().trim().min(1).max(64),
  startFrame: z.number().int().min(0),
  endFrame: z.number().int().min(1),
  camera: z.string().trim().min(1).max(600).optional(),
  subjectActions: z.array(z.string().trim().min(1).max(300)).max(12).optional(),
  environmentActions: z.array(z.string().trim().min(1).max(300)).max(12).optional(),
});
export type ModelingAnimationBeat = z.infer<typeof ModelingAnimationBeatSchema>;

export const ModelingAnimationPlanSchema = z.object({
  durationSec: z.number().positive().max(600).optional(),
  fps: z.number().int().min(12).max(120).optional(),
  frameStart: z.number().int().min(0).optional(),
  frameEnd: z.number().int().min(1).optional(),
  cameraMotion: z.string().max(1200).optional(),
  subjectActions: z.array(z.string().min(1).max(320)).max(16).optional(),
  windOrPhysics: z.string().max(480).optional(),
  beats: z.array(ModelingAnimationBeatSchema).max(24).optional(),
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
    .array(
      z.enum([
        "baseColor",
        "normal",
        "roughness",
        "metallic",
        "ao",
        "emissive",
        "clearcoat",
        "opacity",
      ]),
    )
    .max(8)
    .optional(),
});
export type ModelingBakePolicy = z.infer<typeof ModelingBakePolicySchema>;

export const ModelingAssemblyModuleOutputSchema = z.object({
  id: z.string().trim().min(1).max(64),
  relativePath: z.string().trim().min(1).max(260),
  kind: z.string().trim().min(1).max(64).optional(),
});
export type ModelingAssemblyModuleOutput = z.infer<typeof ModelingAssemblyModuleOutputSchema>;

export const ModelingAssemblyModuleSchema = z.object({
  moduleId: z.string().trim().min(1).max(64),
  role: z.string().trim().min(1).max(200),
  specialty: z.enum(["hero", "environment", "lookdev", "integration"]).optional(),
  polycountBudget: z.number().int().positive().max(10_000_000).optional(),
  ownedParts: z.array(z.string().trim().min(1).max(100)).max(24).optional(),
  forbiddenParts: z.array(z.string().trim().min(1).max(100)).max(24).optional(),
  dependsOn: z.array(z.string().trim().min(1).max(64)).max(16).optional(),
  layerIds: z.array(z.string().trim().min(1).max(64)).max(8).optional(),
  bindingIds: z.array(z.string().trim().min(1).max(64)).max(24).optional(),
  outputs: z.array(ModelingAssemblyModuleOutputSchema).max(16).optional(),
  acceptanceChecks: z.array(z.string().trim().min(1).max(240)).max(16).optional(),
});
export type ModelingAssemblyModule = z.infer<typeof ModelingAssemblyModuleSchema>;

export const ModelingAssemblyContractSchema = z.object({
  forwardAxis: z.enum(["+X", "-X", "+Y", "-Y"]).default("+X"),
  upAxis: z.enum(["Z", "Y"]).default("Z"),
  groundDatumZ: z.number().finite().default(0),
  sharedDatums: z
    .record(z.string(), z.union([z.number(), z.string(), z.array(z.number())]))
    .optional(),
  closureChecklist: z.array(z.string().trim().min(1).max(180)).max(16).optional(),
  integrationModuleId: z.string().trim().min(1).max(64).optional(),
  worldOwnerModuleId: z.string().trim().min(1).max(64).optional(),
  cameraOwnerModuleId: z.string().trim().min(1).max(64).optional(),
  modules: z.array(ModelingAssemblyModuleSchema).max(16).optional(),
});
export type ModelingAssemblyContract = z.infer<typeof ModelingAssemblyContractSchema>;

export const ModelingColorPaletteEntrySchema = z.object({
  id: z.string().trim().min(1).max(64),
  role: z.enum(["dominant", "secondary", "accent", "custom"]).default("custom"),
  color: PromptHexColorSchema,
  temperature: z.enum(["warm", "cool", "neutral"]).optional(),
  targetShare: z.number().min(0).max(1).optional(),
  targets: z.array(z.string().trim().min(1).max(100)).max(24).default([]),
  intent: z.string().trim().min(1).max(320),
});
export type ModelingColorPaletteEntry = z.infer<typeof ModelingColorPaletteEntrySchema>;

export const ModelingPracticalLightSchema = z.object({
  id: z.string().trim().min(1).max(64),
  source: z.string().trim().min(1).max(160),
  placement: z.string().trim().min(1).max(240),
  role: z.string().trim().min(1).max(120),
  color: PromptHexColorSchema.optional(),
  temperatureK: z.number().positive().max(25000).optional(),
  intensityIntent: z.string().trim().min(1).max(240),
  affectedIds: z.array(z.string().trim().min(1).max(100)).max(24).default([]),
  expectedCue: z.string().trim().min(1).max(320),
});
export type ModelingPracticalLight = z.infer<typeof ModelingPracticalLightSchema>;

export const ModelingColorViewIntentSchema = z.object({
  viewId: z.string().trim().min(1).max(64),
  paletteIds: z.array(z.string().trim().min(1).max(64)).max(12).default([]),
  practicalIds: z.array(z.string().trim().min(1).max(64)).max(12).default([]),
  valueGrouping: z.string().trim().min(1).max(320),
  reflectionIntent: z.string().trim().min(1).max(320).optional(),
});
export type ModelingColorViewIntent = z.infer<typeof ModelingColorViewIntentSchema>;

export const ModelingColorScriptSchema = z.object({
  intent: z.string().trim().min(1).max(400),
  tonalRelationship: z.enum([
    "warm_cool_contrast",
    "analogous",
    "monochrome_intentional",
    "high_key",
    "low_key",
    "custom",
  ]),
  palette: z.array(ModelingColorPaletteEntrySchema).min(1).max(16),
  practicals: z.array(ModelingPracticalLightSchema).max(16).optional(),
  views: z.array(ModelingColorViewIntentSchema).max(12).optional(),
});
export type ModelingColorScript = z.infer<typeof ModelingColorScriptSchema>;

export const ModelingSpatialElementSchema = z.object({
  id: z.string().trim().min(1).max(64),
  description: z.string().trim().min(1).max(400),
  placement: z.string().trim().min(1).max(240),
  moduleId: z.string().trim().min(1).max(64).optional(),
  bindingIds: z.array(z.string().trim().min(1).max(64)).max(16).optional(),
});
export type ModelingSpatialElement = z.infer<typeof ModelingSpatialElementSchema>;

export const ModelingSpatialPlaneSchema = z.object({
  intent: z.string().trim().min(1).max(400),
  elements: z.array(ModelingSpatialElementSchema).min(1).max(24),
  evidenceViews: z.array(z.string().trim().min(1).max(64)).max(12).default([]),
});
export type ModelingSpatialPlane = z.infer<typeof ModelingSpatialPlaneSchema>;

export const ModelingHorizonTransitionSchema = z.object({
  intent: z.string().trim().min(1).max(400),
  silhouette: z.string().trim().min(1).max(400),
  terrainOrSkyTransition: z.string().trim().min(1).max(400),
  aerialPerspective: z.string().trim().min(1).max(320).optional(),
  reflectionContribution: z.string().trim().min(1).max(320).optional(),
  evidenceViews: z.array(z.string().trim().min(1).max(64)).max(12).default([]),
});
export type ModelingHorizonTransition = z.infer<typeof ModelingHorizonTransitionSchema>;

export const ModelingSpatialLayersSchema = z.object({
  foreground: ModelingSpatialPlaneSchema,
  midground: ModelingSpatialPlaneSchema,
  background: ModelingSpatialPlaneSchema,
  horizonTransition: ModelingHorizonTransitionSchema,
});
export type ModelingSpatialLayers = z.infer<typeof ModelingSpatialLayersSchema>;

export const ModelingSceneBudgetEntrySchema = z.object({
  profile: z.enum(["beauty", "realtime"]),
  totalTriangles: z.number().int().nonnegative().max(50_000_000),
  heroTriangles: z.number().int().nonnegative().max(50_000_000),
  environmentTriangles: z.number().int().nonnegative().max(50_000_000),
  reserveTriangles: z.number().int().nonnegative().max(50_000_000).optional(),
  countBasis: z.enum(["evaluated", "exported"]).default("exported"),
  rationale: z.string().trim().min(1).max(320),
});
export type ModelingSceneBudgetEntry = z.infer<typeof ModelingSceneBudgetEntrySchema>;

export const ModelingCatalogBindingChannelSchema = z.enum([
  "baseColor",
  "normal",
  "roughness",
  "metallic",
  "ao",
  "orm",
  "height",
  "emissive",
  "clearcoat",
  "opacity",
  "hdri",
  "reference",
  "rig",
  "model",
]);
export type ModelingCatalogBindingChannel = z.infer<typeof ModelingCatalogBindingChannelSchema>;

export const ModelingCatalogBindingFileSchema = z.object({
  artifactId: z.string().trim().min(1).max(120).optional(),
  channel: ModelingCatalogBindingChannelSchema,
  relativePath: z.string().trim().min(1).max(400).optional(),
  sha256: Sha256Schema.optional(),
  colorSpace: z.enum(["sRGB", "linear", "Non-Color"]).optional(),
});
export type ModelingCatalogBindingFile = z.infer<typeof ModelingCatalogBindingFileSchema>;

export const ModelingCatalogBindingSchema = z.object({
  id: z.string().trim().min(1).max(64),
  kind: z.enum(["pbr_set", "hdri", "reference_image", "rig", "model"]),
  source: z.enum(["catalog", "user", "generated"]).default("catalog"),
  assetId: z.string().trim().min(1).max(120),
  packId: z.string().trim().min(1).max(120).optional(),
  usage: z.string().trim().min(1).max(240),
  license: z.string().trim().min(1).max(120).optional(),
  provenance: z.string().trim().min(1).max(240).optional(),
  digest: Sha256Schema.optional(),
  files: z.array(ModelingCatalogBindingFileSchema).max(16).optional(),
  application: z
    .object({
      rotationDeg: z.number().finite().optional(),
      exposureEv: z.number().finite().optional(),
      strength: z.number().finite().optional(),
      uvScaleMeters: z.number().positive().optional(),
    })
    .optional(),
});
export type ModelingCatalogBinding = z.infer<typeof ModelingCatalogBindingSchema>;

export const ModelingMaterialSpecSchema = z.object({
  id: z.string().trim().min(1).max(80),
  name: z.string().trim().min(1).max(140).optional(),
  targets: z.array(z.string().trim().min(1).max(100)).max(24).default([]),
  baseColor: z
    .union([PromptHexColorSchema, z.tuple([z.number(), z.number(), z.number()])])
    .optional(),
  roughness: z
    .union([
      z.number().min(0).max(1),
      z.tuple([z.number().min(0).max(1), z.number().min(0).max(1)]),
    ])
    .optional(),
  metallic: z.number().min(0).max(1).optional(),
  ior: z.number().min(1).max(3).optional(),
  sheen: z.number().min(0).max(1).optional(),
  clearcoat: z.number().min(0).max(1).optional(),
  clearcoatRoughness: z.number().min(0).max(1).optional(),
  subsurface: z.number().min(0).max(1).optional(),
  uvScaleMeters: z.number().positive().optional(),
  uvIntent: z.string().trim().min(1).max(240).optional(),
  channelBindings: z
    .array(
      z.object({
        channel: ModelingCatalogBindingChannelSchema,
        bindingId: z.string().trim().min(1).max(64),
      }),
    )
    .max(12)
    .optional(),
  finishIntent: z.string().trim().min(1).max(360).optional(),
  proceduralFallback: z
    .object({
      reason: z.string().trim().min(1).max(280),
      instructions: z.string().trim().min(1).max(400),
    })
    .optional(),
});
export type ModelingMaterialSpec = z.infer<typeof ModelingMaterialSpecSchema>;

export const ModelingGeometryPartSchema = z.object({
  id: z.string().trim().min(1).max(80),
  description: z.string().trim().min(1).max(600),
  construction: z.string().trim().min(1).max(400).optional(),
  constraints: z.array(z.string().trim().min(1).max(240)).max(16).optional(),
  moduleId: z.string().trim().min(1).max(64).optional(),
});
export type ModelingGeometryPart = z.infer<typeof ModelingGeometryPartSchema>;

export const ModelingGeometrySpecSchema = z.object({
  parts: z.array(ModelingGeometryPartSchema).max(48).default([]),
});
export type ModelingGeometrySpec = z.infer<typeof ModelingGeometrySpecSchema>;

export const ModelingOpticalPillarSchema = z.object({
  id: z.string().trim().min(1).max(80),
  requirement: z.string().trim().min(1).max(600),
  affectedIds: z.array(z.string().trim().min(1).max(100)).max(24).optional(),
  evidenceViews: z.array(z.string().trim().min(1).max(64)).max(12).optional(),
});
export type ModelingOpticalPillar = z.infer<typeof ModelingOpticalPillarSchema>;

export const ModelingHtmlHudModeSchema = z.enum([
  "clean_gallery",
  "minimal_controls",
  "debug_telemetry",
]);
export type ModelingHtmlHudMode = z.infer<typeof ModelingHtmlHudModeSchema>;

export const ModelingHtmlShowcaseSpecSchema = z.object({
  hudMode: ModelingHtmlHudModeSchema.default("clean_gallery"),
  cameraPresetIds: z.array(z.string().trim().min(1).max(80)).max(16).optional(),
  presets: z
    .array(
      z.union([
        z.string().trim().min(1).max(80),
        z.object({ id: z.string().trim().min(1).max(80) }).passthrough(),
      ]),
    )
    .max(16)
    .optional(),
  interactions: z.array(z.string().trim().min(1).max(240)).max(16).optional(),
  environmentBindingIds: z.array(z.string().trim().min(1).max(64)).max(16).optional(),
  parityChecks: z.array(z.string().trim().min(1).max(280)).max(16).optional(),
});
export type ModelingHtmlShowcaseSpec = z.infer<typeof ModelingHtmlShowcaseSpecSchema>;

const ModelingViewSchema = normalizedEnum(
  ["front", "side", "back", "top", "three_quarter", "exploded"] as const,
  {
    rear: "back",
    behind: "back",
    "3/4": "three_quarter",
    "3_4": "three_quarter",
    "three-quarter": "three_quarter",
    threequarter: "three_quarter",
    hero_34: "three_quarter",
    profile: "side",
  },
);

const ModelingDimensionsMmSchema = z.preprocess(
  (value) => {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const rec = value as Record<string, unknown>;
      const a = rec.length ?? rec.x ?? rec.l;
      const b = rec.width ?? rec.y ?? rec.w;
      const c = rec.height ?? rec.z ?? rec.h;
      if (typeof a === "number" && typeof b === "number" && typeof c === "number") {
        return [a, b, c];
      }
    }
    return value;
  },
  z.tuple([z.number().positive(), z.number().positive(), z.number().positive()]),
);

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
  dimensionsMm: ModelingDimensionsMmSchema.optional(),
  units: z.enum(["m", "cm", "mm"]).optional(),
  upAxis: z.enum(["Y", "Z"]).optional(),
  pivotOrigin: z.string().max(240).optional(),
  watertight: z.boolean().default(true),
  toleranceMm: z.number().positive().optional(),
  materials: z.array(z.string().min(1).max(160)).max(24).default([]),
  pbrMaterialSpecs: z.array(z.string().min(1).max(400)).max(24).optional(),
  materialSpecs: z.array(ModelingMaterialSpecSchema).max(48).optional(),
  colorScript: ModelingColorScriptSchema.optional(),
  spatialLayers: ModelingSpatialLayersSchema.optional(),
  sceneBudget: z.array(ModelingSceneBudgetEntrySchema).max(4).optional(),
  catalogBindings: z.array(ModelingCatalogBindingSchema).max(48).optional(),
  geometrySpec: ModelingGeometrySpecSchema.optional(),
  opticalAndPhysicsPillars: z.array(ModelingOpticalPillarSchema).max(16).optional(),
  htmlShowcaseSpec: ModelingHtmlShowcaseSpecSchema.optional(),
  uvPolicy: z.string().max(800).optional(),
  bakePolicy: ModelingBakePolicySchema.optional(),
  assemblyContract: ModelingAssemblyContractSchema.optional(),
  textureResolutionBudget: z.number().int().positive().max(8192).optional(),
  views: z.array(ModelingViewSchema).max(6).default([]),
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

export const GameArchitectureModuleSchema = z.object({
  moduleId: z.string(),
  role: z.string(),
  ownedPaths: z.array(z.string()).default([]),
  dependsOn: z.array(z.string()).default([]),
  acceptanceChecks: z.array(z.string()).default([]),
});
export type GameArchitectureModule = z.infer<typeof GameArchitectureModuleSchema>;

export const GameArchitectureContractSchema = z.object({
  autoloads: z.record(z.string(), z.string()).optional(),
  eventBusSignals: z.array(z.string()).optional(),
  inputActions: z.record(z.string(), z.array(z.string())).optional(),
  physicsLayers: z.record(z.string(), z.string()).optional(),
  audioBuses: z.array(z.string()).optional(),
  modules: z.array(GameArchitectureModuleSchema).optional(),
});
export type GameArchitectureContract = z.infer<typeof GameArchitectureContractSchema>;

export const GameCaptureActionStepSchema = z.object({
  action: z.string(),
  holdFrames: z.number().int().positive().optional(),
  waitAfterFrames: z.number().int().positive().optional(),
});
export type GameCaptureActionStep = z.infer<typeof GameCaptureActionStepSchema>;

export const GameCaptureStateSpecSchema = z.object({
  label: z.string(),
  scene: z.string().optional(),
  actions: z.array(GameCaptureActionStepSchema).optional(),
  debugCollisions: z.boolean().optional(),
  callMethod: z.string().optional(),
  expectedVisualCue: z.string().optional(),
});
export type GameCaptureStateSpec = z.infer<typeof GameCaptureStateSpecSchema>;

export const GameCatalogBindingSchema = z.object({
  id: z.string(),
  category: z.string(),
  source: z.enum(["catalog", "handoff", "user"]).default("catalog"),
  assetId: z.string(),
  usage: z.string().optional(),
  targetPath: z.string().optional(),
});
export type GameCatalogBinding = z.infer<typeof GameCatalogBindingSchema>;

export const GameInputSemanticsSchema = z.object({
  socdPolicy: z.enum(["last_input_wins", "neutral", "first_input_wins"]).optional(),
  inputBufferMs: z.number().int().nonnegative().max(500).optional(),
  coyoteTimeMs: z.number().int().nonnegative().max(500).optional(),
  autoAssistPolicy: z.enum(["none", "optional", "assisted"]).optional(),
  touchControls: z.array(z.string().min(1).max(160)).max(12).optional(),
  keyboardControls: z.array(z.string().min(1).max(160)).max(12).optional(),
});
export type GameInputSemantics = z.infer<typeof GameInputSemanticsSchema>;

export const GamePlaytestScenarioSchema = z.object({
  id: z.string().min(1).max(80),
  description: z.string().min(1).max(320),
  requiredAssertions: z.array(z.string().min(1).max(200)).max(12).default([]),
});
export type GamePlaytestScenario = z.infer<typeof GamePlaytestScenarioSchema>;

export const GameGameplayFeelContractSchema = z.object({
  inputSemantics: GameInputSemanticsSchema.optional(),
  kinematicsAndLevelMath: z.array(z.string().min(1).max(240)).max(16).optional(),
  playtestScenarios: z.array(GamePlaytestScenarioSchema).max(16).optional(),
});
export type GameGameplayFeelContract = z.infer<typeof GameGameplayFeelContractSchema>;

export const GameAssetRequirementSchema = z.object({
  id: z.string().min(1).max(80),
  kind: z.enum(["model_3d", "image", "audio", "font", "shader", "other"]),
  sourceDomain: z.enum(["modeling", "image", "video", "game", "user"]).default("game"),
  count: z.number().int().positive().max(32).default(1),
  description: z.string().min(1).max(320),
  budgetNote: z.string().max(180).optional(),
});
export type GameAssetRequirement = z.infer<typeof GameAssetRequirementSchema>;

export const GamePromptSpecSchema = z.object({
  domain: z.literal("game"),
  title: z.string().max(120).optional(),
  coreLoop: z.string().min(1).max(1200),
  dimension: z.enum(["2d", "3d"]).optional(),
  genre: z.string().max(120).optional(),
  artDirection: z.string().max(600).optional(),
  figureGroundReadability: z.string().max(400).optional(),
  numericEconomy: z.array(z.string().min(1).max(180)).max(16).optional(),
  cameraViewportSpec: z.string().max(320).optional(),
  viewportSize: z.tuple([z.number().int().positive(), z.number().int().positive()]).optional(),
  renderingMethod: z.enum(["forward_plus", "mobile", "gl_compatibility"]).optional(),
  targetPlatforms: z.array(z.string().min(1).max(48)).max(8).optional(),
  bundleBudgetKb: z.number().int().positive().max(512_000).optional(),
  forbiddenLiteralCopy: z.array(z.string().min(1).max(120)).max(24).optional(),
  symbolicMotifs: z.array(z.string().min(1).max(120)).max(24).optional(),
  gameplayFeelContract: GameGameplayFeelContractSchema.optional(),
  assetRequirements: z.array(GameAssetRequirementSchema).max(32).optional(),
  architectureContract: GameArchitectureContractSchema.optional(),
  captureStates: z.array(GameCaptureStateSpecSchema).max(16).optional(),
  catalogBindings: z.array(GameCatalogBindingSchema).max(32).optional(),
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

const VisualReviewerCheckSchema = z.object({
  id: z.string().trim().min(1).max(80),
  requirement: z.string().trim().min(1).max(480),
  sourcePointer: z.string().trim().min(1).max(120).optional(),
  evidenceViews: z.array(z.string().trim().min(1).max(80)).max(12).optional(),
});

const GameCaptureReviewerCheckSchema = VisualReviewerCheckSchema.extend({
  sourcePointer: z.string().regex(/^spec\.captureStates\[\d+\]$/),
  // Evidence references the capture label verbatim.
  evidenceViews: z.tuple([GameCaptureStateSpecSchema.shape.label]),
});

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
    paletteTokens: z.array(z.string().min(1).max(160)).max(24).optional(),
    bsdfGuidance: z.array(z.string().min(1).max(240)).max(16).default([]),
    lightingSetup: z.string().max(1600).optional(),
    compositorLook: z.string().max(260).optional(),
    assetRoute: z.string().max(120).optional(),
    animationPlan: z.string().max(2400).optional(),
    clayVsRender: z.string().max(320).optional(),
    bakePolicy: z.string().max(800).optional(),
    guidanceSections: z
      .array(
        z.object({
          id: z.string().trim().min(1).max(64),
          sourcePointers: z.array(z.string().trim().min(1).max(120)).max(8).default([]),
          instructions: z.array(z.string().trim().min(1).max(600)).max(32),
        }),
      )
      .max(16)
      .optional(),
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
    dimension: z.enum(["2d", "3d"]).optional(),
    viewportSize: z.tuple([z.number().int().positive(), z.number().int().positive()]).optional(),
    renderingMethod: z.enum(["forward_plus", "mobile", "gl_compatibility"]).optional(),
    autoloads: z.record(z.string(), z.string()).optional(),
    inputActions: z.record(z.string(), z.array(z.string())).optional(),
    physicsLayers: z.record(z.string(), z.string()).optional(),
    captureStates: z.array(z.string()).max(16).optional(),
    antiDriftNegatives: z.array(z.string()).max(32).optional(),
  }),
  forWebGame: z
    .object({
      renderer: z.enum(["threejs", "canvas2d", "webgl2"]).optional(),
      targetPlatforms: z.array(z.string().min(1).max(48)).max(8).optional(),
      bundleBudgetKb: z.number().int().positive().max(512_000).optional(),
      viewportSize: z.tuple([z.number().int().positive(), z.number().int().positive()]).optional(),
      inputSemantics: GameInputSemanticsSchema.optional(),
      kinematicsAndLevelMath: z.array(z.string().min(1).max(240)).max(16).optional(),
      forbiddenLiteralCopy: z.array(z.string().min(1).max(120)).max(24).optional(),
      symbolicMotifs: z.array(z.string().min(1).max(120)).max(24).optional(),
      assetRequirements: z.array(GameAssetRequirementSchema).max(32).optional(),
      gameFeelTokens: z.array(z.string().min(1).max(180)).max(16).optional(),
      playerControls: z.array(z.string().min(1).max(160)).max(16).optional(),
      winConditions: z.array(z.string().min(1).max(200)).max(8).optional(),
      antiDriftNegatives: z.array(z.string()).max(32).optional(),
    })
    .optional(),
  forVisualReviewer: z
    .array(z.string().min(1).max(VISUAL_REVIEW_CHECK_MAX_CHARS))
    .max(VISUAL_REVIEW_CHECK_MAX_COUNT)
    .default([]),
  forVisualReviewerChecks: z
    .array(z.union([GameCaptureReviewerCheckSchema, VisualReviewerCheckSchema]))
    .max(32)
    .optional(),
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
