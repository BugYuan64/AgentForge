import type { WorkerAuditSummary } from "../../../../../../platform/workers/index.js";
import type {
  CreativeProposalBundle,
  DirectorMode,
  ExecutorEffort,
  ExecutorKind,
  PlanDraft,
  ProjectState,
  QcReport,
  Storyboard,
  VisualReviewIssue,
  VisualReviewReport,
  WorkerRole,
} from "../../../shared/contracts/index.js";
import type { IsolatedWorkerBundle } from "../injector.js";

export interface RoleExecutionRequest {
  role: WorkerRole;
  directorMode?: DirectorMode;
  projectId: string;
  shotId?: string;
  brief: string;
  project: ProjectState;
  qcReport?: QcReport;
  previousIssues?: VisualReviewIssue[];
  bundle: IsolatedWorkerBundle;
  timeoutSec: number;
  idleTimeoutSec?: number;
  round: number;
  modelOverride?: string;
  effortOverride?: ExecutorEffort;
  contactSheetPath?: string;
  attachments?: string[];
  signal?: AbortSignal;
  onPid?: (pid: number | undefined) => void;
  onActivity?: () => void;
}

export interface RoleExecutionResult {
  ok: boolean;
  executorId: string;
  durationMs: number;
  summary: string;
  logPath?: string;
  error?: string;
  storyboard?: Storyboard;
  proposals?: CreativeProposalBundle;
  refinedSpec?: Record<string, unknown>;
  planDraft?: PlanDraft;
  shotPropsPatch?: Record<string, unknown>;
  customShotCode?: string;
  review?: Omit<VisualReviewReport, "reviewId" | "createdAt">;
  audit?: WorkerAuditSummary;
  profileName?: string;
  outputFilePath?: string;
}

export interface IRoleExecutor {
  readonly id: string;
  readonly kind: ExecutorKind;
  readonly supportsMultimodal?: boolean;
  isAvailable(): boolean;
  execute(req: RoleExecutionRequest): Promise<RoleExecutionResult>;
}
