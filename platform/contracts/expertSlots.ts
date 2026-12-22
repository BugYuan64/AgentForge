import { z } from "zod";
import { EntityIdSchema } from "./ids.js";

/**
 * Platform-level single-instance expert slots (`director`, `visual_reviewer`) shared across
 * media, modeling, game, and cross-domain control-plane orchestration.
 * Strictly free of domain-specific imports.
 */

export const PlatformExpertRoleSchema = z.enum(["director", "visual_reviewer"]);
export type PlatformExpertRole = z.infer<typeof PlatformExpertRoleSchema>;

export const PlatformSlotRoleSchema = z.enum([
  "director",
  "visual_reviewer",
  "blender_scene_coder",
  "shot_coder",
  "template_filler",
]);
export type PlatformSlotRole = z.infer<typeof PlatformSlotRoleSchema>;

export const PlatformExpertDomainSchema = z.enum(["media", "modeling", "game", "cross_domain"]);
export type PlatformExpertDomain = z.infer<typeof PlatformExpertDomainSchema>;

export const BuiltinPlatformExecutorKindSchema = z.enum([
  "codex_cli",
  "claude_cli",
  "gemini_cli",
  "agy_cli",
  "builtin_api",
  "deterministic_local",
]);
export const PlatformExecutorKindSchema = z.union([
  BuiltinPlatformExecutorKindSchema,
  z.string().min(1).max(64),
]);
export type PlatformExecutorKind =
  | z.infer<typeof BuiltinPlatformExecutorKindSchema>
  | (string & {});

export const PlatformExpertSlotCandidateSchema = z.object({
  executorId: z.string().min(1),
  enabled: z.boolean().default(false),
  model: z.string().min(1).optional(),
  effort: z.enum(["low", "medium", "high", "xhigh", "max", "ultra"]).optional(),
  priority: z.number().int().min(0).max(1000).default(100),
  notes: z.string().max(240).optional(),
});
export type PlatformExpertSlotCandidate = z.infer<typeof PlatformExpertSlotCandidateSchema>;

export const PlatformExpertSlotConfigSchema = z.object({
  role: PlatformExpertRoleSchema,
  enabled: z.boolean().default(true),
  primary: z.string().min(1),
  fallback: z.string().min(1).optional(),
  candidates: z.array(PlatformExpertSlotCandidateSchema).default([]),
  maxConcurrency: z.literal(1).default(1),
  requiresMultimodal: z.boolean().default(false),
  zeroMcpDefault: z.boolean().default(true),
  timeoutSec: z.number().int().min(10).max(900).default(180),
  maxRetries: z.number().int().min(0).max(3).default(1),
  skills: z.array(z.string().min(1)).default([]),
  mcps: z.array(z.string().min(1)).default([]),
});
export type PlatformExpertSlotConfig = z.infer<typeof PlatformExpertSlotConfigSchema>;

export const PlatformVisualReviewVerdictSchema = z.enum([
  "approve",
  "revise",
  "needs_brain_visual_review",
]);
export type PlatformVisualReviewVerdict = z.infer<typeof PlatformVisualReviewVerdictSchema>;

export const VisualEvidenceImageSchema = z.object({
  path: z.string().min(1).max(600),
  label: z.string().min(1).max(120).optional(),
  kind: z
    .enum([
      "contact_sheet",
      "seam_sheet",
      "preview_strip",
      "keyframe",
      "still",
      "turnaround",
      "closeup",
      "game_capture",
      "other",
    ])
    .default("other"),
});
export type VisualEvidenceImage = z.infer<typeof VisualEvidenceImageSchema>;

export const PlatformVisualEvidenceBundleSchema = z.object({
  domain: PlatformExpertDomainSchema,
  projectId: EntityIdSchema,
  round: z.number().int().min(1).default(1),
  contentHash: z.string().min(8).max(64).optional(),
  evidenceImages: z.array(VisualEvidenceImageSchema).max(32).default([]),
  machineChecksSummary: z.string().max(2400).optional(),
  qcPassed: z.boolean().optional(),
  graphicalSessionAvailable: z.boolean().optional(),
  styleFidelityChecks: z.array(z.string().min(1).max(240)).max(16).default([]),
  previousIssues: z.array(z.string().min(1).max(300)).max(24).default([]),
  notes: z.string().max(1200).optional(),
});
export type PlatformVisualEvidenceBundle = z.infer<typeof PlatformVisualEvidenceBundleSchema>;

export const PlatformVisualReviewIssueSchema = z.object({
  targetId: z.string().min(1).max(120),
  severity: z.enum(["blocking", "suggestion"]),
  category: z.enum([
    "style_fidelity",
    "layout",
    "legibility",
    "lighting_material",
    "geometry_topology",
    "continuity",
    "timing",
    "readability_hud",
    "graphics_unavailable",
    "other",
  ]),
  message: z.string().min(1).max(320),
  suggestedFix: z.string().min(1).max(320),
});
export type PlatformVisualReviewIssue = z.infer<typeof PlatformVisualReviewIssueSchema>;

export const PlatformVisualReviewReportSchema = z.object({
  reviewId: z.string().min(1),
  domain: PlatformExpertDomainSchema,
  projectId: EntityIdSchema,
  round: z.number().int().min(1),
  reviewerExecutor: z.string().min(1),
  multimodalVerified: z.boolean(),
  verdict: PlatformVisualReviewVerdictSchema,
  summary: z.string().min(1).max(800),
  styleFidelityFindings: z.array(z.string().min(1).max(280)).max(16).default([]),
  issues: z.array(PlatformVisualReviewIssueSchema).default([]),
  affectedTargetIds: z.array(z.string().min(1).max(120)).default([]),
  evidenceImagePaths: z.array(z.string().min(1).max(600)).default([]),
  createdAt: z.string(),
});
export type PlatformVisualReviewReport = z.infer<typeof PlatformVisualReviewReportSchema>;
