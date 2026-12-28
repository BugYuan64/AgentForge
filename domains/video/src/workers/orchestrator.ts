import fs from "node:fs";
import path from "node:path";
import { ResourceDisabledError } from "../../../../platform/config/runtimeContext.js";
import {
  type WorkerAllocationSlot,
  WorkerAllocationSlotSchema,
} from "../../../../platform/contracts/expertSlots.js";
import {
  type CircuitCheckResult,
  defaultWorkerCircuitBreaker,
  normalizeExecutorModel,
  type WorkerAuditSummary,
  type WorkerCircuitBreaker,
} from "../../../../platform/executors/index.js";
import {
  defaultExpertSlotLock,
  PersistedWorkerJobManager,
  type WorkerJobRecord,
  type WorkerJobStatus,
} from "../../../../platform/roles/shared/index.js";
import { findFailingAestheticAxes } from "../roleProfiles.js";
import { syncAudioTimeline } from "../shared/audio.js";
import {
  type AgentsConfig,
  type CreativeProposalBundle,
  CreativeProposalBundleSchema,
  collectMcpCapableResources,
  type DirectorMode,
  type DynamicOrchestration,
  DynamicOrchestrationSchema,
  type DynamicRoleOverride,
  DynamicRoleOverrideSchema,
  type ExecutorEffort,
  type ExecutorTier,
  type ExternalMcpPlugin,
  type PipelineBudget,
  PipelineBudgetSchema,
  type PipelineRunState,
  PipelineRunStateSchema,
  type PlanDraft,
  PlanDraftSchema,
  type PluginRegistryConfig,
  type ProjectState,
  type QcReport,
  type RenderArtifactRecord,
  type Shot,
  StoryboardSchema,
  type VisualReviewIssue,
  type VisualReviewReport,
  VisualReviewReportSchema,
  type WorkerAttemptRecord,
  type WorkerRole,
  WorkerRoleSchema,
} from "../shared/contracts/index.js";
import { shortId } from "../shared/hash.js";
import type { IVideoWorkspace } from "../shared/interfaces.js";
import { resolveContainedPath } from "../shared/paths.js";
import { getAllowedCustomShotImports } from "../shared/pluginRegistry.js";
import { validateCustomShotSource, writeCustomShot } from "../video-code/customShotSandbox.js";
import type { PreviewStripReport } from "../video-code/previewInspect.js";
import type { QcVerifier } from "../video-code/qc.js";
import type { VideoRenderer } from "../video-code/renderer.js";
import type { ReportBuilder } from "../video-code/report.js";
import { resolveExecutorRuntime } from "../video-code/workerRuntime.js";
import { validateAgentsConfig } from "./discovery.js";
import { qcBlockingIssues } from "./executors/apiAdapter.js";
import { CliAdapter } from "./executors/cliAdapters.js";
import { ExecutorFactory } from "./executors/factory.js";
import type {
  IRoleExecutor,
  RoleExecutionRequest,
  RoleExecutionResult,
} from "./executors/types.js";
import { prepareIsolatedWorkerBundle } from "./injector.js";

export type OrchestratorEventHandler = (event: {
  type: string;
  projectId: string;
  runId: string;
  payload: Record<string, unknown>;
}) => void;

export class ShotLockError extends Error {
  constructor(projectId: string, shotId: string) {
    super(`Shot '${projectId}:${shotId}' is already locked`);
    this.name = "ShotLockError";
  }
}

export class ShotLockManager {
  private readonly locks = new Map<string, symbol>();

  acquire(projectId: string, shotId: string): () => void {
    const key = `${projectId}:${shotId}`;
    if (this.locks.has(key)) throw new ShotLockError(projectId, shotId);
    const token = Symbol(key);
    this.locks.set(key, token);
    return () => {
      if (this.locks.get(key) === token) this.locks.delete(key);
    };
  }

  release(projectId: string, shotId: string): void {
    this.locks.delete(`${projectId}:${shotId}`);
  }
}

class ExecutorConcurrencyGate {
  private readonly active = new Map<string, number>();
  private readonly queues = new Map<string, Array<() => void>>();

  async acquire(executorId: string, limit?: number): Promise<() => void> {
    if (limit === undefined || !Number.isFinite(limit) || limit <= 0) {
      return () => {};
    }
    const cap = Math.max(1, limit);
    const running = this.active.get(executorId) ?? 0;
    if (running >= cap) {
      await new Promise<void>((resolve) => {
        const q = this.queues.get(executorId) ?? [];
        q.push(resolve);
        this.queues.set(executorId, q);
      });
    }
    this.active.set(executorId, (this.active.get(executorId) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const nextCount = Math.max(0, (this.active.get(executorId) ?? 1) - 1);
      if (nextCount === 0) this.active.delete(executorId);
      else this.active.set(executorId, nextCount);
      const q = this.queues.get(executorId);
      const wake = q?.shift();
      if (q && q.length === 0) this.queues.delete(executorId);
      wake?.();
    };
  }
}

// Pipelines and individual reruns share locks & per-executor concurrency caps in this process.
const shotLocks = new ShotLockManager();
const executorGate = new ExecutorConcurrencyGate();
const shotConcurrency = 6;

type RunOptions = {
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

type WorkerInput = Pick<
  RoleExecutionRequest,
  | "brief"
  | "directorMode"
  | "project"
  | "shotId"
  | "qcReport"
  | "previousIssues"
  | "contactSheetPath"
  | "attachments"
  | "onPid"
  | "onActivity"
> & {
  includeVideoCreatorMcp?: boolean;
};
type ApplyResult = (result: RoleExecutionResult) => void | Promise<void>;

type WorkerBatchTask = Omit<
  Parameters<PipelineOrchestrator["dispatchWorker"]>[0],
  "projectId" | "triggeredBy" | "dryRun" | "signal" | "onPid" | "onActivity" | "onEvent"
> & { taskId?: string };

type WorkerBatchOptions = {
  projectId: string;
  triggeredBy: PipelineRunState["triggeredBy"];
  tasks: WorkerBatchTask[];
  allocationSet?: WorkerAllocationSlot[];
  maxConcurrency?: number;
  dryRun?: boolean;
  onEvent?: OrchestratorEventHandler;
};

type WorkerBatchSlot = Pick<WorkerAllocationSlot, "slotIndex" | "adapterId" | "model" | "effort">;

function isParallelWorkerRole(role: WorkerRole): role is "shot_coder" | "template_filler" {
  return role === "shot_coder" || role === "template_filler";
}

function assignWorkerBatchSlot(task: WorkerBatchTask, slot?: WorkerBatchSlot): WorkerBatchTask {
  if (!slot || !isParallelWorkerRole(task.role)) return task;
  return {
    ...task,
    executorId: task.executorId ?? slot.adapterId,
    model: task.model ?? slot.model ?? undefined,
    effort: task.effort ?? slot.effort ?? undefined,
  };
}

class PipelineStop extends Error {
  constructor(
    readonly status: "cancelled" | "budget_exhausted",
    message: string,
  ) {
    super(message);
  }
}

class WorkerTimeout extends Error {}

function openCircuitMessage(executorId: string, circuit: CircuitCheckResult): string {
  return `Executor '${executorId}' circuit is open (${circuit.kind}) until ${circuit.cooldownUntil}. ${circuit.reason}`;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

class RunContext {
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

function workerJobOutputMeta(
  out: Awaited<ReturnType<PipelineOrchestrator["dispatchWorker"]>>,
): WorkerJobRecord["outputMeta"] {
  const { proposals } = out;
  return {
    mode: out.mode,
    role: out.role,
    shotId: out.shotId,
    attemptId: out.attempt?.attemptId,
    reviewId: out.review?.reviewId,
    verdict: out.review?.verdict,
    ...(proposals && {
      proposalCount: proposals.proposals.length,
      recommendedProposalId: proposals.recommendedProposalId,
      questionCount: proposals.openQuestions.length,
      ...(out.outputFilePath ? {} : { proposals }),
    }),
    ...(out.refinedSpec ? { hasRefinedSpec: true } : {}),
    ...(out.planDraft ? { planDraftTaskCount: out.planDraft.tasks.length } : {}),
  };
}

async function runLimited<T>(
  items: T[],
  work: (item: T, slotIndex: number) => Promise<void>,
  concurrency = shotConcurrency,
): Promise<void> {
  const queue = items.values();
  let failure: { error: unknown } | undefined;
  await Promise.all(
    Array.from(
      { length: Math.min(items.length, Math.max(1, concurrency)) },
      async (_, slotIndex) => {
        while (!failure) {
          const next = queue.next();
          if (next.done) return;
          try {
            await work(next.value, slotIndex);
          } catch (error) {
            failure ??= { error };
          }
        }
      },
    ),
  );
  if (failure) throw failure.error;
}

type ShotJob = {
  shot: Shot;
  issues: VisualReviewIssue[];
  release: () => void;
  attempt?: WorkerAttemptRecord;
  error?: string;
};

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
    this.jobManager = new PersistedWorkerJobManager(options.workspace.dataRoot);
  }

  async runPipeline(options: RunOptions): Promise<PipelineRunState> {
    const run = new RunContext(options);
    const { state } = run;
    const { projectId, brief } = options;
    let loaded = false;
    try {
      run.emit("pipeline_started", { triggeredBy: state.triggeredBy, budget: state.budget });
      run.checkpoint();
      let project = this.workspace.loadProject(projectId);
      loaded = true;
      if (!options.skipDirector) {
        run.stage("director");
        const original = project;
        this.requireSuccess(
          await this.invokeRoleWithFallback(run, "director", { project, brief }, (result) => {
            const storyboard = StoryboardSchema.parse(result.storyboard);
            project = this.workspace.updateStoryboard(projectId, storyboard, original.revision);
          }),
        );
      }

      run.stage("preprocess");
      if (
        project.storyboard.shots.some(
          (shot) => !shot.audioAssetId && (shot.narrationText?.trim() || shot.subtitle?.trim()),
        )
      ) {
        await syncAudioTimeline(this.workspace, projectId);
        run.checkpoint();
      }

      let issues: VisualReviewIssue[] = [];
      let targets: Set<string> | undefined;
      while (true) {
        run.stage("shots");
        if (targets) state.finalQcId = undefined;
        await this.runShots(run, issues, targets);
        run.stage("render_and_qc");
        let qc: QcReport | undefined;
        if (!options.skipRender) {
          await this.renderer.renderFinal(projectId, {
            scale: options.renderScale,
            repoRoot: this.repoRoot,
          });
          run.checkpoint();
          qc = this.qcVerifier.verifyProject(projectId);
          state.finalQcId = qc.qcId;
          run.emit("qc_completed", { qcId: qc.qcId, state: qc.state });
        }

        run.stage("visual_review");
        const review = await this.review(run, qc, issues);
        const qcFailed = qc !== undefined && qc.state !== "passed";
        if (
          !qcFailed &&
          (review.verdict === "approve" || review.verdict === "needs_brain_visual_review")
        ) {
          break;
        }

        const qcIssues = qcBlockingIssues(this.workspace.loadProject(projectId), qc);
        targets = new Set(review.affectedShotIds);
        if (targets.size === 0) for (const issue of qcIssues) targets.add(issue.shotId);
        if (targets.size === 0)
          throw new Error(
            "Visual review requested a revision without identifying any affected shots",
          );
        if (state.revisionRound >= state.budget.maxRevisionRounds) {
          throw new PipelineStop(
            "budget_exhausted",
            "Pipeline revision round budget exhausted with unresolved QC or visual review issues",
          );
        }
        run.checkWorkerBudget();
        issues = [...review.issues];
        for (const issue of qcIssues) {
          if (
            targets.has(issue.shotId) &&
            !issues.some(
              (existing) => existing.shotId === issue.shotId && existing.message === issue.message,
            )
          )
            issues.push(issue);
        }
        for (const shotId of targets) {
          if (!issues.some((issue) => issue.shotId === shotId)) {
            issues.push({
              shotId,
              severity: "blocking",
              category: "other",
              message: review.summary.slice(0, 300),
              suggestedFix: "Revise the shot according to the visual review summary.",
            });
          }
        }
        state.revisionRound++;
        run.emit("revision_started", {
          revisionRound: state.revisionRound,
          affectedShotIds: [...targets],
        });
      }
      state.status = "succeeded";
    } catch (error) {
      state.status = error instanceof PipelineStop ? error.status : "failed";
      state.error = message(error);
    }

    if (loaded && state.status !== "cancelled") {
      try {
        run.stage("report");
        state.finalReportId = this.reportBuilder.buildReport(projectId).reportId;
        run.checkpoint();
      } catch (error) {
        const previousError = state.error;
        state.status = error instanceof PipelineStop ? error.status : "failed";
        if (error instanceof PipelineStop) state.error = message(error);
        else
          state.error = `${previousError ? `${previousError}. ` : ""}Report generation failed: ${message(error)}`;
      }
    }
    state.finishedAt = new Date().toISOString();
    run.emit("pipeline_finished", {
      status: state.status,
      finalQcId: state.finalQcId,
      finalReportId: state.finalReportId,
      error: state.error,
    });
    return state;
  }

  async rerunShot(options: {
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
    const { projectId, shotId, instruction } = options;
    const parsedOverride = options.override
      ? DynamicRoleOverrideSchema.parse(options.override)
      : undefined;
    const release = shotLocks.acquire(projectId, shotId);
    try {
      const project = this.workspace.loadProject(projectId);
      const shot = project.storyboard.shots.find(({ id }) => id === shotId);
      if (!shot) throw new Error(`Unknown shot '${shotId}' in project '${projectId}'`);
      const role: WorkerRole = shot.kind === "custom" ? "shot_coder" : "template_filler";
      const run = new RunContext({
        ...options,
        brief: instruction,
        orchestration: parsedOverride ? { [role]: parsedOverride } : undefined,
      });
      run.stage("shots");
      const attempt = await this.invokeShot(run, shot, [], instruction);
      this.requireSuccess(attempt);
      let shotRender: RenderArtifactRecord | undefined;
      if (!options.skipRender) {
        const rendered = await this.renderPreview(run, shotId);
        shotRender = rendered;
      }
      return { attempt, project: this.workspace.loadProject(projectId), shotRender };
    } finally {
      release();
    }
  }

  async dispatchWorker(options: {
    projectId: string;
    role: WorkerRole;
    directorMode?: DirectorMode;
    brief: string;
    shotId?: string;
    triggeredBy: PipelineRunState["triggeredBy"];
    executorId?: string;
    fallbackExecutorId?: string | null;
    model?: string;
    effort?: ExecutorEffort;
    skills?: string[];
    mcps?: string[];
    attachments?: string[];
    includeVideoCreatorMcp?: boolean;
    autoApply?: boolean;
    smokePreview?: boolean;
    maxSelfRepairs?: number;
    timeoutSec?: number;
    idleTimeoutSec?: number;
    dryRun?: boolean;
    signal?: AbortSignal;
    onPid?: (pid: number | undefined) => void;
    onActivity?: () => void;
    onEvent?: OrchestratorEventHandler;
  }): Promise<{
    mode: "dry_run" | "executed";
    role: WorkerRole;
    projectId: string;
    shotId?: string;
    selectedExecutorId: string;
    selectedTier: ExecutorTier;
    effectiveModel: string;
    effectiveModelSource: string;
    effectiveEffort: string;
    effectiveEffortSource: string;
    maxConcurrency?: number;
    fallbackExecutorId?: string;
    selectedSkills: string[];
    selectedMcps: string[];
    isolatedWorkDir: string;
    stagedSkillPaths: string[];
    mcpConfigPath: string;
    profileName?: string;
    outputFilePath?: string;
    audit?: WorkerAuditSummary;
    applied?: boolean;
    selfRepairCount?: number;
    previewStrip?: PreviewStripReport;
    attempt?: WorkerAttemptRecord;
    project?: ProjectState;
    review?: VisualReviewReport;
    proposals?: CreativeProposalBundle;
    refinedSpec?: Record<string, unknown>;
    planDraft?: PlanDraft;
  }> {
    const role = WorkerRoleSchema.parse(options.role);
    const { projectId, shotId, brief, directorMode = "storyboard" } = options;
    const autoApply = options.autoApply !== false;
    const includeVideoCreatorMcp = options.includeVideoCreatorMcp === true;
    if ((role === "shot_coder" || role === "template_filler") && !shotId) {
      throw new Error(`Role '${role}' requires a target 'shotId'.`);
    }
    const override = DynamicRoleOverrideSchema.parse({
      executorId: options.executorId,
      fallbackExecutorId: options.fallbackExecutorId,
      model: options.model,
      effort: options.effort,
      skills: options.skills,
      mcps: options.mcps,
      attachments: options.attachments,
      includeVideoCreatorMcp,
      timeoutSec: options.timeoutSec,
      idleTimeoutSec: options.idleTimeoutSec,
    });
    const resolved = this.resolveRoleExecutionPlan(role, override);
    const listStagedSkillPaths = (isolatedWorkDir: string): string[] => {
      const skillsDir = path.join(isolatedWorkDir, "skills");
      if (!fs.existsSync(skillsDir)) return [];
      try {
        return fs
          .readdirSync(skillsDir, { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map((entry) => path.join(skillsDir, entry.name, "SKILL.md"))
          .filter((skillPath) => fs.existsSync(skillPath))
          .sort();
      } catch {
        return [];
      }
    };
    const metaFor = (executorId: string, usedOverrides: boolean) => {
      const def = this.factory.getDefinition(executorId);
      const rt = resolveExecutorRuntime(
        executorId,
        def,
        usedOverrides
          ? { modelOverride: resolved.modelOverride, effortOverride: resolved.effortOverride }
          : undefined,
      );
      return {
        selectedTier: def.tier,
        effectiveModel: rt.effectiveModel,
        effectiveModelSource: rt.effectiveModelSource,
        effectiveEffort: rt.effectiveEffort,
        effectiveEffortSource: rt.effectiveEffortSource,
        maxConcurrency: def.maxConcurrency,
      };
    };
    const meta = metaFor(resolved.primary.id, true);
    const project = this.workspace.loadProject(projectId);
    const { projectDir } = this.workspace.getProjectPaths(projectId);
    if (shotId !== undefined && !project.storyboard.shots.some((s) => s.id === shotId)) {
      throw new Error(`Unknown shot '${shotId}' in project '${projectId}'`);
    }
    if (options.dryRun) {
      const runId = shortId("dryrun");
      const workerId = shortId("bundle");
      const bundle = prepareIsolatedWorkerBundle({
        repoRoot: this.repoRoot,
        dataRoot: this.workspace.dataRoot,
        runId,
        workerId,
        role,
        directorMode,
        projectId,
        shotId,
        project,
        projectDir,
        skills: resolved.skills,
        skillCatalog: this.pluginRegistry?.skills,
        companionMcps: resolved.companionMcps,
        attachments: options.attachments,
        includeVideoCreatorMcp,
        taskBrief: brief,
      });
      return {
        mode: "dry_run",
        role,
        projectId,
        shotId,
        selectedExecutorId: resolved.primary.id,
        ...meta,
        fallbackExecutorId: resolved.fallback?.id,
        selectedSkills: resolved.skills,
        selectedMcps: bundle.companionMcpIds,
        isolatedWorkDir: bundle.workerDir,
        stagedSkillPaths: bundle.skillPaths,
        mcpConfigPath: bundle.mcpConfigPath,
        applied: false,
      };
    }

    const release = shotId ? shotLocks.acquire(projectId, shotId) : () => {};
    try {
      const run = new RunContext({
        projectId,
        brief,
        triggeredBy: options.triggeredBy,
        orchestration: { [role]: override },
        onEvent: options.onEvent,
        isCancelled: options.signal ? () => Boolean(options.signal?.aborted) : undefined,
      });
      run.stage(role);
      let capturedMeta: { profileName?: string; outputFilePath?: string } = {};
      if (role === "director") {
        const original = project;
        const ideation = directorMode === "ideation";
        const refine = directorMode === "refine";
        const planMode = directorMode === "plan";
        let proposals: CreativeProposalBundle | undefined;
        let refinedSpec: Record<string, unknown> | undefined;
        let planDraft: PlanDraft | undefined;
        const attempt = await this.invokeRoleWithFallback(
          run,
          "director",
          {
            project,
            brief,
            directorMode,
            attachments: options.attachments,
            includeVideoCreatorMcp,
            onPid: options.onPid,
            onActivity: options.onActivity,
          },
          (res) => {
            capturedMeta = { profileName: res.profileName, outputFilePath: res.outputFilePath };
            if (ideation) {
              proposals = CreativeProposalBundleSchema.parse(res.proposals);
              return;
            }
            if (refine) {
              if (!res.refinedSpec || typeof res.refinedSpec !== "object") {
                throw new Error("Director refine mode did not return a refinedSpec object");
              }
              refinedSpec = res.refinedSpec;
              return;
            }
            if (planMode) {
              planDraft = PlanDraftSchema.parse(res.planDraft);
              return;
            }
            const storyboard = StoryboardSchema.parse(res.storyboard);
            if (autoApply) {
              this.workspace.updateStoryboard(projectId, storyboard, original.revision);
            }
          },
        );
        this.requireSuccess(attempt);
        return {
          mode: "executed",
          role,
          projectId,
          selectedExecutorId: attempt.executorId,
          ...metaFor(attempt.executorId, !attempt.usedFallback),
          fallbackExecutorId: resolved.fallback?.id,
          selectedSkills: resolved.skills,
          selectedMcps: resolved.companionMcps.map((m) => m.id),
          isolatedWorkDir: attempt.isolatedWorkDir,
          stagedSkillPaths: listStagedSkillPaths(attempt.isolatedWorkDir),
          mcpConfigPath: path.join(attempt.isolatedWorkDir, "mcp-config.json"),
          ...capturedMeta,
          audit: attempt.audit,
          applied: !ideation && !refine && !planMode && autoApply,
          attempt,
          ...(proposals && { proposals }),
          ...(refinedSpec && { refinedSpec }),
          ...(planDraft && { planDraft }),
          project: this.workspace.loadProject(projectId),
        };
      }
      if (role === "visual_reviewer") {
        const latestQc = project.latestQcId ? this.qcVerifier.showQc(projectId).report : undefined;
        const review = await this.review(run, latestQc, [], {
          attachments: options.attachments,
          includeVideoCreatorMcp,
          autoApply,
          onPid: options.onPid,
          onActivity: options.onActivity,
          onMeta: (m) => {
            capturedMeta = m;
          },
        });
        const attempt = run.state.attempts.at(-1)!;
        return {
          mode: "executed",
          role,
          projectId,
          selectedExecutorId: attempt.executorId,
          ...metaFor(attempt.executorId, !attempt.usedFallback),
          fallbackExecutorId: resolved.fallback?.id,
          selectedSkills: resolved.skills,
          selectedMcps: resolved.companionMcps.map((m) => m.id),
          isolatedWorkDir: attempt.isolatedWorkDir,
          stagedSkillPaths: listStagedSkillPaths(attempt.isolatedWorkDir),
          mcpConfigPath: path.join(attempt.isolatedWorkDir, "mcp-config.json"),
          ...capturedMeta,
          audit: attempt.audit,
          applied: autoApply,
          attempt,
          review,
          project: this.workspace.loadProject(projectId),
        };
      }
      const targetShot = project.storyboard.shots.find((s) => s.id === shotId)!;
      if (role === "shot_coder" && options.smokePreview === true) {
        const maxSelfRepairs = Math.max(0, Math.min(1, options.maxSelfRepairs ?? 1));
        let repairIssues: VisualReviewIssue[] = [];
        let repairAttachments: string[] = [...(options.attachments ?? [])];
        let latestStrip: PreviewStripReport | undefined;
        let finalAttempt: WorkerAttemptRecord | undefined;
        let selfRepairCount = 0;

        for (let repairRound = 0; repairRound <= maxSelfRepairs; repairRound++) {
          let candidateCode: string | undefined;
          const attempt = await this.invokeRoleWithFallback(
            run,
            role,
            {
              project,
              shotId: targetShot.id,
              brief,
              previousIssues: repairIssues.length > 0 ? repairIssues : undefined,
              attachments: repairAttachments,
              includeVideoCreatorMcp,
              onPid: options.onPid,
              onActivity: options.onActivity,
            },
            (res) => {
              capturedMeta = { profileName: res.profileName, outputFilePath: res.outputFilePath };
              if (!res.customShotCode) throw new Error("Worker did not return custom shot code");
              candidateCode = res.customShotCode;
            },
          );
          this.requireSuccess(attempt);
          finalAttempt = attempt;

          const allowedImports = this.pluginRegistry
            ? getAllowedCustomShotImports(this.pluginRegistry)
            : undefined;
          const staticDiags = validateCustomShotSource(candidateCode!, { allowedImports });
          if (staticDiags.length > 0) {
            if (repairRound < maxSelfRepairs) {
              selfRepairCount++;
              repairIssues = staticDiags.map((diag) => ({
                shotId: targetShot.id,
                severity: "blocking" as const,
                category: "content" as const,
                message: diag.slice(0, 300),
                suggestedFix:
                  "Fix the static sandbox/export violation in output/shot.tsx and re-check with tsc.",
              }));
              continue;
            }
            throw new Error(staticDiags.join("; "));
          }

          if (autoApply) {
            const written = await writeCustomShot(
              this.workspace,
              projectId,
              targetShot.id,
              candidateCode!,
              { repoRoot: this.repoRoot, allowedImports },
            );
            if (!written.ok) {
              if (repairRound < maxSelfRepairs) {
                selfRepairCount++;
                repairIssues = written.diagnostics.map((diag) => ({
                  shotId: targetShot.id,
                  severity: "blocking" as const,
                  category: "content" as const,
                  message: diag.slice(0, 300),
                  suggestedFix: "Resolve the TypeScript diagnostic in output/shot.tsx.",
                }));
                continue;
              }
              throw new Error(written.diagnostics.join("; "));
            }
          }

          latestStrip = await this.renderer.renderIsolatedShotPreviewStrip(
            projectId,
            targetShot.id,
            candidateCode!,
            {
              scale: 0.5,
              outputDir: path.join(attempt.isolatedWorkDir, "smoke"),
              repoRoot: this.repoRoot,
            },
          );
          const triggerVisualRepair =
            latestStrip.hasBlockingAlert ||
            (latestStrip.frozenFrameAlert && targetShot.durationInFrames >= project.storyboard.fps);
          if (triggerVisualRepair && repairRound < maxSelfRepairs) {
            selfRepairCount++;
            repairIssues = latestStrip.warnings.map((warning) => ({
              shotId: targetShot.id,
              severity: "blocking" as const,
              category: "layout" as const,
              message: warning.slice(0, 300),
              suggestedFix:
                "Inspect the attached preview-strip.png and fix black/white/frozen frames or edge clipping in output/shot.tsx.",
            }));
            repairAttachments = [...(options.attachments ?? []), latestStrip.stripPath];
            continue;
          }
          break;
        }

        const attempt = finalAttempt!;
        return {
          mode: "executed",
          role,
          projectId,
          shotId: targetShot.id,
          selectedExecutorId: attempt.executorId,
          ...metaFor(attempt.executorId, !attempt.usedFallback),
          fallbackExecutorId: resolved.fallback?.id,
          selectedSkills: resolved.skills,
          selectedMcps: resolved.companionMcps.map((m) => m.id),
          isolatedWorkDir: attempt.isolatedWorkDir,
          stagedSkillPaths: listStagedSkillPaths(attempt.isolatedWorkDir),
          mcpConfigPath: path.join(attempt.isolatedWorkDir, "mcp-config.json"),
          ...capturedMeta,
          audit: attempt.audit,
          applied: autoApply,
          selfRepairCount,
          previewStrip: latestStrip,
          attempt,
          project: this.workspace.loadProject(projectId),
        };
      }

      const attempt = await this.invokeRoleWithFallback(
        run,
        role,
        {
          project,
          shotId: targetShot.id,
          brief,
          attachments: options.attachments,
          includeVideoCreatorMcp,
          onPid: options.onPid,
          onActivity: options.onActivity,
        },
        async (res) => {
          capturedMeta = { profileName: res.profileName, outputFilePath: res.outputFilePath };
          if (role === "shot_coder") {
            if (!res.customShotCode) throw new Error("Worker did not return custom shot code");
            if (autoApply) {
              const written = await writeCustomShot(
                this.workspace,
                projectId,
                targetShot.id,
                res.customShotCode,
                {
                  repoRoot: this.repoRoot,
                  allowedImports: this.pluginRegistry
                    ? getAllowedCustomShotImports(this.pluginRegistry)
                    : undefined,
                },
              );
              if (!written.ok) throw new Error(written.diagnostics.join("; "));
            }
          } else {
            if (
              !res.shotPropsPatch ||
              typeof res.shotPropsPatch !== "object" ||
              Array.isArray(res.shotPropsPatch)
            ) {
              throw new Error("Worker did not return a template props patch");
            }
            if (autoApply) {
              this.workspace.setShotProps(projectId, targetShot.id, res.shotPropsPatch);
            }
          }
        },
      );
      this.requireSuccess(attempt);
      return {
        mode: "executed",
        role,
        projectId,
        shotId: targetShot.id,
        selectedExecutorId: attempt.executorId,
        ...metaFor(attempt.executorId, !attempt.usedFallback),
        fallbackExecutorId: resolved.fallback?.id,
        selectedSkills: resolved.skills,
        selectedMcps: resolved.companionMcps.map((m) => m.id),
        isolatedWorkDir: attempt.isolatedWorkDir,
        stagedSkillPaths: listStagedSkillPaths(attempt.isolatedWorkDir),
        mcpConfigPath: path.join(attempt.isolatedWorkDir, "mcp-config.json"),
        ...capturedMeta,
        audit: attempt.audit,
        applied: autoApply,
        attempt,
        project: this.workspace.loadProject(projectId),
      };
    } finally {
      release();
    }
  }

  async dispatchWorkers(options: WorkerBatchOptions): Promise<{
    mode: "dry_run" | "executed";
    projectId: string;
    total: number;
    succeeded: number;
    failed: number;
    allocationSet?: WorkerBatchSlot[];
    results: Array<{
      taskId: string;
      ok: boolean;
      role: WorkerRole;
      shotId?: string;
      allocationSlotIndex?: number;
      selectedExecutorId?: string;
      selectedTier?: ExecutorTier;
      effectiveModel?: string;
      effectiveModelSource?: string;
      effectiveEffort?: string;
      effectiveEffortSource?: string;
      maxConcurrency?: number;
      selectedSkills?: string[];
      selectedMcps?: string[];
      isolatedWorkDir?: string;
      mcpConfigPath?: string;
      profileName?: string;
      outputFilePath?: string;
      audit?: WorkerAuditSummary;
      applied?: boolean;
      attemptId?: string;
      proposals?: CreativeProposalBundle;
      refinedSpec?: Record<string, unknown>;
      planDraft?: PlanDraft;
      error?: string;
    }>;
  }> {
    if (options.tasks.length === 0) {
      throw new Error("dispatchWorkers requires at least one task.");
    }
    const seenShots = new Set<string>();
    let directorTasks = 0;
    let reviewerTasks = 0;
    for (const task of options.tasks) {
      if (task.role === "director") {
        directorTasks++;
        if (directorTasks > 1) {
          throw new Error("Cannot dispatch multiple 'director' tasks concurrently on one project.");
        }
      }
      if (task.role === "visual_reviewer") {
        reviewerTasks++;
        if (reviewerTasks > 1) {
          throw new Error(
            "Cannot dispatch multiple 'visual_reviewer' tasks concurrently on one project.",
          );
        }
      }
      if (task.shotId) {
        if (seenShots.has(task.shotId)) {
          throw new Error(
            `Duplicate shotId '${task.shotId}' in parallel batch: assign disjoint shots to concurrent worker instances.`,
          );
        }
        seenShots.add(task.shotId);
      }
    }

    const effectiveAllocationSet = this.resolveBatchAllocationSet(
      options.tasks,
      options.allocationSet,
      options.maxConcurrency,
    );
    const indexed = options.tasks.map((task, idx) => ({
      taskId: task.taskId ?? `task-${idx + 1}`,
      task,
      index: idx,
    }));
    const results = new Array<{
      taskId: string;
      ok: boolean;
      role: WorkerRole;
      shotId?: string;
      allocationSlotIndex?: number;
      selectedExecutorId?: string;
      selectedTier?: ExecutorTier;
      effectiveModel?: string;
      effectiveModelSource?: string;
      effectiveEffort?: string;
      effectiveEffortSource?: string;
      maxConcurrency?: number;
      selectedSkills?: string[];
      selectedMcps?: string[];
      isolatedWorkDir?: string;
      mcpConfigPath?: string;
      profileName?: string;
      outputFilePath?: string;
      audit?: WorkerAuditSummary;
      applied?: boolean;
      attemptId?: string;
      proposals?: CreativeProposalBundle;
      refinedSpec?: Record<string, unknown>;
      planDraft?: PlanDraft;
      error?: string;
    }>(indexed.length);

    const poolWidth = Math.min(
      indexed.length,
      Math.max(
        1,
        options.maxConcurrency ??
          (effectiveAllocationSet.length > 0 ? effectiveAllocationSet.length : indexed.length),
      ),
    );
    let cursor = 0;
    const runPoolSlot = async (slotIdx: number) => {
      const slot =
        effectiveAllocationSet.length > 0
          ? effectiveAllocationSet[slotIdx % effectiveAllocationSet.length]
          : undefined;
      while (cursor < indexed.length) {
        const current = indexed[cursor++]!;
        const { taskId, task, index } = current;
        const routedTask = assignWorkerBatchSlot(task, slot);
        try {
          const out = await this.dispatchWorker({
            projectId: options.projectId,
            triggeredBy: options.triggeredBy,
            ...routedTask,
            dryRun: options.dryRun,
            onEvent: options.onEvent,
          });
          results[index] = {
            taskId,
            ok: true,
            role: out.role,
            shotId: out.shotId,
            ...(slot && isParallelWorkerRole(task.role)
              ? { allocationSlotIndex: slot.slotIndex }
              : {}),
            selectedExecutorId: out.selectedExecutorId,
            selectedTier: out.selectedTier,
            effectiveModel: out.effectiveModel,
            effectiveModelSource: out.effectiveModelSource,
            effectiveEffort: out.effectiveEffort,
            effectiveEffortSource: out.effectiveEffortSource,
            maxConcurrency: out.maxConcurrency,
            selectedSkills: out.selectedSkills,
            selectedMcps: out.selectedMcps,
            isolatedWorkDir: out.isolatedWorkDir,
            mcpConfigPath: out.mcpConfigPath,
            profileName: out.profileName,
            outputFilePath: out.outputFilePath,
            audit: out.audit,
            applied: out.applied,
            attemptId: out.attempt?.attemptId,
            ...(out.proposals && { proposals: out.proposals }),
            ...(out.refinedSpec && { refinedSpec: out.refinedSpec }),
            ...(out.planDraft && { planDraft: out.planDraft }),
          };
        } catch (error) {
          results[index] = {
            taskId,
            ok: false,
            role: task.role,
            shotId: task.shotId,
            ...(slot && isParallelWorkerRole(task.role)
              ? { allocationSlotIndex: slot.slotIndex }
              : {}),
            error: message(error),
          };
        }
      }
    };
    await Promise.all(Array.from({ length: poolWidth }, (_, slotIdx) => runPoolSlot(slotIdx)));

    const succeeded = results.filter((r) => r.ok).length;
    return {
      mode: options.dryRun ? "dry_run" : "executed",
      projectId: options.projectId,
      total: results.length,
      succeeded,
      failed: results.length - succeeded,
      ...(effectiveAllocationSet.length > 0 ? { allocationSet: effectiveAllocationSet } : {}),
      results,
    };
  }

  startWorkerJob(
    options: Parameters<PipelineOrchestrator["dispatchWorker"]>[0] & {
      batchId?: string;
      taskId?: string;
    },
  ): WorkerJobRecord {
    const role = WorkerRoleSchema.parse(options.role);
    if ((role === "shot_coder" || role === "template_filler") && !options.shotId) {
      throw new Error(`Role '${role}' requires a target 'shotId'.`);
    }
    const project = this.workspace.loadProject(options.projectId);
    if (
      options.shotId !== undefined &&
      !project.storyboard.shots.some((s) => s.id === options.shotId)
    ) {
      throw new Error(`Unknown shot '${options.shotId}' in project '${options.projectId}'`);
    }
    const override = DynamicRoleOverrideSchema.parse({
      executorId: options.executorId,
      fallbackExecutorId: options.fallbackExecutorId,
      model: options.model,
      effort: options.effort,
      skills: options.skills,
      mcps: options.mcps,
      attachments: options.attachments,
      includeVideoCreatorMcp: options.includeVideoCreatorMcp,
      timeoutSec: options.timeoutSec,
      idleTimeoutSec: options.idleTimeoutSec,
    });
    const resolved = this.resolveRoleExecutionPlan(role, override);
    const def = this.factory.getDefinition(resolved.primary.id);
    const rt = resolveExecutorRuntime(resolved.primary.id, def, {
      modelOverride: resolved.modelOverride,
      effortOverride: resolved.effortOverride,
    });

    const record = this.jobManager.createJob({
      projectId: options.projectId,
      domain: "video",
      role,
      shotId: options.shotId,
      taskId: options.taskId,
      batchId: options.batchId,
      executorId: resolved.primary.id,
      effectiveModel: rt.effectiveModel,
      effectiveEffort: rt.effectiveEffort,
      status: "queued",
    });

    return this.jobManager.startJob(record, async (signal, updatePid, touchActivity) => {
      const out = await this.dispatchWorker({
        ...options,
        signal,
        onPid: updatePid,
        onActivity: touchActivity,
      });
      return {
        status: "succeeded",
        executorId: out.selectedExecutorId,
        effectiveModel: out.effectiveModel,
        effectiveEffort: out.effectiveEffort,
        profileName: out.profileName,
        isolatedWorkDir: out.isolatedWorkDir,
        outputFilePath: out.outputFilePath,
        logPath: out.attempt?.logPath,
        audit: out.audit,
        applied: out.applied,
        summary: out.attempt?.summary ?? out.review?.summary ?? `${role} completed`,
        outputMeta: workerJobOutputMeta(out),
      };
    });
  }

  startWorkerBatch(options: WorkerBatchOptions): {
    batchId: string;
    jobs: WorkerJobRecord[];
    allocationSet?: WorkerBatchSlot[];
  } {
    if (options.tasks.length === 0) {
      throw new Error("startWorkerBatch requires at least one task.");
    }
    const seenShots = new Set<string>();
    let directorTasks = 0;
    let reviewerTasks = 0;
    for (const task of options.tasks) {
      if (task.role === "director") {
        directorTasks++;
        if (directorTasks > 1) {
          throw new Error("Cannot dispatch multiple 'director' tasks concurrently on one project.");
        }
      }
      if (task.role === "visual_reviewer") {
        reviewerTasks++;
        if (reviewerTasks > 1) {
          throw new Error(
            "Cannot dispatch multiple 'visual_reviewer' tasks concurrently on one project.",
          );
        }
      }
      if (task.shotId) {
        if (seenShots.has(task.shotId)) {
          throw new Error(
            `Duplicate shotId '${task.shotId}' in parallel batch: assign disjoint shots to concurrent worker instances.`,
          );
        }
        seenShots.add(task.shotId);
      }
    }

    const batchId = shortId("batch");
    const effectiveAllocationSet = this.resolveBatchAllocationSet(
      options.tasks,
      options.allocationSet,
      options.maxConcurrency,
    );
    const cap = Math.max(
      1,
      options.maxConcurrency ??
        (effectiveAllocationSet.length > 0 ? effectiveAllocationSet.length : options.tasks.length),
    );
    const batchGate = new ExecutorConcurrencyGate();
    const project = this.workspace.loadProject(options.projectId);

    // Pre-validate every task upfront so invalid batches fail fast before creating any job.
    let parallelIdx = 0;
    const planned = options.tasks.map((rawTask, idx) => {
      const role = WorkerRoleSchema.parse(rawTask.role);
      const slot =
        effectiveAllocationSet.length > 0 && isParallelWorkerRole(role)
          ? effectiveAllocationSet[parallelIdx++ % effectiveAllocationSet.length]
          : undefined;
      const task = assignWorkerBatchSlot(rawTask, slot);
      if ((role === "shot_coder" || role === "template_filler") && !task.shotId) {
        throw new Error(`Role '${role}' requires a target 'shotId'.`);
      }
      if (
        task.shotId !== undefined &&
        !project.storyboard.shots.some((s) => s.id === task.shotId)
      ) {
        throw new Error(`Unknown shot '${task.shotId}' in project '${options.projectId}'`);
      }
      const override = DynamicRoleOverrideSchema.parse({
        executorId: task.executorId,
        fallbackExecutorId: task.fallbackExecutorId,
        model: task.model,
        effort: task.effort,
        skills: task.skills,
        mcps: task.mcps,
        attachments: task.attachments,
        includeVideoCreatorMcp: task.includeVideoCreatorMcp,
        timeoutSec: task.timeoutSec,
        idleTimeoutSec: task.idleTimeoutSec,
      });
      const resolved = this.resolveRoleExecutionPlan(role, override);
      const def = this.factory.getDefinition(resolved.primary.id);
      const rt = resolveExecutorRuntime(resolved.primary.id, def, {
        modelOverride: resolved.modelOverride,
        effortOverride: resolved.effortOverride,
      });
      return {
        taskId: task.taskId ?? `task-${idx + 1}`,
        task,
        role,
        resolved,
        rt,
      };
    });

    const jobs = planned.map(({ taskId, task, role, resolved, rt }) => {
      const record = this.jobManager.createJob({
        projectId: options.projectId,
        domain: "video",
        role,
        shotId: task.shotId,
        taskId,
        batchId,
        executorId: resolved.primary.id,
        effectiveModel: rt.effectiveModel,
        effectiveEffort: rt.effectiveEffort,
        status: "queued",
      });
      return this.jobManager.startJob(record, async (signal, updatePid, touchActivity) => {
        const releaseBatchSlot = await batchGate.acquire(batchId, cap);
        try {
          if (signal.aborted) {
            return { status: "cancelled", error: "Batch worker job cancelled before start" };
          }
          const out = await this.dispatchWorker({
            projectId: options.projectId,
            triggeredBy: options.triggeredBy,
            ...task,
            dryRun: options.dryRun,
            signal,
            onPid: updatePid,
            onActivity: touchActivity,
            onEvent: options.onEvent,
          });
          return {
            status: "succeeded",
            executorId: out.selectedExecutorId,
            effectiveModel: out.effectiveModel,
            effectiveEffort: out.effectiveEffort,
            profileName: out.profileName,
            isolatedWorkDir: out.isolatedWorkDir,
            outputFilePath: out.outputFilePath,
            logPath: out.attempt?.logPath,
            audit: out.audit,
            applied: out.applied,
            summary: out.attempt?.summary ?? out.review?.summary ?? `${role} completed`,
            outputMeta: workerJobOutputMeta(out),
          };
        } finally {
          releaseBatchSlot();
        }
      });
    });

    return {
      batchId,
      jobs,
      ...(effectiveAllocationSet.length > 0 ? { allocationSet: effectiveAllocationSet } : {}),
    };
  }

  getWorkerJob(jobId: string): WorkerJobRecord | undefined {
    return this.jobManager.getJob(jobId);
  }

  listWorkerJobs(filter?: {
    projectId?: string;
    batchId?: string;
    status?: WorkerJobStatus;
    limit?: number;
  }): WorkerJobRecord[] {
    return this.jobManager.listJobs(filter);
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

  private async runShots(
    run: RunContext,
    issues: VisualReviewIssue[],
    targets?: Set<string>,
  ): Promise<void> {
    const { projectId, budget } = run.state;
    const shots = this.workspace
      .loadProject(projectId)
      .storyboard.shots.filter((shot) => (targets ? targets.has(shot.id) : shot.kind === "custom"));
    const jobs: ShotJob[] = [];
    try {
      for (const shot of shots) {
        run.checkpoint();
        jobs.push({
          shot,
          issues: issues.filter(({ shotId }) => shotId === shot.id),
          release: shotLocks.acquire(projectId, shot.id),
        });
      }
      let pending = jobs;
      for (let index = 0; pending.length && index < budget.maxShotAttempts; index++) {
        await runLimited(pending, async (job) => {
          run.checkpoint();
          job.attempt = await this.invokeShot(run, job.shot, job.issues);
          job.error = job.attempt.status === "succeeded" ? undefined : job.attempt.summary;
          if (job.error) {
            job.issues = [
              ...job.issues,
              {
                shotId: job.shot.id,
                severity: "blocking",
                category: "other",
                message: job.error.slice(0, 300),
                suggestedFix: "Address the previous worker failure.",
              },
            ];
          }
        });
        // Preview rendering verifies the whole project hash. Finish this batch's writes before any previews begin.
        if (!run.options.skipRender) {
          const previews = pending.filter(({ shot, error }) => shot.kind === "custom" && !error);
          await runLimited(previews, async (job) => {
            try {
              await this.renderPreview(run, job.shot.id);
            } catch (error) {
              if (error instanceof PipelineStop) throw error;
              job.error = message(error);
              job.issues = [
                ...job.issues,
                {
                  shotId: job.shot.id,
                  severity: "blocking",
                  category: "other",
                  message: job.error.slice(0, 300),
                  suggestedFix:
                    "Correct the preview render failure and return the updated component.",
                },
              ];
              run.emit("shot_preview_failed", {
                shotId: job.shot.id,
                attemptId: job.attempt?.attemptId,
                error: job.error,
              });
            }
          });
        }
        pending = pending.filter(({ error }) => error !== undefined);
      }
      if (pending.length) {
        const detail = pending.map(({ shot, error }) => `${shot.id}: ${error}`).join("; ");
        throw new PipelineStop("budget_exhausted", `Shot attempt budget exhausted (${detail})`);
      }
    } finally {
      for (const job of jobs) job.release();
    }
  }

  private async renderPreview(run: RunContext, shotId: string): Promise<RenderArtifactRecord> {
    run.checkpoint();
    const { artifact } = await this.renderer.renderShotPreview(run.state.projectId, shotId, {
      scale: run.options.renderScale,
      repoRoot: this.repoRoot,
    });
    run.checkpoint();
    run.emit("shot_preview_completed", { shotId, renderId: artifact.renderId });
    return artifact;
  }

  private invokeShot(
    run: RunContext,
    shot: Shot,
    issues: VisualReviewIssue[],
    brief = run.options.brief,
  ): Promise<WorkerAttemptRecord> {
    const { projectId } = run.state;
    const project = this.workspace.loadProject(projectId);
    const role = shot.kind === "custom" ? "shot_coder" : "template_filler";
    return this.invokeRoleWithFallback(
      run,
      role,
      { project, shotId: shot.id, previousIssues: issues, brief },
      async (result) => {
        if (shot.kind === "custom") {
          if (!result.customShotCode) throw new Error("Worker did not return custom shot code");
          const written = await writeCustomShot(
            this.workspace,
            projectId,
            shot.id,
            result.customShotCode,
            {
              repoRoot: this.repoRoot,
              allowedImports: this.pluginRegistry
                ? getAllowedCustomShotImports(this.pluginRegistry)
                : undefined,
            },
          );
          if (!written.ok) throw new Error(written.diagnostics.join("; "));
        } else {
          if (
            !result.shotPropsPatch ||
            typeof result.shotPropsPatch !== "object" ||
            Array.isArray(result.shotPropsPatch)
          ) {
            throw new Error("Worker did not return a template props patch");
          }
          this.workspace.setShotProps(projectId, shot.id, result.shotPropsPatch);
        }
      },
    );
  }

  private async review(
    run: RunContext,
    qc: QcReport | undefined,
    issues: VisualReviewIssue[],
    extra?: {
      attachments?: string[];
      includeVideoCreatorMcp?: boolean;
      autoApply?: boolean;
      onPid?: (pid: number | undefined) => void;
      onActivity?: () => void;
      onMeta?: (meta: { profileName?: string; outputFilePath?: string }) => void;
    },
  ): Promise<VisualReviewReport> {
    const { projectId, revisionRound, reviewIds } = run.state;
    const project = this.workspace.loadProject(projectId);
    const contentHash = this.workspace.computeLiveContentHash(projectId);
    if (qc && qc.contentHash !== contentHash) throw new Error("Project content changed after QC");
    const projectDir = this.workspace.getProjectPaths(projectId).projectDir;
    const candidate =
      qc?.contactSheetRelativePath && resolveContainedPath(projectDir, qc.contactSheetRelativePath);
    const contactSheetPath =
      candidate && fs.statSync(candidate, { throwIfNoEntry: false })?.isFile()
        ? candidate
        : undefined;
    let review: VisualReviewReport | undefined;
    const attempt = await this.invokeRoleWithFallback(
      run,
      "visual_reviewer",
      {
        project,
        brief: run.options.brief,
        qcReport: qc,
        previousIssues: issues,
        contactSheetPath,
        attachments: extra?.attachments,
        includeVideoCreatorMcp: extra?.includeVideoCreatorMcp,
        onPid: extra?.onPid,
        onActivity: extra?.onActivity,
      },
      (result) => {
        extra?.onMeta?.({ profileName: result.profileName, outputFilePath: result.outputFilePath });
        if (!result.review) throw new Error("Worker did not return a visual review");
        const proposed = VisualReviewReportSchema.parse({
          ...result.review,
          reviewId: shortId("review"),
          createdAt: new Date().toISOString(),
          projectId,
          round: revisionRound + 1,
          contentHash,
          reviewerExecutor: result.executorId,
        });
        const blocking = proposed.issues.filter(({ severity }) => severity === "blocking");
        const known = new Set(project.storyboard.shots.map(({ id }) => id));
        if (
          [...proposed.affectedShotIds, ...proposed.issues.map(({ shotId }) => shotId)].some(
            (id) => !known.has(id),
          )
        ) {
          throw new Error("Visual review references an unknown shot");
        }
        if (proposed.verdict === "approve" && ((qc && qc.state !== "passed") || blocking.length)) {
          throw new Error("Visual approval conflicts with blocking QC or review issues");
        }
        const failingAxes =
          proposed.verdict === "approve"
            ? findFailingAestheticAxes(proposed.aestheticScorecard)
            : [];
        if (failingAxes.length > 0) {
          const fallbackShotId = project.storyboard.shots[0]?.id ?? "project";
          proposed.verdict = "revise";
          proposed.issues.push({
            shotId: fallbackShotId,
            severity: "blocking",
            category: "other",
            message: `Aesthetic scores below 6/10 include ${failingAxes.map(([axis, score]) => `${axis} (${score})`).join(", ")}.`,
            suggestedFix: "Revise the visuals on each listed axis and re-verify.",
          });
        }
        const finalBlocking = proposed.issues.filter(({ severity }) => severity === "blocking");
        proposed.affectedShotIds = [
          ...new Set([...proposed.affectedShotIds, ...finalBlocking.map(({ shotId }) => shotId)]),
        ];
        if (this.workspace.computeLiveContentHash(projectId) !== contentHash)
          throw new Error("Project content changed during visual review");
        if (extra?.autoApply === false) {
          review = proposed;
        } else {
          review = this.workspace.saveVisualReview(projectId, proposed);
          reviewIds.push(review.reviewId);
        }
        run.emit("visual_review_completed", {
          reviewId: review.reviewId,
          verdict: review.verdict,
          affectedShotIds: review.affectedShotIds,
        });
      },
    );
    this.requireSuccess(attempt);
    return review!;
  }

  private requireSuccess(attempt: WorkerAttemptRecord): void {
    if (attempt.status !== "succeeded")
      throw new Error(`${attempt.role} failed: ${attempt.summary}`);
  }

  private resolveBatchAllocationSet(
    tasks: WorkerBatchTask[],
    allocationOverride?: WorkerAllocationSlot[],
    maxConcurrency?: number,
  ): WorkerBatchSlot[] {
    const hasParallelTask = tasks.some((t) => isParallelWorkerRole(t.role));
    if (!hasParallelTask) return [];

    const parallelTaskCount = tasks.filter((t) => isParallelWorkerRole(t.role)).length;

    const isWorkerAdapterEnabled = (adapterId: string): boolean => {
      if (this.isExecutorDisabled(adapterId)) return false;
      const workerAdapter = this.pluginRegistry?.roles?.workers?.adapters?.find(
        (a) => a.executorId === adapterId,
      );
      return !(workerAdapter && workerAdapter.enabled === false);
    };

    const normalizeSlot = (raw: WorkerAllocationSlot, idx: number): WorkerBatchSlot => {
      const parsed = WorkerAllocationSlotSchema.parse({ ...raw, slotIndex: idx });
      if (!isWorkerAdapterEnabled(parsed.adapterId)) {
        if (this.isExecutorDisabled(parsed.adapterId)) {
          throw new ResourceDisabledError("roles.workers.allocationSet", parsed.adapterId);
        }
        throw new ResourceDisabledError("roles.workers.adapters", parsed.adapterId);
      }
      const workerAdapter = this.pluginRegistry?.roles?.workers?.adapters?.find(
        (a) => a.executorId === parsed.adapterId,
      );
      const def = this.config.executors[parsed.adapterId];
      return {
        slotIndex: idx,
        adapterId: parsed.adapterId,
        model:
          normalizeExecutorModel(
            parsed.model ?? workerAdapter?.currentModel ?? workerAdapter?.model ?? def?.model,
          ) ?? null,
        effort: parsed.effort ?? workerAdapter?.currentEffort ?? def?.effort ?? null,
      };
    };

    const pickEnabledDefaultSlot = (preferred: WorkerAllocationSlot): WorkerAllocationSlot => {
      if (isWorkerAdapterEnabled(preferred.adapterId)) return preferred;
      const fallbackId = this.pluginRegistry?.roles?.workers?.fallback;
      if (
        fallbackId &&
        fallbackId !== "deterministic-local" &&
        isWorkerAdapterEnabled(fallbackId)
      ) {
        return { slotIndex: 0, adapterId: fallbackId };
      }
      const enabledAdapter = this.pluginRegistry?.roles?.workers?.adapters?.find(
        (a) => a.executorId !== "deterministic-local" && isWorkerAdapterEnabled(a.executorId),
      );
      if (enabledAdapter) {
        return { slotIndex: 0, adapterId: enabledAdapter.executorId };
      }
      return preferred;
    };

    const validateAndNormalize = (rawSlots: WorkerAllocationSlot[]): WorkerBatchSlot[] => {
      const limit =
        maxConcurrency !== undefined ? Math.max(1, Math.round(maxConcurrency)) : rawSlots.length;
      return rawSlots.slice(0, limit).map((raw, idx) => normalizeSlot(raw, idx));
    };

    if (allocationOverride && allocationOverride.length > 0) {
      return validateAndNormalize(allocationOverride);
    }
    const lastUsed = this.pluginRegistry?.roles?.workers?.lastUsed;
    const configuredLastUsed = lastUsed?.allocationSet;
    if (configuredLastUsed && configuredLastUsed.length > 0) {
      const first = configuredLastUsed[0]!;
      const homogeneous = configuredLastUsed.every(
        (s) =>
          s.adapterId === first.adapterId &&
          (s.candidateId ?? "") === (first.candidateId ?? "") &&
          (s.model ?? null) === (first.model ?? null) &&
          (s.effort ?? null) === (first.effort ?? null),
      );
      if (homogeneous && maxConcurrency !== undefined) {
        const count = Math.max(1, Math.round(maxConcurrency));
        const chosen = pickEnabledDefaultSlot(first);
        return Array.from({ length: count }, (_, idx) => normalizeSlot(chosen, idx));
      }
      return validateAndNormalize(configuredLastUsed);
    }
    const singleAdapterId = lastUsed?.adapterId ?? this.pluginRegistry?.roles?.workers?.primary;
    if (singleAdapterId) {
      const chosen = pickEnabledDefaultSlot({
        slotIndex: 0,
        adapterId: singleAdapterId,
        candidateId:
          lastUsed?.candidateId ?? this.pluginRegistry?.roles?.workers?.primaryCandidateId,
        model: lastUsed?.model ?? null,
        effort: lastUsed?.effort ?? null,
      });
      const count = Math.max(
        1,
        Math.round(
          maxConcurrency ??
            lastUsed?.concurrency ??
            this.pluginRegistry?.roles?.workers?.maxConcurrency ??
            parallelTaskCount,
        ),
      );
      return Array.from({ length: count }, (_, idx) => normalizeSlot(chosen, idx));
    }
    return [];
  }

  private resolveRoleExecutionPlan(
    role: WorkerRole,
    override?: DynamicRoleOverride,
  ): {
    primary: IRoleExecutor;
    primaryTier: ExecutorTier;
    primaryModel?: string;
    primaryEffort?: ExecutorEffort;
    primaryMaxConcurrency?: number;
    fallback?: IRoleExecutor;
    fallbackMaxConcurrency?: number;
    fallbackModelOverride?: string;
    fallbackEffortOverride?: ExecutorEffort;
    maxRetries: number;
    modelOverride?: string;
    effortOverride?: ExecutorEffort;
    timeoutSec: number;
    idleTimeoutSec?: number;
    skills: string[];
    companionMcps: ExternalMcpPlugin[];
  } {
    const registrySlot = this.pluginRegistry?.workers.slots?.[role];
    const workersLastUsed = this.pluginRegistry?.roles?.workers?.lastUsed;
    const workerPoolPrimary =
      workersLastUsed?.adapterId ??
      workersLastUsed?.allocationSet?.[0]?.adapterId ??
      this.pluginRegistry?.roles?.workers?.primary ??
      this.pluginRegistry?.roles?.workers?.adapters?.find((a) => a.enabled !== false)?.executorId;
    const binding = this.config.workers[role] ?? {
      enabled: true,
      primary: workerPoolPrimary ?? this.config.workers.director.primary,
      timeoutSec: 180,
      maxRetries: 1,
      skills: [],
      mcps: [],
      candidates: this.pluginRegistry?.roles?.workers?.adapters,
    };
    const slotEnabled = registrySlot?.enabled ?? binding.enabled ?? true;
    if (!slotEnabled) {
      throw new ResourceDisabledError("workers.slots", role);
    }
    // Keep adapters/candidates in declared registration order (no invented priority weights).
    const candidates =
      registrySlot?.adapters ?? registrySlot?.candidates ?? binding.candidates ?? [];
    const enabledCandidates = candidates.filter(
      (c) => c.enabled && !this.isExecutorDisabled(c.executorId),
    );
    const isCandidateDisabled = (id: string): boolean => {
      const entry = candidates.find((c) => c.executorId === id);
      return entry !== undefined && entry.enabled === false;
    };

    const roleLastUsed =
      registrySlot?.lastUsed ??
      (isParallelWorkerRole(role) && workersLastUsed
        ? workersLastUsed.adapterId
          ? {
              adapterId: workersLastUsed.adapterId,
              model: workersLastUsed.model,
              effort: workersLastUsed.effort,
            }
          : workersLastUsed.allocationSet?.[0]
            ? {
                adapterId: workersLastUsed.allocationSet[0].adapterId,
                model: workersLastUsed.allocationSet[0].model,
                effort: workersLastUsed.allocationSet[0].effort,
              }
            : undefined
        : undefined);

    let primaryId = override?.executorId ?? roleLastUsed?.adapterId ?? binding.primary;
    if (override?.executorId) {
      if (this.isExecutorDisabled(primaryId) || isCandidateDisabled(primaryId)) {
        throw new ResourceDisabledError("workers.executors", primaryId);
      }
    } else if (this.isExecutorDisabled(primaryId) || isCandidateDisabled(primaryId)) {
      if (
        binding.fallback &&
        binding.fallback !== primaryId &&
        !this.isExecutorDisabled(binding.fallback) &&
        !isCandidateDisabled(binding.fallback)
      ) {
        primaryId = binding.fallback;
      } else if (enabledCandidates.length > 0 && !roleLastUsed) {
        primaryId = enabledCandidates[0]!.executorId;
      } else {
        throw new ResourceDisabledError("workers.executors", primaryId);
      }
    }
    const primary = this.factory.getExecutor(primaryId);
    const primaryDef = this.factory.getDefinition(primaryId);
    const fallbackCandidateId =
      override?.fallbackExecutorId === null
        ? undefined
        : (override?.fallbackExecutorId ??
          (binding.fallback &&
          binding.fallback !== primaryId &&
          !this.isExecutorDisabled(binding.fallback) &&
          !isCandidateDisabled(binding.fallback)
            ? binding.fallback
            : undefined));
    const fallback =
      fallbackCandidateId &&
      !this.isExecutorDisabled(fallbackCandidateId) &&
      !isCandidateDisabled(fallbackCandidateId)
        ? this.factory.getExecutor(fallbackCandidateId)
        : undefined;
    const fallbackDef = fallback ? this.factory.getDefinition(fallback.id) : undefined;
    const timeoutSec = override?.timeoutSec ?? binding.timeoutSec;
    const idleTimeoutSec = override?.idleTimeoutSec;
    const skills = override?.skills !== undefined ? [...new Set(override.skills)] : binding.skills;
    const mcpIds =
      override?.mcps !== undefined ? [...new Set(override.mcps)] : (binding.mcps ?? []);

    if (this.pluginRegistry && override?.skills !== undefined) {
      const enabledSkills = new Set(
        this.pluginRegistry.skills.filter((s) => s.enabled).map((s) => s.id),
      );
      for (const skillId of skills) {
        if (!enabledSkills.has(skillId)) {
          throw new Error(
            `Skill '${skillId}' is not enabled in the configured skill pool (resources/registry/agentforge.resources.json).`,
          );
        }
      }
    }

    const companionMcps: ExternalMcpPlugin[] = [];
    if (mcpIds.length > 0) {
      const pool = this.pluginRegistry
        ? collectMcpCapableResources(this.pluginRegistry, { enabledOnly: true })
        : [];
      for (const mcpId of mcpIds) {
        const entry = pool.find((m) => m.id === mcpId);
        if (!entry?.enabled) {
          throw new Error(
            `Companion MCP '${mcpId}' is not configured or enabled in resources/registry/agentforge.resources.json.`,
          );
        }
        companionMcps.push(entry);
      }
    }

    const primaryCandidate = candidates.find((c) => c.executorId === primaryId);
    const fallbackCandidate = fallback
      ? candidates.find((c) => c.executorId === fallback.id)
      : undefined;
    const lastUsedApplies = !override?.executorId && roleLastUsed?.adapterId === primaryId;
    const resolvedCandidateModel = normalizeExecutorModel(
      (lastUsedApplies ? roleLastUsed?.model : undefined) ??
        primaryCandidate?.currentModel ??
        primaryCandidate?.model,
    );
    const resolvedCandidateEffort =
      (lastUsedApplies ? (roleLastUsed?.effort ?? undefined) : undefined) ??
      primaryCandidate?.currentEffort ??
      primaryCandidate?.effort;

    return {
      primary,
      primaryTier: primaryDef.tier,
      primaryModel: resolvedCandidateModel ?? primaryDef.model,
      primaryEffort: (resolvedCandidateEffort ?? primaryDef.effort) as ExecutorEffort | undefined,
      primaryMaxConcurrency: primaryDef.maxConcurrency,
      fallback,
      fallbackMaxConcurrency: fallbackDef?.maxConcurrency,
      fallbackModelOverride: normalizeExecutorModel(
        fallbackCandidate?.currentModel ?? fallbackCandidate?.model,
      ),
      fallbackEffortOverride: (fallbackCandidate?.currentEffort ?? fallbackCandidate?.effort) as
        | ExecutorEffort
        | undefined,
      maxRetries: binding.maxRetries,
      modelOverride: override?.model ?? resolvedCandidateModel,
      effortOverride: (override?.effort ?? resolvedCandidateEffort) as ExecutorEffort | undefined,
      timeoutSec,
      idleTimeoutSec,
      skills,
      companionMcps,
    };
  }

  private isExecutorDisabled(id: string): boolean {
    return (
      this.pluginRegistry?.workers.executors[id]?.enabled === false ||
      this.config.executors[id]?.enabled === false
    );
  }

  private async invokeRoleWithFallback(
    run: RunContext,
    role: WorkerRole,
    input: WorkerInput,
    apply: ApplyResult,
  ): Promise<WorkerAttemptRecord> {
    if (role === "director" || role === "visual_reviewer") {
      return defaultExpertSlotLock.withExclusiveSlot(
        run.options.projectId,
        role,
        () => this.invokeRoleWithFallbackLocked(run, role, input, apply),
        { domain: "video", dataRoot: this.workspace.dataRoot },
      );
    }
    return this.invokeRoleWithFallbackLocked(run, role, input, apply);
  }

  private async invokeRoleWithFallbackLocked(
    run: RunContext,
    role: WorkerRole,
    input: WorkerInput,
    apply: ApplyResult,
  ): Promise<WorkerAttemptRecord> {
    const parsedOrchestration = run.options.orchestration
      ? DynamicOrchestrationSchema.parse(run.options.orchestration)
      : undefined;
    const plan = this.resolveRoleExecutionPlan(role, parsedOrchestration?.[role]);
    const workerInput =
      role === "director" ? { ...input, directorMode: input.directorMode ?? "storyboard" } : input;
    run.checkpoint();
    const checkPrimary = () =>
      this.circuitBreaker.check(
        plan.primary.id,
        this.circuitModel(plan.primary, plan.modelOverride, plan.effortOverride),
      );
    let lastAttempt: WorkerAttemptRecord | undefined;
    let primaryCircuit = checkPrimary();
    let retryInput = workerInput;
    for (let retry = 0; retry <= plan.maxRetries && !primaryCircuit.open; retry++) {
      const { attempt, retryable } = await this.invokeWorker(
        run,
        role,
        retryInput,
        apply,
        plan.primary,
        false,
        plan.timeoutSec,
        plan.skills,
        plan.companionMcps,
        plan.primaryMaxConcurrency,
        plan.modelOverride,
        plan.effortOverride,
        plan.idleTimeoutSec,
      );
      if (attempt.status === "succeeded") return attempt;
      lastAttempt = attempt;
      primaryCircuit = checkPrimary();
      if (!retryable) break;
      if (attempt.summary) {
        retryInput = {
          ...workerInput,
          previousIssues: [
            ...(workerInput.previousIssues ?? []),
            {
              shotId: workerInput.shotId ?? "project",
              severity: "blocking",
              category: "content",
              message: attempt.summary.slice(0, 300),
              suggestedFix:
                "Fix the reported error from the previous attempt and regenerate output.",
            },
          ],
        };
      }
    }

    const primaryFailure = primaryCircuit.open
      ? openCircuitMessage(plan.primary.id, primaryCircuit)
      : lastAttempt?.summary;
    const secondary = plan.fallback && plan.fallback !== plan.primary ? plan.fallback : undefined;
    if (secondary) {
      const fallbackModel = this.circuitModel(
        secondary,
        plan.fallbackModelOverride,
        plan.fallbackEffortOverride,
      );
      const fallbackCircuit = this.circuitBreaker.check(secondary.id, fallbackModel);
      if (fallbackCircuit.open) {
        throw new Error(`${primaryFailure}. ${openCircuitMessage(secondary.id, fallbackCircuit)}`);
      }
      const { attempt } = await this.invokeWorker(
        run,
        role,
        workerInput,
        apply,
        secondary,
        true,
        plan.timeoutSec,
        plan.skills,
        plan.companionMcps,
        plan.fallbackMaxConcurrency,
        plan.fallbackModelOverride,
        plan.fallbackEffortOverride,
        plan.idleTimeoutSec,
      );
      return attempt;
    }
    if (primaryCircuit.open)
      throw new Error(`${primaryFailure} No fallback executor is configured.`);
    if (lastAttempt) return lastAttempt;
    throw new Error(`Executor '${plan.primary.id}' became unavailable without a worker attempt.`);
  }

  private circuitModel(
    executor: IRoleExecutor,
    modelOverride?: string,
    effortOverride?: ExecutorEffort,
  ): string | undefined {
    const def = this.factory.getDefinition(executor.id);
    const runtime = resolveExecutorRuntime(executor.id, def, { modelOverride, effortOverride });
    return runtime.effectiveModelSource === "cli_default" ? undefined : runtime.effectiveModel;
  }

  private async invokeWorker(
    run: RunContext,
    role: WorkerRole,
    input: WorkerInput,
    apply: ApplyResult,
    executor: IRoleExecutor,
    usedFallback: boolean,
    timeoutSec: number,
    skills: string[],
    companionMcps: ExternalMcpPlugin[] = [],
    maxConcurrency?: number,
    modelOverride?: string,
    effortOverride?: ExecutorEffort,
    idleTimeoutSec?: number,
  ): Promise<{ attempt: WorkerAttemptRecord; retryable: boolean }> {
    run.checkpoint();
    const { projectId, runId, revisionRound } = run.state;
    const attemptId = shortId("attempt");
    const bundle = prepareIsolatedWorkerBundle({
      repoRoot: this.repoRoot,
      dataRoot: this.workspace.dataRoot,
      runId,
      workerId: attemptId,
      role,
      directorMode: input.directorMode,
      projectId,
      shotId: input.shotId,
      project: input.project,
      projectDir: this.workspace.getProjectPaths(projectId).projectDir,
      skills,
      skillCatalog: this.pluginRegistry?.skills,
      companionMcps,
      attachments: input.attachments,
      includeVideoCreatorMcp: input.includeVideoCreatorMcp === true,
      taskBrief: [
        input.brief,
        ...(input.previousIssues ?? []).map(
          ({ message, suggestedFix }) => `- ${message}\n  ${suggestedFix}`,
        ),
      ].join("\n\n"),
    });
    let contactSheetPath: string | undefined;
    if (input.contactSheetPath) {
      contactSheetPath = path.join(bundle.workerDir, "contact-sheet.png");
      fs.copyFileSync(input.contactSheetPath, contactSheetPath, fs.constants.COPYFILE_EXCL);
    }
    const round = revisionRound + 1;
    const attempt: WorkerAttemptRecord = {
      attemptId,
      executorId: executor.id,
      usedFallback,
      role,
      shotId: input.shotId,
      round,
      status: "running",
      durationMs: 0,
      summary: "",
      isolatedWorkDir: bundle.workerDir,
      startedAt: new Date().toISOString(),
    };
    const started = performance.now();
    run.state.attempts.push(attempt);
    run.emit("worker_started", { ...attempt });
    let retryable = false;
    try {
      if (!executor.isAvailable()) throw new Error(`Executor '${executor.id}' is unavailable`);
      run.checkWorkerBudget();
      const releaseSlot = await executorGate.acquire(executor.id, maxConcurrency);
      let result: RoleExecutionResult;
      try {
        const effectiveModel = this.circuitModel(executor, modelOverride, effortOverride);
        const circuit = this.circuitBreaker.check(executor.id, effectiveModel);
        if (circuit.open) throw new Error(openCircuitMessage(executor.id, circuit));
        run.checkWorkerBudget();
        const effectiveTimeout = Math.min(timeoutSec, (run.deadline - performance.now()) / 1_000);
        run.state.workerCallsUsed++;
        try {
          result = await this.executeWorker(run, executor, {
            ...input,
            contactSheetPath,
            role,
            projectId,
            round,
            bundle,
            modelOverride,
            effortOverride,
            timeoutSec: effectiveTimeout,
            idleTimeoutSec,
          });
        } catch (error) {
          if (error instanceof PipelineStop) throw error;
          retryable = !this.circuitBreaker.recordFailure(
            executor.id,
            message(error),
            effectiveModel,
          ).tripped;
          throw error;
        }
        if (result.ok) {
          this.circuitBreaker.recordSuccess(executor.id, effectiveModel);
        } else {
          retryable = !this.circuitBreaker.recordFailure(
            executor.id,
            result.error ?? result.summary,
            effectiveModel,
          ).tripped;
        }
      } finally {
        releaseSlot();
      }
      attempt.logPath = result.logPath;
      attempt.audit = result.audit;
      run.checkpoint();
      if (!result.ok) {
        const failure = result.error ?? (result.summary || "Worker execution failed");
        if (/\b(?:timed out|timeout)\b/i.test(failure)) throw new WorkerTimeout(failure);
        throw new Error(failure);
      }
      await apply({ ...result, executorId: executor.id });
      run.checkpoint();
      attempt.status = "succeeded";
      attempt.summary = result.summary;
    } catch (error) {
      attempt.status =
        error instanceof PipelineStop && error.status === "cancelled"
          ? "cancelled"
          : error instanceof WorkerTimeout
            ? "timed_out"
            : "failed";
      attempt.summary = message(error);
      if (error instanceof PipelineStop) throw error;
    } finally {
      attempt.durationMs = performance.now() - started;
      attempt.finishedAt = new Date().toISOString();
      run.emit("worker_finished", { ...attempt });
    }
    return { attempt, retryable };
  }

  private async executeWorker(
    run: RunContext,
    executor: IRoleExecutor,
    req: RoleExecutionRequest,
  ): Promise<RoleExecutionResult> {
    const controller = new AbortController();
    const isCli = executor instanceof CliAdapter;
    let rejectStopped: (error: Error) => void = () => {};
    const stopped = new Promise<never>((_, reject) => {
      rejectStopped = reject;
    });
    const abort = (error: Error) => {
      controller.abort(error);
      if (!isCli) rejectStopped(error);
    };
    const timer = setTimeout(
      () => abort(new WorkerTimeout(`Worker '${executor.id}' timed out`)),
      Math.max(1, req.timeoutSec * 1_000),
    );
    const cancellation = run.options.isCancelled
      ? setInterval(() => {
          try {
            run.checkpoint();
          } catch (error) {
            abort(error instanceof Error ? error : new Error(message(error)));
          }
        }, 100)
      : undefined;
    try {
      const execution = Promise.resolve().then(() =>
        executor.execute({ ...req, signal: controller.signal }),
      );
      // Let a CLI finish terminating its subprocesses and flush its log before retrying or releasing the shot.
      return await (isCli ? execution : Promise.race([execution, stopped]));
    } catch (error) {
      run.checkpoint();
      throw error;
    } finally {
      clearTimeout(timer);
      clearInterval(cancellation);
    }
  }
}
