import type {
  ExecutorEffort,
  ExecutorKind,
  ProjectState,
  QcReport,
  Storyboard,
  VisualReviewIssue,
  VisualReviewReport,
  WorkerRole,
} from "../../contracts/index.js";
import type { IsolatedWorkerBundle } from "../injector.js";

export interface RoleExecutionRequest {
  role: WorkerRole;
  projectId: string;
  shotId?: string;
  brief: string;
  project: ProjectState;
  qcReport?: QcReport;
  previousIssues?: VisualReviewIssue[];
  bundle: IsolatedWorkerBundle;
  timeoutSec: number;
  round: number;
  modelOverride?: string;
  effortOverride?: ExecutorEffort;
  contactSheetPath?: string;
  signal?: AbortSignal;
}

export interface RoleExecutionResult {
  ok: boolean;
  executorId: string;
  durationMs: number;
  summary: string;
  logPath?: string;
  error?: string;
  storyboard?: Storyboard;
  shotPropsPatch?: Record<string, unknown>;
  customShotCode?: string;
  review?: Omit<VisualReviewReport, "reviewId" | "createdAt">;
}

export interface IRoleExecutor {
  readonly id: string;
  readonly kind: ExecutorKind;
  isAvailable(): boolean;
  execute(req: RoleExecutionRequest): Promise<RoleExecutionResult>;
}
