import { z } from "zod";
import { WorkspaceKindSchema } from "./creation.js";
import {
  CapabilityNameSchema,
  EntityIdSchema,
  ResourceClaimKeySchema,
  Sha256Schema,
} from "./ids.js";
import { CreationModeSchema, TaskControlGateSchema } from "./workflowNode.js";

/**
 * Persisted lifecycle status for a task.
 * Note: "blocked" is intentionally NOT stored here; it is derived dynamically from
 * upstream task lifecycle statuses so retries/replans never require rewriting history.
 */
export const TaskLifecycleStatusSchema = z.enum([
  "queued",
  "running",
  "succeeded",
  "failed",
  "cancelled",
  "superseded",
]);
export type TaskLifecycleStatus = z.infer<typeof TaskLifecycleStatusSchema>;

/** Derived scheduling readiness calculated from task lifecycle + upstream dependencies. */
export const TaskReadinessSchema = z.enum(["ready", "waiting", "blocked", "terminal"]);
export type TaskReadiness = z.infer<typeof TaskReadinessSchema>;

export const TaskInputArtifactRefSchema = z.object({
  artifactId: EntityIdSchema,
  sha256: Sha256Schema.optional(),
  alias: z.string().min(1).max(80).optional(),
  required: z.boolean().default(true),
});
export type TaskInputArtifactRef = z.infer<typeof TaskInputArtifactRefSchema>;

export const TaskOutputSpecSchema = z.object({
  kind: z.string().min(1).max(64),
  targetRelativePath: z.string().min(1).max(240).optional(),
  deliverableId: EntityIdSchema.optional(),
  autoAccept: z.boolean().default(false),
  description: z.string().max(300).default(""),
});
export type TaskOutputSpec = z.infer<typeof TaskOutputSpecSchema>;

export const TaskExecutorPolicySchema = z.object({
  mode: z.enum(["adapter", "worker", "auto"]).default("auto"),
  adapterId: z.string().min(1).max(64).optional(),
  resourceSetId: EntityIdSchema.optional(),
  providerId: EntityIdSchema.optional(),
  requiredFeatures: z.array(z.string().min(1).max(64)).default([]),
  preferredProviders: z.array(EntityIdSchema).default([]),
  allowFallback: z.boolean().default(true),
  executorId: z.string().min(1).max(64).optional(),
  fallbackExecutorId: z.string().min(1).max(64).optional(),
  roleHint: z.string().min(1).max(64).optional(),
  model: z.string().min(1).max(120).optional(),
  effort: z.enum(["low", "medium", "high", "xhigh", "max", "ultra"]).optional(),
  skills: z.array(z.string().min(1).max(64)).default([]),
  mcps: z.array(z.string().min(1).max(64)).default([]),
  requiredTools: z.array(z.string().min(1).max(64)).default([]),
});
export type TaskExecutorPolicy = z.infer<typeof TaskExecutorPolicySchema>;

export const TaskCheckBindingSchema = z.object({
  checkerId: z.string().min(1).max(80),
  required: z.boolean().default(true),
  params: z.record(z.string(), z.unknown()).default({}),
});
export type TaskCheckBinding = z.infer<typeof TaskCheckBindingSchema>;

export const TaskBudgetSchema = z.object({
  timeoutSec: z.number().int().min(5).max(3600).default(300),
  maxAttempts: z.number().int().min(1).max(10).default(2),
  /** Reserved/advisory memory budget in MiB (reported in platform_capabilities; not OS-enforced in v1). */
  maxMemoryMb: z.number().int().min(64).max(65536).optional(),
  maxOutputBytes: z.number().int().min(1024).max(2_147_483_647).optional(),
});
export type TaskBudget = z.infer<typeof TaskBudgetSchema>;

export const PlanTaskInputSchema = z.object({
  id: EntityIdSchema,
  title: z.string().min(1).max(140),
  objective: z.string().min(1).max(2000),
  workspaceKind: WorkspaceKindSchema.default("custom"),
  workspaceId: EntityIdSchema.optional(),
  capability: CapabilityNameSchema,
  nodeTypeId: EntityIdSchema.optional(),
  controlGate: TaskControlGateSchema.optional(),
  inputArtifacts: z.array(TaskInputArtifactRefSchema).default([]),
  parameters: z.record(z.string(), z.unknown()).default({}),
  dependsOn: z.array(EntityIdSchema).default([]),
  outputSpec: TaskOutputSpecSchema,
  writeClaims: z.array(ResourceClaimKeySchema).default([]),
  executorPolicy: TaskExecutorPolicySchema.default({}),
  checks: z.array(TaskCheckBindingSchema).default([]),
  budget: TaskBudgetSchema.default({}),
});
export type PlanTaskInput = z.input<typeof PlanTaskInputSchema>;
export type PlanTaskDefinition = z.infer<typeof PlanTaskInputSchema>;

export const PlanTaskRecordSchema = PlanTaskInputSchema.extend({
  planId: EntityIdSchema,
  projectId: EntityIdSchema,
  planRevision: z.number().int().min(1),
  status: TaskLifecycleStatusSchema.default("queued"),
  attemptCount: z.number().int().min(0).default(0),
  activeAttemptId: EntityIdSchema.optional(),
  outputArtifactIds: z.array(EntityIdSchema).default([]),
  lastError: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type PlanTaskRecord = z.infer<typeof PlanTaskRecordSchema>;

export const PlanTaskViewSchema = PlanTaskRecordSchema.extend({
  readiness: TaskReadinessSchema,
  blockedByTaskIds: z.array(EntityIdSchema).default([]),
  waitingOnTaskIds: z.array(EntityIdSchema).default([]),
});
export type PlanTaskView = z.infer<typeof PlanTaskViewSchema>;

export const PlanStatusSchema = z.enum([
  "draft",
  "active",
  "paused",
  "stalled",
  "completed",
  "failed",
  "cancelled",
  "superseded",
]);
export type PlanStatus = z.infer<typeof PlanStatusSchema>;

export const PlanRevisionSchema = z.object({
  planId: EntityIdSchema,
  revision: z.number().int().min(1),
  author: z.string().min(1).max(80),
  reason: z.string().max(400).default(""),
  basedOnCheckIds: z.array(EntityIdSchema).default([]),
  taskIds: z.array(EntityIdSchema),
  createdAt: z.string(),
});
export type PlanRevision = z.infer<typeof PlanRevisionSchema>;

export const PlanSchema = z.object({
  id: EntityIdSchema,
  projectId: EntityIdSchema,
  title: z.string().min(1).max(140),
  revision: z.number().int().min(1).default(1),
  status: PlanStatusSchema.default("draft"),
  creationMode: CreationModeSchema.optional(),
  templateId: EntityIdSchema.optional(),
  createdBy: z.string().min(1).max(80).default("external_brain"),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Plan = z.infer<typeof PlanSchema>;

export const TaskAttemptStatusSchema = z.enum([
  "running",
  "succeeded",
  "failed",
  "cancelled",
  "superseded",
  "timed_out",
]);
export type TaskAttemptStatus = z.infer<typeof TaskAttemptStatusSchema>;

export const TaskAttemptSchema = z.object({
  attemptId: EntityIdSchema,
  planId: EntityIdSchema,
  projectId: EntityIdSchema,
  taskId: EntityIdSchema,
  planRevision: z.number().int().min(1),
  attemptNumber: z.number().int().min(1),
  ownerId: z.string().min(1).max(120),
  ownerHostname: z.string().min(1).max(120).optional(),
  workerPid: z.number().int().positive().optional(),
  executorId: z.string().min(1).max(80),
  adapterId: z.string().min(1).max(80).optional(),
  resourceSetId: EntityIdSchema.optional(),
  providerId: EntityIdSchema.optional(),
  selectionReasons: z.array(z.string().min(1).max(200)).default([]),
  inputHashes: z.record(z.string(), Sha256Schema).default({}),
  stagingDir: z.string().min(1),
  status: TaskAttemptStatusSchema,
  outputArtifactIds: z.array(EntityIdSchema).default([]),
  checkIds: z.array(EntityIdSchema).default([]),
  logPath: z.string().optional(),
  summary: z.string().default(""),
  error: z.string().optional(),
  startedAt: z.string(),
  finishedAt: z.string().optional(),
});
export type TaskAttempt = z.infer<typeof TaskAttemptSchema>;

export const PlanTemplateSchema = z.object({
  id: EntityIdSchema,
  name: z.string().min(1).max(140),
  description: z.string().max(500).default(""),
  workspaceKinds: z.array(WorkspaceKindSchema).min(1),
  tasks: z.array(PlanTaskInputSchema).min(1),
  tags: z.array(z.string().min(1).max(40)).default([]),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type PlanTemplate = z.infer<typeof PlanTemplateSchema>;
