import { z } from "zod";
import {
  PromptShotScaleSchema,
  VideoCameraMoveSchema,
  VideoVisualDriverSchema,
} from "../../../../../platform/contracts/prompt.js";
import { ShotIdSchema } from "./ids.js";
import {
  AudioSilenceRangeSchema,
  BpmCandidateSchema,
  StructureGrammarSchema,
  ThemeOverridesSchema,
  TransitionTypeSchema,
} from "./project.js";
import { VisualTokenSummarySchema } from "./reference.js";

export const IntraShotRevealEventSchema = z.object({
  tOffsetSec: z.number().nonnegative(),
  regionHint: z.string().min(1).max(80),
  dominantHueChange: z.string().max(40).optional(),
  edgeSharpness: z.number().min(0).max(1),
  attackFrames: z.number().int().min(1).max(120).optional(),
  areaDeltaRatio: z.number().min(0).max(1),
});
export type IntraShotRevealEvent = z.infer<typeof IntraShotRevealEventSchema>;

export const RevealFidelityReportSchema = z.object({
  activationCurveCorrelation: z.number().min(-1).max(1),
  edgeSharpnessRef: z.number().min(0).max(1),
  edgeSharpnessCandidate: z.number().min(0).max(1),
  edgeSharpnessMatch: z.number().min(0).max(1),
  discreteStepCountRef: z.number().int().nonnegative(),
  discreteStepCountCandidate: z.number().int().nonnegative(),
  stepCountDelta: z.number().int().nonnegative(),
  score: z.number().min(0).max(100),
  warning: z.string().max(240).optional(),
});
export type RevealFidelityReport = z.infer<typeof RevealFidelityReportSchema>;

export const ReferenceBoundarySourceSchema = z.enum([
  "scdet",
  "uniform_fallback",
  "motion_peak",
  "manual",
]);
export type ReferenceBoundarySource = z.infer<typeof ReferenceBoundarySourceSchema>;

export const ReferenceKeyframePathsSchema = z.object({
  first: z.string().min(1),
  mid: z.string().min(1),
  last: z.string().min(1),
});
export type ReferenceKeyframePaths = z.infer<typeof ReferenceKeyframePathsSchema>;

export const ReferenceSegmentMotionSchema = z.object({
  avgEnergy: z.number().min(0).max(100),
  peakEnergy: z.number().min(0).max(100),
  peakTimeSec: z.number().nonnegative(),
  pacingHint: z.enum(["calm", "moderate", "energetic"]),
  hasFreeze: z.boolean().default(false),
  cutScore: z.number().nonnegative().optional(),
});
export type ReferenceSegmentMotion = z.infer<typeof ReferenceSegmentMotionSchema>;

export const ReferenceSuggestedDriverSchema = z.enum([
  "reference_guided_code",
  "code_only",
  "diffusion_i2v",
  "diffusion_first_last",
  "diffusion_full_ref",
]);
export type ReferenceSuggestedDriver = z.infer<typeof ReferenceSuggestedDriverSchema>;

export const ReferenceSegmentSemanticHintsSchema = z.object({
  shotScale: PromptShotScaleSchema.optional(),
  cameraMove: VideoCameraMoveSchema.optional(),
  cameraAngle: z
    .enum(["eye_level", "low_angle", "high_angle", "dutch", "over_shoulder", "birds_eye"])
    .optional(),
  transitionIn: TransitionTypeSchema.optional(),
  subjectSummary: z.string().max(400).optional(),
  layoutNotes: z.string().max(400).optional(),
  typographyNotes: z.string().max(300).optional(),
  moodNotes: z.string().max(240).optional(),
  structureGrammar: StructureGrammarSchema.optional(),
  intraShotRevealEvents: z.array(IntraShotRevealEventSchema).max(24).optional(),
});
export type ReferenceSegmentSemanticHints = z.infer<typeof ReferenceSegmentSemanticHintsSchema>;

export const ReferenceSegmentSchema = z.object({
  index: z.number().int().nonnegative(),
  segmentId: z.string().min(1).max(64),
  startSec: z.number().nonnegative(),
  endSec: z.number().positive(),
  durationSec: z.number().positive(),
  startFrame: z.number().int().nonnegative(),
  endFrame: z.number().int().positive(),
  durationInFrames: z.number().int().positive(),
  boundarySource: ReferenceBoundarySourceSchema,
  keyframePaths: ReferenceKeyframePathsSchema,
  visualTokens: VisualTokenSummarySchema,
  motion: ReferenceSegmentMotionSchema,
  suggestedDriver: ReferenceSuggestedDriverSchema,
  semanticHints: ReferenceSegmentSemanticHintsSchema.optional(),
  intraShotStripPath: z.string().min(1).optional(),
  detectedStructureGrammar: StructureGrammarSchema.optional(),
  intraShotRevealEvents: z.array(IntraShotRevealEventSchema).max(24).optional(),
  revealEdgeSharpness: z.number().min(0).max(1).optional(),
});
export type ReferenceSegment = z.infer<typeof ReferenceSegmentSchema>;

export const ReferenceAudioSummarySchema = z.object({
  extractedAudioAssetId: z.string().min(1).optional(),
  estimatedBpm: z.number().nonnegative().optional(),
  bpmConfidence: z.number().min(0).max(1).optional(),
  bpmCandidates: z.array(BpmCandidateSchema).optional(),
  beatPhaseSec: z.number().nonnegative().optional(),
  beatGridFrames: z.array(z.number().int().nonnegative()).optional(),
  analysisMethod: z.string().min(1).max(64).optional(),
  beatFrames: z.array(z.number().int().nonnegative()).default([]),
  dropFrames: z.array(z.number().int().nonnegative()).default([]),
  silenceRanges: z.array(AudioSilenceRangeSchema).default([]),
  asrCaptionsAssetId: z.string().min(1).optional(),
  asrCaptionCount: z.number().int().nonnegative().optional(),
});
export type ReferenceAudioSummary = z.infer<typeof ReferenceAudioSummarySchema>;

export const ReferenceBreakdownProbeSchema = z.object({
  durationSec: z.number().positive(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  fps: z.number().positive(),
  nbFrames: z.number().int().positive(),
  aspectRatio: z.string().min(1),
  hasAudio: z.boolean(),
});
export type ReferenceBreakdownProbe = z.infer<typeof ReferenceBreakdownProbeSchema>;

export const ReferenceBreakdownSchema = z.object({
  schemaVersion: z.literal(1).default(1),
  breakdownId: z.string().min(1).max(64),
  sourceAssetId: z.string().min(1).max(64).optional(),
  sourcePath: z.string().min(1),
  sourceSha256: z.string().length(64),
  createdAt: z.string(),
  probe: ReferenceBreakdownProbeSchema,
  sceneThreshold: z.number().positive(),
  segments: z.array(ReferenceSegmentSchema).min(1).max(64),
  contactSheetPath: z.string().min(1),
  contactSheetSha256: z.string().length(64),
  globalVisualTokens: VisualTokenSummarySchema,
  suggestedThemeOverrides: ThemeOverridesSchema.optional(),
  audioSummary: ReferenceAudioSummarySchema.optional(),
  motionSamples: z
    .array(
      z.object({
        timeSec: z.number().nonnegative(),
        energy: z.number().min(0).max(100),
      }),
    )
    .default([]),
  unverifiedItems: z.array(z.string()).default([]),
});
export type ReferenceBreakdown = z.infer<typeof ReferenceBreakdownSchema>;

export const ReplicationTrackModeSchema = z.enum(["code", "diffusion", "hybrid"]);
export type ReplicationTrackMode = z.infer<typeof ReplicationTrackModeSchema>;

export const ReferenceReplicationSegmentAnnotationSchema = z.object({
  segmentId: z.string().min(1).max(64),
  visualDriver: VideoVisualDriverSchema.optional(),
  title: z.string().min(1).max(100).optional(),
  prompt: z.string().max(4000).optional(),
  negativePrompt: z.string().max(1500).optional(),
  model: z.string().trim().min(1).max(160).optional(),
  aspectRatio: z.string().trim().min(1).max(32).optional(),
  resolution: z.enum(["480p", "720p", "1080p", "4k"]).optional(),
  stage: z.enum(["draft", "final"]).optional(),
  enableAudio: z.boolean().optional(),
  noWatermark: z.boolean().optional(),
  hdr: z.enum(["none", "hdr"]).optional(),
  workflowId: z.string().trim().min(1).max(120).optional(),
  seed: z.number().int().optional(),
  semanticHints: ReferenceSegmentSemanticHintsSchema.optional(),
});
export type ReferenceReplicationSegmentAnnotation = z.infer<
  typeof ReferenceReplicationSegmentAnnotationSchema
>;

export const ReferenceDiffusionShotPlanSchema = z.object({
  shotId: ShotIdSchema,
  segmentId: z.string().min(1).max(64),
  providerId: z.string().min(1).max(64).optional(),
  model: z.string().trim().min(1).max(160).optional(),
  videoMode: z.enum(["t2v", "i2v", "first_last", "full_ref"]),
  durationSec: z.number().positive(),
  aspectRatio: z.string().trim().min(1).max(32).optional(),
  resolution: z.enum(["480p", "720p", "1080p", "4k"]).default("480p"),
  stage: z.enum(["draft", "final"]).default("draft"),
  enableAudio: z.boolean().optional(),
  noWatermark: z.boolean().optional(),
  hdr: z.enum(["none", "hdr"]).optional(),
  workflowId: z.string().trim().min(1).max(120).optional(),
  seed: z.number().int().optional(),
  positivePrompt: z.string().min(1),
  negativePrompt: z.string().optional(),
  referenceBindings: z.record(z.string(), z.string()),
  pacingVideoAssetId: z.string().min(1).optional(),
  pacingVideoPath: z.string().min(1).optional(),
  warnings: z.array(z.string()).default([]),
});
export type ReferenceDiffusionShotPlan = z.infer<typeof ReferenceDiffusionShotPlanSchema>;

export const ReferenceReplicationDraftSchema = z.object({
  schemaVersion: z.literal(1).default(1),
  draftId: z.string().min(1).max(64),
  breakdownId: z.string().min(1).max(64),
  mode: ReplicationTrackModeSchema,
  createdAt: z.string(),
  draftJsonPath: z.string().min(1),
  codeGuidePath: z.string().min(1).optional(),
  compiledDiffusionPath: z.string().min(1).optional(),
  storyboardDraft: z.record(z.string(), z.unknown()),
  registeredReferenceIds: z.array(z.string()).default([]),
  diffusionPlan: z.array(ReferenceDiffusionShotPlanSchema).default([]),
  appliedToStoryboard: z.boolean().default(false),
  warnings: z.array(z.string()).default([]),
});
export type ReferenceReplicationDraft = z.infer<typeof ReferenceReplicationDraftSchema>;

export const VideoSequenceSegmentCompareSchema = z.object({
  segmentId: z.string().min(1).max(64),
  referenceMidSec: z.number().nonnegative(),
  candidateMidSec: z.number().nonnegative(),
  colorHarmonyScore: z.number().min(0).max(100),
  lumaDelta: z.number().min(-255).max(255),
  contrastDelta: z.number().min(-100).max(100),
  layoutSimilarity: z.number().min(0).max(100),
  overallAlignmentHint: z.enum(["strong", "moderate", "divergent"]),
  revealFidelity: RevealFidelityReportSchema.optional(),
});
export type VideoSequenceSegmentCompare = z.infer<typeof VideoSequenceSegmentCompareSchema>;

export const VideoSequenceCompareReportSchema = z.object({
  schemaVersion: z.literal(1).default(1),
  comparisonId: z.string().min(1).max(64),
  breakdownId: z.string().min(1).max(64).optional(),
  referenceVideoPath: z.string().min(1),
  candidateVideoPath: z.string().min(1),
  durationDeltaSec: z.number(),
  referenceDurationSec: z.number().positive(),
  candidateDurationSec: z.number().positive(),
  referenceCutCount: z.number().int().nonnegative(),
  candidateCutCount: z.number().int().nonnegative(),
  segmentCountMatch: z.boolean(),
  avgCutErrorMs: z.number().nonnegative().optional(),
  colorHarmonyScore: z.number().min(0).max(100),
  layoutSimilarity: z.number().min(0).max(100),
  lumaDelta: z.number().min(-255).max(255),
  contrastDelta: z.number().min(-100).max(100),
  motionCurveCorrelation: z.number().min(-1).max(1),
  pacingMatch: z.boolean(),
  overallScore: z.number().min(0).max(100),
  overallAlignmentHint: z.enum(["strong", "moderate", "divergent"]),
  segments: z.array(VideoSequenceSegmentCompareSchema),
  revealFidelity: RevealFidelityReportSchema.optional(),
  comparisonStripPath: z.string().min(1),
  advisoryNotes: z.array(z.string()).default([]),
  createdAt: z.string(),
});
export type VideoSequenceCompareReport = z.infer<typeof VideoSequenceCompareReportSchema>;
