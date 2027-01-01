import { z } from "zod";
import { EntityIdSchema } from "./ids.js";

/**
 * Platform-level single-instance expert slots (`director`, `visual_reviewer`) shared across
 * video, modeling, game, and cross-domain control-plane orchestration.
 * Strictly free of domain-specific imports.
 */

export const PlatformExpertRoleSchema = z.enum(["director", "visual_reviewer"]);
export type PlatformExpertRole = z.infer<typeof PlatformExpertRoleSchema>;

export const BUILTIN_CORE_SLOT_ROLES = ["director", "visual_reviewer", "worker"] as const;

export const WORKER_ROLE_ID_PATTERN = /^[a-z][a-z0-9_]{1,63}$/;

/**
 * Open, domain-registrable worker role slot identifier.
 * Preserves IntelliSense for built-in core roles while allowing any domain to register
 * additional slots (e.g. `game_script_coder`, `game_scene_coder`) without editing `platform/`.
 */
export const PlatformSlotRoleSchema = z
  .string()
  .trim()
  .regex(
    WORKER_ROLE_ID_PATTERN,
    "Role slot ID must be lowercase alphanumeric/underscore (2-64 chars, starting with a letter).",
  );
export type PlatformSlotRole = (typeof BUILTIN_CORE_SLOT_ROLES)[number] | (string & {});

export const PlatformExpertDomainSchema = z.enum([
  "image",
  "video",
  "modeling",
  "game",
  "cross_domain",
]);
export type PlatformExpertDomain = z.infer<typeof PlatformExpertDomainSchema>;

export const WorkerRoleSlotDescriptorSchema = z.object({
  role: PlatformSlotRoleSchema,
  domain: PlatformExpertDomainSchema,
  description: z.string().min(1).max(300),
  defaultSkills: z.array(z.string().min(1).max(80)).default([]),
  defaultMaxConcurrency: z.number().int().min(1).default(4),
  defaultTimeoutSec: z.number().int().min(10).max(7200).default(1800),
  preferShellCapable: z.boolean().optional(),
});
export type WorkerRoleSlotDescriptor = z.infer<typeof WorkerRoleSlotDescriptorSchema>;

export const BuiltinPlatformExecutorKindSchema = z.enum([
  "codex_cli",
  "claude_cli",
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

export const PlatformExecutorEffortSchema = z.enum([
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
]);
export type PlatformExecutorEffort = z.infer<typeof PlatformExecutorEffortSchema>;

export const PlatformModelCatalogEntrySchema = z.object({
  id: z.string().min(1).max(160),
  displayName: z.string().min(1).max(200).optional(),
  modelFamily: z.string().min(1).max(48).optional(),
  supportsMultimodal: z.boolean().optional(),
  embeddedEffort: z.string().min(1).max(24).optional(),
  supportedEfforts: z.array(PlatformExecutorEffortSchema).optional(),
  tier: z.enum(["fast", "balanced", "high"]).optional(),
});
export type PlatformModelCatalogEntry = z.infer<typeof PlatformModelCatalogEntrySchema>;

export const PlatformExecutorModelCatalogSchema = z.object({
  executorId: z.string().min(1).max(64).optional(),
  kind: PlatformExecutorKindSchema,
  available: z.boolean(),
  defaultModel: z.string().min(1).max(160).optional(),
  defaultModelSource: z.enum(["env", "cli_config", "builtin", "api_catalog"]).optional(),
  defaultEffort: z.string().min(1).max(32).optional(),
  defaultEffortSource: z.enum(["env", "cli_config", "builtin"]).optional(),
  models: z.array(PlatformModelCatalogEntrySchema).default([]),
  unavailableReason: z.string().max(320).optional(),
});
export type PlatformExecutorModelCatalog = z.infer<typeof PlatformExecutorModelCatalogSchema>;

/** Infers the canonical model family for heterogeneous visual review checks. */
export function inferModelFamily(modelId?: string, kind?: string): string | undefined {
  const normalized = modelId?.trim().toLowerCase();
  if (
    normalized &&
    normalized !== "cli-default" &&
    normalized !== "cli-default (unresolved)" &&
    normalized !== "unknown" &&
    normalized !== "inherit"
  ) {
    if (normalized.includes("deterministic")) return "deterministic";
    if (
      normalized.includes("gemini") ||
      normalized.includes("neon") ||
      normalized.includes("carbon") ||
      normalized.includes("helium") ||
      normalized.includes("hydrogen")
    ) {
      return "gemini";
    }
    if (
      normalized.includes("claude") ||
      normalized.includes("opus") ||
      normalized.includes("sonnet") ||
      normalized.includes("haiku")
    ) {
      return "claude";
    }
    if (
      normalized.includes("gpt") ||
      normalized.includes("codex") ||
      normalized.includes("openai") ||
      /(?:^|[-_/])o[134](?:$|[-_/])/.test(normalized)
    ) {
      return "openai";
    }
    if (normalized.includes("deepseek")) return "deepseek";
    if (normalized.includes("qwen")) return "qwen";
    if (normalized.includes("kimi") || normalized.includes("moonshot")) return "kimi";
    if (normalized.includes("llama") || normalized.includes("meta")) return "llama";
    if (normalized.includes("glm") || normalized.includes("zhipu")) return "glm";
  }
  switch (kind?.trim().toLowerCase()) {
    case "deterministic_local":
      return "deterministic";
    case "claude_cli":
      return "claude";
    case "codex_cli":
      return "openai";
    default:
      return undefined;
  }
}

export const PlatformExpertSlotCandidateSchema = z.object({
  candidateId: z.string().min(1).max(96).optional(),
  executorId: z.string().min(1),
  enabled: z.boolean().default(false),
  currentModel: z.string().min(1).max(160).nullable().optional(),
  currentEffort: PlatformExecutorEffortSchema.nullable().optional(),
  model: z.string().min(1).max(160).optional(),
  effort: PlatformExecutorEffortSchema.optional(),
  priority: z.number().int().min(0).max(1000).optional(),
  notes: z.string().max(240).optional(),
});
export type PlatformExpertSlotCandidate = z.infer<typeof PlatformExpertSlotCandidateSchema>;

export const RoleAdapterSelectionSchema = z.object({
  adapterId: z.string().min(1).max(64),
  candidateId: z.string().min(1).max(96).optional(),
  model: z.string().min(1).max(160).nullable().optional(),
  effort: PlatformExecutorEffortSchema.nullable().optional(),
  updatedAt: z.string().optional(),
});
export type RoleAdapterSelection = z.infer<typeof RoleAdapterSelectionSchema>;

export const WorkerAllocationSlotSchema = z.object({
  slotIndex: z.number().int().min(0),
  adapterId: z.string().min(1).max(64),
  candidateId: z.string().min(1).max(96).optional(),
  model: z.string().min(1).max(160).nullable().optional(),
  effort: PlatformExecutorEffortSchema.nullable().optional(),
});
export type WorkerAllocationSlot = z.infer<typeof WorkerAllocationSlotSchema>;

export const WorkerLastUsedSelectionSchema = z
  .object({
    adapterId: z.string().min(1).max(64).optional(),
    candidateId: z.string().min(1).max(96).optional(),
    model: z.string().min(1).max(160).nullable().optional(),
    effort: PlatformExecutorEffortSchema.nullable().optional(),
    concurrency: z.number().int().min(1).optional(),
    allocationSet: z.array(WorkerAllocationSlotSchema).min(1).optional(),
    updatedAt: z.string().optional(),
  })
  .superRefine((data, ctx) => {
    if (!data.adapterId?.trim() && (!data.allocationSet || data.allocationSet.length === 0)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["adapterId"],
        message: "Either adapterId or a non-empty allocationSet is required.",
      });
    }
  });
export type WorkerLastUsedSelection = z.infer<typeof WorkerLastUsedSelectionSchema>;

export const RoleModelSwitchScopeSchema = z.enum([
  "role_candidate",
  "executor",
  "role_last_used",
  "worker_allocation_set",
]);
export type RoleModelSwitchScope = z.infer<typeof RoleModelSwitchScopeSchema>;

export const RoleModelSwitchRequestSchema = z
  .object({
    scope: RoleModelSwitchScopeSchema.default("role_candidate"),
    role: PlatformSlotRoleSchema.optional(),
    candidateId: z.string().min(1).max(96).optional(),
    executorId: z.string().min(1).max(64).optional(),
    model: z.string().trim().min(1).max(160).optional(),
    effort: PlatformExecutorEffortSchema.optional(),
    setAsLastUsed: z.boolean().optional(),
    allocationSet: z.array(WorkerAllocationSlotSchema).min(1).optional(),
    note: z.string().max(400).optional(),
  })
  .superRefine((data, ctx) => {
    if (data.scope === "worker_allocation_set") {
      if (!data.allocationSet || data.allocationSet.length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["allocationSet"],
          message: "allocationSet is required when scope='worker_allocation_set'.",
        });
      }
      return;
    }
    if (!data.model?.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["model"],
        message: "model is required unless scope='worker_allocation_set'.",
      });
    }
  });
export type RoleModelSwitchRequest = z.infer<typeof RoleModelSwitchRequestSchema>;

export const RoleModelSwitchResultSchema = z.object({
  ok: z.boolean(),
  scope: RoleModelSwitchScopeSchema,
  role: PlatformSlotRoleSchema.optional(),
  candidateId: z.string().min(1).max(96).optional(),
  executorId: z.string().min(1).max(64),
  kind: PlatformExecutorKindSchema,
  previousModel: z.string().nullable().optional(),
  currentModel: z.string().min(1).max(160),
  previousEffort: z.string().nullable().optional(),
  currentEffort: z.string().nullable().optional(),
  modelFamily: z.string().optional(),
  supportsMultimodal: z.boolean(),
  probeDetail: z.string(),
  persistedPath: z.string().optional(),
  availableModels: z.array(z.string()).default([]),
  lastUsedUpdated: z.boolean().optional(),
  allocationSet: z.array(WorkerAllocationSlotSchema).optional(),
});
export type RoleModelSwitchResult = z.infer<typeof RoleModelSwitchResultSchema>;

export const PlatformExpertSlotConfigSchema = z.object({
  role: PlatformExpertRoleSchema,
  enabled: z.boolean().default(true),
  primary: z.string().min(1),
  primaryCandidateId: z.string().min(1).max(96).optional(),
  fallback: z.string().min(1).optional(),
  fallbackCandidateId: z.string().min(1).max(96).optional(),
  candidates: z.array(PlatformExpertSlotCandidateSchema).default([]),
  maxConcurrency: z.literal(1).default(1),
  requiresMultimodal: z.boolean().default(false),
  heterogeneousPolicy: z
    .enum(["warn_same_family", "prefer_heterogeneous", "strict_heterogeneous"])
    .default("warn_same_family"),
  zeroMcpDefault: z.boolean().default(true),
  timeoutSec: z.number().int().min(10).max(7200).default(1800),
  idleTimeoutSec: z.number().int().min(0).max(3600).optional(),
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
      "reference_anchor",
      "clay_vs_render",
      "webgl_preview",
      "other",
    ])
    .default("other"),
});
export type VisualEvidenceImage = z.infer<typeof VisualEvidenceImageSchema>;

export const PlatformOpenFindingSchema = z.object({
  findingId: z.string().trim().min(1).max(80),
  targetId: z.string().trim().min(1).max(120),
  severity: z.enum(["blocking", "partial", "suggestion"]).default("blocking"),
  category: z.string().trim().min(1).max(64).default("style_fidelity"),
  message: z.string().trim().min(1).max(1800),
  round: z.number().int().min(1),
  source: z.enum(["issue", "finding", "caller"]).default("issue"),
  evidenceRef: z.string().trim().min(1).max(240).optional(),
});
export type PlatformOpenFinding = z.infer<typeof PlatformOpenFindingSchema>;

export const PlatformFindingResolutionSchema = z.object({
  findingId: z.string().trim().min(1).max(80),
  status: z.enum(["resolved", "still_open", "waived"]),
  evidenceRef: z.string().trim().min(1).max(240).optional(),
  note: z.string().trim().min(1).max(400).optional(),
});
export type PlatformFindingResolution = z.infer<typeof PlatformFindingResolutionSchema>;

export const VISUAL_REVIEW_CHECK_MAX_COUNT = 20;
export const VISUAL_REVIEW_CHECK_MAX_CHARS = 320;

export interface NormalizedVisualReviewerChecksResult {
  checks: string[];
  droppedCount: number;
  truncatedCount: number;
}

export function normalizeVisualReviewerChecksDetailed(
  checks: readonly string[],
  {
    maxCount = VISUAL_REVIEW_CHECK_MAX_COUNT,
    maxChars = VISUAL_REVIEW_CHECK_MAX_CHARS,
  }: { maxCount?: number; maxChars?: number } = {},
): NormalizedVisualReviewerChecksResult {
  const countLimit = Math.max(0, Math.floor(maxCount) || 0);
  const charLimit = Math.max(1, Math.floor(maxChars) || 1);
  const seenRaw = new Set<string>();
  const seenChecks = new Set<string>();
  const result: NormalizedVisualReviewerChecksResult = {
    checks: [],
    droppedCount: 0,
    truncatedCount: 0,
  };

  for (const raw of checks) {
    if (typeof raw !== "string") continue;
    const normalized = raw.replace(/\s+/g, " ").trim();
    if (!normalized) continue;
    const rawKey = normalized.toLowerCase();
    if (seenRaw.has(rawKey)) continue;
    seenRaw.add(rawKey);

    let check = normalized;
    const truncated = check.length > charLimit;
    if (truncated) {
      let end = charLimit - 1;
      const codeUnit = check.charCodeAt(end - 1);
      if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) end -= 1;
      check = `${check.slice(0, end)}…`;
    }

    const checkKey = check.toLowerCase();
    if (seenChecks.has(checkKey)) continue;
    seenChecks.add(checkKey);
    if (result.checks.length >= countLimit) {
      result.droppedCount += 1;
      continue;
    }

    result.checks.push(check);
    if (truncated) result.truncatedCount += 1;
  }

  return result;
}

export function normalizeVisualReviewerChecks(
  checks: readonly string[],
  options?: { maxCount?: number; maxChars?: number },
): string[] {
  return normalizeVisualReviewerChecksDetailed(checks, options).checks;
}

export const PlatformVisualEvidenceBundleSchema = z.object({
  domain: PlatformExpertDomainSchema,
  projectId: EntityIdSchema,
  round: z.number().int().min(1).default(1),
  reviewScope: z.enum(["final", "clip", "keyframe"]).optional(),
  targetId: z.string().min(1).max(240).optional(),
  videoSha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/i)
    .optional(),
  contentHash: z.string().min(8).max(64).optional(),
  evidenceImages: z.array(VisualEvidenceImageSchema).max(32).default([]),
  referenceImagePaths: z.array(z.string().min(1).max(600)).max(12).optional(),
  machineChecksSummary: z.string().max(2400).optional(),
  telemetrySummary: z.string().max(4000).optional(),
  evidenceFlags: z.record(z.string(), z.boolean()).optional(),
  qcPassed: z.boolean().optional(),
  graphicalSessionAvailable: z.boolean().optional(),
  styleFidelityChecks: z
    .array(z.string().min(1).max(VISUAL_REVIEW_CHECK_MAX_CHARS))
    .max(VISUAL_REVIEW_CHECK_MAX_COUNT)
    .default([]),
  previousIssues: z.array(z.string().min(1).max(1800)).max(24).default([]),
  openFindings: z.array(PlatformOpenFindingSchema).max(32).optional(),
  notes: z.string().max(1200).optional(),
});
export type PlatformVisualEvidenceBundle = z.infer<typeof PlatformVisualEvidenceBundleSchema>;

export const PlatformVisualReviewIssueCategorySchema = z.enum([
  "style_fidelity",
  "layout",
  "legibility",
  "lighting_material",
  "geometry_topology",
  "continuity",
  "timing",
  "readability_hud",
  "graphics_unavailable",
  "brand",
  "content",
  "motion",
  "other",
]);
export type PlatformVisualReviewIssueCategory = z.infer<
  typeof PlatformVisualReviewIssueCategorySchema
>;

export const ReviewOutcomeClassSchema = z.enum([
  "approved",
  "creative_revision",
  "blocking_defect",
]);
export type ReviewOutcomeClass = z.infer<typeof ReviewOutcomeClassSchema>;

const TECHNICAL_BLOCKING_REVIEW_CATEGORIES = new Set<string>([
  "layout",
  "legibility",
  "brand",
  "content",
  "timing",
  "readability_hud",
  "graphics_unavailable",
]);

/**
 * Shared four-domain classifier distinguishing technical/presentation defects
 * from subjective or creative diffusion/story revisions while preserving
 * `deliveryGateStatus`.
 */
export function classifyReviewOutcome(input: {
  deliveryGateStatus?: string;
  issues?: ReadonlyArray<{ severity: "blocking" | "suggestion"; category: string }>;
}): ReviewOutcomeClass | undefined {
  if (
    input.deliveryGateStatus === "delivery_approved" ||
    input.deliveryGateStatus === "approved_with_role_bypass_warning"
  ) {
    return "approved";
  }
  if (input.deliveryGateStatus !== "visual_review_failed" || !input.issues) {
    return undefined;
  }
  const hasBlockingDefect = input.issues.some(
    (issue) =>
      issue.severity === "blocking" && TECHNICAL_BLOCKING_REVIEW_CATEGORIES.has(issue.category),
  );
  return hasBlockingDefect ? "blocking_defect" : "creative_revision";
}

export const PlatformVisualReviewIssueSchema = z.object({
  targetId: z.string().min(1).max(120),
  severity: z.enum(["blocking", "suggestion"]),
  category: PlatformVisualReviewIssueCategorySchema,
  sourceCategory: z.string().min(1).max(80).optional(),
  targetScope: z.enum(["shot", "project"]).optional(),
  message: z.string().min(1).max(2000),
  suggestedFix: z.string().min(1).max(2000),
});
export type PlatformVisualReviewIssue = z.infer<typeof PlatformVisualReviewIssueSchema>;

export const PlatformAestheticScorecardSchema = z.object({
  openingHook: z.number().min(0).max(10),
  compositionDepth: z.number().min(0).max(10),
  identityCohesion: z.number().min(0).max(10),
  motionBeatEnergy: z.number().min(0).max(10),
  typographyIntegration: z.number().min(0).max(10),
  lightingFinish: z.number().min(0).max(10),
  narrativeArc: z.number().min(0).max(10).optional(),
});
export type PlatformAestheticScorecard = z.infer<typeof PlatformAestheticScorecardSchema>;

export const PlatformModelingScorecardSchema = z.object({
  geometryCraft: z.number().min(0).max(10),
  referenceFidelity: z.number().min(0).max(10),
  opticalSharpness: z.number().min(0).max(10),
  materialLighting: z.number().min(0).max(10),
  groundingCleanEdges: z.number().min(0).max(10),
  deliveryParity: z.number().min(0).max(10),
});
export type PlatformModelingScorecard = z.infer<typeof PlatformModelingScorecardSchema>;

export const PlatformImageScorecardSchema = z.object({
  framingAspect: z.number().min(0).max(10),
  typographyAccuracy: z.number().min(0).max(10),
  materialLighting: z.number().min(0).max(10),
  seriesContinuity: z.number().min(0).max(10),
  cutoutCleanliness: z.number().min(0).max(10),
});
export type PlatformImageScorecard = z.infer<typeof PlatformImageScorecardSchema>;

export const PlatformGameScorecardSchema = z.object({
  figureGroundReadability: z.number().min(0).max(10),
  hudSafeZones: z.number().min(0).max(10),
  hitboxAlignment: z.number().min(0).max(10),
  stateClarity: z.number().min(0).max(10),
  visualCohesion: z.number().min(0).max(10),
  controlsAndFeel: z.number().min(0).max(10).optional(),
  assetAndStyleFidelity: z.number().min(0).max(10).optional(),
});
export type PlatformGameScorecard = z.infer<typeof PlatformGameScorecardSchema>;

export const PlatformVisualReviewReportSchema = z.object({
  reviewId: z.string().min(1),
  rawRunId: z.string().min(1).max(120).optional(),
  domain: PlatformExpertDomainSchema,
  projectId: EntityIdSchema,
  round: z.number().int().min(1),
  reviewScope: z.enum(["final", "clip", "keyframe"]).optional(),
  targetId: z.string().min(1).max(240).optional(),
  videoSha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/i)
    .optional(),
  reviewerExecutor: z.string().min(1),
  fallbackFrom: z.string().min(1).optional(),
  multimodalVerified: z.boolean(),
  verdict: PlatformVisualReviewVerdictSchema,
  aestheticScorecard: PlatformAestheticScorecardSchema.optional(),
  modelingScorecard: PlatformModelingScorecardSchema.optional(),
  imageScorecard: PlatformImageScorecardSchema.optional(),
  gameScorecard: PlatformGameScorecardSchema.optional(),
  summary: z.string().min(1).max(2000),
  styleFidelityFindings: z.array(z.string().min(1).max(280)).max(16).default([]),
  issues: z.array(PlatformVisualReviewIssueSchema).default([]),
  findingResolutions: z.array(PlatformFindingResolutionSchema).max(32).optional(),
  domainAssessment: z.record(z.string(), z.unknown()).optional(),
  affectedTargetIds: z.array(z.string().min(1).max(120)).default([]),
  evidenceImagePaths: z.array(z.string().min(1).max(600)).default([]),
  createdAt: z.string(),
  startedAt: z.string().optional(),
  completedAt: z.string().optional(),
  recordedAt: z.string().optional(),
});
export type PlatformVisualReviewReport = z.infer<typeof PlatformVisualReviewReportSchema>;
