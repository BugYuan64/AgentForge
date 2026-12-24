import { z } from "zod";
import {
  type PlatformExpertSlotCandidate,
  PlatformExpertSlotCandidateSchema,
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

import { WorkerAuditSummarySchema } from "../../../../../platform/workers/schema.js";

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

export const EffectiveValueSourceSchema = z.enum([
  "call_override",
  "plugin_config",
  "env",
  "cli_config",
  "cli_default",
  "builtin",
]);
export type EffectiveValueSource = z.infer<typeof EffectiveValueSourceSchema>;

export const ResolvedWorkerRuntimeSchema = z.object({
  executorId: z.string().min(1),
  kind: ExecutorKindSchema,
  enabled: z.boolean().default(true),
  binary: z.string().optional(),
  tier: z.enum(["fast", "balanced", "high"]),
  available: z.boolean(),
  configuredModel: z.string().optional(),
  effectiveModel: z.string().min(1),
  effectiveModelSource: EffectiveValueSourceSchema,
  configuredEffort: z.enum(["low", "medium", "high", "xhigh", "max", "ultra"]).optional(),
  effectiveEffort: z.string().min(1),
  effectiveEffortSource: EffectiveValueSourceSchema,
  availableModels: z.array(z.string().min(1)).default([]),
  maxConcurrency: z.number().int().min(1).max(16),
  capabilities: z.array(z.string().min(1)).default([]),
  recommendedRoles: z.array(WorkerRoleIdSchema).default([]),
  notes: z.string().default(""),
});
export type ResolvedWorkerRuntime = z.infer<typeof ResolvedWorkerRuntimeSchema>;

export const ModelRoutingAdvisorySchema = z.object({
  status: z.enum([
    "differentiated",
    "shared_model_across_tiers",
    "single_tier",
    "workers_disabled",
  ]),
  warnings: z.array(z.string()).default([]),
  summary: z.string(),
});
export type ModelRoutingAdvisory = z.infer<typeof ModelRoutingAdvisorySchema>;

export const ExecutorEffortSchema = z.enum(["low", "medium", "high", "xhigh", "max", "ultra"]);
export type ExecutorEffort = z.infer<typeof ExecutorEffortSchema>;

export const ExecutorTierSchema = z.enum(["fast", "balanced", "high"]);
export type ExecutorTier = z.infer<typeof ExecutorTierSchema>;

export const ExecutorDefinitionSchema = z.object({
  kind: ExecutorKindSchema,
  enabled: z.boolean().default(true),
  binary: z.string().optional(),
  model: z.string().optional(),
  apiBaseUrl: z.string().optional(),
  apiKeyEnv: z.string().optional(),
  passEnv: z.array(z.string().min(1).max(80)).max(32).optional(),
  extraArgs: z.array(z.string()).default([]),
  effort: ExecutorEffortSchema.optional(),
  tier: ExecutorTierSchema.default("balanced"),
  maxConcurrency: z.number().int().min(1).max(16).default(2),
  capabilities: z.array(z.string().min(1)).default([]),
  recommendedRoles: z.array(WorkerRoleIdSchema).default([]),
  notes: z.string().max(240).default(""),
});
export type ExecutorDefinition = z.infer<typeof ExecutorDefinitionSchema>;

export const SlotCandidateEntrySchema = PlatformExpertSlotCandidateSchema;
export type SlotCandidateEntry = PlatformExpertSlotCandidate;

export const RoleBindingSchema = z.object({
  enabled: z.boolean().optional(),
  primary: z.string().min(1),
  fallback: z.string().min(1).optional(),
  candidates: z.array(SlotCandidateEntrySchema).optional(),
  maxConcurrency: z.number().int().min(1).max(16).optional(),
  requiresMultimodal: z.boolean().optional(),
  timeoutSec: z.number().int().min(10).max(900).default(180),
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
  timeoutSec: z.number().int().min(10).max(900).optional(),
  idleTimeoutSec: z.number().finite().positive().max(900).optional(),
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
  workers: z.object({
    director: RoleBindingSchema,
    template_filler: RoleBindingSchema,
    shot_coder: RoleBindingSchema,
    visual_reviewer: RoleBindingSchema,
  }),
});
export type AgentsConfig = z.infer<typeof AgentsConfigSchema>;

export const VisualReviewIssueSchema = z.object({
  shotId: z.string().min(1),
  severity: z.enum(["blocking", "suggestion"]),
  category: z.enum(["layout", "legibility", "timing", "brand", "content", "other"]),
  message: z.string().min(1).max(300),
  suggestedFix: z.string().min(1).max(300),
});
export type VisualReviewIssue = z.infer<typeof VisualReviewIssueSchema>;

export const VisualReviewReportSchema = z.object({
  reviewId: z.string().min(1),
  projectId: z.string().min(1),
  round: z.number().int().min(1),
  reviewerExecutor: z.string().min(1),
  contentHash: z.string().length(64),
  verdict: z.enum(["approve", "revise", "needs_brain_visual_review"]),
  multimodalVerified: z.boolean().optional(),
  evidencePaths: z.array(z.string().min(1)).optional(),
  summary: z.string().min(1).max(600),
  issues: z.array(VisualReviewIssueSchema),
  affectedShotIds: z.array(z.string()),
  createdAt: z.string(),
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
