import { z } from "zod";
import {
  type EffectiveValueSource,
  EffectiveValueSourceSchema,
  type ExecutorDefinition,
  ExecutorDefinitionSchema,
  type ExecutorEffort,
  ExecutorEffortSchema,
  type ExecutorTier,
  ExecutorTierSchema,
  type ModelRoutingAdvisory,
  ModelRoutingAdvisorySchema,
  type ResolvedWorkerRuntime,
  ResolvedWorkerRuntimeSchema,
} from "../../../../../platform/contracts/executorRuntime.js";
import {
  type PlatformExpertSlotCandidate,
  PlatformExpertSlotCandidateSchema,
  PlatformVisualReviewIssueCategorySchema,
} from "../../../../../platform/contracts/expertSlots.js";
import {
  type CoreWorkerRole,
  CoreWorkerRoleSchema,
  type ExtensibleExecutorKind,
  ExtensibleExecutorKindSchema,
  type WorkerRoleId,
  WorkerRoleIdSchema,
} from "../../../../../platform/contracts/pluginRegistry.js";
import {
  type CreativeAuthoringMode,
  CreativeAuthoringModeSchema,
  type CreativeDomain,
  CreativeDomainSchema,
  type CreativeProposalBundle,
  CreativeProposalBundleSchema,
  type CreativeProposalOption,
  CreativeProposalOptionSchema,
  type CreativeProposalQuestion,
  CreativeProposalQuestionSchema,
  type CreativeProposalVisualWorld,
  CreativeProposalVisualWorldSchema,
  type DirectorMode,
  DirectorModeSchema,
  type PlanDraft,
  PlanDraftSchema,
  type PlanDraftTask,
  PlanDraftTaskSchema,
} from "../../../../../platform/contracts/proposals.js";
import { WorkerAuditSummarySchema } from "../../../../../platform/executors/schema.js";

export {
  type CoreWorkerRole,
  CoreWorkerRoleSchema,
  type CreativeAuthoringMode,
  CreativeAuthoringModeSchema,
  type CreativeDomain,
  CreativeDomainSchema,
  type CreativeProposalBundle,
  CreativeProposalBundleSchema,
  type CreativeProposalOption,
  CreativeProposalOptionSchema,
  type CreativeProposalQuestion,
  CreativeProposalQuestionSchema,
  type CreativeProposalVisualWorld,
  CreativeProposalVisualWorldSchema,
  type DirectorMode,
  DirectorModeSchema,
  type PlanDraft,
  PlanDraftSchema,
  type PlanDraftTask,
  PlanDraftTaskSchema,
  type WorkerRoleId,
  WorkerRoleIdSchema,
};

export const WorkerRoleSchema = z.enum([
  "director",
  "template_filler",
  "shot_coder",
  "visual_reviewer",
]);
export type WorkerRole = z.infer<typeof WorkerRoleSchema>;

export const AgentRoleSchema = z.enum([
  "external_brain",
  "director",
  "template_filler",
  "shot_coder",
  "visual_reviewer",
  "task_worker",
]);
export type AgentRole = z.infer<typeof AgentRoleSchema>;

export const ExecutorKindSchema = ExtensibleExecutorKindSchema;
export type ExecutorKind = ExtensibleExecutorKind;

export const DetectedAgentSchema = z.object({
  id: z.string().min(1),
  kind: ExecutorKindSchema,
  binary: z.string().min(1),
  available: z.boolean(),
  resolvedPath: z.string().optional(),
  version: z.string().optional(),
  defaultModel: z.string().optional(),
  defaultEffort: z.string().optional(),
  availableModels: z.array(z.string().min(1)).optional(),
  supportsHeadless: z.boolean(),
  supportsMultimodal: z.boolean(),
  notes: z.string().optional(),
});
export type DetectedAgent = z.infer<typeof DetectedAgentSchema>;

export {
  type EffectiveValueSource,
  EffectiveValueSourceSchema,
  type ExecutorDefinition,
  ExecutorDefinitionSchema,
  type ExecutorEffort,
  ExecutorEffortSchema,
  type ExecutorTier,
  ExecutorTierSchema,
  type ModelRoutingAdvisory,
  ModelRoutingAdvisorySchema,
  type ResolvedWorkerRuntime,
  ResolvedWorkerRuntimeSchema,
};

export const SlotCandidateEntrySchema = PlatformExpertSlotCandidateSchema;
export type SlotCandidateEntry = PlatformExpertSlotCandidate;

export const RoleBindingSchema = z.object({
  enabled: z.boolean().optional(),
  primary: z.string().min(1),
  fallback: z.string().min(1).optional(),
  candidates: z.array(SlotCandidateEntrySchema).optional(),
  maxConcurrency: z.number().int().min(1).max(16).optional(),
  requiresMultimodal: z.boolean().optional(),
  timeoutSec: z.number().int().min(10).max(7200).default(1800),
  maxRetries: z.number().int().min(0).max(3).default(1),
  skills: z.array(z.string().min(1)).default([]),
  mcps: z.array(z.string().min(1)).default([]),
});
export type RoleBinding = z.infer<typeof RoleBindingSchema>;

export const DynamicRoleOverrideSchema = z.object({
  executorId: z.string().min(1).optional(),
  fallbackExecutorId: z.string().min(1).nullable().optional(),
  model: z.string().min(1).optional(),
  effort: ExecutorEffortSchema.optional(),
  skills: z.array(z.string().min(1)).optional(),
  mcps: z.array(z.string().min(1)).optional(),
  attachments: z.array(z.string().min(1)).optional(),
  includeVideoCreatorMcp: z.boolean().optional(),
  timeoutSec: z.number().int().min(10).max(7200).optional(),
  idleTimeoutSec: z.number().finite().positive().max(3600).optional(),
});
export type DynamicRoleOverride = z.infer<typeof DynamicRoleOverrideSchema>;

export const DynamicOrchestrationSchema = z.object({
  director: DynamicRoleOverrideSchema.optional(),
  template_filler: DynamicRoleOverrideSchema.optional(),
  shot_coder: DynamicRoleOverrideSchema.optional(),
  visual_reviewer: DynamicRoleOverrideSchema.optional(),
});
export type DynamicOrchestration = z.infer<typeof DynamicOrchestrationSchema>;

const ExternalBrainConfigSchema = z.object({
  protocol: z.literal("mcp").default("mcp"),
  preferredHost: z.string().default("antigravity / claude-code / codex / cursor"),
  notes: z.string().default("External MCP brain driving the headless video & animation engine."),
});

const BrainsConfigSchema = z.object({
  mode: z.literal("external_only").default("external_only"),
  recommended: z.literal("external").default("external"),
  external: ExternalBrainConfigSchema.default({}),
});

export const AgentsConfigSchema = z.object({
  schemaVersion: z.literal(1).default(1),
  brains: BrainsConfigSchema.default({}),
  executors: z.record(z.string(), ExecutorDefinitionSchema),
  workers: z
    .object({
      director: RoleBindingSchema,
      template_filler: RoleBindingSchema.optional(),
      shot_coder: RoleBindingSchema.optional(),
      visual_reviewer: RoleBindingSchema,
    })
    .catchall(RoleBindingSchema.optional()),
});
export type AgentsConfig = z.infer<typeof AgentsConfigSchema>;

export const VisualReviewIssueSchema = z.object({
  shotId: z.string().min(1),
  severity: z.enum(["blocking", "suggestion"]),
  category: PlatformVisualReviewIssueCategorySchema,
  sourceCategory: z.string().min(1).max(80).optional(),
  targetScope: z.enum(["shot", "project"]).optional(),
  message: z.string().min(1).max(2000),
  suggestedFix: z.string().min(1).max(2000),
});
export type VisualReviewIssue = z.infer<typeof VisualReviewIssueSchema>;

export const AestheticScorecardSchema = z.object({
  openingHook: z.number().min(0).max(10),
  compositionDepth: z.number().min(0).max(10),
  identityCohesion: z.number().min(0).max(10),
  motionBeatEnergy: z.number().min(0).max(10),
  typographyIntegration: z.number().min(0).max(10),
  lightingFinish: z.number().min(0).max(10),
  narrativeArc: z.number().min(0).max(10).optional(),
});
export type AestheticScorecard = z.infer<typeof AestheticScorecardSchema>;

export const VisualReviewReportSchema = z.object({
  reviewId: z.string().min(1),
  rawRunId: z.string().min(1).max(120).optional(),
  projectId: z.string().min(1),
  reviewScope: z.enum(["final", "clip", "keyframe"]).optional(),
  targetId: z.string().min(1).max(240).optional(),
  videoSha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/i)
    .optional(),
  round: z.number().int().min(1),
  reviewerExecutor: z.string().min(1),
  contentHash: z.string().length(64),
  verdict: z.enum(["approve", "revise", "needs_brain_visual_review"]),
  multimodalVerified: z.boolean().optional(),
  evidencePaths: z.array(z.string().min(1)).optional(),
  aestheticScorecard: AestheticScorecardSchema.optional(),
  summary: z.string().min(1).max(2000),
  issues: z.array(VisualReviewIssueSchema),
  affectedShotIds: z.array(z.string()),
  createdAt: z.string(),
  startedAt: z.string().optional(),
  completedAt: z.string().optional(),
  recordedAt: z.string().optional(),
});
export type VisualReviewReport = z.infer<typeof VisualReviewReportSchema>;

export const PipelineBudgetSchema = z.object({
  maxTotalSec: z.number().int().min(30).max(3600).default(600),
  maxRevisionRounds: z.number().int().min(0).max(5).default(2),
  maxShotAttempts: z.number().int().min(1).max(4).default(2),
  maxWorkerCalls: z.number().int().min(1).max(40).default(16),
});
export type PipelineBudget = z.infer<typeof PipelineBudgetSchema>;

export const WorkerAttemptRecordSchema = z.object({
  attemptId: z.string().min(1),
  role: WorkerRoleSchema,
  executorId: z.string().min(1),
  usedFallback: z.boolean(),
  shotId: z.string().optional(),
  round: z.number().int().min(1),
  status: z.enum(["running", "succeeded", "failed", "timed_out", "cancelled"]),
  durationMs: z.number().nonnegative(),
  summary: z.string(),
  isolatedWorkDir: z.string(),
  logPath: z.string().optional(),
  audit: WorkerAuditSummarySchema.optional(),
  startedAt: z.string(),
  finishedAt: z.string().optional(),
});
export type WorkerAttemptRecord = z.infer<typeof WorkerAttemptRecordSchema>;

export const PipelineRunStateSchema = z.object({
  runId: z.string().min(1),
  projectId: z.string().min(1),
  triggeredBy: z.enum(["external_brain", "studio_user", "cli"]),
  brief: z.string().min(1),
  status: z.enum([
    "queued",
    "running",
    "awaiting_approval",
    "succeeded",
    "failed",
    "budget_exhausted",
    "cancelled",
  ]),
  currentStage: z.string(),
  revisionRound: z.number().int().min(0),
  workerCallsUsed: z.number().int().min(0),
  budget: PipelineBudgetSchema,
  attempts: z.array(WorkerAttemptRecordSchema).default([]),
  reviewIds: z.array(z.string()).default([]),
  finalQcId: z.string().optional(),
  finalReportId: z.string().optional(),
  error: z.string().optional(),
  startedAt: z.string(),
  finishedAt: z.string().optional(),
});
export type PipelineRunState = z.infer<typeof PipelineRunStateSchema>;
