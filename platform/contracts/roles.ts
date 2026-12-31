import { z } from "zod";
import type { WorkerAuditSummary } from "./executorRuntime.js";
import type {
  PlatformExecutorKind,
  PlatformExpertDomain,
  PlatformVisualEvidenceBundle,
  PlatformVisualReviewReport,
  WorkerAllocationSlot,
  WorkerRoleSlotDescriptor,
} from "./expertSlots.js";
import type { PendingEnableApproval } from "./pluginRegistry.js";
import type { PromptEntryMode } from "./prompt.js";
import type { DirectorMode } from "./proposals.js";
import type { CreationMode } from "./workflowNode.js";

/**
 * Typed Role Port contracts exposed by the microkernel (`platform/roles/`)
 * so each domain (`image`, `video`/`media`, `modeling`, `game`) orchestrates
 * the 4 platform roles cleanly without leaking domain logic into `platform/`.
 */

export const BuiltinPlatformRoleIdSchema = z.enum([
  "brain",
  "director",
  "visual_reviewer",
  "worker",
]);
export type BuiltinPlatformRoleId = z.infer<typeof BuiltinPlatformRoleIdSchema>;

export const RoleAuthoredBySchema = z.enum([
  "platform_role",
  "external_brain",
  "external_brain_fallback",
]);
export type RoleAuthoredBy = z.infer<typeof RoleAuthoredBySchema>;

export const RoleBypassSeveritySchema = z.enum([
  "none",
  "justified_fallback",
  "unjustified_bypass",
]);
export type RoleBypassSeverity = z.infer<typeof RoleBypassSeveritySchema>;

export const RoleExecutionOutcomeSchema = z.enum(["succeeded", "failed", "timed_out", "cancelled"]);
export type RoleExecutionOutcome = z.infer<typeof RoleExecutionOutcomeSchema>;

export const RoleProvenanceEntrySchema = z.object({
  role: BuiltinPlatformRoleIdSchema,
  roleInstance: z.string().trim().min(1).max(96).optional(),
  action: z.string().trim().min(1).max(120),
  authoredBy: RoleAuthoredBySchema,
  outcome: RoleExecutionOutcomeSchema.optional(),
  executorId: z.string().trim().min(1).max(96).optional(),
  model: z.string().trim().min(1).max(160).optional(),
  runId: z.string().trim().min(1).max(120).optional(),
  failedRunId: z.string().trim().min(1).max(120).optional(),
  bypassReason: z.string().trim().min(1).max(500).optional(),
  bypassSeverity: RoleBypassSeveritySchema.default("none"),
  recordedAt: z.string(),
});
export type RoleProvenanceEntry = z.infer<typeof RoleProvenanceEntrySchema>;

export const RoleProvenanceSummarySchema = z.object({
  totalEntries: z.number().int().nonnegative(),
  platformRoleCount: z.number().int().nonnegative(),
  failedPlatformRoleCount: z.number().int().nonnegative().default(0),
  justifiedFallbackCount: z.number().int().nonnegative(),
  unjustifiedBypassCount: z.number().int().nonnegative(),
  bypassedRoles: z.array(BuiltinPlatformRoleIdSchema),
  downgraded: z.boolean(),
  warningBanner: z.string().optional(),
  entries: z.array(RoleProvenanceEntrySchema),
});
export type RoleProvenanceSummary = z.infer<typeof RoleProvenanceSummarySchema>;

export type RoleInstanceTarget = BuiltinPlatformRoleId | `${BuiltinPlatformRoleId}:${string}`;

export type RoleContextFileValue =
  | string
  | { kind: "inline"; content: string }
  | { kind: "copy"; sourcePath: string };

export interface RoleAttemptTraceEntry {
  attempt: number;
  executorId: string;
  candidateId?: string;
  model?: string;
  effort?: string;
  ok: boolean;
  durationMs: number;
  timedOut?: boolean;
  idleTimedOut?: boolean;
  streamLogPath?: string;
  error?: string;
  readonly errorCode?: string;
}

export const ROLE_NEEDS_INPUT_FILENAME = "needs-input.json" as const;

export const RoleBlockingQuestionSchema = z.object({
  id: z.string().trim().min(1).max(64),
  question: z.string().trim().min(1).max(400),
  options: z.array(z.string().trim().min(1).max(160)).min(2).max(8).optional(),
  defaultOption: z.string().trim().min(1).max(160).optional(),
  required: z.boolean().default(true),
  rationale: z.string().trim().min(1).max(300).optional(),
});
export type RoleBlockingQuestion = z.infer<typeof RoleBlockingQuestionSchema>;

export const RoleNeedsInputPayloadSchema = z.object({
  status: z.literal("needs_input"),
  summary: z.string().trim().min(1).max(600),
  blockingQuestions: z.array(RoleBlockingQuestionSchema).min(1).max(8),
  partialArtifacts: z.array(z.string().trim().min(1).max(240)).max(32).optional(),
  resumeHint: z.string().trim().min(1).max(400).optional(),
});
export type RoleNeedsInputPayload = z.infer<typeof RoleNeedsInputPayloadSchema>;

export interface RoleValidationOutcome<TArtifact = unknown> {
  ok: boolean;
  artifact?: TArtifact;
  blockingIssues: string[];
  warnings?: string[];
  repairPromptHint?: string;
  repairAttachments?: string[];
  repairAttachmentsOnly?: boolean;
  needsInput?: RoleNeedsInputPayload;
}

export interface RoleWorkspaceContext<TTask = unknown> {
  task: TTask;
  workerDir: string;
  outputDir: string;
  contextDir: string;
  attachmentsDir: string;
}

export interface RoleTaskValidator<TTask = unknown, TArtifact = unknown> {
  validate(ctx: {
    task: TTask;
    attempt: number;
    workerDir: string;
    outputDir: string;
    rawText?: string;
    parsedJson?: unknown;
    stagedAttachments?: readonly string[];
  }): Promise<RoleValidationOutcome<TArtifact>> | RoleValidationOutcome<TArtifact>;
}

export interface RoleRuntimeInputs<TTask = unknown, TArtifact = unknown> {
  roleInstance?: string;
  taskMode?: string;
  contextFiles?: Record<string, RoleContextFileValue>;
  prepareWorkspace?(ctx: RoleWorkspaceContext<TTask>): Promise<void> | void;
  maxRepairAttempts?: number;
  validator?: RoleTaskValidator<TTask, TArtifact>;
}

// ---------------------------------------------------------------------------
// 1. Brain Role Port (External Brain Gate & Governance Boundaries)
// ---------------------------------------------------------------------------

export interface ProposalGateCheckInput {
  bundleId?: string;
  selectedOptionId?: string;
  availableOptionIds?: readonly string[];
  approvalMode?: "required" | "waived_by_user";
}

export interface ProposalGateCheckResult {
  status: "approved" | "waived_by_user" | "awaiting_user_selection" | "invalid_selection";
  message: string;
  selectedOptionId?: string;
}

export interface CreationModeGateInput {
  creationMode?: CreationMode;
}

export interface CreationModeGateResult {
  resolved: boolean;
  creationMode?: CreationMode;
  requiresDecisionGatePause: boolean;
  advisory?: string;
}

export interface EnableApprovalCheckInput {
  changes: readonly PendingEnableApproval[];
  userApprovedEnableToggle?: boolean;
  approvalNote?: string;
}

export interface EnableApprovalCheckResult {
  approved: boolean;
  pendingApproval: PendingEnableApproval[];
  approvalNote?: string;
}

export interface DeliverableAcceptanceCheckInput {
  deliverableId: string;
  artifactSha256?: string;
  qcPassed?: boolean;
  visualReviewVerdict?: "approve" | "revise" | "needs_brain_visual_review";
  brainExplicitlyApproved?: boolean;
}

export interface DeliverableAcceptanceCheckResult {
  acceptable: boolean;
  blockingReasons: string[];
}

export const UnifiedDeliveryGateStatusSchema = z.enum([
  "stale",
  "tech_qc_failed",
  "pending_visual_review",
  "visual_review_failed",
  "delivery_approved",
  "approved_with_role_bypass_warning",
]);
export type UnifiedDeliveryGateStatus = z.infer<typeof UnifiedDeliveryGateStatusSchema>;

export interface RoleDispatchGateInput {
  projectId?: string;
  role: Exclude<BuiltinPlatformRoleId, "brain">;
  roleInstance?: string;
  action: string;
  roleEnabled: boolean;
  readyExecutorIds: readonly string[];
  usedPlatformRole: boolean;
  outcome?: RoleExecutionOutcome;
  executorId?: string;
  model?: string;
  runId?: string;
  bypassReason?: string;
  failedRunId?: string;
  requireVerifiedFailedRun?: boolean;
  verifyFailedRunId?: (
    failedRunId: string,
    context: { projectId?: string; role: string; roleInstance?: string },
  ) => boolean | { ok: boolean; reason?: string };
  recordedAt?: string;
}

export interface RoleDispatchGateResult {
  allowed: true;
  bypassed: boolean;
  severity: RoleBypassSeverity;
  downgradesDeliveryReport: boolean;
  advisory?: string;
  provenance: RoleProvenanceEntry;
}

export interface BrainGatePort {
  readonly role: "brain";
  evaluateProposalGate(input: ProposalGateCheckInput): ProposalGateCheckResult;
  evaluateCreationMode(input: CreationModeGateInput): CreationModeGateResult;
  evaluateEnableApproval(input: EnableApprovalCheckInput): EnableApprovalCheckResult;
  evaluateDeliverableAcceptance(
    input: DeliverableAcceptanceCheckInput,
  ): DeliverableAcceptanceCheckResult;
  evaluateRoleDispatchGate(input: RoleDispatchGateInput): RoleDispatchGateResult;
  summarizeRoleProvenance(entries: readonly RoleProvenanceEntry[]): RoleProvenanceSummary;
}

// ---------------------------------------------------------------------------
// 2. Director Role Port (Single-Instance Creative & Planning Director)
// ---------------------------------------------------------------------------

export interface DirectorProfileRuleContext {
  domain: PlatformExpertDomain;
  mode: DirectorMode;
  roleInstance?: string;
  entryMode?: PromptEntryMode;
  brief: string;
}

export interface DomainDirectorProfile {
  readonly domain: PlatformExpertDomain;
  readonly aliases?: readonly PlatformExpertDomain[];
  readonly supportedModes?: readonly DirectorMode[];
  readonly defaultMaxRepairAttempts?: number | ((mode: DirectorMode) => number | undefined);
  resolveRoleInstance?(ctx: {
    domain: PlatformExpertDomain;
    mode: DirectorMode;
    brief?: string;
    roleInstance?: string;
  }): string | undefined;
  buildModeRules?(ctx: DirectorProfileRuleContext): string;
  normalizeOutput?(mode: DirectorMode, rawObj: Record<string, unknown>): Record<string, unknown>;
  normalizeProposalOption?(
    rawOption: Record<string, unknown>,
    baseOption: Record<string, unknown>,
  ): Record<string, unknown>;
  validateOutput?(ctx: {
    mode: DirectorMode;
    domain: PlatformExpertDomain;
    roleInstance?: string;
    rawObj: Record<string, unknown>;
    parsedArtifact: unknown;
    workerDir: string;
    outputDir: string;
  }): Promise<RoleValidationOutcome<unknown>> | RoleValidationOutcome<unknown>;
  defaultWorkflowSkills?(mode: DirectorMode, roleInstance?: string): string[];
  defaultSkillSearchRoots?(): string[];
  defaultToolingFallback?(): string[];
}

export interface DirectorRolePort<TDispatchOptions = unknown, TDispatchResult = unknown> {
  readonly role: "director";
  registerProfile(profile: DomainDirectorProfile, options?: { replace?: boolean }): void;
  getProfile(domain: PlatformExpertDomain): DomainDirectorProfile | undefined;
  listProfiles(): DomainDirectorProfile[];
  dispatch(options: TDispatchOptions): Promise<TDispatchResult>;
}

// ---------------------------------------------------------------------------
// 3. Visual Reviewer Role Port (Single-Instance Multimodal Critic)
// ---------------------------------------------------------------------------

export interface DomainReviewProfile {
  readonly domain: PlatformExpertDomain;
  readonly aliases?: readonly PlatformExpertDomain[];
  readonly evidencePromptHints?: readonly string[];
  readonly defaultRubricSkills?: readonly string[];
  readonly defaultSkillSearchRoots?: readonly string[];
  resolveRoleInstance?(
    evidence: PlatformVisualEvidenceBundle,
    ctx?: { brief?: string; roleInstance?: string; taskMode?: string },
  ): string | undefined;
  normalizeRawOutput?(
    body: Record<string, unknown>,
    evidence: PlatformVisualEvidenceBundle,
  ): Record<string, unknown>;
  /**
   * Optional pre-execution hard gate (e.g. interactive game domain requiring
   * a real graphical session). Returning a report short-circuits VLM execution.
   */
  preCheckGate?(
    evidence: PlatformVisualEvidenceBundle,
    ctx: { selectedExecutorId: string; evidenceImagePaths: string[]; now: string },
  ): PlatformVisualReviewReport | null;
  /**
   * Optional post-execution domain verdict adjustment (e.g. domain-specific
   * aesthetic scorecard floors or style-fidelity gates).
   */
  evaluateDomainVerdict?(
    report: PlatformVisualReviewReport,
    evidence: PlatformVisualEvidenceBundle,
  ): PlatformVisualReviewReport;
  /**
   * Hard output validator invoked inside the Visual Reviewer's self-repair loop
   * (e.g. mandatory domain scorecard presence, valid evidence attachment citations).
   */
  validateReport?(ctx: {
    report: PlatformVisualReviewReport;
    rawBody: Record<string, unknown>;
    evidence: PlatformVisualEvidenceBundle;
    stagedAttachments: readonly string[];
    roleInstance?: string;
  }):
    | Promise<RoleValidationOutcome<PlatformVisualReviewReport>>
    | RoleValidationOutcome<PlatformVisualReviewReport>;
}

export interface VisualReviewerRolePort<TReviewOptions = unknown, TReviewResult = unknown> {
  readonly role: "visual_reviewer";
  registerProfile(profile: DomainReviewProfile, options?: { replace?: boolean }): void;
  getProfile(domain: PlatformExpertDomain): DomainReviewProfile | undefined;
  listProfiles(): DomainReviewProfile[];
  review(options: TReviewOptions): Promise<TReviewResult>;
}

// ---------------------------------------------------------------------------
// 4. Worker Pool Role Port (Parallel Domain Coders / Producers)
// ---------------------------------------------------------------------------

export interface WorkerBatchTaskInput {
  id: string;
  brief: string;
  roleInstance?: string;
  taskMode?: string;
  userStyleNotes?: string;
  agentsMd?: string;
  briefFilename?: string;
  contextFiles?: Record<string, RoleContextFileValue>;
  attachments?: string[];
  designatedSkills?: string[];
  styleSkills?: string[];
  autoMatchStyles?: boolean;
  toolDriverIds?: string[];
  skillSearchRoots?: string[];
  timeoutSec?: number;
  idleTimeoutSec?: number;
  resolvedAnswers?: Record<string, string>;
  resumeFromWorkDir?: string;
  metadata?: Record<string, unknown>;
}

export type WorkerValidationOutcome<TArtifact = unknown> = RoleValidationOutcome<TArtifact>;

export interface WorkerTaskValidator<TArtifact = unknown> {
  validate(ctx: {
    task: WorkerBatchTaskInput;
    attempt: number;
    workerDir: string;
    outputDir: string;
    rawText?: string;
    parsedJson?: unknown;
    stagedAttachments?: readonly string[];
  }): Promise<RoleValidationOutcome<TArtifact>> | RoleValidationOutcome<TArtifact>;
}

export interface WorkerBatchItemResult<TArtifact = unknown> {
  taskId: string;
  slotIndex: number;
  ok: boolean;
  status?: "completed" | "needs_input" | "failed";
  mode: "dry_run" | "executed";
  executorId: string;
  executorKind: PlatformExecutorKind;
  model?: string;
  effort?: string;
  workerDir: string;
  stagedSkillPaths: string[];
  styleMode?: "neutral_prompt_driven" | "explicit_style_skills" | "auto_matched_style_skills";
  matchedStyleSkillIds?: string[];
  attempts: number;
  durationMs: number;
  streamLogPaths?: string[];
  attemptTrace?: RoleAttemptTraceEntry[];
  artifact?: TArtifact;
  audit?: WorkerAuditSummary;
  validationIssues?: string[];
  needsInput?: RoleNeedsInputPayload;
  blockingQuestions?: RoleBlockingQuestion[];
  resumeWorkDir?: string;
  error?: string;
}

export interface WorkerBatchRunRequest<TArtifact = unknown> {
  repoRoot: string;
  dataRoot: string;
  domain: PlatformExpertDomain;
  slotRole: string;
  runId?: string;
  tasks: readonly WorkerBatchTaskInput[];
  configPath?: string;
  defaultAgentsMd?: string;
  defaultSkills?: readonly string[];
  defaultStyleSkills?: readonly string[];
  autoMatchStyles?: boolean;
  defaultSkillSearchRoots?: readonly string[];
  defaultToolDriverIds?: readonly string[];
  allocationOverride?: WorkerAllocationSlot[];
  maxConcurrencyOverride?: number;
  requireWorkersEnabled?: boolean;
  maxRepairAttempts?: number;
  /** Maximum number of single-compute fallback hops after a task's primary executor fails (default 2). */
  maxFallbackHops?: number;
  /** Total wall-clock failover budget per task in seconds before skipping remaining fallback hops. */
  failoverBudgetSec?: number;
  allowedWritePrefixes?: readonly string[];
  useCircuitBreaker?: boolean;
  dryRun?: boolean;
  stageOnDryRun?: boolean;
  cleanupWorkerDir?: boolean;
  signal?: AbortSignal;
  onSpawn?: (pid: number | undefined) => void;
  onActivity?: () => void;
  prepareTaskWorkspace?(ctx: {
    task: WorkerBatchTaskInput;
    workerDir: string;
    outputDir: string;
    contextDir: string;
  }): Promise<void> | void;
  validator?: WorkerTaskValidator<TArtifact>;
}

export interface WorkerBatchRunOutcome<TArtifact = unknown> {
  ok: boolean;
  domain: PlatformExpertDomain;
  slotRole: string;
  mode: "dry_run" | "executed";
  concurrency: number;
  total: number;
  succeeded: number;
  failed: number;
  needsInputCount?: number;
  results: WorkerBatchItemResult<TArtifact>[];
}

export interface WorkerPoolRolePort {
  readonly role: "worker";
  registerSlot(descriptor: WorkerRoleSlotDescriptor, options?: { replace?: boolean }): void;
  getSlot(role: string): WorkerRoleSlotDescriptor | undefined;
  listSlots(domain?: PlatformExpertDomain): WorkerRoleSlotDescriptor[];
  runBatch<TArtifact = unknown>(
    request: WorkerBatchRunRequest<TArtifact>,
  ): Promise<WorkerBatchRunOutcome<TArtifact>>;
}
