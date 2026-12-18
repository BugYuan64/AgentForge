import { z } from "zod";
import type { WorkerSubmission } from "./artifact.js";
import type {
  CreationProject,
  DomainPatchOperation,
  DomainPatchResult,
  WorkspaceKind,
} from "./creation.js";
import {
  CapabilityNameSchema,
  EntityIdSchema,
  ResourceClaimKeySchema,
  Sha256Schema,
} from "./ids.js";
import type { PlanTaskRecord, TaskAttempt } from "./plan.js";

export const CheckKindSchema = z.enum(["automatic", "creative"]);
export type CheckKind = z.infer<typeof CheckKindSchema>;

export const CheckVerdictSchema = z.enum(["passed", "failed", "unavailable", "skipped"]);
export type CheckVerdict = z.infer<typeof CheckVerdictSchema>;

export const CheckEvidenceSchema = z.object({
  label: z.string().min(1).max(120),
  relativePath: z.string().min(1).max(300).optional(),
  artifactId: EntityIdSchema.optional(),
  sha256: Sha256Schema.optional(),
  detail: z.string().max(500).default(""),
});
export type CheckEvidence = z.infer<typeof CheckEvidenceSchema>;

export const CheckResultSchema = z.object({
  id: EntityIdSchema,
  projectId: EntityIdSchema,
  planId: EntityIdSchema.optional(),
  taskId: EntityIdSchema.optional(),
  attemptId: EntityIdSchema.optional(),
  artifactId: EntityIdSchema.optional(),
  checkerId: z.string().min(1).max(80),
  kind: CheckKindSchema,
  verdict: CheckVerdictSchema,
  blocking: z.boolean().default(true),
  reviewer: z.string().max(80).optional(),
  summary: z.string().max(600),
  metrics: z.record(z.string(), z.unknown()).default({}),
  evidence: z.array(CheckEvidenceSchema).default([]),
  createdAt: z.string(),
});
export type CheckResult = z.infer<typeof CheckResultSchema>;

export const ResourceClaimSchema = z.object({
  claimKey: ResourceClaimKeySchema,
  projectId: EntityIdSchema,
  taskId: EntityIdSchema,
  attemptId: EntityIdSchema,
  ownerId: z.string().min(1).max(120),
  acquiredAt: z.string(),
  heartbeatAt: z.string(),
  expiresAt: z.string(),
});
export type ResourceClaim = z.infer<typeof ResourceClaimSchema>;

export const ExecutorLeaseSchema = z.object({
  leaseId: EntityIdSchema,
  executorId: z.string().min(1).max(80),
  projectId: EntityIdSchema,
  taskId: EntityIdSchema,
  attemptId: EntityIdSchema,
  ownerId: z.string().min(1).max(120),
  acquiredAt: z.string(),
  heartbeatAt: z.string(),
  expiresAt: z.string(),
});
export type ExecutorLease = z.infer<typeof ExecutorLeaseSchema>;

export const CoordinatorLeaseSchema = z.object({
  slot: z.literal("primary").default("primary"),
  ownerId: z.string().min(1).max(120),
  pid: z.number().int().positive(),
  hostname: z.string().min(1).max(120),
  acquiredAt: z.string(),
  heartbeatAt: z.string(),
  expiresAt: z.string(),
});
export type CoordinatorLease = z.infer<typeof CoordinatorLeaseSchema>;

export const PlatformEventSchema = z.object({
  seq: z.number().int().positive(),
  projectId: z.string().min(1).max(64),
  planId: EntityIdSchema.optional(),
  runId: EntityIdSchema.optional(),
  taskId: EntityIdSchema.optional(),
  attemptId: EntityIdSchema.optional(),
  type: z.string().min(1).max(80),
  timestamp: z.string(),
  payload: z.record(z.string(), z.unknown()).default({}),
});
export type PlatformEvent = z.infer<typeof PlatformEventSchema>;

export const CapabilityDeclarationSchema = z.object({
  capability: CapabilityNameSchema,
  adapterId: z.string().min(1).max(64),
  workspaceKind: z.enum(["video", "modeling", "game", "custom"]),
  description: z.string().max(400),
  outputKinds: z.array(z.string().min(1).max(64)).min(1),
  requiredTools: z.array(z.string().min(1).max(64)).default([]),
  optionalTools: z.array(z.string().min(1).max(64)).default([]),
  mutatesWorkspace: z.boolean().default(false),
  requiredWriteClaims: z.array(z.string().min(1).max(120)).default([]),
  supportsWorkers: z.boolean().default(false),
});
export type CapabilityDeclaration = z.infer<typeof CapabilityDeclarationSchema>;

export const PLATFORM_ENFORCED_BUDGETS = ["timeoutSec", "maxAttempts", "maxOutputBytes"] as const;
export const PLATFORM_ADVISORY_BUDGETS = ["maxMemoryMb"] as const;

export const CheckScopeSchema = z.enum(["artifact", "workspace"]);
export type CheckScope = z.infer<typeof CheckScopeSchema>;

export const AdapterToolProbeSchema = z.object({
  toolId: z.string().min(1).max(64),
  available: z.boolean(),
  required: z.boolean().default(false),
  version: z.string().optional(),
  resolvedPath: z.string().optional(),
  detail: z.string(),
});
export type AdapterToolProbe = z.infer<typeof AdapterToolProbeSchema>;

export const AdapterEnvironmentProbeSchema = z.object({
  adapterId: z.string().min(1).max(64),
  workspaceKind: z.enum(["video", "modeling", "game", "custom"]),
  available: z.boolean(),
  tools: z.array(AdapterToolProbeSchema).default([]),
  capabilities: z.array(CapabilityDeclarationSchema).default([]),
  notes: z.string().default(""),
});
export type AdapterEnvironmentProbe = z.infer<typeof AdapterEnvironmentProbeSchema>;

/** Immutable artifact metadata exposed to workspace handlers during patch evaluation. */
export interface WorkspaceArtifact {
  id: string;
  casRelativePath: string;
  sha256: string;
  size: number;
  filename: string;
  kind: string;
}

export type WorkspaceArtifactResolver = (artifactId: string) => WorkspaceArtifact | undefined;

export interface DomainWorkspaceHandler {
  readonly kind: WorkspaceKind;
  ensureWorkspace(
    project: CreationProject,
    workspaceId: string,
    metadata?: Record<string, unknown>,
  ): { rootRelativePath: string; revision: number; metadata: Record<string, unknown> };
  getRevision(project: CreationProject, workspaceId: string): number;
  applyPatch(
    project: CreationProject,
    patch: DomainPatchOperation,
  ): Promise<DomainPatchResult> | DomainPatchResult;
  /** Optional candidate-directory hooks allowing WorkspaceRegistry to verify patches before touching the formal workspace. */
  ensureWorkspaceAtRoot?(
    project: CreationProject,
    workspaceId: string,
    rootAbsolutePath: string,
    metadata?: Record<string, unknown>,
  ): { rootRelativePath: string; revision: number; metadata: Record<string, unknown> };
  getRevisionAtRoot?(
    project: CreationProject,
    workspaceId: string,
    rootAbsolutePath: string,
  ): number;
  applyPatchAtRoot?(
    project: CreationProject,
    patch: DomainPatchOperation,
    rootAbsolutePath: string,
    resolveArtifact?: WorkspaceArtifactResolver,
  ): Promise<DomainPatchResult> | DomainPatchResult;
}

export interface AdapterTaskContext {
  repoRoot: string;
  dataRoot: string;
  project: CreationProject;
  task: PlanTaskRecord;
  attempt: TaskAttempt;
  workDir: string;
  inputsDir: string;
  stagingDir: string;
  inputArtifacts: Record<
    string,
    {
      artifactId: string;
      kind: string;
      filename: string;
      sha256: string;
      stagedInputPath: string;
      metadata: Record<string, unknown>;
    }
  >;
  signal: AbortSignal;
}

/** Immutable artifact committed to the platform CAS for a task output before workspace patches run. */
export interface CommittedTaskArtifact {
  id: string;
  kind: string;
  filename: string;
  relativePath: string;
  casRelativePath: string;
  sha256: string;
  size: number;
  mimeType?: string;
  metadata: Record<string, unknown>;
}

export interface AdapterPatchContext {
  repoRoot: string;
  dataRoot: string;
  project: CreationProject;
  task: PlanTaskRecord;
  attempt: TaskAttempt;
  artifacts: CommittedTaskArtifact[];
}

/** Resource selection can limit probes to the tools required by its candidates. */
export interface AdapterProbeOptions {
  requiredTools: string[];
}

export interface AdapterTaskExecutionResult {
  submission: WorkerSubmission;
  logs?: string;
}

export interface DomainAdapter {
  readonly id: string;
  readonly workspaceKind: WorkspaceKind;
  probe(options?: AdapterProbeOptions): AdapterEnvironmentProbe;
  capabilities(): CapabilityDeclaration[];
  /**
   * Derives mandatory write-claim keys from capability, workspace target, and task parameters.
   * Scheduler merges these with any caller-provided claims so parallel tasks cannot collide by omission.
   */
  resolveRequiredWriteClaims?(project: CreationProject, task: PlanTaskRecord): string[];
  /** Optional provider inference for adapters with multiple interchangeable providers. */
  inferProviderId?(task: PlanTaskRecord): string | undefined;
  /** Classifies whether an adapter checker operates on raw candidate artifacts or requires the merged workspace. */
  getCheckScope?(checkerId: string): CheckScope;
  executeTask(context: AdapterTaskContext): Promise<AdapterTaskExecutionResult>;
  /**
   * Optional post-commit patch derivation. Called after staged outputs have immutable CAS IDs so
   * adapters can bind committed artifacts and copy their bytes into a workspace patch.
   */
  finalizeSubmissionPatches?(
    input: AdapterPatchContext,
  ): Promise<DomainPatchOperation[]> | DomainPatchOperation[];
  runCheck?(input: {
    checkerId: string;
    project: CreationProject;
    task: PlanTaskRecord;
    attempt: TaskAttempt;
    artifactPath?: string;
    artifactMetadata?: Record<string, unknown>;
    workspaceRootOverride?: string;
    candidateWorkspaceRoots?: Record<string, string>;
    params?: Record<string, unknown>;
  }): Promise<Omit<CheckResult, "id" | "createdAt">>;
  cleanupTemp?(workDir: string): Promise<void> | void;
}
