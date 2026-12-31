import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import "../../domains/modeling/src/roleProfiles.js";
import { dispatchBlenderSceneWorker } from "../../domains/modeling/src/blenderWorker.js";
import { dispatchHtmlShowcaseWorkerBatch } from "../../domains/modeling/src/htmlShowcaseWorker.js";
import {
  createModelingHandlers,
  MODELING_TOOL_HELP,
} from "../../domains/modeling/src/mcp/server.js";
import { buildHtmlShowcase } from "../../domains/modeling/src/shared/htmlShowcase.js";
import { MODELING_IDEATION_RULES } from "../../domains/modeling/src/shared/modelingAdvisories.js";
import {
  initModelingProject,
  MODELING_ROLE_PROVENANCE_REL,
  recordModelingRoleProvenance,
  submitModelingReview,
} from "../../domains/modeling/src/shared/modelingService.js";
import {
  buildModelingReport,
  showModelingReport,
} from "../../domains/modeling/src/shared/report.js";
import { ExecutorDefinitionSchema } from "../../platform/contracts/executorRuntime.js";
import {
  ModelingPromptSpecSchema,
  RegistryExecutorDefinitionSchema,
} from "../../platform/contracts/index.js";
import { PlatformStore } from "../../platform/core/store.js";
import { agyCliExecutorPlugin } from "../../platform/executors/builtin/agyCli.js";
import { claudeCliExecutorPlugin } from "../../platform/executors/builtin/claudeCli.js";
import { codexCliExecutorPlugin } from "../../platform/executors/builtin/codexCli.js";
import {
  buildAgyIsolationSettings,
  buildCodexProfileExecArgs,
} from "../../platform/executors/isolation.js";
import { type RoleExecutorPlugin, RoleExecutorRegistry } from "../../platform/executors/plugin.js";
import {
  resolveEffectiveIdleTimeoutSec,
  runRoleExecutor,
} from "../../platform/executors/runner.js";
import { ResourceClaimManager } from "../../platform/orchestration/resourceClaims.js";
import {
  defaultBrainGatePort,
  defaultWorkerPoolRolePort,
  dispatchPlatformDirector,
  dispatchPlatformVisualReview,
} from "../../platform/roles/index.js";
import { startRoleHeartbeat } from "../../platform/roles/shared/roleProgress.js";
import {
  loadPlatformExpertSlotConfig,
  loadPlatformRoleSlotConfig,
} from "../../platform/roles/shared/slotConfig.js";

const REPO_ROOT = path.resolve(fileURLToPath(new URL("../../", import.meta.url)));
const tmpDirs: string[] = [];

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function makeTinyPng(targetPath: string): string {
  const bytes = Buffer.from(
    "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da6360000000020001e221bc330000000049454e44ae426082",
    "hex",
  );
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.writeFileSync(targetPath, bytes);
  return targetPath;
}

function makeValidGlb(targetPath: string): string {
  const pos = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const norm = new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]);
  const uv = new Float32Array([0, 0, 1, 0, 0, 1]);
  const binRaw = Buffer.concat([
    Buffer.from(pos.buffer),
    Buffer.from(norm.buffer),
    Buffer.from(uv.buffer),
  ]);
  const binPad = (4 - (binRaw.length % 4)) % 4;
  const binChunk = Buffer.concat([binRaw, Buffer.alloc(binPad)]);
  const doc = {
    asset: { version: "2.0" },
    buffers: [{ byteLength: binChunk.length }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: pos.byteLength },
      { buffer: 0, byteOffset: pos.byteLength, byteLength: norm.byteLength },
      { buffer: 0, byteOffset: pos.byteLength + norm.byteLength, byteLength: uv.byteLength },
    ],
    accessors: [
      {
        bufferView: 0,
        componentType: 5126,
        count: 3,
        type: "VEC3",
        min: [0, 0, 0],
        max: [1, 1, 0],
      },
      { bufferView: 1, componentType: 5126, count: 3, type: "VEC3" },
      { bufferView: 2, componentType: 5126, count: 3, type: "VEC2" },
    ],
    meshes: [
      { name: "TriMesh", primitives: [{ attributes: { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2 } }] },
    ],
    nodes: [{ mesh: 0 }],
    scenes: [{ nodes: [0] }],
    scene: 0,
  };
  const jsonRaw = Buffer.from(JSON.stringify(doc), "utf8");
  const jsonPad = (4 - (jsonRaw.length % 4)) % 4;
  const jsonChunk = Buffer.concat([jsonRaw, Buffer.alloc(jsonPad, 0x20)]);
  const header = Buffer.alloc(12);
  header.writeUInt32LE(0x46546c67, 0);
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(12 + 8 + jsonChunk.length + 8 + binChunk.length, 8);
  const jsonHdr = Buffer.alloc(8);
  jsonHdr.writeUInt32LE(jsonChunk.length, 0);
  jsonHdr.writeUInt32LE(0x4e4f534a, 4);
  const binHdr = Buffer.alloc(8);
  binHdr.writeUInt32LE(binChunk.length, 0);
  binHdr.writeUInt32LE(0x004e4942, 4);
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.writeFileSync(targetPath, Buffer.concat([header, jsonHdr, jsonChunk, binHdr, binChunk]));
  return targetPath;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe("P0: Executor isolation, adaptive idle timeout, stream logs, and role-only concurrency", () => {
  it("uses --effort for codex-cli and appends non-duplication image note when -i attachments exist", async () => {
    const tmp = makeTmpDir("af-p0-codex-");
    const img = makeTinyPng(path.join(tmp, "ref.png"));
    const args = buildCodexProfileExecArgs({
      workDir: tmp,
      profileName: "agentforge-worker",
      effort: "high",
      attachments: [img],
    });
    expect(args).toContain("--effort");
    expect(args[args.indexOf("--effort") + 1]).toBe("high");
    expect(args.join(" ")).not.toContain("model_reasoning_effort=");

    const prevCodexHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = path.join(tmp, ".codex");
    try {
      const launch = await codexCliExecutorPlugin.prepareCliLaunch!({
        executorId: "codex-cli",
        def: { id: "codex-cli", kind: "codex_cli", binary: process.execPath },
        workDir: tmp,
        prompt: "Plan proposals",
        sandbox: "workspace-write",
        attachments: [img],
      });
      expect(launch.stdin).toContain("do NOT re-open them via view_image");
      launch.cleanup?.();
    } finally {
      if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prevCodexHome;
    }
  });

  it("enables workspace-write for agy-cli via --mode accept-edits while preserving read-only denial", async () => {
    const ro = buildAgyIsolationSettings({ model: "gemini-4-neon-xhigh", sandbox: "read-only" });
    expect(ro.args).not.toContain("accept-edits");
    expect((ro.settings.permissions as { deny: string[] }).deny).toContain("write_file(*)");

    const rw = buildAgyIsolationSettings({
      model: "gemini-4-neon-xhigh",
      sandbox: "workspace-write",
    });
    expect(rw.args).toContain("--mode");
    expect(rw.args[rw.args.indexOf("--mode") + 1]).toBe("accept-edits");
    const rwDeny = (rw.settings.permissions as { deny: string[] }).deny;
    expect(rwDeny).not.toContain("write_file(*)");
    expect(rwDeny).toEqual(expect.arrayContaining(["command(*)", "mcp(*)"]));

    const tmp = makeTmpDir("af-p0-agy-");
    const launch = await agyCliExecutorPlugin.prepareCliLaunch!({
      executorId: "agy-cli",
      def: { id: "agy-cli", kind: "agy_cli", binary: process.execPath },
      workDir: tmp,
      prompt: "Write output/scene.py",
      sandbox: "workspace-write",
      model: "gemini-4-neon-xhigh",
    });
    expect(launch.args).toContain("accept-edits");
    expect(launch.stdin).toContain("Workspace file writes are enabled");
  });

  it("preserves Write/Edit tools for claude-cli multimodal workspace-write without explicit allowedTools", async () => {
    const tmp = makeTmpDir("af-p0-claude-");
    const img = makeTinyPng(path.join(tmp, "cand.png"));
    const launch = await claudeCliExecutorPlugin.prepareCliLaunch!({
      executorId: "claude-cli",
      def: { id: "claude-cli", kind: "claude_cli", binary: process.execPath },
      workDir: tmp,
      prompt: "Write output/review.json",
      sandbox: "workspace-write",
      attachments: [img],
    });
    const allowIdx = launch.args.indexOf("--allowedTools");
    const disallowIdx = launch.args.indexOf("--disallowedTools");
    const allowedList = (launch.args[allowIdx + 1] ?? "").split(",");
    const disallowedList = (launch.args[disallowIdx + 1] ?? "").split(",");
    expect(allowedList).toEqual(expect.arrayContaining(["Read", "Write", "Edit"]));
    expect(disallowedList).not.toContain("Write");
    expect(disallowedList).not.toContain("Edit");
  });

  it("scales adaptive idleTimeoutSec for non-streaming heavy reasoning CLIs and writes streamLogPath", async () => {
    expect(
      resolveEffectiveIdleTimeoutSec({ kind: "codex_cli", effort: "max", timeoutSec: 600 }),
    ).toBe(450);
    expect(
      resolveEffectiveIdleTimeoutSec({ kind: "agy_cli", effort: "xhigh", timeoutSec: 600 }),
    ).toBe(450);
    expect(
      resolveEffectiveIdleTimeoutSec({ kind: "claude_cli", effort: "max", timeoutSec: 600 }),
    ).toBe(240);
    expect(
      resolveEffectiveIdleTimeoutSec({
        kind: "codex_cli",
        effort: "max",
        timeoutSec: 600,
        idleTimeoutSec: 90,
      }),
    ).toBe(90);

    const tmp = makeTmpDir("af-p0-streamlog-");
    const logPath = path.join(tmp, "logs", "attempt-1-mock.jsonl");
    const reg = new RoleExecutorRegistry();
    reg.register({
      kind: "mock_cli",
      supportsMultimodal: false,
      supportsZeroMcp: true,
      supportsStructuredJson: true,
      prepareCliLaunch() {
        return {
          binary: process.execPath,
          args: ["-e", "console.log(JSON.stringify({ ok: true }));"],
        };
      },
      parseOutput: ({ stdout }) => ({ rawStdout: stdout, text: stdout }),
      classifyError: () => null,
    });
    const run = await runRoleExecutor({
      registry: reg,
      request: {
        executorId: "mock-cli",
        def: { id: "mock-cli", kind: "mock_cli" },
        workDir: tmp,
        prompt: "hi",
        sandbox: "workspace-write",
      },
      streamLogPath: logPath,
      allowedWritePrefixes: ["output"],
    });
    expect(run.ok).toBe(true);
    expect(run.streamLogPath).toBe(logPath);
    expect(fs.existsSync(logPath)).toBe(true);
    const logText = fs.readFileSync(logPath, "utf8");
    expect(logText).toContain("agentforge.runner.start");
    expect(logText).toContain('"ok":true');
    // Stream log file must not trigger unauthorized write-scope findings.
    expect(run.audit.changedFiles).not.toContain("logs/attempt-1-mock.jsonl");
  });

  it("caps failover hops and records attemptTrace + streamLogPaths in Director and Visual Reviewer", async () => {
    const tmp = makeTmpDir("af-p0-hops-");
    const cfgPath = path.join(tmp, "plugins.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        schemaVersion: 3,
        mode: "headless_pluggable",
        executors: {
          "exec-a": { kind: "mock_a", enabled: true, tier: "high", extraArgs: [] },
          "exec-b": { kind: "mock_b", enabled: true, tier: "high", extraArgs: [] },
          "exec-c": { kind: "mock_c", enabled: true, tier: "high", extraArgs: [] },
        },
        roles: {
          director: {
            enabled: true,
            primary: "exec-a",
            fallback: "exec-b",
            adapters: [
              { candidateId: "exec-a", executorId: "exec-a", enabled: true },
              { candidateId: "exec-b", executorId: "exec-b", enabled: true },
              { candidateId: "exec-c", executorId: "exec-c", enabled: true },
            ],
            candidates: [
              { candidateId: "exec-a", executorId: "exec-a", enabled: true },
              { candidateId: "exec-b", executorId: "exec-b", enabled: true },
              { candidateId: "exec-c", executorId: "exec-c", enabled: true },
            ],
            timeoutSec: 30,
          },
          visualReviewer: {
            enabled: true,
            primary: "exec-a",
            fallback: "exec-b",
            adapters: [
              { candidateId: "exec-a", executorId: "exec-a", enabled: true },
              { candidateId: "exec-b", executorId: "exec-b", enabled: true },
              { candidateId: "exec-c", executorId: "exec-c", enabled: true },
            ],
            candidates: [
              { candidateId: "exec-a", executorId: "exec-a", enabled: true },
              { candidateId: "exec-b", executorId: "exec-b", enabled: true },
              { candidateId: "exec-c", executorId: "exec-c", enabled: true },
            ],
            timeoutSec: 30,
          },
        },
      }),
    );

    const called: string[] = [];
    const reg = new RoleExecutorRegistry();
    for (const kind of ["mock_a", "mock_b", "mock_c"]) {
      reg.register({
        kind,
        supportsMultimodal: true,
        supportsZeroMcp: true,
        supportsStructuredJson: true,
        async executeDirect(req) {
          called.push(req.executorId);
          return { ok: false, stdout: "", exitCode: 1, error: `${req.executorId} boom` };
        },
        parseOutput: ({ stdout }) => ({ rawStdout: stdout, text: stdout }),
        classifyError: () => null,
      });
    }

    await expect(
      dispatchPlatformDirector({
        repoRoot: REPO_ROOT,
        dataRoot: tmp,
        projectId: "proj-hop-cap",
        domain: "modeling",
        mode: "ideation",
        brief: "Test bounded hops",
        configPath: cfgPath,
        executorRegistry: reg,
        maxFallbackHops: 1,
        maxRepairAttempts: 0,
      }),
    ).rejects.toThrow(/exec-a:.*exec-b:/);
    // exec-c must NOT be chained when maxFallbackHops=1
    expect(called).toEqual(["exec-a", "exec-b"]);

    const cand = makeTinyPng(path.join(tmp, "cand.png"));
    called.length = 0;
    await expect(
      dispatchPlatformVisualReview({
        repoRoot: REPO_ROOT,
        dataRoot: tmp,
        evidence: {
          domain: "modeling",
          projectId: "proj-hop-rev",
          evidenceImages: [{ path: cand, kind: "still" }],
          qcPassed: true,
          styleFidelityChecks: [],
          previousIssues: [],
          round: 1,
        },
        configPath: cfgPath,
        executorRegistry: reg,
        maxFallbackHops: 1,
        maxRepairAttempts: 0,
      }),
    ).rejects.toThrow(/exec-a:.*exec-b:/);
    expect(called).toEqual(["exec-a", "exec-b"]);
  });

  it("treats underlying executors as uncapped resources while keeping role/explicit quotas functional", () => {
    const execDef = ExecutorDefinitionSchema.parse({ kind: "agy_cli", enabled: true });
    expect(execDef.maxConcurrency).toBeUndefined();
    const regDef = RegistryExecutorDefinitionSchema.parse({ kind: "codex_cli", enabled: true });
    expect(regDef.maxConcurrency).toBeUndefined();

    const dataRoot = makeTmpDir("af-p0-unbounded-");
    const store = new PlatformStore(dataRoot);
    try {
      const claims = new ResourceClaimManager(store);
      expect(claims.getExecutorLimit("agy-cli")).toBeUndefined();
      // Acquire 10 simultaneous leases on the same executor resource without hitting executor_saturated.
      for (let i = 0; i < 10; i++) {
        const res = claims.tryAcquireForAttempt({
          projectId: "proj-unbounded",
          taskId: `task-${i}`,
          attemptId: `att-${i}`,
          ownerId: "owner-1",
          claimKeys: [`slot:${i}`],
          executorId: "agy-cli",
        });
        expect(res.acquired).toBe(true);
      }
      // Explicit finite quota is still enforced when supplied.
      claims.setExecutorLimit("capped-slot", 1);
      expect(
        claims.tryAcquireForAttempt({
          projectId: "proj-unbounded",
          taskId: "cap-1",
          attemptId: "cap-att-1",
          ownerId: "owner-1",
          claimKeys: ["cap:1"],
          executorId: "capped-slot",
        }).acquired,
      ).toBe(true);
      expect(
        claims.tryAcquireForAttempt({
          projectId: "proj-unbounded",
          taskId: "cap-2",
          attemptId: "cap-att-2",
          ownerId: "owner-1",
          claimKeys: ["cap:2"],
          executorId: "capped-slot",
        }),
      ).toEqual({ acquired: false, reason: "executor_saturated", activeExecutorCount: 1 });
    } finally {
      store.close();
    }
  });
});

describe("P1 & P2: Modeling thin adapters, multi-module delivery, HTML showcase, submit_review, auto-report & CLI DX", () => {
  it("slims Phase-1 modeling Director skills and embeds inline proposal JSON schema", async () => {
    expect(MODELING_IDEATION_RULES).toContain("schemaVersion");
    expect(MODELING_IDEATION_RULES).toContain("corePremise");
    expect(MODELING_IDEATION_RULES).toContain("targetDelivery");
    expect(MODELING_IDEATION_RULES).toContain("bakePolicy");

    const tmp = makeTmpDir("af-p1-dir-slim-");
    const dry = await dispatchPlatformDirector({
      repoRoot: REPO_ROOT,
      dataRoot: tmp,
      projectId: "mod-slim-dir",
      domain: "modeling",
      mode: "ideation",
      brief: "Design an interactive flooded corridor 3D scene with water ripples",
      dryRun: true,
    });
    const skillIds = dry.stagedSkillPaths.map((p) => path.basename(path.dirname(p)));
    expect(skillIds).toContain("modeling-director-workflow");
    expect(skillIds).not.toContain("3d-blender-modeling");
    const briefText = fs.readFileSync(path.join(dry.isolatedWorkDir, "TASK_BRIEF.md"), "utf8");
    expect(briefText).toContain("Do NOT search the workspace for TypeScript schemas");
  });

  it("delivers multi-module Python packages and textures through unified thin Blender worker adapter", async () => {
    const tmp = makeTmpDir("af-p1-blend-multi-");
    const cfgPath = path.join(tmp, "plugins.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        schemaVersion: 3,
        mode: "headless_pluggable",
        executors: {
          "mock-coder": { kind: "mock_coder", enabled: true, tier: "high", extraArgs: [] },
        },
        roles: {
          workers: {
            enabled: true,
            slots: {
              blender_scene_coder: {
                enabled: true,
                primary: "mock-coder",
                adapters: [{ executorId: "mock-coder", enabled: true }],
                candidates: [{ executorId: "mock-coder", enabled: true }],
                skills: ["3d-blender-modeling"],
                maxConcurrency: 4,
                timeoutSec: 30,
              },
            },
          },
        },
      }),
    );

    const reg = new RoleExecutorRegistry();
    const plugin: RoleExecutorPlugin = {
      kind: "mock_coder",
      supportsMultimodal: false,
      supportsZeroMcp: true,
      supportsStructuredJson: true,
      async executeDirect(req) {
        const out = path.join(req.workDir, "output");
        fs.mkdirSync(path.join(out, "modules"), { recursive: true });
        fs.mkdirSync(path.join(out, "textures"), { recursive: true });
        fs.writeFileSync(path.join(out, "scene.py"), "import bpy\nprint('scene')\n", "utf8");
        fs.writeFileSync(path.join(out, "modules", "water.py"), "RIPPLE = 1.0\n", "utf8");
        makeTinyPng(path.join(out, "textures", "tile_albedo.png"));
        return { ok: true, stdout: '{"summary":"ok"}', exitCode: 0 };
      },
      parseOutput: ({ stdout }) => ({ rawStdout: stdout, text: stdout }),
      classifyError: () => null,
    };
    reg.register(plugin);

    const outScript = path.join(tmp, "delivered", "corridor.py");
    const res = await dispatchBlenderSceneWorker({
      repoRoot: REPO_ROOT,
      dataRoot: path.join(tmp, "data"),
      configPath: cfgPath,
      sceneId: "corridor",
      brief: "Build modular scene",
      outputScriptPath: outScript,
      smokeRender: false,
      executorRegistry: reg,
    });
    expect(res.ok).toBe(true);
    expect(fs.existsSync(outScript)).toBe(true);
    expect(fs.existsSync(path.join(tmp, "delivered", "modules", "water.py"))).toBe(true);
    expect(fs.existsSync(path.join(tmp, "delivered", "textures", "tile_albedo.png"))).toBe(true);
    expect(res.deliveredFiles?.length).toBe(3);
  });

  it("registers modeling_html_showcase_coder, dispatches showcase worker, and bundles offline HTML via esbuild", async () => {
    const slot = defaultWorkerPoolRolePort.getSlot("modeling_html_showcase_coder");
    expect(slot?.domain).toBe("modeling");
    expect(slot?.defaultSkills).toContain("3d-webgl-html-showcase");

    const tmp = makeTmpDir("af-p1-html-");
    const projectDir = path.join(tmp, "proj");
    initModelingProject(projectDir, "html-proj");
    const glbPath = makeValidGlb(path.join(projectDir, "outputs", "hero.glb"));

    const cfgPath = path.join(tmp, "plugins.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        schemaVersion: 3,
        mode: "headless_pluggable",
        executors: {
          "mock-html": { kind: "mock_html", enabled: true, tier: "high", extraArgs: [] },
        },
        roles: {
          workers: {
            enabled: true,
            adapters: [{ executorId: "mock-html", enabled: true }],
            lastUsed: {
              concurrency: 2,
              allocationSet: [{ slotIndex: 0, adapterId: "mock-html" }],
            },
          },
        },
      }),
    );

    const reg = new RoleExecutorRegistry();
    reg.register({
      kind: "mock_html",
      supportsMultimodal: false,
      supportsZeroMcp: true,
      supportsStructuredJson: true,
      async executeDirect(req) {
        const out = path.join(req.workDir, "output");
        fs.mkdirSync(out, { recursive: true });
        fs.writeFileSync(
          path.join(out, "showcase.ts"),
          `const el = document.createElement('canvas'); el.width = 640; el.height = 360; document.body.appendChild(el); export const ready = Boolean((window as unknown as { __AGENTFORGE_GLB_BASE64__?: string }).__AGENTFORGE_GLB_BASE64__);\n`,
          "utf8",
        );
        return { ok: true, stdout: '{"summary":"ok"}', exitCode: 0 };
      },
      parseOutput: ({ stdout }) => ({ rawStdout: stdout, text: stdout }),
      classifyError: () => null,
    });

    const batch = await dispatchHtmlShowcaseWorkerBatch({
      repoRoot: REPO_ROOT,
      dataRoot: path.join(tmp, "data"),
      configPath: cfgPath,
      outputDir: path.join(projectDir, "outputs", "showcase"),
      registry: reg,
      tasks: [{ id: "water_demo", objective: "Build dynamic water showcase", glbPath }],
    });
    expect(batch.ok).toBe(true);
    const entryScript = batch.results[0]?.entryScriptPath;
    expect(entryScript && fs.existsSync(entryScript)).toBe(true);

    const htmlOut = path.join(projectDir, "outputs", "corridor_showcase.html");
    const built = await buildHtmlShowcase({
      repoRoot: REPO_ROOT,
      projectDir,
      projectId: "html-proj",
      entryScriptPath: entryScript!,
      outputHtmlPath: htmlOut,
      glbPath,
      title: "Dreamcore Corridor",
    });
    expect(built.ok).toBe(true);
    expect(built.embeddedGlbBytes).toBeGreaterThan(0);
    const htmlContent = fs.readFileSync(htmlOut, "utf8");
    expect(htmlContent).toContain("__AGENTFORGE_GLB_BASE64__");
    expect(htmlContent).toContain("Dreamcore Corridor");
  });

  it("enforces submitModelingReview scorecard gates and auto-discovers deliverables in buildModelingReport", () => {
    const tmp = makeTmpDir("af-p1-report-");
    const projectDir = path.join(tmp, "proj");
    initModelingProject(projectDir, "auto-proj");
    makeValidGlb(path.join(projectDir, "outputs", "scene.glb"));
    fs.writeFileSync(path.join(projectDir, "outputs", "scene.html"), "<html></html>", "utf8");
    const finalRender = makeTinyPng(path.join(projectDir, "renders", "final", "cam_wide.png"));
    const handoffManifest = path.join(projectDir, "handoffs", "hb_01", "handoff.manifest.json");
    fs.mkdirSync(path.dirname(handoffManifest), { recursive: true });
    fs.writeFileSync(handoffManifest, JSON.stringify({ version: "agentforge.handoff.v1" }), "utf8");

    // Low axis score (< 6) must downgrade verdict from approve -> revise.
    const downgraded = submitModelingReview({
      projectDir,
      projectId: "auto-proj",
      verdict: "approve",
      summary: "Blurry test",
      modelingScorecard: {
        geometryCraft: 8,
        referenceFidelity: 8,
        opticalSharpness: 4,
        materialLighting: 8,
        groundingCleanEdges: 8,
        deliveryParity: 8,
      },
      evidenceImagePaths: [finalRender],
    });
    expect(downgraded.verdict).toBe("revise");

    const approved = submitModelingReview({
      projectDir,
      projectId: "auto-proj",
      verdict: "approve",
      summary: "All 6 axes passed",
      modelingScorecard: {
        geometryCraft: 9,
        referenceFidelity: 9,
        opticalSharpness: 9,
        materialLighting: 9,
        groundingCleanEdges: 8,
        deliveryParity: 9,
      },
      evidenceImagePaths: [finalRender],
      fallbackReason: "verified by external brain",
    });
    expect(approved.verdict).toBe("approve");

    const { report } = buildModelingReport({
      projectDir,
      projectId: "auto-proj",
    });
    expect(report.artifacts.some((a) => a.relativePath === "outputs/scene.glb")).toBe(true);
    expect(report.artifacts.some((a) => a.relativePath === "outputs/scene.html")).toBe(true);
    expect(report.artifacts.some((a) => a.relativePath === "renders/final/cam_wide.png")).toBe(
      true,
    );
    expect(report.handoffBundlePaths).toContain("handoffs/hb_01/handoff.manifest.json");
    expect(report.glbInspections.length).toBeGreaterThanOrEqual(1);
    expect(showModelingReport(projectDir, report.reportId).integrityOk).toBe(true);
  });

  it("supports relaxed ModelingPromptSpec limits and vc:modeling <tool> --help output", () => {
    const parsed = ModelingPromptSpecSchema.parse({
      domain: "modeling",
      subjectTruth: "A".repeat(2400),
      silhouetteAndCraft: "B".repeat(750),
      proportions: "C".repeat(600),
      pbrMaterialSpecs: ["D".repeat(320)],
      lookdevLighting: "E".repeat(650),
    });
    expect(parsed.subjectTruth.length).toBe(2400);
    expect(Object.keys(MODELING_TOOL_HELP)).toHaveLength(11);

    const helpProc = spawnSync(
      process.execPath,
      ["--import", "tsx", "domains/modeling/src/cli.ts", "inspect_glb", "--help"],
      { cwd: REPO_ROOT, encoding: "utf8", windowsHide: true, timeout: 20_000 },
    );
    expect(helpProc.status).toBe(0);
    const helpJson = JSON.parse(helpProc.stdout) as { tool: string; actions?: string[] };
    expect(helpJson.tool).toBe("inspect_glb");
    expect(helpJson.actions).toEqual(
      expect.arrayContaining(["visual_review", "submit_review", "verify_html_webgl"]),
    );
  });
});

it("emits Director heartbeat lines with elapsed time", async () => {
  const originalProgress = process.env.AGENTFORGE_ROLE_PROGRESS;
  const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  process.env.AGENTFORGE_ROLE_PROGRESS = "1";
  const stop = startRoleHeartbeat("director", { domain: "modeling", executor: "codex-cli" }, 25);
  try {
    await new Promise<void>((resolve) => setTimeout(resolve, 90));
    stop();
    expect(stderr).toHaveBeenCalledWith(
      expect.stringMatching(/^\[agentforge:director\] heartbeat .*elapsedSec=\d+\n$/),
    );
  } finally {
    stop();
    stderr.mockRestore();
    if (originalProgress === undefined) delete process.env.AGENTFORGE_ROLE_PROGRESS;
    else process.env.AGENTFORGE_ROLE_PROGRESS = originalProgress;
  }
});

it("loads role-level idle timeouts for the Director and Blender worker", () => {
  const tmp = makeTmpDir("af-role-idle-");
  const configPath = path.join(tmp, "plugins.json");
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      schemaVersion: 3,
      mode: "headless_pluggable",
      roles: {
        director: { idleTimeoutSec: 315 },
        workers: { slots: { blender_scene_coder: { idleTimeoutSec: 275 } } },
      },
    }),
  );

  expect(
    loadPlatformExpertSlotConfig({ repoRoot: REPO_ROOT, configPath, role: "director" }),
  ).toMatchObject({ idleTimeoutSec: 315 });
  expect(
    loadPlatformRoleSlotConfig({ repoRoot: REPO_ROOT, configPath, role: "blender_scene_coder" }),
  ).toMatchObject({ idleTimeoutSec: 275 });
});

it("prepares agy CLI workspace edits with no server and a staged JSON schema", async () => {
  const tmp = makeTmpDir("af-agy-schema-");
  const jsonSchema = {
    type: "object",
    properties: { verdict: { type: "string" } },
    required: ["verdict"],
  };
  const launch = await agyCliExecutorPlugin.prepareCliLaunch!({
    executorId: "agy-cli",
    def: { id: "agy-cli", kind: "agy_cli", binary: process.execPath },
    workDir: tmp,
    prompt: "Return a verdict",
    sandbox: "workspace-write",
    jsonSchema,
  });

  expect(launch.args[0]).toBe("--input-format");
  expect(launch.args).toEqual(
    expect.arrayContaining(["--no-server", "--mode", "accept-edits", "--json-schema"]),
  );
  const schemaPath = path.join(tmp, "agy-output-schema.json");
  expect(launch.args[launch.args.indexOf("--json-schema") + 1]).toBe(schemaPath);
  expect(JSON.parse(fs.readFileSync(schemaPath, "utf8"))).toEqual(jsonSchema);
});

it("delivers nested showcase modules and supports showcase dry runs and grouped reviews", async () => {
  const tmp = makeTmpDir("af-html-recursive-");
  const projectDir = path.join(tmp, "project");
  const projectId = "recursive-showcase";
  initModelingProject(projectDir, projectId);
  const glbPath = makeValidGlb(path.join(projectDir, "outputs", "hero.glb"));
  const outputDir = path.join(projectDir, "outputs", "showcase");
  const dataRoot = path.join(tmp, "data");
  const configPath = path.join(tmp, "plugins.json");
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      schemaVersion: 3,
      mode: "headless_pluggable",
      executors: {
        "mock-html": { kind: "deterministic_local", enabled: true, tier: "high", extraArgs: [] },
      },
      roles: {
        workers: {
          enabled: true,
          adapters: [{ executorId: "mock-html", enabled: true }],
          lastUsed: { concurrency: 1, allocationSet: [{ slotIndex: 0, adapterId: "mock-html" }] },
        },
      },
    }),
  );
  const files = {
    "showcase.ts": 'export { water } from "./modules/water";\n',
    "modules/water.ts": "export const water = 1;\n",
    "shaders/ripple.glsl": "float ripple = 1.0;\n",
  };
  const registry = new RoleExecutorRegistry();
  registry.register({
    kind: "deterministic_local",
    supportsMultimodal: false,
    supportsZeroMcp: true,
    supportsStructuredJson: true,
    async executeDirect(req) {
      for (const [relativePath, content] of Object.entries(files)) {
        const target = path.join(req.workDir, "output", relativePath);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, content);
      }
      return { ok: true, stdout: '{"summary":"ok"}', exitCode: 0 };
    },
    parseOutput: ({ stdout }) => ({ rawStdout: stdout, text: stdout }),
    classifyError: () => null,
  });

  const batch = await dispatchHtmlShowcaseWorkerBatch({
    repoRoot: REPO_ROOT,
    dataRoot,
    configPath,
    outputDir,
    registry,
    tasks: [{ id: "water_demo", objective: "Build a modular water showcase", glbPath }],
  });
  expect(batch.ok, JSON.stringify(batch.results)).toBe(true);
  const taskOutput = path.join(fs.realpathSync(outputDir), "water_demo");
  expect(batch.results[0]?.entryScriptPath).toBe(path.join(taskOutput, "showcase.ts"));
  expect(
    batch.results[0]?.deliveredFiles?.map((file) => path.relative(taskOutput, file)).sort(),
  ).toEqual(
    Object.keys(files)
      .map((file) => path.normalize(file))
      .sort(),
  );
  for (const [relativePath, content] of Object.entries(files)) {
    expect(fs.readFileSync(path.join(taskOutput, relativePath), "utf8")).toBe(content);
  }

  const { handlers, close } = createModelingHandlers({ repoRoot: REPO_ROOT, dataRoot, configPath });
  try {
    const authored = await handlers.render_studio_still!({
      action: "author_html_showcase",
      projectDir,
      projectId,
      glbPath,
      brief: "Build a modular water showcase",
      dryRun: true,
      showcaseOptions: { stageOnDryRun: true },
    });
    expect(authored).toMatchObject({
      data: {
        ok: true,
        mode: "dry_run",
        results: [{ attempts: 0, workerDir: expect.any(String) }],
      },
    });
    const jobs = await handlers.modeling_project!({ action: "job_list", projectDir, projectId });
    expect(jobs).toMatchObject({ data: { count: 0, jobs: [] } });

    const review = {
      verdict: "approve" as const,
      summary: "The modular showcase passes all six axes",
      evidenceImagePaths: [makeTinyPng(path.join(projectDir, "renders", "final", "showcase.png"))],
      modelingScorecard: {
        geometryCraft: 8,
        referenceFidelity: 8,
        opticalSharpness: 8,
        materialLighting: 8,
        groundingCleanEdges: 8,
        deliveryParity: 8,
      },
    };
    const submitted = await handlers.inspect_glb!({
      action: "submit_review",
      projectDir,
      projectId,
      review,
    });
    expect(submitted).toMatchObject({ data: { verdict: "approve" } });
  } finally {
    close();
  }
});

function makeApprovedModelingProject(projectId: string) {
  const projectDir = makeTmpDir("af-modeling-provenance-");
  fs.mkdirSync(path.join(projectDir, "qc"), { recursive: true });
  fs.writeFileSync(
    path.join(projectDir, "qc", "latest.json"),
    JSON.stringify({
      schemaVersion: 1,
      qcId: `qc-${projectId}`,
      projectId,
      contentHash: "a".repeat(64),
      state: "passed",
      checks: [],
      framePaths: [],
      unverifiedItems: [],
      createdAt: new Date().toISOString(),
    }),
  );
  makeValidGlb(path.join(projectDir, "outputs", "model.glb"));
  submitModelingReview({
    projectDir,
    projectId,
    verdict: "approve",
    summary: "The model passes all six axes",
    evidenceImagePaths: [makeTinyPng(path.join(projectDir, "renders", "final", "model.png"))],
    modelingScorecard: {
      geometryCraft: 8,
      referenceFidelity: 8,
      opticalSharpness: 8,
      materialLighting: 8,
      groundingCleanEdges: 8,
      deliveryParity: 8,
    },
  });
  return { projectDir, projectId };
}

it("soft-downgrades an approved modeling report and shows a caution for an unjustified role bypass", () => {
  const project = makeApprovedModelingProject("unjustified-role-bypass");
  recordModelingRoleProvenance(
    project.projectDir,
    defaultBrainGatePort.evaluateRoleDispatchGate({
      role: "visual_reviewer",
      action: "inspect_glb(submit_review)",
      roleEnabled: true,
      readyExecutorIds: ["agy-cli"],
      usedPlatformRole: false,
    }).provenance,
  );

  const { report, reportMarkdownPath } = buildModelingReport(project);
  const reportMarkdown = fs.readFileSync(reportMarkdownPath, "utf8");
  expect(report.deliveryGateStatus).toBe("approved_with_role_bypass_warning");
  expect(report.roleProvenance?.downgraded).toBe(true);
  expect(report.roleProvenance?.unjustifiedBypassCount).toBe(1);
  expect(report.artifacts).toContainEqual(
    expect.objectContaining({
      relativePath: MODELING_ROLE_PROVENANCE_REL,
      kind: "role_provenance",
    }),
  );
  expect(reportMarkdown).toContain("> [!CAUTION]");
  expect(reportMarkdown).toContain("## Role Provenance");
  expect(showModelingReport(project.projectDir, report.reportId).integrityOk).toBe(true);
});

it("keeps modeling delivery approved with platform role work and a justified fallback", () => {
  const project = makeApprovedModelingProject("justified-role-fallback");
  recordModelingRoleProvenance(
    project.projectDir,
    defaultBrainGatePort.evaluateRoleDispatchGate({
      role: "director",
      action: "modeling_ideation(dispatch_director)",
      roleEnabled: true,
      readyExecutorIds: ["agy-cli"],
      usedPlatformRole: true,
    }).provenance,
  );
  recordModelingRoleProvenance(
    project.projectDir,
    defaultBrainGatePort.evaluateRoleDispatchGate({
      role: "visual_reviewer",
      action: "inspect_glb(submit_review)",
      roleEnabled: true,
      readyExecutorIds: ["agy-cli"],
      usedPlatformRole: false,
      failedRunId: "vreview_dead123",
      bypassReason: "upstream 503 after failover",
    }).provenance,
  );

  const { report, reportMarkdownPath } = buildModelingReport(project);
  const reportMarkdown = fs.readFileSync(reportMarkdownPath, "utf8");
  expect(report.deliveryGateStatus).toBe("delivery_approved");
  expect(report.roleProvenance?.downgraded).toBe(false);
  expect(report.roleProvenance?.platformRoleCount).toBe(1);
  expect(report.roleProvenance?.justifiedFallbackCount).toBe(1);
  expect(reportMarkdown).not.toContain("> [!CAUTION]");
  expect(showModelingReport(project.projectDir, report.reportId).integrityOk).toBe(true);
});

it("records role provenance and emits soft-gate advisories via modeling MCP handlers", async () => {
  const tmp = makeTmpDir("af-modeling-mcp-gate-");
  const projectDir = path.join(tmp, "project");
  const dataRoot = path.join(tmp, "data");
  const projectId = "mcp-soft-gate";
  initModelingProject(projectDir, projectId);
  const configPath = path.join(tmp, "plugins.json");
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      schemaVersion: 3,
      mode: "headless_pluggable",
      executors: {
        "mock-exec": { kind: "builtin_api", enabled: true, tier: "high", extraArgs: [] },
      },
      roles: {
        director: {
          enabled: true,
          primary: "mock-exec",
          adapters: [{ executorId: "mock-exec", enabled: true }],
        },
        visualReviewer: {
          enabled: true,
          primary: "mock-exec",
          adapters: [{ executorId: "mock-exec", enabled: true }],
        },
      },
    }),
  );

  const { handlers, close } = createModelingHandlers({ repoRoot: REPO_ROOT, dataRoot, configPath });
  try {
    const saved = (
      await handlers.modeling_ideation!({
        action: "save",
        projectId,
        projectDir,
        bundle: {
          schemaVersion: 1,
          domain: "modeling",
          briefSummary: "Direct brain ideation save without director run",
          recommendedProposalId: "opt-a",
          comparisonSummary: "Comparison",
          proposals: [
            {
              id: "opt-a",
              title: "Option A",
              thematicLens: "Lens A",
              recommendedTheme: "amber-studio",
              styleDirection: "Clean studio geometry with sharp bevels",
              flowStructure: ["Hero view", "Detail view"],
              differentiators: ["Clean mesh", "Baked maps"],
              toolingAndAssets: ["Blender bpy"],
              tradeoffs: "Lightweight mesh",
            },
            {
              id: "opt-b",
              title: "Option B",
              thematicLens: "Lens B",
              recommendedTheme: "cobalt-tech",
              styleDirection: "Detailed architectural showcase with subtle ripples",
              flowStructure: ["Entry", "Orbit"],
              differentiators: ["High detail", "WebGL water"],
              toolingAndAssets: ["Blender bpy", "Three.js"],
              tradeoffs: "Higher GPU budget",
            },
            {
              id: "opt-c",
              title: "Option C",
              thematicLens: "Lens C",
              recommendedTheme: "obsidian-editorial",
              styleDirection: "Editorial silhouette lighting and dramatic contrast",
              flowStructure: ["Establish", "Close-up"],
              differentiators: ["High contrast", "Rim lighting"],
              toolingAndAssets: ["Blender bpy"],
              tradeoffs: "Darker shadows",
            },
          ],
        },
      })
    ).data as Record<string, any>;
    expect(saved.roleProvenance?.bypassSeverity).toBe("unjustified_bypass");
    expect(String(saved.roleDispatchAdvisory ?? "")).toContain("ROLE_BYPASS_WARNING");

    const img = makeTinyPng(path.join(projectDir, "renders", "final", "cand.png"));
    recordModelingRoleProvenance(projectDir, {
      role: "visual_reviewer",
      roleInstance: "modeling_lookdev_critic",
      action: "inspect_glb(visual_review)",
      authoredBy: "platform_role",
      bypassSeverity: "none",
      outcome: "failed",
      runId: "vreview_failed_01",
      recordedAt: new Date().toISOString(),
    });
    const reviewed = (
      await handlers.inspect_glb!({
        action: "submit_review",
        projectId,
        projectDir,
        review: {
          verdict: "approve",
          summary: "Fallback review after recorded outage",
          failedRunId: "vreview_failed_01",
          fallbackReason: "upstream 503",
          evidenceImagePaths: [img],
          modelingScorecard: {
            geometryCraft: 8,
            referenceFidelity: 8,
            opticalSharpness: 8,
            materialLighting: 8,
            groundingCleanEdges: 8,
            deliveryParity: 8,
          },
        },
      })
    ).data as Record<string, any>;
    expect(reviewed.roleProvenance?.bypassSeverity).toBe("justified_fallback");
    expect(String(reviewed.roleDispatchAdvisory ?? "")).toContain("ROLE_FALLBACK_RECORDED");

    const status = (
      await handlers.modeling_project!({
        action: "status",
        projectId,
        projectDir,
      })
    ).data as Record<string, any>;
    expect(status.roleProvenance?.totalEntries).toBe(3);
    expect(status.roleProvenance?.unjustifiedBypassCount).toBe(1);
    expect(status.roleProvenance?.justifiedFallbackCount).toBe(1);
    expect(status.roleProvenance?.downgraded).toBe(true);
  } finally {
    close();
  }
});
