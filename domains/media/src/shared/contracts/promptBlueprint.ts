import { z } from "zod";
import {
  ColorScriptActSchema,
  EntityLedgerEntrySchema,
  GenreGrammarSchema,
} from "../../../../../platform/contracts/prompt.js";

export const ReferenceImageRoleSchema = z.enum([
  "edit_target",
  "style_reference",
  "layout_skeleton",
  "identity_truth",
  "prop_sheet",
  "texture_anchor",
  "pacing_video",
  "first_frame",
  "last_frame",
  "tension_keyframe",
]);
export type ReferenceImageRole = z.infer<typeof ReferenceImageRoleSchema>;

export const ReferenceImageInputSchema = z
  .object({
    sourcePath: z.string().min(1).max(500).optional(),
    assetId: z.string().min(1).max(64).optional(),
    styleAnchorId: z.string().min(1).max(64).optional(),
    /** Existing project or shot ReferenceArtifact ID registered via import_reference / generate_reference. */
    referenceId: z.string().min(1).max(64).optional(),
    role: ReferenceImageRoleSchema,
    /** Explicit cell address when referencing a 3x3 contact sheet / gallery (e.g. "row2_col3" or "07"). */
    gridCell: z.string().min(1).max(32).optional(),
    label: z.string().min(1).max(80).optional(),
    notes: z.string().max(300).optional(),
  })
  .refine(
    (entry) =>
      Boolean(entry.sourcePath || entry.assetId || entry.styleAnchorId || entry.referenceId),
    "Reference image must supply sourcePath, assetId, styleAnchorId, or referenceId.",
  );
export type ReferenceImageInput = z.infer<typeof ReferenceImageInputSchema>;

export const AppliedReferenceSchema = z.object({
  role: ReferenceImageRoleSchema,
  resolvedPath: z.string().min(1),
  label: z.string().optional(),
  gridCell: z.string().optional(),
});
export type AppliedReference = z.infer<typeof AppliedReferenceSchema>;

export const DroppedReferenceSchema = z.object({
  role: ReferenceImageRoleSchema,
  label: z.string().optional(),
  reason: z.string().min(1),
});
export type DroppedReference = z.infer<typeof DroppedReferenceSchema>;

export const StyleBibleEntityTruthSchema = z.object({
  id: z.string().min(1).max(64),
  description: z.string().min(1).max(400),
  forbiddenEffects: z.array(z.string().min(1).max(120)).max(16).default([]),
});
export type StyleBibleEntityTruth = z.infer<typeof StyleBibleEntityTruthSchema>;

const StyleBibleHexColorSchema = z.string().regex(/^#[0-9a-fA-F]{6}$/);

export const StyleBibleSchema = z.object({
  worldMedium: z.string().max(600).optional(),
  thematicLens: z.string().max(240).optional(),
  genreGrammar: z.array(GenreGrammarSchema).max(6).optional(),
  palette: z.array(z.string().min(1).max(40)).max(12).optional(),
  semanticColorPairs: z
    .record(
      z.string().min(1).max(40),
      z.union([
        StyleBibleHexColorSchema,
        z.tuple([StyleBibleHexColorSchema, StyleBibleHexColorSchema]),
      ]),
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
  soundPalette: z.string().max(300).optional(),
  colorScript: z.array(ColorScriptActSchema).max(12).optional(),
  entityTruths: z.array(StyleBibleEntityTruthSchema).max(16).optional(),
  entityLedger: z.array(EntityLedgerEntrySchema).max(24).optional(),
  forbiddenPatterns: z.array(z.string().min(1).max(160)).max(32).optional(),
  antiDriftNegatives: z.array(z.string().min(1).max(160)).max(32).optional(),
  notes: z.string().max(1200).optional(),
});
export type StyleBible = z.infer<typeof StyleBibleSchema>;

export const PromptLintIssueSchema = z.object({
  code: z.string().min(1).max(64),
  severity: z.enum(["error", "warning"]),
  field: z.string().min(1).max(120),
  message: z.string().min(1).max(400),
  suggestedFix: z.string().min(1).max(400),
});
export type PromptLintIssue = z.infer<typeof PromptLintIssueSchema>;

export const TargetModelModeSchema = z.enum([
  "full_ref",
  "first_last_frame",
  "single_i2v",
  "image_t2i",
  "image_edit",
  "remotion_code",
]);
export type TargetModelMode = z.infer<typeof TargetModelModeSchema>;

export const SeriesQuotaSchema = z.object({
  count: z.number().int().min(2).max(24).default(9),
  closeups: z.number().int().nonnegative().optional(),
  mediums: z.number().int().nonnegative().optional(),
  wides: z.number().int().nonnegative().optional(),
  subjectHeightPctRange: z
    .tuple([z.number().min(10).max(95), z.number().min(10).max(95)])
    .optional(),
  maxSimilarPoses: z.number().int().min(1).max(6).default(2),
  canaryPages: z.array(z.number().int().min(1).max(24)).max(12).optional(),
});
export type SeriesQuota = z.infer<typeof SeriesQuotaSchema>;

export const StaticVisualBlueprintSchema = z.object({
  track: z.literal("static_visual"),
  subjectTruth: z.string().min(1).max(1200),
  styleSkin: z.string().max(400).optional(),
  styleAnchorId: z.string().min(1).max(64).optional(),
  /** Optional HTML image-template preset ID; compiler auto-extracts [data-fit] safe zones. */
  imageTemplateId: z.string().min(1).max(64).optional(),
  layoutSkeletonId: z.string().min(1).max(64).optional(),
  aspectRatio: z.string().max(24).optional(),
  language: z.string().max(32).optional(),
  textPolicy: z.enum(["no_text_in_image", "allow_exact_copy"]).default("no_text_in_image"),
  exactCopy: z.array(z.string().min(1).max(200)).max(12).optional(),
  referenceImages: z.array(ReferenceImageInputSchema).max(8).optional(),
  /** Optional style IDs from examples/style-packs/static-visual/anti-collapse.json (opt-in). */
  antiCollapseStyleIds: z.array(z.string().min(1).max(64)).max(6).optional(),
  seriesQuota: SeriesQuotaSchema.optional(),
  customNegatives: z.array(z.string().min(1).max(160)).max(24).optional(),
  targetModelMode: TargetModelModeSchema.default("image_t2i"),
});
export type StaticVisualBlueprint = z.infer<typeof StaticVisualBlueprintSchema>;

export const ImpactMacroIdSchema = z.enum([
  "light",
  "heavy",
  "impact_lv1",
  "impact_lv2",
  "impact_lv3",
  "ultimate",
]);
export type ImpactMacroId = z.infer<typeof ImpactMacroIdSchema>;

export const CinematicStyleSkinIdSchema = z.enum([
  "cinematic_realism",
  "ink_wash",
  "oil_2d",
  "pop_comic",
  "epic_documentary",
]);
export type CinematicStyleSkinId = z.infer<typeof CinematicStyleSkinIdSchema>;

export const EntityBoundarySchema = z.object({
  id: z.string().min(1).max(64),
  label: z.string().min(1).max(100),
  noBodyEffects: z.boolean().default(true),
  allowedTriggerSources: z.array(z.string().min(1).max(120)).max(8).default([]),
  effectMix: z.string().max(200).optional(),
  notes: z.string().max(300).optional(),
});
export type EntityBoundary = z.infer<typeof EntityBoundarySchema>;

export const CinematicShotSegmentSchema = z.object({
  id: z.string().min(1).max(48).optional(),
  timeRange: z.string().min(1).max(40),
  title: z.string().min(1).max(80).optional(),
  cameraRule: z.string().min(1).max(600),
  actionAndImpact: z.string().min(1).max(1000),
  impactMacro: ImpactMacroIdSchema.optional(),
  environmentFeedback: z.string().max(600).optional(),
  irreversibleDamageNote: z.string().max(240).optional(),
});
export type CinematicShotSegment = z.infer<typeof CinematicShotSegmentSchema>;

export const CinematicMotionBlueprintSchema = z.object({
  track: z.literal("cinematic_motion"),
  title: z.string().max(120).optional(),
  totalDurationSec: z.number().positive().max(180).optional(),
  /** Optional example action skin from examples/style-packs/cinematic-motion/impact-macros.json. Leave omitted for a style-neutral baseline. */
  styleSkin: CinematicStyleSkinIdSchema.optional(),
  /** Explicitly opt in to loading optional camera-and-physics.json boilerplate catalogs and baseVideoNegatives. Defaults to false (zero pack reads). */
  includeActionPackCatalogs: z.boolean().optional(),
  cameraSpec: z.string().max(400).optional(),
  paletteRule: z.string().max(300).optional(),
  safetyProtocolId: z.string().min(1).max(64).optional(),
  entityBoundaries: z.array(EntityBoundarySchema).max(12).optional(),
  sceneLock: z.string().max(800).optional(),
  /** Optional tension-keyframe fast->slow->fast I2V pattern ID from tension-i2v-patterns.json. */
  tensionI2vPatternId: z.string().min(1).max(64).optional(),
  segments: z.array(CinematicShotSegmentSchema).min(1).max(20),
  referenceImages: z.array(ReferenceImageInputSchema).max(8).optional(),
  customNegatives: z.array(z.string().min(1).max(160)).max(32).optional(),
  targetModelMode: TargetModelModeSchema.default("full_ref"),
});
export type CinematicMotionBlueprint = z.infer<typeof CinematicMotionBlueprintSchema>;

export const PromptBlueprintInputSchema = z.discriminatedUnion("track", [
  StaticVisualBlueprintSchema,
  CinematicMotionBlueprintSchema,
]);
export type PromptBlueprintInput = z.infer<typeof PromptBlueprintInputSchema>;

export const CompiledPromptResultSchema = z.object({
  track: z.enum(["static_visual", "cinematic_motion"]),
  targetModelMode: TargetModelModeSchema,
  prompt: z.string().min(1).max(8000),
  negativePrompt: z.string().max(2500),
  referenceImages: z.array(ReferenceImageInputSchema).default([]),
  lintIssues: z.array(PromptLintIssueSchema).default([]),
  metadata: z.record(z.string(), z.unknown()).default({}),
});
export type CompiledPromptResult = z.infer<typeof CompiledPromptResultSchema>;
