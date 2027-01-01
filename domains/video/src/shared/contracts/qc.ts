import { z } from "zod";
import {
  ReviewOutcomeClassSchema,
  RoleProvenanceSummarySchema,
} from "../../../../../platform/contracts/index.js";

export const QcStateSchema = z.enum(["passed", "failed", "stale", "error"]);
export type QcState = z.infer<typeof QcStateSchema>;

export const MediaProbeSchema = z.object({
  durationSec: z.number().nonnegative(),
  width: z.number().int().nonnegative(),
  height: z.number().int().nonnegative(),
  fps: z.number().nonnegative(),
  nbFrames: z.number().int().nonnegative().optional(),
  videoCodec: z.string(),
  sampleAspectRatio: z.string().optional(),
  pixFmt: z.string().optional(),
  colorSpace: z.string().optional(),
  colorRange: z.string().optional(),
  colorPrimaries: z.string().optional(),
  colorTransfer: z.string().optional(),
  hasAudio: z.boolean(),
  audioCodec: z.string().optional(),
  audioSampleRate: z.number().int().positive().optional(),
  bitRate: z.number().nonnegative().optional(),
  fileBytes: z.number().int().nonnegative(),
});
export type MediaProbe = z.infer<typeof MediaProbeSchema>;

export const QcCheckResultSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  passed: z.boolean(),
  severity: z.enum(["blocking", "warning"]),
  expected: z.string(),
  actual: z.string(),
  message: z.string(),
});
export type QcCheckResult = z.infer<typeof QcCheckResultSchema>;

export const CrossShotStyleDriftSchema = z.object({
  sampledShotIds: z.array(z.string()),
  outlierShotIds: z.array(z.string()),
  maxDriftScore: z.number().nonnegative(),
  medianContrast: z.number().nonnegative(),
  medianSaturation: z.number().nonnegative(),
  medianEdgeDensity: z.number().nonnegative(),
  passed: z.boolean(),
});
export type CrossShotStyleDrift = z.infer<typeof CrossShotStyleDriftSchema>;

export const IntraShotProgressionStripSchema = z.object({
  shotId: z.string().min(1),
  relativePath: z.string().min(1),
});
export type IntraShotProgressionStrip = z.infer<typeof IntraShotProgressionStripSchema>;

export const TripleReviewSheetsSchema = z.object({
  openingStripRelativePath: z.string().min(1).optional(),
  continuitySheetRelativePath: z.string().min(1).optional(),
  dropClimaxStripRelativePath: z.string().min(1).optional(),
  intraShotProgressionStrips: z.array(IntraShotProgressionStripSchema).optional(),
});
export type TripleReviewSheets = z.infer<typeof TripleReviewSheetsSchema>;

export const DeliveryGateStatusSchema = z.enum([
  "delivery_approved",
  "approved_with_role_bypass_warning",
  "pending_visual_review",
  "visual_review_failed",
  "tech_qc_failed",
  "stale",
]);
export type DeliveryGateStatus = z.infer<typeof DeliveryGateStatusSchema>;

export const QcReportSchema = z.object({
  qcId: z.string().min(1),
  projectId: z.string().min(1),
  projectRevision: z.number().int().min(1),
  contentHash: z.string().length(64),
  videoRelativePath: z.string().min(1),
  videoSha256: z.string().length(64),
  expectedWidth: z.number().int().positive(),
  expectedHeight: z.number().int().positive(),
  expectedFps: z.number().int().positive(),
  expectedFrames: z.number().int().positive().optional(),
  expectedDurationSec: z.number().positive(),
  requireAudio: z.boolean(),
  probe: MediaProbeSchema,
  blackFrameRatio: z.number().min(0).max(1),
  silentRatio: z.number().min(0).max(1).optional(),
  loudnessLufs: z.number().finite().optional(),
  truePeakDbtp: z.number().finite().optional(),
  contactSheetRelativePath: z.string().min(1),
  contactSheetSha256: z.string().length(64),
  keyframeRelativePaths: z.array(z.string()),
  tailHoldKeyframeRelativePath: z.string().min(1).optional(),
  tripleReviewSheets: TripleReviewSheetsSchema.optional(),
  crossShotStyleDrift: CrossShotStyleDriftSchema.optional(),
  highMotionRiskShotIds: z.array(z.string().min(1)).optional(),
  checks: z.array(QcCheckResultSchema),
  state: QcStateSchema,
  unverifiedItems: z.array(z.string()),
  createdAt: z.string(),
});
export type QcReport = z.infer<typeof QcReportSchema>;

export const QcShowResultSchema = z.object({
  recordedState: QcStateSchema,
  effectiveState: QcStateSchema,
  validForCurrentProject: z.boolean(),
  staleReason: z.string().optional(),
  report: QcReportSchema,
});
export type QcShowResult = z.infer<typeof QcShowResultSchema>;

export const ReportArtifactRefSchema = z.object({
  name: z.string().min(1),
  relativePath: z.string().min(1),
  bytes: z.number().int().nonnegative(),
  sha256: z.string().length(64),
});
export type ReportArtifactRef = z.infer<typeof ReportArtifactRefSchema>;

export const ReportChangeItemSchema = z.object({
  path: z.string().min(1),
  kind: z.enum(["storyboard", "custom_shot", "asset", "render"]),
  sha256: z.string().length(64),
  bytes: z.number().int().nonnegative(),
});

export const ReviewReportPackageSchema = z.object({
  reportId: z.string().min(1),
  projectId: z.string().min(1),
  projectName: z.string().min(1),
  projectRevision: z.number().int().min(1),
  contentHash: z.string().length(64),
  recordedState: z.enum(["passed", "failed", "unverified", "stale"]),
  effectiveState: z.enum(["passed", "failed", "unverified", "stale"]),
  deliveryGateStatus: DeliveryGateStatusSchema.optional(),
  reviewOutcomeClass: ReviewOutcomeClassSchema.optional(),
  validForCurrentProject: z.boolean(),
  staleOrTamperReason: z.string().optional(),
  reviewSheets: TripleReviewSheetsSchema.optional(),
  aestheticScorecard: z
    .object({
      openingHook: z.number().min(0).max(10),
      compositionDepth: z.number().min(0).max(10),
      identityCohesion: z.number().min(0).max(10),
      motionBeatEnergy: z.number().min(0).max(10),
      typographyIntegration: z.number().min(0).max(10),
      lightingFinish: z.number().min(0).max(10),
      narrativeArc: z.number().min(0).max(10).optional(),
      minAxisScore: z.number().min(0).max(10),
      meanScore: z.number().min(0).max(10),
      passedFloor: z.boolean(),
    })
    .optional(),
  storyboardSummary: z.object({
    title: z.string(),
    category: z.string(),
    theme: z.string(),
    resolution: z.string(),
    fps: z.number(),
    totalFrames: z.number(),
    durationSec: z.number(),
    shotCount: z.number(),
  }),
  changes: z.array(ReportChangeItemSchema),
  qcSummary: z
    .object({
      qcId: z.string(),
      state: QcStateSchema,
      checksPassed: z.number().int(),
      checksTotal: z.number().int(),
      blockingFailures: z.array(z.string()),
      contactSheetRelativePath: z.string(),
    })
    .optional(),
  visualReviews: z
    .array(
      z.object({
        reviewId: z.string(),
        round: z.number().int(),
        reviewer: z.string(),
        verdict: z.enum(["approve", "revise", "needs_brain_visual_review"]),
        summary: z.string(),
        blockingCount: z.number().int(),
        createdAt: z.string(),
      }),
    )
    .default([]),
  diffusionSummary: z
    .object({
      totalJobs: z.number().int().nonnegative(),
      draftCount: z.number().int().nonnegative(),
      finalCount: z.number().int().nonnegative(),
      approvedDrafts: z.number().int().nonnegative(),
      failedOrCancelled: z.number().int().nonnegative(),
    })
    .optional(),
  roleProvenance: RoleProvenanceSummarySchema.optional(),
  artifacts: z.array(ReportArtifactRefSchema),
  unverifiedItems: z.array(z.string()),
  reportDirRelativePath: z.string().min(1),
  reportMarkdownRelativePath: z.string().min(1),
  createdAt: z.string(),
});
export type ReviewReportPackage = z.infer<typeof ReviewReportPackageSchema>;
