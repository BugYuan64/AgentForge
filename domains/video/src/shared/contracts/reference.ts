import { z } from "zod";
import { ShotIdSchema } from "./ids.js";
import {
  AppliedReferenceSchema,
  DroppedReferenceSchema,
  PromptLintIssueSchema,
  ReferenceImageRoleSchema,
} from "./promptBlueprint.js";

export const ReferenceScopeSchema = z.enum(["project", "shot"]);
export type ReferenceScope = z.infer<typeof ReferenceScopeSchema>;

/** Unified reference role combining canonical PromptBlueprint roles with legacy roles for backward compatibility. */
export const ReferenceRoleSchema = z.enum([
  ...ReferenceImageRoleSchema.options,
  "style_anchor",
  "motion_anchor",
  "backdrop_candidate",
]);
export type ReferenceRole = z.infer<typeof ReferenceRoleSchema>;

export const MotionSampleSchema = z.object({
  timeSec: z.number().nonnegative(),
  meanLuma: z.number().min(0).max(255),
  motionEnergy: z.number().min(0).max(100),
});
export type MotionSample = z.infer<typeof MotionSampleSchema>;

export const VisualTokenSummarySchema = z.object({
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  aspectRatio: z.string().min(1),
  dominantColors: z
    .array(z.string().regex(/^#[0-9a-fA-F]{6}$/))
    .min(1)
    .max(8),
  suggestedBackgroundHex: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  suggestedAccentHex: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  polarity: z.enum(["dark", "light"]),
  meanLuma: z.number().min(0).max(255),
  contrastScore: z.number().min(0).max(100),
  /** 3x3 normalized visual energy / detail occupancy grid (row-major, 9 values in 0..100). */
  compositionGrid3x3: z.array(z.number().min(0).max(100)).length(9),
  focalRegion: z.enum([
    "top-left",
    "top-center",
    "top-right",
    "middle-left",
    "center",
    "middle-right",
    "bottom-left",
    "bottom-center",
    "bottom-right",
  ]),
  motionSummary: z
    .object({
      durationSec: z.number().nonnegative(),
      averageMotionEnergy: z.number().min(0).max(100),
      peakMotionTimeSec: z.number().nonnegative(),
      pacingHint: z.enum(["calm", "moderate", "energetic"]),
      samples: z.array(MotionSampleSchema),
    })
    .optional(),
});
export type VisualTokenSummary = z.infer<typeof VisualTokenSummarySchema>;

export const ReferenceArtifactSchema = z
  .object({
    id: z.string().min(1).max(64),
    scope: ReferenceScopeSchema.default("shot"),
    shotId: ShotIdSchema.optional(),
    role: ReferenceRoleSchema.default("style_anchor"),
    mediaKind: z.enum(["image", "video"]),
    providerId: z.string().min(1).max(64),
    model: z.string().max(120).optional(),
    prompt: z.string().max(8000).optional(),
    revisedPrompt: z.string().max(8000).optional(),
    seed: z.number().int().optional(),
    appliedReferences: z.array(AppliedReferenceSchema).optional(),
    droppedReferences: z.array(DroppedReferenceSchema).optional(),
    lintIssues: z.array(PromptLintIssueSchema).optional(),
    relativePath: z.string().min(1),
    previewImageRelativePath: z.string().min(1),
    keyframeRelativePaths: z.array(z.string().min(1)).default([]),
    sha256: z.string().length(64),
    bytes: z.number().int().nonnegative(),
    visualTokens: VisualTokenSummarySchema,
    promotedAssetId: z.string().min(1).optional(),
    boundShotProp: z.string().min(1).optional(),
    notes: z.string().max(400).optional(),
    createdAt: z.string(),
  })
  .superRefine((artifact, ctx) => {
    if (artifact.scope === "shot" && !artifact.shotId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["shotId"],
        message:
          "Shot-scoped references require a shotId (set scope='project' for project-level references).",
      });
    }
  });
export type ReferenceArtifact = z.infer<typeof ReferenceArtifactSchema>;

export const ReferenceDelegationSchema = z.object({
  status: z.literal("delegate_to_brain"),
  path: z.literal("brain_builtin_agent"),
  providerId: z.string().min(1),
  fallbackProviders: z.array(z.string().min(1)).optional(),
  scope: ReferenceScopeSchema.default("shot"),
  shotId: ShotIdSchema.optional(),
  instruction: z.string().min(1),
  request: z.record(z.string(), z.unknown()),
  appliedReferences: z.array(AppliedReferenceSchema).optional(),
  droppedReferences: z.array(DroppedReferenceSchema).optional(),
  lintIssues: z.array(PromptLintIssueSchema).optional(),
  nextTool: z.literal("import_reference"),
  nextArgumentsTemplate: z.record(z.string(), z.unknown()),
});
export type ReferenceDelegation = z.infer<typeof ReferenceDelegationSchema>;

export const VisualAlignmentMetricsSchema = z.object({
  colorHarmonyScore: z.number().min(0).max(100),
  lumaDelta: z.number().min(-255).max(255),
  contrastDelta: z.number().min(-100).max(100),
  layoutSimilarity: z.number().min(0).max(100),
  evaluationMode: z.enum(["full_frame", "atmosphere_backdrop"]).optional(),
  overallAlignmentHint: z.enum(["strong", "moderate", "divergent"]),
  advisoryNote: z.string().min(1),
});
export type VisualAlignmentMetrics = z.infer<typeof VisualAlignmentMetricsSchema>;

export const VisualComparisonReportSchema = z.object({
  comparisonId: z.string().min(1).max(64),
  projectId: z.string().min(1),
  shotId: ShotIdSchema,
  referenceId: z.string().min(1).max(64),
  frame: z.number().int().nonnegative(),
  renderedStillRelativePath: z.string().min(1),
  referenceImageRelativePath: z.string().min(1),
  comparisonImageRelativePath: z.string().min(1),
  renderedTokens: VisualTokenSummarySchema,
  referenceTokens: VisualTokenSummarySchema,
  metrics: VisualAlignmentMetricsSchema,
  createdAt: z.string(),
});
export type VisualComparisonReport = z.infer<typeof VisualComparisonReportSchema>;
