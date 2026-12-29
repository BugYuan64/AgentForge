import {
  defaultWorkerCircuitBreaker,
  type WorkerCircuitBreaker,
} from "../../../../platform/executors/index.js";
import {
  PersistedWorkerJobManager,
  type WorkerJobRecord,
} from "../../../../platform/roles/shared/index.js";
import type {
  AgentsConfig,
  DynamicRoleOverride,
  PipelineRunState,
  PluginRegistryConfig,
  ProjectState,
  RenderArtifactRecord,
  WorkerAttemptRecord,
} from "../shared/contracts/index.js";
import type { IVideoWorkspace } from "../shared/interfaces.js";
import type { QcVerifier } from "../video-code/qc.js";
import type { VideoRenderer } from "../video-code/renderer.js";
import type { ReportBuilder } from "../video-code/report.js";
import { validateAgentsConfig } from "./discovery.js";
import {
  dispatchSingleWorker,
  dispatchWorkerBatch,
  startSingleWorkerJob,
  startWorkerBatchJobs,
} from "./dispatchHelpers.js";
import { ExecutorFactory } from "./executors/factory.js";
import type { IRoleExecutor } from "./executors/types.js";
import { type PipelineLoopDeps, rerunSingleShot, runVideoPipeline } from "./pipelineLoop.js";
import type {
  DispatchWorkerBatchResult,
  DispatchWorkerOptions,
  DispatchWorkerResult,
  WorkerBatchOptions,
  WorkerBatchSlot,
} from "./roleRouting.js";
import type { OrchestratorEventHandler, RunOptions } from "./runContext.js";

export { ShotLockError, ShotLockManager } from "./locks.js";
export type { OrchestratorEventHandler } from "./runContext.js";

export class PipelineOrchestrator {
  private readonly factory: ExecutorFactory;
  private readonly config: AgentsConfig;
  private readonly workspace: IVideoWorkspace;
  private readonly renderer: VideoRenderer;
  private readonly qcVerifier: QcVerifier;
  private readonly reportBuilder: ReportBuilder;
  private readonly repoRoot: string;
  private readonly pluginRegistry?: PluginRegistryConfig;
  private readonly jobManager: PersistedWorkerJobManager;
  private readonly circuitBreaker: WorkerCircuitBreaker;

  constructor(options: {
    workspace: IVideoWorkspace;
    renderer: VideoRenderer;
    qcVerifier: QcVerifier;
    reportBuilder: ReportBuilder;
    repoRoot: string;
    config: AgentsConfig;
    pluginRegistry?: PluginRegistryConfig;
    executorOverrides?: Record<string, IRoleExecutor>;
    circuitBreaker?: WorkerCircuitBreaker;
    jobManager?: PersistedWorkerJobManager;
  }) {
    this.workspace = options.workspace;
    this.renderer = options.renderer;
    this.qcVerifier = options.qcVerifier;
    this.reportBuilder = options.reportBuilder;
    this.repoRoot = options.repoRoot;
    this.pluginRegistry = options.pluginRegistry;
    this.circuitBreaker = options.circuitBreaker ?? defaultWorkerCircuitBreaker;
    this.config = validateAgentsConfig(options.config);
    this.factory = new ExecutorFactory(options.config, options.executorOverrides);
    this.jobManager =
      options.jobManager ?? new PersistedWorkerJobManager(options.workspace.dataRoot);
  }

  private getDeps(): PipelineLoopDeps {
    return {
      factory: this.factory,
      config: this.config,
      workspace: this.workspace,
      renderer: this.renderer,
      qcVerifier: this.qcVerifier,
      reportBuilder: this.reportBuilder,
      repoRoot: this.repoRoot,
      pluginRegistry: this.pluginRegistry,
      jobManager: this.jobManager,
      circuitBreaker: this.circuitBreaker,
    };
  }

  runPipeline(options: RunOptions): Promise<PipelineRunState> {
    return runVideoPipeline(this.getDeps(), options);
  }

  rerunShot(options: {
    projectId: string;
    shotId: string;
    instruction: string;
    triggeredBy: PipelineRunState["triggeredBy"];
    override?: DynamicRoleOverride;
    skipRender?: boolean;
    renderScale?: number;
    onEvent?: OrchestratorEventHandler;
  }): Promise<{
    attempt: WorkerAttemptRecord;
    project: ProjectState;
    shotRender?: RenderArtifactRecord;
  }> {
    return rerunSingleShot(this.getDeps(), options);
  }

  dispatchWorker(options: DispatchWorkerOptions): Promise<DispatchWorkerResult> {
    return dispatchSingleWorker(this.getDeps(), options);
  }

  dispatchWorkers(options: WorkerBatchOptions): Promise<DispatchWorkerBatchResult> {
    return dispatchWorkerBatch(this.getDeps(), options);
  }

  startWorkerJob(
    options: DispatchWorkerOptions & {
      batchId?: string;
      taskId?: string;
    },
  ): WorkerJobRecord {
    return startSingleWorkerJob(this.getDeps(), options);
  }

  startWorkerBatch(options: WorkerBatchOptions): {
    batchId: string;
    jobs: WorkerJobRecord[];
    allocationSet?: WorkerBatchSlot[];
  } {
    return startWorkerBatchJobs(this.getDeps(), options);
  }

  getWorkerJob(jobId: string): WorkerJobRecord | undefined {
    return this.jobManager.getJob(jobId);
  }

  waitForWorkerJobs(
    jobIds: string[],
    timeoutMs?: number,
  ): Promise<{ completed: boolean; jobs: WorkerJobRecord[] }> {
    return this.jobManager.waitForJobs(jobIds, timeoutMs);
  }

  cancelWorkerJob(jobId: string): WorkerJobRecord {
    return this.jobManager.cancelJob(jobId);
  }
}
