import type { CircuitCheckResult } from "../../../../platform/executors/index.js";
import {
  type DynamicOrchestration,
  type PipelineBudget,
  PipelineBudgetSchema,
  type PipelineRunState,
  PipelineRunStateSchema,
} from "../shared/contracts/index.js";
import { shortId } from "../shared/hash.js";

export type OrchestratorEventHandler = (event: {
  type: string;
  projectId: string;
  runId: string;
  payload: Record<string, unknown>;
}) => void;

export type RunOptions = {
  projectId: string;
  brief: string;
  triggeredBy: PipelineRunState["triggeredBy"];
  budget?: Partial<PipelineBudget>;
  orchestration?: DynamicOrchestration;
  skipDirector?: boolean;
  skipRender?: boolean;
  renderScale?: number;
  onEvent?: OrchestratorEventHandler;
  isCancelled?: () => boolean;
};

export class PipelineStop extends Error {
  constructor(
    readonly status: "cancelled" | "budget_exhausted",
    message: string,
  ) {
    super(message);
  }
}

export class WorkerTimeout extends Error {}

export function openCircuitMessage(executorId: string, circuit: CircuitCheckResult): string {
  return `Executor '${executorId}' circuit is open (${circuit.kind}) until ${circuit.cooldownUntil}. ${circuit.reason}`;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class RunContext {
  readonly state: PipelineRunState;
  readonly deadline: number;

  constructor(readonly options: RunOptions) {
    this.state = PipelineRunStateSchema.parse({
      runId: shortId("run"),
      projectId: options.projectId,
      triggeredBy: options.triggeredBy,
      brief: options.brief,
      status: "running",
      currentStage: "queued",
      revisionRound: 0,
      workerCallsUsed: 0,
      budget: PipelineBudgetSchema.parse(options.budget ?? {}),
      startedAt: new Date().toISOString(),
    });
    this.deadline = performance.now() + this.state.budget.maxTotalSec * 1_000;
  }

  emit(type: string, payload: Record<string, unknown> = {}): void {
    const { projectId, runId } = this.state;
    this.options.onEvent?.({ type, projectId, runId, payload });
  }

  checkpoint(): void {
    if (this.options.isCancelled?.()) throw new PipelineStop("cancelled", "Pipeline cancelled");
    if (performance.now() >= this.deadline)
      throw new PipelineStop("budget_exhausted", "Pipeline time budget exhausted");
  }

  checkWorkerBudget(): void {
    this.checkpoint();
    if (this.state.workerCallsUsed >= this.state.budget.maxWorkerCalls) {
      throw new PipelineStop("budget_exhausted", "Pipeline worker call budget exhausted");
    }
  }

  stage(stage: string): void {
    this.checkpoint();
    this.state.currentStage = stage;
    this.emit("stage_started", { stage, revisionRound: this.state.revisionRound });
  }
}
