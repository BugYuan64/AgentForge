import fs from "node:fs";
import path from "node:path";
import type {
  PersistedWorkerJobManager,
  WorkerJobRecord,
} from "../../../../platform/roles/shared/index.js";
import { findFailingAestheticAxes } from "../roleProfiles.js";
import {
  type CreativeProposalBundle,
  CreativeProposalBundleSchema,
  DynamicRoleOverrideSchema,
  type PlanDraft,
  PlanDraftSchema,
  type ProjectState,
  type QcReport,
  type Shot,
  StoryboardSchema,
  type VisualReviewIssue,
  type VisualReviewReport,
  VisualReviewReportSchema,
  type WorkerAttemptRecord,
  WorkerRoleSchema,
} from "../shared/contracts/index.js";
import { shortId } from "../shared/hash.js";
import { resolveContainedPath } from "../shared/paths.js";
import { getAllowedCustomShotImports } from "../shared/pluginRegistry.js";
import { validateCustomShotSource, writeCustomShot } from "../video-code/customShotSandbox.js";
import type { PreviewStripReport } from "../video-code/previewInspect.js";
import type { QcVerifier } from "../video-code/qc.js";
import type { VideoRenderer } from "../video-code/renderer.js";
import { resolveExecutorRuntime } from "../video-code/workerRuntime.js";
import type { RoleExecutionResult } from "./executors/types.js";
import { prepareIsolatedWorkerBundle } from "./injector.js";
import { ExecutorConcurrencyGate, shotLocks } from "./locks.js";
import {
  assignWorkerBatchSlot,
  type DispatchWorkerBatchItemResult,
  type DispatchWorkerBatchResult,
  type DispatchWorkerOptions,
  type DispatchWorkerResult,
  isParallelWorkerRole,
  type RoleExecutionPlan,
  resolveBatchAllocationSet,
  resolveRoleExecutionPlan,
  validateBatchTasks,
  type WorkerBatchOptions,
  type WorkerBatchSlot,
} from "./roleRouting.js";
import { errorMessage, RunContext } from "./runContext.js";
import {
  invokeRoleWithFallback,
  requireAttemptSuccess,
  type WorkerInvocationDeps,
} from "./workerInvocation.js";

export type DispatchDeps = WorkerInvocationDeps & {
  renderer: VideoRenderer;
  qcVerifier: QcVerifier;
  jobManager: PersistedWorkerJobManager;
};

export function workerJobOutputMeta(out: DispatchWorkerResult): WorkerJobRecord["outputMeta"] {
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

export function listStagedSkillPaths(isolatedWorkDir: string): string[] {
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
}

export async function applyShotExecutionResult(
  deps: Pick<DispatchDeps, "workspace" | "repoRoot" | "pluginRegistry">,
  options: {
    projectId: string;
    shotId: string;
    role: "shot_coder" | "template_filler";
    result: RoleExecutionResult;
    autoApply?: boolean;
  },
): Promise<void> {
  const { projectId, shotId, role, result, autoApply = true } = options;
  if (role === "shot_coder") {
    if (!result.customShotCode) throw new Error("Worker did not return custom shot code");
    if (autoApply) {
      const written = await writeCustomShot(
        deps.workspace,
        projectId,
        shotId,
        result.customShotCode,
        {
          repoRoot: deps.repoRoot,
          allowedImports: deps.pluginRegistry
            ? getAllowedCustomShotImports(deps.pluginRegistry)
            : undefined,
        },
      );
      if (!written.ok) throw new Error(written.diagnostics.join("; "));
    }
  } else {
    if (
      !result.shotPropsPatch ||
      typeof result.shotPropsPatch !== "object" ||
      Array.isArray(result.shotPropsPatch)
    ) {
      throw new Error("Worker did not return a template props patch");
    }
    if (autoApply) {
      deps.workspace.setShotProps(projectId, shotId, result.shotPropsPatch);
    }
  }
}

export async function executeShotCoderSmokeRepair(
  deps: DispatchDeps,
  options: {
    run: RunContext;
    project: ProjectState;
    targetShot: Shot;
    brief: string;
    attachments?: string[];
    includeVideoCreatorMcp: boolean;
    autoApply: boolean;
    maxSelfRepairs?: number;
    onPid?: (pid: number | undefined) => void;
    onActivity?: () => void;
  },
): Promise<{
  attempt: WorkerAttemptRecord;
  capturedMeta: { profileName?: string; outputFilePath?: string };
  selfRepairCount: number;
  previewStrip: PreviewStripReport | undefined;
}> {
  const { run, project, targetShot, brief, includeVideoCreatorMcp, autoApply } = options;
  const projectId = project.id;
  const maxSelfRepairs = Math.max(0, Math.min(1, options.maxSelfRepairs ?? 1));
  let repairIssues: VisualReviewIssue[] = [];
  let repairAttachments: string[] = [...(options.attachments ?? [])];
  let latestStrip: PreviewStripReport | undefined;
  let finalAttempt: WorkerAttemptRecord | undefined;
  let selfRepairCount = 0;
  let capturedMeta: { profileName?: string; outputFilePath?: string } = {};

  for (let repairRound = 0; repairRound <= maxSelfRepairs; repairRound++) {
    let candidateCode: string | undefined;
    const attempt = await invokeRoleWithFallback(
      deps,
      run,
      "shot_coder",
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
    requireAttemptSuccess(attempt);
    finalAttempt = attempt;

    const allowedImports = deps.pluginRegistry
      ? getAllowedCustomShotImports(deps.pluginRegistry)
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
        deps.workspace,
        projectId,
        targetShot.id,
        candidateCode!,
        {
          repoRoot: deps.repoRoot,
          allowedImports,
        },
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

    latestStrip = await deps.renderer.renderIsolatedShotPreviewStrip(
      projectId,
      targetShot.id,
      candidateCode!,
      {
        scale: 0.5,
        outputDir: path.join(attempt.isolatedWorkDir, "smoke"),
        repoRoot: deps.repoRoot,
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

  return {
    attempt: finalAttempt!,
    capturedMeta,
    selfRepairCount,
    previewStrip: latestStrip,
  };
}

export async function executeVisualReview(
  deps: WorkerInvocationDeps,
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
  const project = deps.workspace.loadProject(projectId);
  const contentHash = deps.workspace.computeLiveContentHash(projectId);
  if (qc && qc.contentHash !== contentHash) throw new Error("Project content changed after QC");
  const projectDir = deps.workspace.getProjectPaths(projectId).projectDir;
  const candidate =
    qc?.contactSheetRelativePath && resolveContainedPath(projectDir, qc.contactSheetRelativePath);
  const contactSheetPath =
    candidate && fs.statSync(candidate, { throwIfNoEntry: false })?.isFile()
      ? candidate
      : undefined;
  let review: VisualReviewReport | undefined;
  const attempt = await invokeRoleWithFallback(
    deps,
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
        proposed.verdict === "approve" ? findFailingAestheticAxes(proposed.aestheticScorecard) : [];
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
      if (deps.workspace.computeLiveContentHash(projectId) !== contentHash)
        throw new Error("Project content changed during visual review");
      if (extra?.autoApply === false) {
        review = proposed;
      } else {
        review = deps.workspace.saveVisualReview(projectId, proposed);
        reviewIds.push(review.reviewId);
      }
      run.emit("visual_review_completed", {
        reviewId: review.reviewId,
        verdict: review.verdict,
        affectedShotIds: review.affectedShotIds,
      });
    },
  );
  requireAttemptSuccess(attempt);
  return review!;
}

function buildExecutorMeta(
  deps: Pick<DispatchDeps, "factory">,
  resolved: RoleExecutionPlan,
  executorId: string,
  usedOverrides: boolean,
) {
  const def = deps.factory.getDefinition(executorId);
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
}

export async function dispatchSingleWorker(
  deps: DispatchDeps,
  options: DispatchWorkerOptions,
): Promise<DispatchWorkerResult> {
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
  const resolved = resolveRoleExecutionPlan(deps, role, override);
  const meta = buildExecutorMeta(deps, resolved, resolved.primary.id, true);
  const project = deps.workspace.loadProject(projectId);
  const { projectDir } = deps.workspace.getProjectPaths(projectId);
  if (shotId !== undefined && !project.storyboard.shots.some((s) => s.id === shotId)) {
    throw new Error(`Unknown shot '${shotId}' in project '${projectId}'`);
  }
  if (options.dryRun) {
    const runId = shortId("dryrun");
    const workerId = shortId("bundle");
    const bundle = prepareIsolatedWorkerBundle({
      repoRoot: deps.repoRoot,
      dataRoot: deps.workspace.dataRoot,
      runId,
      workerId,
      role,
      directorMode,
      projectId,
      shotId,
      project,
      projectDir,
      skills: resolved.skills,
      skillCatalog: deps.pluginRegistry?.skills,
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
      const attempt = await invokeRoleWithFallback(
        deps,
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
            deps.workspace.updateStoryboard(projectId, storyboard, original.revision);
          }
        },
      );
      requireAttemptSuccess(attempt);
      return {
        mode: "executed",
        role,
        projectId,
        selectedExecutorId: attempt.executorId,
        ...buildExecutorMeta(deps, resolved, attempt.executorId, !attempt.usedFallback),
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
        project: deps.workspace.loadProject(projectId),
      };
    }
    if (role === "visual_reviewer") {
      const latestQc = project.latestQcId ? deps.qcVerifier.showQc(projectId).report : undefined;
      const review = await executeVisualReview(deps, run, latestQc, [], {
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
        ...buildExecutorMeta(deps, resolved, attempt.executorId, !attempt.usedFallback),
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
        project: deps.workspace.loadProject(projectId),
      };
    }
    const targetShot = project.storyboard.shots.find((s) => s.id === shotId)!;
    if (role === "shot_coder" && options.smokePreview === true) {
      const smoke = await executeShotCoderSmokeRepair(deps, {
        run,
        project,
        targetShot,
        brief,
        attachments: options.attachments,
        includeVideoCreatorMcp,
        autoApply,
        maxSelfRepairs: options.maxSelfRepairs,
        onPid: options.onPid,
        onActivity: options.onActivity,
      });
      return {
        mode: "executed",
        role,
        projectId,
        shotId: targetShot.id,
        selectedExecutorId: smoke.attempt.executorId,
        ...buildExecutorMeta(deps, resolved, smoke.attempt.executorId, !smoke.attempt.usedFallback),
        fallbackExecutorId: resolved.fallback?.id,
        selectedSkills: resolved.skills,
        selectedMcps: resolved.companionMcps.map((m) => m.id),
        isolatedWorkDir: smoke.attempt.isolatedWorkDir,
        stagedSkillPaths: listStagedSkillPaths(smoke.attempt.isolatedWorkDir),
        mcpConfigPath: path.join(smoke.attempt.isolatedWorkDir, "mcp-config.json"),
        ...smoke.capturedMeta,
        audit: smoke.attempt.audit,
        applied: autoApply,
        selfRepairCount: smoke.selfRepairCount,
        previewStrip: smoke.previewStrip,
        attempt: smoke.attempt,
        project: deps.workspace.loadProject(projectId),
      };
    }

    const attempt = await invokeRoleWithFallback(
      deps,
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
        await applyShotExecutionResult(deps, {
          projectId,
          shotId: targetShot.id,
          role,
          result: res,
          autoApply,
        });
      },
    );
    requireAttemptSuccess(attempt);
    return {
      mode: "executed",
      role,
      projectId,
      shotId: targetShot.id,
      selectedExecutorId: attempt.executorId,
      ...buildExecutorMeta(deps, resolved, attempt.executorId, !attempt.usedFallback),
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
      project: deps.workspace.loadProject(projectId),
    };
  } finally {
    release();
  }
}

export async function dispatchWorkerBatch(
  deps: DispatchDeps,
  options: WorkerBatchOptions,
): Promise<DispatchWorkerBatchResult> {
  validateBatchTasks(options.tasks, "dispatchWorkers");

  const effectiveAllocationSet = resolveBatchAllocationSet(
    deps,
    options.tasks,
    options.allocationSet,
    options.maxConcurrency,
  );
  const indexed = options.tasks.map((task, idx) => ({
    taskId: task.taskId ?? `task-${idx + 1}`,
    task,
    index: idx,
  }));
  const results = new Array<DispatchWorkerBatchItemResult>(indexed.length);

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
        const out = await dispatchSingleWorker(deps, {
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
          error: errorMessage(error),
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

export function startSingleWorkerJob(
  deps: DispatchDeps,
  options: DispatchWorkerOptions & {
    batchId?: string;
    taskId?: string;
  },
): WorkerJobRecord {
  const role = WorkerRoleSchema.parse(options.role);
  if ((role === "shot_coder" || role === "template_filler") && !options.shotId) {
    throw new Error(`Role '${role}' requires a target 'shotId'.`);
  }
  const project = deps.workspace.loadProject(options.projectId);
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
  const resolved = resolveRoleExecutionPlan(deps, role, override);
  const def = deps.factory.getDefinition(resolved.primary.id);
  const rt = resolveExecutorRuntime(resolved.primary.id, def, {
    modelOverride: resolved.modelOverride,
    effortOverride: resolved.effortOverride,
  });

  const record = deps.jobManager.createJob({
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

  return deps.jobManager.startJob(record, async (signal, updatePid, touchActivity) => {
    const out = await dispatchSingleWorker(deps, {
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

export function startWorkerBatchJobs(
  deps: DispatchDeps,
  options: WorkerBatchOptions,
): {
  batchId: string;
  jobs: WorkerJobRecord[];
  allocationSet?: WorkerBatchSlot[];
} {
  validateBatchTasks(options.tasks, "startWorkerBatch");

  const batchId = shortId("batch");
  const effectiveAllocationSet = resolveBatchAllocationSet(
    deps,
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
  const project = deps.workspace.loadProject(options.projectId);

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
    if (task.shotId !== undefined && !project.storyboard.shots.some((s) => s.id === task.shotId)) {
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
    const resolved = resolveRoleExecutionPlan(deps, role, override);
    const def = deps.factory.getDefinition(resolved.primary.id);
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
    const record = deps.jobManager.createJob({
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
    return deps.jobManager.startJob(record, async (signal, updatePid, touchActivity) => {
      const releaseBatchSlot = await batchGate.acquire(batchId, cap);
      try {
        if (signal.aborted) {
          return { status: "cancelled", error: "Batch worker job cancelled before start" };
        }
        const out = await dispatchSingleWorker(deps, {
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
