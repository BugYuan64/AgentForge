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

export type BuiltinPlatformRoleId = "brain" | "director" | "visual_reviewer" | "worker";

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

export interface BrainGatePort {
  readonly role: "brain";
  evaluateProposalGate(input: ProposalGateCheckInput): ProposalGateCheckResult;
  evaluateCreationMode(input: CreationModeGateInput): CreationModeGateResult;
  evaluateEnableApproval(input: EnableApprovalCheckInput): EnableApprovalCheckResult;
  evaluateDeliverableAcceptance(
    input: DeliverableAcceptanceCheckInput,
  ): DeliverableAcceptanceCheckResult;
}

// ---------------------------------------------------------------------------
// 2. Director Role Port (Single-Instance Creative & Planning Director)
// ---------------------------------------------------------------------------

export interface DirectorProfileRuleContext {
  domain: PlatformExpertDomain;
  mode: DirectorMode;
  entryMode?: PromptEntryMode;
  brief: string;
}

export interface DomainDirectorProfile {
  readonly domain: PlatformExpertDomain;
  readonly aliases?: readonly PlatformExpertDomain[];
  readonly supportedModes?: readonly DirectorMode[];
  buildModeRules?(ctx: DirectorProfileRuleContext): string;
  normalizeOutput?(mode: DirectorMode, rawObj: Record<string, unknown>): Record<string, unknown>;
  normalizeProposalOption?(
    rawOption: Record<string, unknown>,
    baseOption: Record<string, unknown>,
  ): Record<string, unknown>;
  defaultWorkflowSkills?(mode: DirectorMode): string[];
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
  userStyleNotes?: string;
  agentsMd?: string;
  briefFilename?: string;
  contextFiles?: Record<string, string>;
  attachments?: string[];
  designatedSkills?: string[];
  styleSkills?: string[];
  autoMatchStyles?: boolean;
  toolDriverIds?: string[];
  skillSearchRoots?: string[];
  timeoutSec?: number;
  metadata?: Record<string, unknown>;
}

export interface WorkerValidationOutcome<TArtifact = unknown> {
  ok: boolean;
  artifact?: TArtifact;
  blockingIssues: string[];
  warnings?: string[];
  repairPromptHint?: string;
  repairAttachments?: string[];
}

export interface WorkerTaskValidator<TArtifact = unknown> {
  validate(ctx: {
    task: WorkerBatchTaskInput;
    attempt: number;
    workerDir: string;
    outputDir: string;
    rawText?: string;
    parsedJson?: unknown;
  }): Promise<WorkerValidationOutcome<TArtifact>> | WorkerValidationOutcome<TArtifact>;
}

export interface WorkerBatchItemResult<TArtifact = unknown> {
  taskId: string;
  slotIndex: number;
  ok: boolean;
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
  artifact?: TArtifact;
  audit?: WorkerAuditSummary;
  validationIssues?: string[];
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
  allowedWritePrefixes?: readonly string[];
  useCircuitBreaker?: boolean;
  dryRun?: boolean;
  stageOnDryRun?: boolean;
  cleanupWorkerDir?: boolean;
  signal?: AbortSignal;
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
