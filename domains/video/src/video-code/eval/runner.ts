import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  type AgentsConfig,
  ASPECT_DIMENSIONS,
  type ExecutorKind,
  type PipelineRunState,
  type Shot,
  StoryboardSchema,
  TEMPLATE_PRESETS,
  type TemplatePreset,
  type VideoCategory,
  validateComponentProps,
  type WorkerRole,
  WorkerRoleSchema,
} from "../../shared/contracts/index.js";
import { shortId } from "../../shared/hash.js";
import { VideoWorkspace } from "../../shared/workspace.js";
import { validateAgentsConfig } from "../../workers/discovery.js";
import { DeterministicLocalExecutor } from "../../workers/executors/apiAdapter.js";
import { PipelineOrchestrator } from "../../workers/orchestrator.js";
import { type BatchItemResult, runBatchRender } from "../batch.js";
import { QcVerifier } from "../qc.js";
import { VideoRenderer } from "../renderer.js";
import { ReportBuilder } from "../report.js";
import {
  BENCHMARK_SCENARIOS,
  type BenchmarkScenario,
  INVALID_MARKETING_ROW_ID,
} from "./fixtures.js";

export type EvalExecutionMode =
  | "single_session"
  | "same_tool_split"
  | "heterogeneous_multi_agent"
  | "builtin_api_local";

export interface ScenarioEvalResult {
  scenarioId: string;
  category: VideoCategory;
  mode: EvalExecutionMode;
  status: "passed" | "failed";
  qcState: string;
  revisionRounds: number;
  workerCalls: number;
  durationMs: number;
  reportPath?: string;
  notes: string[];
}

export interface BenchmarkEvaluationReport {
  evalId: string;
  evaluatedAt: string;
  modes: EvalExecutionMode[];
  realRender: boolean;
  totals: {
    scenarios: number;
    passed: number;
    failed: number;
    passRate: number;
    totalDurationMs: number;
  };
  results: ScenarioEvalResult[];
  summaryMarkdownPath: string;
  summaryJsonPath: string;
}

type Profile = {
  config: AgentsConfig;
  triggeredBy: PipelineRunState["triggeredBy"];
  executorOverrides: Record<string, DeterministicLocalExecutor>;
  bindingSummary: string;
};

const localExecutorId = "deterministic-local";
const apiExecutorId = "builtin-api";
const roles = WorkerRoleSchema.options;
const codexRoles: Record<WorkerRole, ExecutorKind> = {
  director: "codex_cli",
  template_filler: "codex_cli",
  shot_coder: "codex_cli",
  visual_reviewer: "codex_cli",
};
const profileKinds: Record<EvalExecutionMode, Record<WorkerRole, ExecutorKind>> = {
  single_session: codexRoles,
  same_tool_split: codexRoles,
  heterogeneous_multi_agent: {
    director: "claude_cli",
    template_filler: "builtin_api",
    shot_coder: "codex_cli",
    visual_reviewer: "agy_cli",
  },
  builtin_api_local: {
    director: "builtin_api",
    template_filler: "builtin_api",
    shot_coder: "builtin_api",
    visual_reviewer: "builtin_api",
  },
};

function buildProfile(mode: EvalExecutionMode): Profile {
  const executors: Record<string, { kind: ExecutorKind }> = {
    [localExecutorId]: { kind: "deterministic_local" },
    [apiExecutorId]: { kind: "builtin_api" },
  };
  const executorOverrides: Profile["executorOverrides"] = {};
  const workers = Object.fromEntries(
    roles.map((role) => {
      const kind = profileKinds[mode][role];
      const id =
        mode === "single_session"
          ? "codex-shared"
          : kind === "builtin_api"
            ? apiExecutorId
            : `${kind.replace("_cli", "")}-${role}`;
      executors[id] = { kind };
      executorOverrides[id] ??= new DeterministicLocalExecutor(id);
      return [role, { primary: id, fallback: localExecutorId }];
    }),
  );
  const config = validateAgentsConfig({ executors, workers });
  return {
    config,
    executorOverrides,
    triggeredBy: "external_brain",
    bindingSummary: roles
      .map((role) => {
        const primary = config.workers[role]?.primary ?? config.workers.director.primary;
        return `${role} → ${primary} (${config.executors[primary]!.kind})`;
      })
      .join(", "),
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function fixtureStoryboard(scenario: BenchmarkScenario, preset: TemplatePreset) {
  // Mark the preset as authored so the director preserves its category, geometry, and scene sequence.
  const shots: Shot[] = preset.sampleShots.map((shot, index) => ({
    ...shot,
    kind: "template",
    transition: "fade",
    notes: index === 0 ? scenario.brief : undefined,
  }));
  if (scenario.includeCustomShot) {
    shots.push({
      id: "custom-closing",
      kind: "custom",
      title: "Pipeline recap",
      durationInFrames: 60,
      customFile: "shots/custom-closing.tsx",
      transition: "cut",
      props: {},
    });
  }
  return StoryboardSchema.parse({
    title: scenario.name,
    category: preset.category,
    theme: preset.theme,
    fps: preset.fps,
    ...ASPECT_DIMENSIONS[preset.aspect],
    shots,
  });
}

type EvalContext = {
  workspace: VideoWorkspace;
  renderer: VideoRenderer;
  qcVerifier: QcVerifier;
  reportBuilder: ReportBuilder;
  orchestrator: PipelineOrchestrator;
  profile: Profile;
  realRender: boolean;
  renderScale: number;
  batchOutputDir: string;
};

async function evaluateStoryboard(
  scenario: BenchmarkScenario,
  preset: TemplatePreset,
  result: ScenarioEvalResult,
  context: EvalContext,
): Promise<void> {
  const { workspace, orchestrator, qcVerifier, realRender, renderScale, profile } = context;
  const project = workspace.createProject({
    name: scenario.name,
    templateId: preset.id,
    storyboard: fixtureStoryboard(scenario, preset),
  });
  const run = await orchestrator.runPipeline({
    projectId: project.id,
    brief: scenario.brief,
    triggeredBy: profile.triggeredBy,
    skipRender: !realRender,
    renderScale,
    onEvent: ({ type, payload }) => {
      if (type === "qc_completed" && payload.state !== "passed") {
        result.notes.push(`QC ${payload.qcId} ${payload.state}.`);
      }
      if (type === "shot_preview_failed") {
        result.notes.push(`Preview ${payload.shotId} failed — ${payload.error}.`);
      }
    },
  });
  result.revisionRounds = run.revisionRound;
  result.workerCalls = run.workerCallsUsed;
  result.notes.push(
    `Pipeline ${run.runId} ${run.status} at ${run.currentStage}${run.error ? ` — ${run.error}` : ""}.`,
  );
  for (const attempt of run.attempts) {
    const label = `${attempt.role}${attempt.shotId ? `/${attempt.shotId}` : ""} via ${attempt.executorId}`;
    const route = attempt.usedFallback ? " (fallback)" : "";
    const detail = attempt.status === "succeeded" ? "" : ` — ${attempt.summary}`;
    result.notes.push(`Round ${attempt.round} ${label}${route} ${attempt.status}${detail}.`);
  }
  if (run.finalReportId) {
    result.reportPath = path.join(
      workspace.getProjectPaths(project.id).reportsDir,
      run.finalReportId,
      "report.md",
    );
  }
  if (run.finalQcId) {
    const qc = qcVerifier.showQc(project.id);
    result.qcState = qc.effectiveState;
    if (qc.staleReason) result.notes.push(qc.staleReason);
    for (const check of qc.report.checks.filter(
      ({ passed, severity }) => !passed && severity === "blocking",
    )) {
      result.notes.push(`QC ${check.name} — ${check.message} (actual ${check.actual}).`);
    }
  }
  if (
    run.status === "succeeded" &&
    result.reportPath &&
    (!realRender || result.qcState === "passed")
  ) {
    result.status = "passed";
  }
}

function recordBatchOutcome(
  items: Pick<BatchItemResult, "itemId" | "status" | "errors" | "projectId">[],
  result: ScenarioEvalResult,
): boolean {
  let rejected = 0;
  let succeeded = 0;
  for (const item of items) {
    const expectedRejection =
      item.itemId === INVALID_MARKETING_ROW_ID &&
      item.status === "validation_failed" &&
      !item.projectId &&
      item.errors.some((error) => error.startsWith("metricValue:"));
    if (expectedRejection) rejected++;
    if (item.itemId !== INVALID_MARKETING_ROW_ID && item.status === "succeeded") succeeded++;
    const detail = item.errors.length ? ` — ${item.errors.join(" · ")}` : "";
    result.notes.push(
      `Row ${item.itemId} ${item.status}${expectedRejection ? " (expected)" : ""}${detail}.`,
    );
  }
  const passed = items.length === 3 && rejected === 1 && succeeded === 2;
  if (!passed)
    result.notes.push(
      `Expected two successful rows and one metricValue validation failure. Observed ${succeeded} and ${rejected}.`,
    );
  return passed;
}

async function evaluateBatch(
  scenario: BenchmarkScenario,
  preset: TemplatePreset,
  result: ScenarioEvalResult,
  {
    workspace,
    renderer,
    qcVerifier,
    reportBuilder,
    realRender,
    renderScale,
    batchOutputDir,
  }: EvalContext,
): Promise<void> {
  const rows = scenario.batchRows;
  if (!rows) throw new Error(`Benchmark scenario '${scenario.id}' has no batch rows`);
  result.notes.push(
    "This profile uses the shared batch engine. The batch makes zero agent worker calls.",
  );
  if (!realRender) {
    const items = rows.map((row) => {
      const props = validateComponentProps(preset.primaryComponent, row);
      return {
        itemId: String(row.itemId),
        status: props.ok ? ("succeeded" as const) : ("validation_failed" as const),
        errors: props.ok ? [] : props.issues,
      };
    });
    result.notes.push("Dry run checks JSON row validation only.");
    result.status = recordBatchOutcome(items, result) ? "passed" : "failed";
    return;
  }
  const batch = await runBatchRender(workspace, renderer, qcVerifier, {
    templateId: preset.id,
    rows,
    scale: renderScale,
    runQc: true,
    outputDir: batchOutputDir,
  });
  result.reportPath = batch.summaryMarkdownPath;
  const isolationPassed = recordBatchOutcome(batch.items, result);
  const validItems = batch.items.filter(({ itemId }) => itemId !== INVALID_MARKETING_ROW_ID);
  if (validItems.some(({ status }) => status === "qc_failed")) result.qcState = "failed";
  else if (validItems.length === 2 && validItems.every(({ qcState }) => qcState === "passed"))
    result.qcState = "passed";

  let reportsComplete = true;
  for (const item of batch.items) {
    if (!item.projectId) continue;
    try {
      const report = reportBuilder.buildReport(item.projectId);
      const filename = path.join(
        workspace.getProjectPaths(item.projectId).projectDir,
        report.reportMarkdownRelativePath,
      );
      result.notes.push(`Row ${item.itemId} report — ${filename}.`);
      if (item.status === "succeeded" && report.effectiveState !== "passed") {
        reportsComplete = false;
        result.notes.push(
          `Row ${item.itemId} report QC is ${report.effectiveState}${report.staleOrTamperReason ? ` — ${report.staleOrTamperReason}` : ""}.`,
        );
      }
    } catch (error) {
      reportsComplete = false;
      result.notes.push(`Row ${item.itemId} report failed — ${errorMessage(error)}.`);
    }
  }
  if (isolationPassed && reportsComplete && result.qcState === "passed") result.status = "passed";
}

function markdownText(value: string): string {
  return value.replace(/[\\`*_{}[\]<>|]/g, "\\$&").replace(/\r?\n|\r/g, " ");
}

function evidenceLink(reportDir: string, filename?: string): string {
  if (!filename) return "—";
  const relative = path.relative(reportDir, filename);
  const url = path.isAbsolute(relative)
    ? pathToFileURL(filename).href
    : relative.split(path.sep).map(encodeURIComponent).join("/");
  return `[Report](${url})`;
}

function summarize(results: ScenarioEvalResult[]): BenchmarkEvaluationReport["totals"] {
  const scenarios = results.length;
  const passed = results.filter(({ status }) => status === "passed").length;
  return {
    scenarios,
    passed,
    failed: scenarios - passed,
    passRate: scenarios ? passed / scenarios : 0,
    totalDurationMs: results.reduce((total, result) => total + result.durationMs, 0),
  };
}

function renderMarkdown(
  report: BenchmarkEvaluationReport,
  profiles: Map<EvalExecutionMode, Profile>,
  scale: number,
): string {
  const reportDir = path.dirname(report.summaryMarkdownPath);
  const modeRows = report.modes.map((mode) => {
    const results = report.results.filter((result) => result.mode === mode);
    const { passed, scenarios, passRate, totalDurationMs } = summarize(results);
    const revisions = results.reduce((sum, result) => sum + result.revisionRounds, 0);
    const calls = results.reduce((sum, result) => sum + result.workerCalls, 0);
    const failures = results
      .filter(({ status }) => status === "failed")
      .map(({ scenarioId }) => scenarioId);
    return `| ${mode} | ${passed}/${scenarios} (${(passRate * 100).toFixed(1)}%) | ${totalDurationMs} | ${revisions} | ${calls} | ${failures.join(", ") || "—"} |`;
  });
  return [
    `# Video benchmark ${report.evalId}`,
    "",
    `Evaluated ${report.evaluatedAt}. ${report.realRender ? `Remotion scale ${scale} with ffprobe QC.` : "Dry run with media rendering and machine QC skipped."}`,
    "",
    "## Execution mode comparison",
    "",
    "| Mode | Scenario pass rate | Duration (ms) | Revision rounds | Worker calls | Failed scenarios |",
    "| --- | ---: | ---: | ---: | ---: | --- |",
    ...modeRows,
    "",
    "## Configured executor bindings",
    "",
    ...report.modes.map(
      (mode) =>
        `- **${mode}** — ${markdownText(profiles.get(mode)!.bindingSummary)}. Fallback ${localExecutorId}.`,
    ),
    "",
    "## Scenario results",
    "",
    "| Scenario | Category | Mode | Status | QC | Duration (ms) | Revisions | Worker calls | Evidence | Notes |",
    "| --- | --- | --- | --- | --- | ---: | ---: | ---: | --- | --- |",
    ...report.results.map(
      (result) =>
        `| ${result.scenarioId} | ${result.category} | ${result.mode} | ${result.status} | ${result.qcState} | ${result.durationMs} | ${result.revisionRounds} | ${result.workerCalls} | ${evidenceLink(reportDir, result.reportPath)} | ${markdownText(result.notes.join(" · "))} |`,
    ),
    "",
    "## Known limitations",
    "",
    "- Every configured primary uses an in-process deterministic local override. Paid inference cost is zero. Live CLI, API, UI dispatch, and model performance are outside this benchmark.",
    "- The single-session profile shares one executor instance across roles. The orchestrator still prepares isolated role bundles for each attempt.",
    "- The UI walkthrough uses the built-in sample dashboard. The local reviewer uses machine QC and storyboard data. Visual judgment and human acceptance require separate review.",
    "- Batch rows run through the same engine in every mode. Success includes the expected invalid-row rejection. Dry batch runs cover JSON row validation.",
    "- Wall-clock timings vary with the host, render scale, and Remotion bundle cache. Reproducibility applies to fixture inputs and executor decisions.",
    "",
  ].join("\n");
}

export async function runBenchmarkSuite(options: {
  repoRoot: string;
  dataRoot: string;
  modes?: EvalExecutionMode[];
  scenarioIds?: string[];
  realRender?: boolean;
  renderScale?: number;
  outputDir?: string;
}): Promise<BenchmarkEvaluationReport> {
  const evalId = shortId("eval");
  const evaluatedAt = new Date().toISOString();
  const realRender = options.realRender ?? true;
  const renderScale = options.renderScale ?? 0.5;
  const modes = [...new Set(options.modes ?? (Object.keys(profileKinds) as EvalExecutionMode[]))];
  const scenarios = [
    ...new Set(options.scenarioIds ?? BENCHMARK_SCENARIOS.map(({ id }) => id)),
  ].map((id) => {
    const scenario = BENCHMARK_SCENARIOS.find((entry) => entry.id === id);
    if (!scenario) throw new Error(`Unknown benchmark scenario '${id}'`);
    return scenario;
  });
  const profiles = new Map(
    modes.map((mode) => {
      if (!Object.hasOwn(profileKinds, mode))
        throw new Error(`Unknown benchmark execution mode '${mode}'`);
      return [mode, buildProfile(mode)];
    }),
  );
  const repoRoot = path.resolve(options.repoRoot);
  const workspace = new VideoWorkspace(options.dataRoot);
  const outputDir = path.resolve(
    options.outputDir ?? path.join(workspace.dataRoot, "benchmarks", evalId),
  );
  fs.mkdirSync(outputDir, { recursive: true });
  const renderer = new VideoRenderer(workspace, { repoRoot });
  const qcVerifier = new QcVerifier(workspace);
  const reportBuilder = new ReportBuilder(workspace);
  const results: ScenarioEvalResult[] = [];
  for (const [mode, profile] of profiles) {
    const orchestrator = new PipelineOrchestrator({
      workspace,
      renderer,
      qcVerifier,
      reportBuilder,
      repoRoot,
      config: profile.config,
      executorOverrides: profile.executorOverrides,
    });
    for (const scenario of scenarios) {
      const started = performance.now();
      const result: ScenarioEvalResult = {
        scenarioId: scenario.id,
        category: scenario.category,
        mode,
        status: "failed",
        qcState: realRender ? "unverified" : "skipped",
        revisionRounds: 0,
        workerCalls: 0,
        durationMs: 0,
        notes:
          scenario.mode === "storyboard"
            ? [
                `Configured bindings ${profile.bindingSummary}. Every primary is overridden by deterministic_local.`,
              ]
            : [],
      };
      try {
        const preset = TEMPLATE_PRESETS.find(({ id }) => id === scenario.templateId);
        if (!preset || preset.category !== scenario.category)
          throw new Error(`Template '${scenario.templateId}' does not match ${scenario.category}`);
        const context: EvalContext = {
          workspace,
          renderer,
          qcVerifier,
          reportBuilder,
          orchestrator,
          profile,
          realRender,
          renderScale,
          batchOutputDir: path.join(outputDir, evalId, mode, scenario.id),
        };
        if (scenario.mode === "batch") await evaluateBatch(scenario, preset, result, context);
        else await evaluateStoryboard(scenario, preset, result, context);
      } catch (error) {
        result.notes.push(errorMessage(error));
      } finally {
        result.durationMs = Math.round(performance.now() - started);
        results.push(result);
      }
    }
  }
  const report: BenchmarkEvaluationReport = {
    evalId,
    evaluatedAt,
    modes,
    realRender,
    results,
    totals: summarize(results),
    summaryMarkdownPath: path.join(outputDir, "benchmark-report.md"),
    summaryJsonPath: path.join(outputDir, "benchmark-report.json"),
  };
  fs.writeFileSync(report.summaryJsonPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  fs.writeFileSync(
    report.summaryMarkdownPath,
    renderMarkdown(report, profiles, renderScale),
    "utf8",
  );
  return report;
}
