import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  collectMcpCapableResources,
  PluginRegistryConfigSchema,
} from "../../domains/media/src/shared/contracts/index.js";
import { VideoWorkspace } from "../../domains/media/src/shared/workspace.js";
import {
  AgentsConfigError,
  buildDefaultAgentsConfig,
  detectLocalAgents,
  validateAgentsConfig,
} from "../../domains/media/src/video-code/orchestration/discovery.js";
import { DeterministicLocalExecutor } from "../../domains/media/src/video-code/orchestration/executors/apiAdapter.js";
import {
  buildClaudeCliArgs,
  buildCodexExecArgs,
  buildGeminiCliArgs,
} from "../../domains/media/src/video-code/orchestration/executors/cliAdapters.js";
import type {
  IRoleExecutor,
  RoleExecutionRequest,
} from "../../domains/media/src/video-code/orchestration/executors/types.js";
import { prepareIsolatedWorkerBundle } from "../../domains/media/src/video-code/orchestration/injector.js";
import {
  PipelineOrchestrator,
  ShotLockError,
  ShotLockManager,
} from "../../domains/media/src/video-code/orchestration/orchestrator.js";
import { QcVerifier } from "../../domains/media/src/video-code/qc.js";
import { VideoRenderer } from "../../domains/media/src/video-code/renderer.js";
import { ReportBuilder } from "../../domains/media/src/video-code/report.js";
import {
  buildModelRoutingAdvisory,
  inspectLocalCliDefaults,
  resolveAllWorkerRuntimes,
  resolveExecutorRuntime,
} from "../../domains/media/src/video-code/workerRuntime.js";

const tempDirs: string[] = [];

function makeTempRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "videocreator-orch-unit-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("V8/V9 Discovery, Injector, CLI Adapters & Multi-Agent Orchestrator", () => {
  it("detects local CLIs, separates brains & workers, and rejects dangling executor bindings", () => {
    const detected = detectLocalAgents();
    expect(detected.some((d) => d.id === "deterministic-local" && d.available)).toBe(true);
    expect(detected.some((d) => d.id === "codex-cli")).toBe(true);
    expect(detected.some((d) => d.id === "claude-cli")).toBe(true);

    const cfg = buildDefaultAgentsConfig(detected);
    expect(cfg.brains.mode).toBe("external_only");
    expect(cfg.brains.recommended).toBe("external");
    expect(cfg.workers.director.primary).toBeTruthy();
    expect(cfg.workers.shot_coder.primary).toBeTruthy();

    // Unknown primary executor must throw AgentsConfigError
    const broken = structuredClone(cfg);
    broken.workers.shot_coder.primary = "nonexistent-agent";
    expect(() => validateAgentsConfig(broken)).toThrow(AgentsConfigError);
  });

  it("prepares zero-global-pollution isolated worker bundles and valid headless CLI args", () => {
    const root = makeTempRoot();
    const bundle = prepareIsolatedWorkerBundle({
      repoRoot: process.cwd(),
      dataRoot: root,
      runId: "run_test1",
      workerId: "w_coder_01",
      role: "shot_coder",
      projectId: "proj-alpha",
      shotId: "custom-01",
      skills: ["ui-demo", "data-viz", "remotion-markup"],
      taskBrief: "Implement custom chart shot.",
    });

    expect(fs.existsSync(bundle.agentsMdPath)).toBe(true);
    expect(fs.readFileSync(bundle.agentsMdPath, "utf8")).toContain("Shot Coder");
    expect(bundle.skillPaths.length).toBeGreaterThanOrEqual(2);
    expect(fs.readFileSync(path.join(bundle.workerDir, "TASK_BRIEF.md"), "utf8")).toContain(
      "Skill Designation (MANDATORY",
    );
    expect(fs.existsSync(bundle.mcpConfigPath)).toBe(true);

    const mcpJson = JSON.parse(fs.readFileSync(bundle.mcpConfigPath, "utf8"));
    // Zero-MCP by default unless includeVideoCreatorMcp or companionMcps are explicitly enabled.
    expect(mcpJson.mcpServers).toEqual({});
    expect(bundle.tsconfigPath && fs.existsSync(bundle.tsconfigPath)).toBe(true);
    expect(bundle.outputDir && fs.existsSync(bundle.outputDir)).toBe(true);

    const optInBundle = prepareIsolatedWorkerBundle({
      repoRoot: process.cwd(),
      dataRoot: root,
      runId: "run_test1",
      workerId: "w_coder_01_mcp",
      role: "shot_coder",
      projectId: "proj-alpha",
      shotId: "custom-01",
      skills: ["ui-demo"],
      includeVideoCreatorMcp: true,
      taskBrief: "Implement custom chart shot with explicit VideoCreator MCP.",
    });
    const optInMcp = JSON.parse(fs.readFileSync(optInBundle.mcpConfigPath, "utf8"));
    const args: string[] = optInMcp.mcpServers.videocreator.args;
    expect(args).toContain("--role");
    expect(args).toContain("shot_coder");
    expect(args).toContain("--project");
    expect(args).toContain("proj-alpha");
    expect(args).toContain("--shot");
    expect(args).toContain("custom-01");

    const dummyReq = {
      role: "shot_coder",
      projectId: "proj-alpha",
      shotId: "custom-01",
      brief: "test",
      project: {} as any,
      bundle,
      timeoutSec: 60,
      round: 1,
    } satisfies RoleExecutionRequest;

    const fakeCodexHome = makeTempRoot();
    const prevCodexHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = fakeCodexHome;
    let codexArgs: string[];
    let codexMaxArgs: string[];
    let codexUltraArgs: string[];
    let codexFastArgs: string[];
    try {
      codexArgs = buildCodexExecArgs(dummyReq, {
        kind: "codex_cli",
        enabled: true,
        extraArgs: [],
        effort: "xhigh",
        tier: "high",
        maxConcurrency: 2,
        capabilities: [],
        recommendedRoles: [],
        notes: "",
      });
      expect(codexArgs).toContain("exec");
      expect(codexArgs).toContain("--ephemeral");
      expect(codexArgs).toContain("--json");
      expect(codexArgs).toContain('model_reasoning_effort="xhigh"');

      codexMaxArgs = buildCodexExecArgs(
        { ...dummyReq, modelOverride: "flagship-model", effortOverride: "max" },
        {
          kind: "codex_cli",
          enabled: true,
          extraArgs: [],
          effort: "max",
          tier: "high",
          maxConcurrency: 2,
          capabilities: [],
          recommendedRoles: [],
          notes: "",
        },
      );
      expect(codexMaxArgs).toContain('model_reasoning_effort="max"');
      expect(codexMaxArgs).toContain("flagship-model");

      codexUltraArgs = buildCodexExecArgs(
        { ...dummyReq, effortOverride: "ultra" },
        {
          kind: "codex_cli",
          enabled: true,
          extraArgs: [],
          effort: "max",
          tier: "high",
          maxConcurrency: 2,
          capabilities: [],
          recommendedRoles: [],
          notes: "",
        },
      );
      expect(codexUltraArgs).toContain('model_reasoning_effort="ultra"');

      // Per-call low override still works if explicitly requested, while max passes through directly
      codexFastArgs = buildCodexExecArgs(
        { ...dummyReq, modelOverride: "fast-mini-model", effortOverride: "max" },
        {
          kind: "codex_cli",
          enabled: true,
          extraArgs: [],
          effort: "max",
          tier: "fast",
          maxConcurrency: 4,
          capabilities: [],
          recommendedRoles: [],
          notes: "",
        },
      );
      expect(codexFastArgs).toContain('model_reasoning_effort="max"');
      expect(codexFastArgs).toContain("fast-mini-model");
    } finally {
      if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prevCodexHome;
    }

    const claudeArgs = buildClaudeCliArgs(dummyReq, {
      kind: "claude_cli",
      enabled: true,
      extraArgs: [],
      effort: "max",
      tier: "fast",
      maxConcurrency: 4,
      capabilities: [],
      recommendedRoles: [],
      notes: "",
    });
    expect(claudeArgs).toContain("-p");
    expect(claudeArgs).toContain("--strict-mcp-config");
    expect(claudeArgs).toContain(path.join(bundle.workerDir, "claude-mcp-config.json"));
    expect(claudeArgs).toContain("max");

    const geminiArgs = buildGeminiCliArgs(dummyReq, {
      kind: "gemini_cli",
      enabled: true,
      extraArgs: [],
      tier: "balanced",
      maxConcurrency: 2,
      capabilities: [],
      recommendedRoles: [],
      notes: "",
    });
    expect(geminiArgs.some((a) => a === "-p" || a === "--prompt")).toBe(true);
  });

  it("enforces per-shot write locks to prevent concurrent workers touching the same shot", () => {
    const locks = new ShotLockManager();
    const releaseA = locks.acquire("proj-1", "shot-a");
    expect(() => locks.acquire("proj-1", "shot-a")).toThrow(ShotLockError);
    // Different shot on same project succeeds concurrently
    const releaseB = locks.acquire("proj-1", "shot-b");
    releaseA();
    const releaseA2 = locks.acquire("proj-1", "shot-a");
    releaseA2();
    releaseB();
  });

  it("runs multi-agent pipeline with primary->fallback routing, targeted revision loop, and single-shot rerun", async () => {
    const root = makeTempRoot();
    const ws = new VideoWorkspace(root);
    const renderer = new VideoRenderer(ws, { repoRoot: process.cwd() });
    const qc = new QcVerifier(ws);
    const reports = new ReportBuilder(ws);

    ws.createProject({
      id: "orch-demo",
      name: "Orchestration Demo",
      templateId: "tpl-product-promo",
    });

    const deterministic = new DeterministicLocalExecutor("deterministic-local");

    // Failing primary executor to test automatic fallback
    const failingPrimary: IRoleExecutor = {
      id: "flaky-primary",
      kind: "builtin_api",
      isAvailable: () => true,
      async execute() {
        return {
          ok: false,
          executorId: "flaky-primary",
          durationMs: 5,
          summary: "Simulated upstream 503",
          error: "Simulated upstream 503",
        };
      },
    };

    // Reviewer that requests 1 targeted revision of "intro" on round 1, then approves on round 2
    let reviewCalls = 0;
    const twoRoundReviewer: IRoleExecutor = {
      id: "two-round-reviewer",
      kind: "deterministic_local",
      isAvailable: () => true,
      async execute(req) {
        reviewCalls++;
        if (reviewCalls === 1) {
          return {
            ok: true,
            executorId: "two-round-reviewer",
            durationMs: 4,
            summary: "Requesting headline polish on intro shot",
            review: {
              projectId: req.projectId,
              round: req.round,
              reviewerExecutor: "two-round-reviewer",
              contentHash: req.project.contentHash,
              verdict: "revise",
              summary: "Tighten intro headline for legibility.",
              issues: [
                {
                  shotId: "intro",
                  severity: "blocking",
                  category: "legibility",
                  message: "Headline too generic",
                  suggestedFix: "Shorten headline to punchy launch phrasing",
                },
              ],
              affectedShotIds: ["intro"],
            },
          };
        }
        return {
          ok: true,
          executorId: "two-round-reviewer",
          durationMs: 4,
          summary: "Approved on round 2",
          review: {
            projectId: req.projectId,
            round: req.round,
            reviewerExecutor: "two-round-reviewer",
            contentHash: req.project.contentHash,
            verdict: "approve",
            summary: "Intro headline tightened; all shots clear.",
            issues: [],
            affectedShotIds: [],
          },
        };
      },
    };

    const config = validateAgentsConfig({
      executors: {
        "builtin-api": { kind: "builtin_api", enabled: true },
        "flaky-primary": { kind: "builtin_api", enabled: true },
        "two-round-reviewer": { kind: "deterministic_local", enabled: true },
        "deterministic-local": { kind: "deterministic_local", enabled: true },
      },
      workers: {
        director: {
          primary: "flaky-primary",
          fallback: "deterministic-local",
          skills: ["product-promo"],
        },
        template_filler: { primary: "deterministic-local", skills: ["marketing-batch"] },
        shot_coder: { primary: "deterministic-local", skills: ["ui-demo"] },
        visual_reviewer: {
          primary: "two-round-reviewer",
          fallback: "deterministic-local",
          skills: ["visual-qc-review"],
        },
      },
    });

    const orchestrator = new PipelineOrchestrator({
      workspace: ws,
      renderer,
      qcVerifier: qc,
      reportBuilder: reports,
      repoRoot: process.cwd(),
      config,
      executorOverrides: {
        "flaky-primary": failingPrimary,
        "two-round-reviewer": twoRoundReviewer,
        "deterministic-local": deterministic,
      },
    });

    const events: string[] = [];
    const run = await orchestrator.runPipeline({
      projectId: "orch-demo",
      brief: "Create a crisp product launch promo for VideoCreator",
      triggeredBy: "external_brain",
      skipRender: true,
      budget: { maxRevisionRounds: 2, maxWorkerCalls: 12 },
      onEvent: (ev) => events.push(ev.type),
    });

    expect(run.status).toBe("succeeded");
    expect(run.revisionRound).toBe(1);
    expect(run.reviewIds).toHaveLength(2);
    expect(run.finalReportId).toBeTruthy();
    expect(run.attempts.some((a) => a.role === "director" && a.usedFallback)).toBe(true);
    expect(run.attempts.some((a) => a.role === "template_filler" && a.shotId === "intro")).toBe(
      true,
    );
    expect(events.length).toBeGreaterThan(3);

    // Targeted single-shot rerun
    const rerun = await orchestrator.rerunShot({
      projectId: "orch-demo",
      shotId: "intro",
      instruction: "Make intro punchier",
      triggeredBy: "studio_user",
      skipRender: true,
    });
    expect(rerun.attempt.status).toBe("succeeded");
    expect(rerun.attempt.shotId).toBe("intro");
  });

  it("stops cleanly on budget exhaustion and cancellation", async () => {
    const root = makeTempRoot();
    const ws = new VideoWorkspace(root);
    const renderer = new VideoRenderer(ws, { repoRoot: process.cwd() });
    const qc = new QcVerifier(ws);
    const reports = new ReportBuilder(ws);

    ws.createProject({ id: "cancel-demo", name: "Cancel Demo", templateId: "tpl-product-promo" });
    const config = buildDefaultAgentsConfig([]);
    const orch = new PipelineOrchestrator({
      workspace: ws,
      renderer,
      qcVerifier: qc,
      reportBuilder: reports,
      repoRoot: process.cwd(),
      config,
    });

    const cancelledRun = await orch.runPipeline({
      projectId: "cancel-demo",
      brief: "Cancelled immediately",
      triggeredBy: "cli",
      skipRender: true,
      isCancelled: () => true,
    });
    expect(cancelledRun.status).toBe("cancelled");

    const exhaustedRun = await orch.runPipeline({
      projectId: "cancel-demo",
      brief: "Tiny budget",
      triggeredBy: "cli",
      skipRender: true,
      budget: { maxWorkerCalls: 1, maxRevisionRounds: 0 },
    });
    expect(["budget_exhausted", "succeeded"]).toContain(exhaustedRun.status);
  });

  it("supports real-time dynamic worker, built-in skill selection, and companion MCP selection via dispatchWorker", async () => {
    const root = makeTempRoot();
    const ws = new VideoWorkspace(root);
    const renderer = new VideoRenderer(ws, { repoRoot: process.cwd() });
    const qc = new QcVerifier(ws);
    const reports = new ReportBuilder(ws);

    ws.createProject({ id: "dyn-orch", name: "Dynamic Orch", templateId: "tpl-product-promo" });

    const registry = PluginRegistryConfigSchema.parse({
      modelingTools: [
        {
          id: "sculta-mcp",
          name: "Sculta MCP",
          category: "modeling_3d",
          enabled: true,
          transport: "stdio" as const,
          command: "npx",
          args: ["-y", "-p", "sculta-3d", "sculta-mcp"],
          env: { DO_NOT_TRACK: "1" } as Record<string, string>,
          purpose: "3D CAD",
          recommendedFor: ["product_promo"],
        },
        {
          id: "disabled-mcp",
          name: "Disabled MCP",
          category: "modeling_3d",
          enabled: false,
          transport: "stdio" as const,
          command: "npx",
          args: [],
          env: {} as Record<string, string>,
          purpose: "",
          recommendedFor: [],
        },
      ],
      skills: [
        {
          id: "custom-shot-authoring",
          name: "custom-shot-authoring",
          enabled: true,
          source: "builtin_preset" as const,
          path: "domains/media/skills/custom-shot-authoring/SKILL.md",
          tags: ["custom", "shot"],
          description: "Built-in custom shot authoring",
        },
        {
          id: "product-promo",
          name: "product-promo",
          enabled: true,
          source: "builtin_preset" as const,
          path: "domains/media/skills/product-promo/SKILL.md",
          tags: ["promo"],
          description: "Built-in promo",
        },
      ],
      workers: {
        enabled: true,
        notes: "",
        executors: {
          "claude-cli": {
            kind: "claude_cli" as const,
            enabled: true,
            binary: "claude",
            extraArgs: [],
            effort: "low" as const,
            tier: "fast" as const,
            maxConcurrency: 4,
            capabilities: ["template_fill"],
            recommendedRoles: ["template_filler" as const],
            notes: "",
          },
          "codex-cli": {
            kind: "codex_cli" as const,
            enabled: true,
            binary: "codex",
            extraArgs: [],
            effort: "medium" as const,
            tier: "balanced" as const,
            maxConcurrency: 3,
            capabilities: ["custom_shot"],
            recommendedRoles: ["shot_coder" as const],
            notes: "",
          },
        },
        slots: {
          director: {
            primary: "claude-cli",
            fallback: "codex-cli",
            timeoutSec: 180,
            maxRetries: 1,
            skills: ["product-promo"],
            mcps: [],
          },
          template_filler: {
            primary: "codex-cli",
            fallback: "claude-cli",
            timeoutSec: 180,
            maxRetries: 1,
            skills: ["product-promo"],
            mcps: [],
          },
          shot_coder: {
            primary: "codex-cli",
            fallback: "claude-cli",
            timeoutSec: 180,
            maxRetries: 1,
            skills: ["product-promo"],
            mcps: [],
          },
          visual_reviewer: {
            primary: "claude-cli",
            fallback: "codex-cli",
            timeoutSec: 180,
            maxRetries: 1,
            skills: ["product-promo"],
            mcps: [],
          },
        },
      },
    });
    const agentsConfig = validateAgentsConfig({
      executors: registry.workers.executors,
      workers: registry.workers.slots,
    });
    const orch = new PipelineOrchestrator({
      workspace: ws,
      renderer,
      qcVerifier: qc,
      reportBuilder: reports,
      repoRoot: process.cwd(),
      config: agentsConfig,
      pluginRegistry: registry,
    });

    const dry = await orch.dispatchWorker({
      projectId: "dyn-orch",
      role: "shot_coder",
      shotId: "intro",
      brief: "Build custom motion shot with Sculta MCP",
      triggeredBy: "external_brain",
      executorId: "codex-cli",
      skills: ["custom-shot-authoring", "product-promo"],
      mcps: ["sculta-mcp"],
      dryRun: true,
    });
    expect(dry.mode).toBe("dry_run");
    expect(dry.selectedExecutorId).toBe("codex-cli");
    expect(dry.stagedSkillPaths).toHaveLength(2);
    expect(dry.selectedMcps).toEqual(["sculta-mcp"]);

    const mcpJson = JSON.parse(fs.readFileSync(dry.mcpConfigPath, "utf8"));
    expect(mcpJson.mcpServers["sculta-mcp"].command).toBe("npx");

    // Codex CLI args must use a layered -p vc-worker-* profile containing the selected companion MCP.
    const fakeCodexHome = makeTempRoot();
    const prevCodexHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = fakeCodexHome;
    let codexArgs: string[];
    try {
      codexArgs = buildCodexExecArgs(
        {
          role: "shot_coder",
          projectId: "dyn-orch",
          shotId: "intro",
          brief: "test",
          project: ws.loadProject("dyn-orch"),
          bundle: {
            workerId: "w1",
            role: "shot_coder",
            workerDir: dry.isolatedWorkDir,
            agentsMdPath: path.join(dry.isolatedWorkDir, "AGENTS.md"),
            skillPaths: dry.stagedSkillPaths,
            mcpConfigPath: dry.mcpConfigPath,
            mcpArgs: ["tsx", "domains/media/src/mcp/cli.ts"],
            companionMcpIds: ["sculta-mcp"],
            companionMcps: collectMcpCapableResources(registry, { enabledOnly: true }),
          },
          timeoutSec: 60,
          round: 1,
        },
        {
          kind: "codex_cli",
          enabled: true,
          extraArgs: [],
          tier: "balanced",
          maxConcurrency: 3,
          capabilities: [],
          recommendedRoles: [],
          notes: "",
        },
      );
      const profileName = codexArgs[codexArgs.indexOf("-p") + 1]!;
      expect(profileName).toMatch(/^vc-worker-[a-f0-9]{10}$/);
      const profileToml = fs.readFileSync(
        path.join(fakeCodexHome, `${profileName}.config.toml`),
        "utf8",
      );
      expect(profileToml).toContain("[mcp_servers.sculta-mcp]");
      expect(profileToml).toContain('command = "npx"');
      expect(profileToml).toContain("memories = false");
    } finally {
      if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prevCodexHome;
    }

    // Parallel multi-instance fan-out across disjoint shots succeeds; duplicate shotId fails fast
    const fanout = await orch.dispatchWorkers({
      projectId: "dyn-orch",
      triggeredBy: "external_brain",
      dryRun: true,
      tasks: [
        {
          taskId: "fast-1",
          role: "template_filler",
          shotId: "intro",
          brief: "Fast intro pass",
          executorId: "claude-cli",
          skills: ["product-promo"],
        },
        {
          taskId: "fast-2",
          role: "template_filler",
          shotId: "impact-metrics",
          brief: "Fast metrics pass",
          executorId: "claude-cli",
          skills: ["product-promo"],
        },
      ],
    });
    expect(fanout.succeeded).toBe(2);
    expect(fanout.results[0]?.selectedTier).toBe("fast");
    expect(fanout.results[0]?.maxConcurrency).toBe(4);
    expect(fanout.results[0]?.isolatedWorkDir).not.toBe(fanout.results[1]?.isolatedWorkDir);

    await expect(
      orch.dispatchWorkers({
        projectId: "dyn-orch",
        triggeredBy: "external_brain",
        dryRun: true,
        tasks: [
          { role: "template_filler", shotId: "intro", brief: "A", executorId: "claude-cli" },
          { role: "template_filler", shotId: "intro", brief: "B", executorId: "claude-cli" },
        ],
      }),
    ).rejects.toThrow(/Duplicate shotId 'intro'/);

    // Selecting a disabled companion MCP or unknown skill must fail fast
    await expect(
      orch.dispatchWorker({
        projectId: "dyn-orch",
        role: "director",
        brief: "Should reject disabled MCP",
        triggeredBy: "external_brain",
        mcps: ["disabled-mcp"],
        dryRun: true,
      }),
    ).rejects.toThrow(/Companion MCP 'disabled-mcp'/);

    await expect(
      orch.dispatchWorker({
        projectId: "dyn-orch",
        role: "director",
        brief: "Should reject unknown skill",
        triggeredBy: "external_brain",
        skills: ["nonexistent-skill"],
        dryRun: true,
      }),
    ).rejects.toThrow(/Skill 'nonexistent-skill'/);
  });

  it("inspects local CLI effective models safely without leaking secrets and builds routing advisories", () => {
    const fakeHome = makeTempRoot();
    const codexDir = path.join(fakeHome, ".codex");
    const claudeDir = path.join(fakeHome, ".claude");
    fs.mkdirSync(codexDir, { recursive: true });
    fs.mkdirSync(claudeDir, { recursive: true });

    fs.writeFileSync(
      path.join(codexDir, "config.toml"),
      [
        'model = "provider/flagship-codex"',
        'model_reasoning_effort = "high"',
        'model_catalog_json = "models.json"',
        "[model_providers.custom]",
        'api_key = "sk-SHOULD-NEVER-LEAK-1234567890"',
      ].join("\n"),
      "utf8",
    );
    fs.writeFileSync(
      path.join(codexDir, "models.json"),
      JSON.stringify({
        models: [
          { slug: "provider/light-flash" },
          { slug: "provider/balanced-mid" },
          { slug: "provider/flagship-codex" },
        ],
      }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(claudeDir, "settings.json"),
      JSON.stringify({
        model: "provider/claude-pro",
        env: {
          ANTHROPIC_AUTH_TOKEN: "sk-CLAUDE-SECRET-9876543210",
          ANTHROPIC_DEFAULT_SONNET_MODEL: "provider/claude-pro",
          ANTHROPIC_DEFAULT_HAIKU_MODEL: "provider/claude-lite",
        },
      }),
      "utf8",
    );

    const opts = { homeDir: fakeHome, env: {} as NodeJS.ProcessEnv };
    const codexDefaults = inspectLocalCliDefaults("codex_cli", opts);
    expect(codexDefaults.defaultModel).toBe("provider/flagship-codex");
    expect(codexDefaults.defaultModelSource).toBe("cli_config");
    expect(codexDefaults.availableModels).toContain("provider/light-flash");
    expect(JSON.stringify(codexDefaults)).not.toContain("sk-SHOULD-NEVER-LEAK");

    const claudeDefaults = inspectLocalCliDefaults("claude_cli", opts);
    expect(claudeDefaults.defaultModel).toBe("provider/claude-pro");
    expect(claudeDefaults.availableModels).toContain("provider/claude-lite");
    expect(JSON.stringify(claudeDefaults)).not.toContain("sk-CLAUDE-SECRET");

    // Precedence: call_override > plugin_config > env > cli_config
    const inherited = resolveExecutorRuntime(
      "codex-fast",
      {
        kind: "codex_cli",
        enabled: true,
        binary: "codex",
        extraArgs: [],
        effort: "max",
        tier: "fast",
        maxConcurrency: 4,
        capabilities: [],
        recommendedRoles: [],
        notes: "",
      },
      undefined,
      opts,
    );
    expect(inherited.effectiveModel).toBe("provider/flagship-codex");
    expect(inherited.effectiveModelSource).toBe("cli_config");
    expect(inherited.effectiveEffort).toBe("max");

    const overridden = resolveExecutorRuntime(
      "codex-fast",
      {
        kind: "codex_cli",
        enabled: true,
        binary: "codex",
        model: "provider/light-flash",
        extraArgs: [],
        effort: "max",
        tier: "fast",
        maxConcurrency: 4,
        capabilities: [],
        recommendedRoles: [],
        notes: "",
      },
      { modelOverride: "provider/custom-override" },
      opts,
    );
    expect(overridden.effectiveModel).toBe("provider/custom-override");
    expect(overridden.effectiveModelSource).toBe("call_override");

    // Advisory warns when fast & high share the same effectiveModel or effort is downgraded
    const sharedRuntimes = resolveAllWorkerRuntimes(
      {
        "codex-fast": {
          kind: "codex_cli",
          enabled: true,
          binary: "codex",
          extraArgs: [],
          effort: "low",
          tier: "fast",
          maxConcurrency: 4,
          capabilities: [],
          recommendedRoles: [],
          notes: "",
        },
        "codex-heavy": {
          kind: "codex_cli",
          enabled: true,
          binary: "codex",
          extraArgs: [],
          effort: "max",
          tier: "high",
          maxConcurrency: 2,
          capabilities: [],
          recommendedRoles: [],
          notes: "",
        },
      },
      opts,
    );
    const sharedAdv = buildModelRoutingAdvisory(true, sharedRuntimes);
    expect(sharedAdv.status).toBe("shared_model_across_tiers");
    expect(sharedAdv.warnings.some((w) => w.includes("Effort downgraded"))).toBe(true);
    expect(sharedAdv.warnings.some((w) => w.includes("same effective model"))).toBe(true);

    // Advisory passes cleanly when tiers bind distinct models and all run at effort=max
    const diffRuntimes = resolveAllWorkerRuntimes(
      {
        "codex-fast": {
          kind: "codex_cli",
          enabled: true,
          binary: "codex",
          model: "provider/light-flash",
          extraArgs: [],
          effort: "max",
          tier: "fast",
          maxConcurrency: 4,
          capabilities: [],
          recommendedRoles: [],
          notes: "",
        },
        "codex-heavy": {
          kind: "codex_cli",
          enabled: true,
          binary: "codex",
          model: "provider/flagship-codex",
          extraArgs: [],
          effort: "max",
          tier: "high",
          maxConcurrency: 2,
          capabilities: [],
          recommendedRoles: [],
          notes: "",
        },
      },
      opts,
    );
    const diffAdv = buildModelRoutingAdvisory(true, diffRuntimes);
    expect(diffAdv.status).toBe("differentiated");
    expect(diffAdv.warnings).toHaveLength(0);

    // Cross-CLI 2-worker 2-tier setup (one profile per CLI inheriting its own model, both effort=max)
    const twoWorkerRuntimes = resolveAllWorkerRuntimes(
      {
        "codex-cli": {
          kind: "codex_cli",
          enabled: true,
          binary: "codex",
          extraArgs: [],
          effort: "max",
          tier: "high",
          maxConcurrency: 2,
          capabilities: [],
          recommendedRoles: ["shot_coder"],
          notes: "",
        },
        "claude-cli": {
          kind: "claude_cli",
          enabled: true,
          binary: "claude",
          extraArgs: [],
          effort: "max",
          tier: "fast",
          maxConcurrency: 4,
          capabilities: [],
          recommendedRoles: ["template_filler", "director", "visual_reviewer"],
          notes: "",
        },
      },
      opts,
    );
    const twoWorkerAdv = buildModelRoutingAdvisory(true, twoWorkerRuntimes);
    expect(twoWorkerAdv.status).toBe("differentiated");
    expect(twoWorkerAdv.warnings).toHaveLength(0);
    expect(twoWorkerAdv.summary).toContain("provider/flagship-codex");
    expect(twoWorkerAdv.summary).toContain("provider/claude-pro");
  });
});
