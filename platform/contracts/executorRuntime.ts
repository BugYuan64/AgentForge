import { z } from "zod";
import {
  type ExtensibleExecutorKind,
  ExtensibleExecutorKindSchema,
  type WorkerRoleId,
  WorkerRoleIdSchema,
} from "./pluginRegistry.js";

/**
 * Pure, browser-safe executor runtime Zod schemas shared by `platform/executors/`,
 * `platform/roles/`, and Remotion-sandboxed contracts (strictly zero `node:*` imports).
 */

export type ExecutorKind = ExtensibleExecutorKind;
export type WorkerRole = WorkerRoleId;

export const UPSTREAM_STREAM_ERROR_CODE = "UPSTREAM_STREAM_ERROR" as const;
export const INTERACTIVE_PROMPT_ERROR_CODE = "INTERACTIVE_PROMPT_DENIED" as const;
export const PERMISSION_DENIED_ERROR_CODE = "PERMISSION_DENIED" as const;

export interface StreamLineInspection {
  /** True only when the line represents meaningful forward progress (should reset idle watchdog). */
  isProgress: boolean;
  /** True when the line represents a transient/internal error event (must NOT reset idle watchdog). */
  softError?: boolean;
  /** Non-empty string triggers immediate abort + fast failover with this reason. */
  fatalError?: string;
  /** Optional normalized error code (e.g. "UPSTREAM_STREAM_ERROR"). */
  errorCode?: string;
  /** When false, fatalError aborts the run without tripping WorkerCircuitBreaker or marking retryable. Defaults to true. */
  tripCircuit?: boolean;
}

export const EffectiveValueSourceSchema = z.enum([
  "call_override",
  "plugin_config",
  "env",
  "cli_config",
  "cli_default",
  "builtin",
]);
export type EffectiveValueSource = z.infer<typeof EffectiveValueSourceSchema>;

export const ExecutorEffortSchema = z.enum(["low", "medium", "high", "xhigh", "max", "ultra"]);
export type ExecutorEffort = z.infer<typeof ExecutorEffortSchema>;

export const ExecutorTierSchema = z.enum(["fast", "balanced", "high"]);
export type ExecutorTier = z.infer<typeof ExecutorTierSchema>;

export const ExecutorDefinitionSchema = z.object({
  kind: ExtensibleExecutorKindSchema,
  enabled: z.boolean().default(true),
  binary: z.string().optional(),
  model: z.string().optional(),
  apiBaseUrl: z.string().optional(),
  apiKeyEnv: z.string().optional(),
  passEnv: z.array(z.string().min(1).max(80)).max(32).optional(),
  extraArgs: z.array(z.string()).default([]),
  effort: ExecutorEffortSchema.optional(),
  tier: ExecutorTierSchema.default("balanced"),
  /** @deprecated Concurrency belongs to roles (`roles.*`), not underlying executor resources (unlimited when omitted). */
  maxConcurrency: z.number().int().min(1).optional(),
  capabilities: z.array(z.string().min(1)).default([]),
  recommendedRoles: z.array(WorkerRoleIdSchema).default([]),
  notes: z.string().max(240).default(""),
});
export type ExecutorDefinition = z.infer<typeof ExecutorDefinitionSchema>;

export const ResolvedWorkerRuntimeSchema = z.object({
  executorId: z.string().min(1),
  kind: ExtensibleExecutorKindSchema,
  enabled: z.boolean().default(true),
  binary: z.string().optional(),
  tier: ExecutorTierSchema,
  available: z.boolean(),
  configuredModel: z.string().optional(),
  effectiveModel: z.string().min(1),
  effectiveModelSource: EffectiveValueSourceSchema,
  configuredEffort: ExecutorEffortSchema.optional(),
  effectiveEffort: z.string().min(1),
  effectiveEffortSource: EffectiveValueSourceSchema,
  availableModels: z.array(z.string().min(1)).default([]),
  /** Optional legacy resource cap; omitted means concurrency is governed solely by role configuration. */
  maxConcurrency: z.number().int().min(1).optional(),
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

const nonNegativeInt = z.number().int().nonnegative();

export const WorkerAuditSummarySchema = z.object({
  exitCode: z.number().int().nullable(),
  durationMs: z.number().finite().nonnegative(),
  inputTokens: nonNegativeInt,
  cachedInputTokens: nonNegativeInt,
  outputTokens: nonNegativeInt,
  reasoningTokens: nonNegativeInt,
  commandCount: nonNegativeInt,
  failedCommandCount: nonNegativeInt,
  mcpCallCount: nonNegativeInt,
  suspiciousHits: z.array(z.string()),
  changedFiles: z.array(z.string()),
});
export type WorkerAuditSummary = z.infer<typeof WorkerAuditSummarySchema>;
