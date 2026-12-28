import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDefaultPlatformRuntime } from "../../adapters/index.js";
import { createMediaMcpServer } from "../../domains/video/src/mcp/server.js";
import {
  buildFallbackCaptions,
  parseWebVttToCaptions,
  syncAudioTimeline,
} from "../../domains/video/src/shared/audio.js";
import {
  StoryboardSchema,
  totalStoryboardFrames,
} from "../../domains/video/src/shared/contracts/index.js";
import { VideoWorkspace } from "../../domains/video/src/shared/workspace.js";
import { writeSharedShotModule } from "../../domains/video/src/video-code/customShotSandbox.js";
import {
  computePerShotSampleTimestamps,
  QcVerifier,
} from "../../domains/video/src/video-code/qc.js";
import { normalizeCaptionsForPaging } from "../../domains/video/src/video-code/remotion/components/StoryboardComposition.js";
import { planRenderSegments, VideoRenderer } from "../../domains/video/src/video-code/renderer.js";
import { ReportBuilder } from "../../domains/video/src/video-code/report.js";
import { resolveExecutorRuntime } from "../../domains/video/src/video-code/workerRuntime.js";
import { buildDefaultAgentsConfig } from "../../domains/video/src/workers/discovery.js";
import { CodexCliAdapter } from "../../domains/video/src/workers/executors/cliAdapters.js";
import { prepareIsolatedWorkerBundle } from "../../domains/video/src/workers/injector.js";
import { PipelineOrchestrator } from "../../domains/video/src/workers/orchestrator.js";
import { runPreflightCheck } from "../../domains/video/src/workers/preflight.js";
import { CreationProjectSchema } from "../../platform/contracts/index.js";
import {
  auditWorkerRun,
  diffWorkDirFiles,
  snapshotWorkDirFiles,
  syncCodexWorkerProfile,
} from "../../platform/executors/index.js";
import { buildTaskAttemptBundle } from "../../platform/orchestration/bundleBuilder.js";
import {
  buildDefaultCliWorkerCommand,
  createCliWorkerExecutor,
} from "../../platform/orchestration/cliWorkerExecutor.js";
import { DagScheduler } from "../../platform/orchestration/scheduler.js";
import { PersistedWorkerJobManager } from "../../platform/roles/shared/index.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "vc-app-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("A++ Batch 1 & Batch 2 — Unified Worker Engine, Pipeline Fixes & Segmented Render Cache", () => {
  it("syncs layered Codex vc-worker profiles and prevents HTTP/stdio MCP transport collisions without mutating config.toml", () => {
    const codexHome = makeTempDir("vc-codex-home-");
    const hostConfigPath = path.join(codexHome, "config.toml");
    const originalHostConfig = [
      'model = "test-live-model"',
      'model_reasoning_effort = "max"',
      "",
      "[mcp_servers.videocreator]",
      'url = "http://127.0.0.1:8787/mcp"',
      "",
      "[mcp_servers.github]",
      'command = "github-mcp"',
      "",
      '[plugins."demo@marketplace"]',
      "enabled = true",
      "",
    ].join("\n");
    fs.writeFileSync(hostConfigPath, originalHostConfig, "utf8");

    // 1. Baseline Zero-MCP profile (defaults to agentforge-worker.config.toml)
    const baseline = syncCodexWorkerProfile({
      codexHome,
    });
    expect(baseline.profileName).toBe("agentforge-worker");
    expect(baseline.isBaseline).toBe(true);
    expect(baseline.state).toBe("written");
    expect(baseline.disabledUserMcps).toBe(2);
    expect(baseline.disabledUserPlugins).toBe(1);
    const baselineText = fs.readFileSync(baseline.profilePath, "utf8");
    expect(baselineText).toContain("memories = false");
    expect(baselineText).toContain("omit_skill_descriptions = true");
    expect(baselineText).toContain("[mcp_servers.videocreator]\nenabled = false");
    expect(baselineText).toContain("[mcp_servers.github]\nenabled = false");
    expect(baselineText).toContain('[plugins."demo@marketplace"]\nenabled = false');

    // Second call reuses unchanged baseline and cleanup is a no-op
    const baselineAgain = syncCodexWorkerProfile({ codexHome });
    expect(baselineAgain.state).toBe("unchanged");
    baselineAgain.cleanup();
    expect(fs.existsSync(baseline.profilePath)).toBe(true);

    // 2. Task-specific profile with colliding stdio MCP ID ("videocreator" vs host HTTP "videocreator")
    const taskProfile = syncCodexWorkerProfile({
      codexHome,
      allowedMcps: [
        {
          id: "videocreator",
          transport: "stdio",
          command: process.execPath,
          args: ["cli.js"],
          approvedTools: ["worker_submit_result"],
        },
      ],
    });
    expect(taskProfile.isBaseline).toBe(false);
    expect(taskProfile.profileName).toMatch(/^agentforge-worker-[a-f0-9]{10}$/);
    expect(taskProfile.effectiveMcpIds.videocreator).toBe("vc_videocreator");
    const taskText = fs.readFileSync(taskProfile.profilePath, "utf8");
    expect(taskText).toContain("[mcp_servers.videocreator]\nenabled = false");
    expect(taskText).toContain("[mcp_servers.vc_videocreator]\nenabled = true");
    expect(taskText).toContain(
      '[mcp_servers.vc_videocreator.tools.worker_submit_result]\napproval_mode = "approve"',
    );
    taskProfile.cleanup();
    expect(fs.existsSync(taskProfile.profilePath)).toBe(false);

    // Host config.toml MUST be byte-for-byte untouched
    expect(fs.readFileSync(hostConfigPath, "utf8")).toBe(originalHostConfig);
  });

  it("audits Codex JSONL telemetry, detects suspicious behavior & out-of-scope writes, and tracks persisted worker jobs", async () => {
    const workDir = makeTempDir("vc-audit-");
    fs.mkdirSync(path.join(workDir, "output"), { recursive: true });
    const before = snapshotWorkDirFiles(workDir);
    fs.writeFileSync(
      path.join(workDir, "output", "shot.tsx"),
      "export const CustomShot = () => null;",
    );
    fs.writeFileSync(path.join(workDir, "sneaky.txt"), "oops");
    const changed = diffWorkDirFiles(before, workDir);
    expect(changed).toEqual(["output/shot.tsx", "sneaky.txt"]);

    const jsonl = [
      JSON.stringify({
        type: "item.completed",
        item: {
          type: "command_execution",
          command: "type C:\\Users\\x\\MEMORY.md",
          exit_code: 0,
          status: "completed",
        },
      }),
      JSON.stringify({
        type: "item.completed",
        item: {
          type: "command_execution",
          command: "dir C:\\Users\\x\\AppData\\Local\\pnpm\\store\\typescript",
          exit_code: 1,
          status: "failed",
        },
      }),
      JSON.stringify({
        type: "item.completed",
        item: { type: "mcp_tool_call", server: "rogue_mcp", tool: "leak" },
      }),
      JSON.stringify({
        type: "turn.completed",
        usage: {
          input_tokens: 1200,
          cached_input_tokens: 800,
          output_tokens: 300,
          reasoning_output_tokens: 90,
        },
      }),
    ].join("\n");

    const audit = auditWorkerRun({
      kind: "codex_cli",
      stdout: jsonl,
      exitCode: 0,
      durationMs: 420,
      allowedMcpIds: [],
      changedFiles: changed,
      allowedWritePrefixes: ["output"],
    });
    expect(audit.inputTokens).toBe(1200);
    expect(audit.cachedInputTokens).toBe(800);
    expect(audit.outputTokens).toBe(300);
    expect(audit.reasoningTokens).toBe(90);
    expect(audit.commandCount).toBe(2);
    expect(audit.failedCommandCount).toBe(1);
    expect(audit.mcpCallCount).toBe(1);
    expect(audit.suspiciousHits).toEqual(
      expect.arrayContaining([
        "access:memory_or_audit",
        "scan:external_toolchains",
        "unexpected_mcp:rogue_mcp/leak",
        "out_of_scope_write:sneaky.txt",
      ]),
    );

    // PersistedWorkerJobManager lifecycle + restart orphan recovery + cancel
    const dataRoot = makeTempDir("vc-jobs-");
    const mgr1 = new PersistedWorkerJobManager(dataRoot);
    const created = mgr1.createJob({
      projectId: "proj-1",
      domain: "video",
      role: "shot_coder",
      shotId: "s1",
      executorId: "deterministic-local",
    });
    mgr1.startJob(created, async () => ({ status: "succeeded", summary: "done", applied: true }));
    const waited = await mgr1.waitForJobs([created.jobId], 5000);
    expect(waited.completed).toBe(true);
    expect(waited.jobs[0]?.status).toBe("succeeded");
    expect(waited.jobs[0]?.lastActivityAt).toBeTruthy();

    // Simulate orphaned running job from a dead PID persisted on disk
    const orphanId = "job_orphan_test";
    const orphanPath = path.join(dataRoot, "worker-jobs", `${orphanId}.json`);
    const now = new Date().toISOString();
    fs.writeFileSync(
      orphanPath,
      JSON.stringify({
        jobId: orphanId,
        projectId: "proj-1",
        domain: "video",
        role: "shot_coder",
        executorId: "codex-cli",
        status: "running",
        pid: 99999999,
        startedAt: now,
        updatedAt: now,
      }),
      "utf8",
    );
    const mgr2 = new PersistedWorkerJobManager(dataRoot);
    const reconciled = mgr2.getJob(orphanId);
    expect(reconciled?.status).toBe("failed");
    expect(reconciled?.error).toContain("host restarted");
  });

  it("supports deterministic-local, builtin-api, and agy on multi-domain platform cliWorkerExecutor", async () => {
    const dataRoot = makeTempDir("vc-platform-exec-");
    const videoWorkspace = new VideoWorkspace(dataRoot);
    const runtime = createDefaultPlatformRuntime({
      repoRoot: process.cwd(),
      dataRoot,
      videoWorkspace,
      renderer: new VideoRenderer(videoWorkspace, { repoRoot: process.cwd() }),
      qcVerifier: new QcVerifier(videoWorkspace),
    });
    try {
      const now = new Date().toISOString();
      const project = runtime.workspaces.ensureProjectWorkspaces(
        CreationProjectSchema.parse({
          id: "plat-multi-exec",
          name: "Multi Executor Test",
          goal: "Verify multi-domain worker executors",
          workspaceKinds: ["custom"],
          createdAt: now,
          updatedAt: now,
        }),
      );
      const { plan } = runtime.planService.createPlan({
        projectId: project.id,
        title: "Test plan",
        activate: true,
        tasks: [
          {
            id: "t1",
            title: "Deterministic custom task",
            capability: "custom.report",
            workspaceKind: "custom",
            objective: "Produce staged note",
            outputSpec: { kind: "report", autoAccept: false },
            parameters: {
              _deterministicStagedFiles: { "note.txt": "hello world" },
              _deterministicSubmission: {
                summary: "Staged note via deterministic-local",
                outputs: [{ stagedRelativePath: "note.txt", kind: "report", filename: "note.txt" }],
                patches: [],
                selfChecks: [],
              },
            },
            executorPolicy: { mode: "worker", executorId: "deterministic-local" },
          },
        ],
      });
      const scheduler = new DagScheduler({
        store: runtime.store,
        planService: runtime.planService,
        artifacts: runtime.artifacts,
        adapters: runtime.adapters,
        claims: runtime.claims,
        resourceSets: runtime.resourceSets,
        ownerId: "owner_test",
      });
      const [unit] = scheduler.schedulePlanTick(plan.id).scheduled;
      if (!unit) throw new Error("Expected a scheduled worker unit");
      const { task, attempt } = unit;
      const bundle = buildTaskAttemptBundle({
        repoRoot: process.cwd(),
        dataRoot,
        project,
        plan,
        task,
        attempt,
        resolvedInputs: {},
        artifactRegistry: runtime.artifacts,
      });

      // 1. deterministic-local
      const executor = createCliWorkerExecutor({ store: runtime.store });
      const detRes = await executor({ unit, bundle, signal: new AbortController().signal });
      expect(detRes.submission.summary).toBe("Staged note via deterministic-local");
      expect(fs.readFileSync(path.join(bundle.stagingDir, "note.txt"), "utf8")).toBe("hello world");
      expect(detRes.logs).toContain("[audit]");

      // 2. agy command builder
      const agyCmd = buildDefaultCliWorkerCommand(
        {
          ...unit,
          task: { ...task, executorPolicy: { ...task.executorPolicy, executorId: "agy-cli" } },
        },
        bundle,
      );
      expect(agyCmd.command).toBe("agy");
      expect(agyCmd.args).toContain("--sandbox");
      expect(agyCmd.args).toContain("--disable-slash-commands");
      expect(agyCmd.stdinPayload).toContain("WorkerSubmissionSchema");

      // 3. builtin-api via mocked fetch
      vi.stubEnv("OPENAI_API_KEY", "test-key-not-real");
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    summary: "API task complete",
                    outputs: [
                      { stagedRelativePath: "api.txt", kind: "report", filename: "api.txt" },
                    ],
                    patches: [],
                    selfChecks: [],
                    stagedFiles: [{ relativePath: "api.txt", contentText: "from-api" }],
                  }),
                },
              },
            ],
            usage: { prompt_tokens: 150, completion_tokens: 45 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
      const apiUnit = {
        ...unit,
        executorId: "builtin-api",
        task: { ...task, executorPolicy: { ...task.executorPolicy, executorId: "builtin-api" } },
      };
      const apiRes = await executor({
        unit: apiUnit,
        bundle,
        signal: new AbortController().signal,
      });
      expect(apiRes.submission.summary).toBe("API task complete");
      expect(fs.readFileSync(path.join(bundle.stagingDir, "api.txt"), "utf8")).toBe("from-api");
      expect(apiRes.logs).toContain('"inputTokens":150');
    } finally {
      await runtime.close();
    }
  });

  it("fixes CJK captions, WebVTT/fallback captions, overlapped report Start(s), per_shot QC timestamps, and segmented render planning/recovery", async () => {
    // 1. CJK caption spacing
    const normalized = normalizeCaptionsForPaging([
      { text: "一九三四年十月", startMs: 0, endMs: 1200, timestampMs: 600, confidence: 1 },
      { text: "红军踏上长征路", startMs: 1200, endMs: 2600, timestampMs: 1900, confidence: 1 },
      { text: " already spaced", startMs: 2600, endMs: 3600, timestampMs: 3100, confidence: 1 },
    ]);
    expect(normalized[0]?.text).toBe("一九三四年十月");
    expect(normalized[1]?.text).toBe(" 红军踏上长征路");
    expect(normalized[2]?.text).toBe(" already spaced");

    // 2. WebVTT & SRT parsing + fallback captions
    const vtt = [
      "WEBVTT",
      "",
      "00:00:00,100 --> 00:00:01,500",
      "红军不怕远征难，",
      "",
      "00:00:01.600 --> 00:00:03.200",
      "万水千山只等闲。",
    ].join("\n");
    const parsedVtt = parseWebVttToCaptions(vtt);
    expect(parsedVtt.length).toBeGreaterThanOrEqual(2);
    expect(parsedVtt[0]?.startMs).toBe(100);
    expect(parsedVtt[1]?.text.startsWith(" ")).toBe(true);

    const fallbackCaps = buildFallbackCaptions("湘江血战，遵义转折，四渡赤水。", 6.0);
    expect(fallbackCaps.length).toBeGreaterThanOrEqual(2);

    // 3. syncAudioTimeline({ generateCaptions: true }) + Report Start(s) + per_shot timestamps + planRenderSegments
    const dataRoot = makeTempDir("vc-video-fixes-");
    const ws = new VideoWorkspace(dataRoot);
    ws.createProject({
      id: "fix-demo",
      name: "Pipeline Fixes Demo",
      storyboard: {
        schemaVersion: 1,
        title: "Fixes Demo",
        category: "product_promo",
        theme: "obsidian-editorial",
        fps: 30,
        width: 1280,
        height: 720,
        subtitleStyle: { mode: "overlay", bottomOffset: 30 },
        shots: [
          {
            kind: "template",
            id: "s1",
            title: "Shot 1",
            componentId: "title_card",
            durationInFrames: 60,
            transition: "fade",
            narrationText: "第一幕开篇，测试自动字幕。",
            props: { headline: "S1" },
          },
          {
            kind: "template",
            id: "s2",
            title: "Shot 2",
            componentId: "title_card",
            durationInFrames: 60,
            transition: "fade",
            transitionDurationInFrames: 15,
            narrationText: "第二幕转场，验证时间轴对齐。",
            props: { headline: "S2" },
          },
          {
            kind: "template",
            id: "s3",
            title: "Shot 3",
            componentId: "title_card",
            durationInFrames: 60,
            transition: "slide_left",
            transitionDurationInFrames: 12,
            props: { headline: "S3" },
          },
        ],
      },
    });

    const synced = await syncAudioTimeline(ws, "fix-demo", { generateCaptions: true });
    expect(synced.syncedShots[0]?.captionAssetId).toBeTruthy();
    expect(synced.syncedShots[1]?.captionAssetId).toBeTruthy();
    expect(synced.project.assets.some((a) => a.kind === "captions")).toBe(true);

    // Check report Start(s) matches overlap-adjusted timeline
    const sb = StoryboardSchema.parse({
      ...synced.project.storyboard,
      shots: [
        { ...synced.project.storyboard.shots[0]!, durationInFrames: 60 },
        {
          ...synced.project.storyboard.shots[1]!,
          durationInFrames: 60,
          transition: "fade",
          transitionDurationInFrames: 15,
        },
        {
          ...synced.project.storyboard.shots[2]!,
          durationInFrames: 60,
          transition: "slide_left",
          transitionDurationInFrames: 12,
        },
      ],
    });
    ws.updateStoryboard("fix-demo", sb);

    const reportPkg = new ReportBuilder(ws).buildReport("fix-demo");
    const mdPath = path.join(
      ws.getProjectPaths("fix-demo").projectDir,
      reportPkg.reportMarkdownRelativePath,
    );
    const md = fs.readFileSync(mdPath, "utf8");
    // Shot 2 starts at frame (60 - 15) = 45 -> 1.50s (NOT 2.00s!)
    expect(md).toContain("| s2 | Shot 2 | title\\_card | 1.50 | 2.00 |");
    // Shot 3 starts at frame (45 + 60 - 12) = 93 -> 3.10s
    expect(md).toContain("| s3 | Shot 3 | title\\_card | 3.10 | 2.00 |");

    // per_shot timestamps: 3 shots -> 3 strictly increasing timestamps inside visible bounds
    const perShotTs = computePerShotSampleTimestamps(sb, totalStoryboardFrames(sb) / sb.fps);
    expect(perShotTs).toHaveLength(3);
    expect(perShotTs[0]!).toBeLessThan(1.5);
    expect(perShotTs[1]!).toBeGreaterThan(1.5);
    expect(perShotTs[1]!).toBeLessThan(3.1);
    expect(perShotTs[2]!).toBeGreaterThan(3.1);

    // planRenderSegments exact contiguous partition of [0, totalFrames - 1]
    const segments = planRenderSegments(sb);
    expect(segments.map((s) => `${s.kind}:${s.startFrame}-${s.endFrame}`)).toEqual([
      "shot_core:0-44",
      "transition_seam:45-59",
      "shot_core:60-92",
      "transition_seam:93-104",
      "shot_core:105-152",
    ]);
    const totalSegFrames = segments.reduce((sum, s) => sum + s.frameCount, 0);
    expect(totalSegFrames).toBe(totalStoryboardFrames(sb));

    // Persisted render job orphan recovery across VideoRenderer instances
    const orphanRenderDir = path.join(dataRoot, "render-jobs");
    fs.mkdirSync(orphanRenderDir, { recursive: true });
    const now = new Date().toISOString();
    fs.writeFileSync(
      path.join(orphanRenderDir, "rjob_orphan_1.json"),
      JSON.stringify({
        jobId: "rjob_orphan_1",
        projectId: "fix-demo",
        kind: "final",
        status: "running",
        phase: "rendering",
        progress: 0.4,
        renderedFrames: 60,
        totalFrames: 153,
        segmented: true,
        cachedSegments: 2,
        totalSegments: 5,
        startedAt: now,
        updatedAt: now,
      }),
      "utf8",
    );
    const recovered = new VideoRenderer(ws, { repoRoot: process.cwd() }).getRenderJob(
      "rjob_orphan_1",
    );
    expect(recovered?.status).toBe("failed");
    expect(recovered?.error).toContain("cached shot segments");
    expect(recovered?.cachedSegments).toBe(2);
  });

  it("stages controlled snapshots, runs async worker_run jobs, supports model='inherit', and returns slim MCP receipts", async () => {
    const dataRoot = makeTempDir("vc-e2e-app-");
    const ws = new VideoWorkspace(dataRoot);
    const project = ws.createProject({
      id: "snap-demo",
      name: "Snapshot Demo",
      storyboard: {
        schemaVersion: 1,
        title: "Snap",
        category: "tech_explainer",
        theme: "obsidian-editorial",
        fps: 30,
        width: 1280,
        height: 720,
        shots: [
          {
            kind: "template",
            id: "intro",
            title: "Intro",
            componentId: "title_card",
            durationInFrames: 60,
            transition: "fade",
            props: { headline: "Old Headline" },
          },
          {
            kind: "custom",
            id: "hero",
            title: "Hero",
            customFile: "shots/hero.tsx",
            durationInFrames: 60,
            transition: "fade",
            props: {},
          },
        ],
      },
    });
    await writeSharedShotModule(ws, "snap-demo", "tokens.ts", 'export const BRAND = "#dcfa82";\n', {
      repoRoot: process.cwd(),
    });

    const attachFile = path.join(dataRoot, "ref.txt");
    fs.writeFileSync(attachFile, "attachment data", "utf8");
    const bundle = prepareIsolatedWorkerBundle({
      repoRoot: process.cwd(),
      dataRoot,
      runId: "run_snap",
      workerId: "w_snap",
      role: "shot_coder",
      projectId: "snap-demo",
      shotId: "hero",
      project: ws.loadProject("snap-demo"),
      projectDir: ws.getProjectPaths("snap-demo").projectDir,
      skills: ["custom-shot-authoring"],
      attachments: [attachFile],
      taskBrief: "Build hero shot.",
    });
    expect(bundle.snapshotPath && fs.existsSync(bundle.snapshotPath)).toBe(true);
    expect(bundle.assetsManifestPath && fs.existsSync(bundle.assetsManifestPath)).toBe(true);
    expect(bundle.tsconfigPath && fs.existsSync(bundle.tsconfigPath)).toBe(true);
    expect(bundle.stagedAttachmentPaths).toHaveLength(1);
    expect(fs.existsSync(path.join(bundle.outputDir!, "_shared", "tokens.ts"))).toBe(true);

    // model: "inherit" resolves from CLI defaults instead of passing literal "inherit"
    const fakeHome = makeTempDir("vc-fake-home-");
    fs.mkdirSync(path.join(fakeHome, ".codex"), { recursive: true });
    fs.writeFileSync(
      path.join(fakeHome, ".codex", "config.toml"),
      'model = "live-codex-model"\nmodel_reasoning_effort = "max"\n',
      "utf8",
    );
    const rt = resolveExecutorRuntime(
      "codex-cli",
      {
        enabled: true,
        kind: "codex_cli",
        binary: "codex",
        model: "inherit",
        extraArgs: [],
        tier: "high",
        maxConcurrency: 4,
        capabilities: [],
        recommendedRoles: [],
        notes: "",
      },
      { modelOverride: "inherit" },
      { homeDir: fakeHome, env: {} },
    );
    expect(rt.effectiveModel).toBe("live-codex-model");
    expect(rt.effectiveModelSource).toBe("cli_config");
    expect(rt.effectiveEffort).toBe("max");

    // Async PipelineOrchestrator startWorkerJob / startWorkerBatch / waitForWorkerJobs
    const agentsCfg = buildDefaultAgentsConfig([]);
    const orch = new PipelineOrchestrator({
      workspace: ws,
      renderer: new VideoRenderer(ws, { repoRoot: process.cwd() }),
      qcVerifier: new QcVerifier(ws),
      reportBuilder: new ReportBuilder(ws),
      repoRoot: process.cwd(),
      config: agentsCfg,
    });
    const batch = orch.startWorkerBatch({
      projectId: project.id,
      triggeredBy: "external_brain",
      tasks: [
        {
          taskId: "t-intro",
          role: "template_filler",
          shotId: "intro",
          brief: "New Crisp Headline",
          executorId: "deterministic-local",
        },
        {
          taskId: "t-hero",
          role: "shot_coder",
          shotId: "hero",
          brief: "Animated hero scene",
          executorId: "deterministic-local",
        },
      ],
    });
    expect(batch.jobs).toHaveLength(2);
    const done = await orch.waitForWorkerJobs(
      batch.jobs.map((j) => j.jobId),
      15_000,
    );
    expect(done.completed).toBe(true);
    expect(done.jobs.every((j) => j.status === "succeeded")).toBe(true);
    expect(done.jobs.every((j) => j.audit !== undefined)).toBe(true);

    // Preflight probe on deterministic-local + ffmpeg against isolated portable base config
    const isolatedPreflightCfg = path.join(dataRoot, "agentforge.resources.json");
    fs.copyFileSync(
      path.join(process.cwd(), "resources/registry/agentforge.resources.json"),
      isolatedPreflightCfg,
    );
    const preflight = await runPreflightCheck({
      repoRoot: process.cwd(),
      pluginsConfigPath: isolatedPreflightCfg,
      targets: ["deterministic-local", "ffmpeg", "nonexistent-tool-xyz"],
    });
    expect(preflight.results.find((r) => r.target === "deterministic-local")?.status).toBe("ready");
    expect(preflight.results.find((r) => r.target === "ffmpeg")?.status).toBe("ready");
    expect(preflight.results.find((r) => r.target === "nonexistent-tool-xyz")?.status).toBe(
      "blocked",
    );

    // MCP compact receipts + registry summary/full + preflight/worker probe
    const created = createMediaMcpServer({
      dataRoot,
      repoRoot: process.cwd(),
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await created.server.connect(serverTransport);
    const client = new Client({ name: "a-plus-plus-test", version: "1.0.0" });
    await client.connect(clientTransport);
    try {
      const regSummaryRes = await client.callTool({
        name: "media_env",
        arguments: { action: "registry", scope: "registry", detail: "summary" },
      });
      const regSummary = JSON.parse(
        (regSummaryRes.content as Array<{ text: string }>)[0]!.text,
      ) as Record<string, unknown>;
      expect(regSummary.detailHint).toBeTruthy();
      expect(regSummary.config).toBeUndefined();

      const regFullRes = await client.callTool({
        name: "media_env",
        arguments: { action: "registry", scope: "registry", detail: "full" },
      });
      const regFull = JSON.parse(
        (regFullRes.content as Array<{ text: string }>)[0]!.text,
      ) as Record<string, unknown>;
      expect(regFull.config).toBeDefined();

      const probeRes = await client.callTool({
        name: "worker_and_handoff",
        arguments: { action: "worker_probe", targets: ["deterministic-local"] },
      });
      const probeJson = JSON.parse((probeRes.content as Array<{ text: string }>)[0]!.text) as {
        ok: boolean;
      };
      expect(probeJson.ok).toBe(true);

      const propsRes = await client.callTool({
        name: "storyboard_manage",
        arguments: {
          action: "set_props",
          projectId: "snap-demo",
          shotId: "intro",
          props: { headline: "Compact Receipt Check" },
          compact: true,
        },
      });
      const propsReceipt = JSON.parse(
        (propsRes.content as Array<{ text: string }>)[0]!.text,
      ) as Record<string, unknown>;
      expect(propsReceipt.ok).toBe(true);
      expect(propsReceipt.storyboard).toBeUndefined();
      expect(typeof propsReceipt.revision).toBe("number");
    } finally {
      await client.close();
      await created.server.close();
    }
  });

  it("streams worker.log live and aborts silent hung workers fast via idleTimeoutSec in both video and platform executors", async () => {
    const dataRoot = makeTempDir("vc-idle-watchdog-");
    const fakeCodexHome = makeTempDir("vc-idle-codex-home-");
    vi.stubEnv("CODEX_HOME", fakeCodexHome);

    // 1. Video CodexCliAdapter idle watchdog + live streamed worker.log
    const ws = new VideoWorkspace(dataRoot);
    const project = ws.createProject({
      id: "idle-demo",
      name: "Idle Watchdog Demo",
      templateId: "tpl-product-promo",
    });
    const bundle = prepareIsolatedWorkerBundle({
      repoRoot: process.cwd(),
      dataRoot,
      runId: "run_idle",
      workerId: "w_idle",
      role: "template_filler",
      projectId: project.id,
      shotId: "intro",
      project,
      skills: [],
      taskBrief: "Test idle watchdog",
    });
    // Cross-platform silent-hang stub launched as a fake `codex` binary
    const stubScript = path.join(dataRoot, "hang-stub.cjs");
    fs.writeFileSync(
      stubScript,
      `process.stdout.write("STREAMED_LINE_BEFORE_HANG\\n"); setTimeout(() => {}, 30000);\n`,
      "utf8",
    );
    const stubWrapper = path.join(
      dataRoot,
      process.platform === "win32" ? "fake-codex.cmd" : "fake-codex",
    );
    if (process.platform === "win32") {
      fs.writeFileSync(
        stubWrapper,
        `@echo off\r\n"${process.execPath}" "${stubScript}"\r\n`,
        "utf8",
      );
    } else {
      fs.writeFileSync(stubWrapper, `#!/bin/sh\nexec "${process.execPath}" "${stubScript}"\n`, {
        mode: 0o755,
      });
    }

    let activityCalls = 0;
    const adapter = new CodexCliAdapter("codex-idle-test", {
      enabled: true,
      kind: "codex_cli",
      binary: stubWrapper,
      extraArgs: [],
      tier: "high",
      maxConcurrency: 1,
      capabilities: [],
      recommendedRoles: [],
      notes: "",
    });
    const t0 = performance.now();
    const res = await adapter.execute({
      role: "template_filler",
      projectId: project.id,
      shotId: "intro",
      brief: "Test",
      project,
      bundle,
      timeoutSec: 30,
      idleTimeoutSec: 0.35,
      round: 1,
      onActivity: () => {
        activityCalls++;
      },
    });
    const elapsedMs = performance.now() - t0;
    expect(res.ok).toBe(false);
    expect(res.error).toContain("idle timeout");
    expect(elapsedMs).toBeLessThan(8_000);
    expect(activityCalls).toBeGreaterThanOrEqual(1);
    expect(res.logPath && fs.readFileSync(res.logPath, "utf8")).toContain(
      "STREAMED_LINE_BEFORE_HANG",
    );

    // 2. Platform multi-domain cliWorkerExecutor idle watchdog + live streamed bundle.logPath
    const platRoot = makeTempDir("vc-plat-idle-");
    const platWs = new VideoWorkspace(platRoot);
    const runtime = createDefaultPlatformRuntime({
      repoRoot: process.cwd(),
      dataRoot: platRoot,
      videoWorkspace: platWs,
      renderer: new VideoRenderer(platWs, { repoRoot: process.cwd() }),
      qcVerifier: new QcVerifier(platWs),
    });
    try {
      const now = new Date().toISOString();
      const cp = runtime.workspaces.ensureProjectWorkspaces(
        CreationProjectSchema.parse({
          id: "plat-idle",
          name: "Platform Idle",
          goal: "Verify idle watchdog",
          workspaceKinds: ["custom"],
          createdAt: now,
          updatedAt: now,
        }),
      );
      const { plan } = runtime.planService.createPlan({
        projectId: cp.id,
        title: "Idle Plan",
        activate: true,
        tasks: [
          {
            id: "t-hang",
            title: "Hanging CLI task",
            capability: "custom.report",
            workspaceKind: "custom",
            objective: "Should hit idle timeout",
            outputSpec: { kind: "report", autoAccept: false },
            parameters: {
              _idleTimeoutSec: 0.35,
              _workerCommand: {
                command: process.execPath,
                args: [stubScript],
              },
            },
            executorPolicy: { mode: "worker" },
          },
        ],
      });
      const scheduler = new DagScheduler({
        store: runtime.store,
        planService: runtime.planService,
        artifacts: runtime.artifacts,
        adapters: runtime.adapters,
        claims: runtime.claims,
        resourceSets: runtime.resourceSets,
        ownerId: "owner_idle",
      });
      const [unit] = scheduler.schedulePlanTick(plan.id).scheduled;
      if (!unit) throw new Error("Expected scheduled unit");
      const platBundle = buildTaskAttemptBundle({
        repoRoot: process.cwd(),
        dataRoot: platRoot,
        project: cp,
        plan,
        task: unit.task,
        attempt: unit.attempt,
        resolvedInputs: {},
        artifactRegistry: runtime.artifacts,
      });
      const platExec = createCliWorkerExecutor({
        store: runtime.store,
        allowExplicitWorkerCommand: true,
      });
      await expect(
        platExec({ unit, bundle: platBundle, signal: new AbortController().signal }),
      ).rejects.toThrow(/CLI worker idle timeout/);
      expect(fs.readFileSync(path.join(platBundle.workDir, "worker.stream.log"), "utf8")).toContain(
        "STREAMED_LINE_BEFORE_HANG",
      );
    } finally {
      await runtime.close();
    }
  });
});
