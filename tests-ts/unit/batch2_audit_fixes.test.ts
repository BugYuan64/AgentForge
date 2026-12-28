import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { verifyBlenderScript } from "../../domains/modeling/src/blenderVerify.js";
import {
  dispatchBlenderSceneWorkers,
  prepareBlenderSceneWorkerBundle,
} from "../../domains/modeling/src/blenderWorker.js";
import { createModelingHandlers } from "../../domains/modeling/src/mcp/server.js";
import {
  modelingDirectorProfile,
  registerModelingRoleProfiles,
} from "../../domains/modeling/src/roleProfiles.js";
import { initModelingProject } from "../../domains/modeling/src/shared/modelingService.js";
import {
  adaptRefinedModelingSpecToPromptInput,
  loadCompiledModelingSpec,
} from "../../domains/modeling/src/shared/promptBridge.js";
import { runModelingQc } from "../../domains/modeling/src/shared/qc.js";
import {
  ModelingHtmlShowcaseSpecSchema,
  ModelingPromptSpecSchema,
} from "../../platform/contracts/index.js";
import { sha256CanonicalJson } from "../../platform/core/hash.js";
import {
  agyCliExecutorPlugin,
  claudeCliExecutorPlugin,
  codexCliExecutorPlugin,
  deterministicLocalExecutorPlugin,
} from "../../platform/executors/builtin/index.js";
import { buildAgyIsolationSettings } from "../../platform/executors/isolation.js";
import { RoleExecutorRegistry } from "../../platform/executors/plugin.js";
import { resolveEffectiveIdleTimeoutSec } from "../../platform/executors/runner.js";
import { compilePromptSpec } from "../../platform/prompt/compiler.js";
import { defaultWorkerRoleSlotRegistry } from "../../platform/roles/index.js";
import * as roleProgress from "../../platform/roles/shared/roleProgress.js";
import { dispatchWorkerPoolBatch } from "../../platform/roles/worker/poolDispatcher.js";

registerModelingRoleProfiles();

const REPO_ROOT = path.resolve(fileURLToPath(new URL("../../", import.meta.url)));
const tmpDirs: string[] = [];

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix));
  tmpDirs.push(dir);
  return dir;
}

function makeConfig(
  tmpDir: string,
  options?: {
    workerPrimary?: string;
    workerFallback?: string;
    adapters?: Array<{
      executorId: string;
      enabled?: boolean;
      kind?: string;
      priority?: number;
    }>;
  },
): string {
  const cfgPath = path.join(tmpDir, "agentforge.resources.json");
  const executors: Record<string, Record<string, unknown>> = {
    "codex-cli": { enabled: true, kind: "codex_cli", binary: "codex" },
    "claude-cli": { enabled: true, kind: "claude_cli", binary: "claude" },
    "agy-cli": { enabled: true, kind: "agy_cli", binary: "agy" },
    "deterministic-local": { enabled: true, kind: "deterministic_local" },
  };
  for (const adapter of options?.adapters ?? []) {
    if (!executors[adapter.executorId]) {
      executors[adapter.executorId] = {
        enabled: adapter.enabled ?? true,
        kind: adapter.kind ?? "codex_cli",
        binary: "mock",
      };
    }
  }
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      schemaVersion: 5,
      executors,
      roles: {
        director: {
          enabled: true,
          primary: "codex-cli",
          fallback: "agy-cli",
          candidates: [{ executorId: "codex-cli", enabled: true }],
        },
        visualReviewer: {
          enabled: true,
          primary: "agy-cli",
          fallback: "codex-cli",
          candidates: [{ executorId: "agy-cli", enabled: true }],
        },
        workers: {
          enabled: true,
          primary: options?.workerPrimary ?? "codex-cli",
          fallback: options?.workerFallback ?? "agy-cli",
          adapters: (options?.adapters ?? [{ executorId: "codex-cli", enabled: true }]).map(
            (a) => ({
              executorId: a.executorId,
              enabled: a.enabled ?? true,
              ...(a.priority !== undefined ? { priority: a.priority } : {}),
            }),
          ),
        },
      },
      resources: [],
    }),
    "utf8",
  );
  return cfgPath;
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
  const jh = Buffer.alloc(8);
  jh.writeUInt32LE(jsonChunk.length, 0);
  jh.writeUInt32LE(0x4e4f534a, 4);
  const bh = Buffer.alloc(8);
  bh.writeUInt32LE(binChunk.length, 0);
  bh.writeUInt32LE(0x004e4942, 4);
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.writeFileSync(targetPath, Buffer.concat([header, jh, jsonChunk, bh, binChunk]));
  return targetPath;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function makeMockExecutor(
  kind: string,
  supportsShell: boolean,
  executeDirect: (req: {
    executorId: string;
    prompt: string;
    workDir: string;
    timeoutSec?: number;
  }) => Promise<{
    ok: boolean;
    exitCode: number;
    stdout: string;
    stderr: string;
    durationMs: number;
    timedOut: boolean;
    aborted: boolean;
    error: string;
  }>,
) {
  return {
    kind,
    supportsMultimodal: false,
    supportsZeroMcp: true,
    supportsStructuredJson: true,
    supportsShell,
    parseOutput: ({ stdout }: { stdout: string }) => ({ rawStdout: stdout }),
    classifyError: () => null,
    executeDirect,
  };
}

describe("Batch 2 audit fixes (F-02, F-03, F-04, F-07, F-08)", () => {
  it("F-02: surfaces refinement schema errors, gives refine 2 repairs, accepts showcase presets, and expands uvPolicy to 800 chars", async () => {
    const repairAttempts = modelingDirectorProfile.defaultMaxRepairAttempts;
    expect(typeof repairAttempts === "function" ? repairAttempts("refine") : repairAttempts).toBe(
      2,
    );
    expect(typeof repairAttempts === "function" ? repairAttempts("ideation") : repairAttempts).toBe(
      1,
    );

    const refineRules = modelingDirectorProfile.buildModeRules?.({
      domain: "modeling",
      mode: "refine",
      roleInstance: "modeling_lead",
      brief: "Twilight canal alley",
    });
    expect(refineRules).toContain("moduleId");
    expect(refineRules).toContain("800");
    expect(refineRules).toContain("htmlShowcaseSpec.presets");

    // Schema adaptation failures must be reported explicitly instead of swallowed.
    const tmp = makeTmpDir("af-b2-refine-");
    const badRefine = await modelingDirectorProfile.validateOutput!({
      domain: "modeling",
      mode: "refine",
      workerDir: tmp,
      outputDir: path.join(tmp, "output"),
      rawObj: {
        spec: {
          domain: "modeling",
          subjectTruth: "Twilight canal alley",
          purposeMode: "3d_scene_env",
          assemblyContract: {
            modules: [{ id: "wrong_key", role: "hero" }],
          },
          sceneBudget: { heroTriangles: 50000, environmentTriangles: 20000 },
          clayVsRenderSpec: { mode: "none" },
        },
      },
      parsedArtifact: {},
    });
    expect(badRefine.ok).toBe(false);
    expect(badRefine.blockingIssues.some((issue) => issue.startsWith("schema:"))).toBe(true);
    expect(badRefine.blockingIssues.some((issue) => issue.includes("sceneBudget"))).toBe(true);

    // htmlShowcaseSpec.presets (strings & objects) are accepted and compiled into preset IDs.
    expect(
      ModelingHtmlShowcaseSpecSchema.safeParse({
        hudMode: "clean_gallery",
        presets: ["establishing", { id: "lantern_closeup", fov: 38 }],
      }).success,
    ).toBe(true);

    const longUvPolicy = `Bake UV0 non-overlapping islands at 2048px margin 8px. ${"u".repeat(740)}`;
    expect(longUvPolicy.length).toBeLessThanOrEqual(800);
    const adapted = adaptRefinedModelingSpecToPromptInput({
      spec: {
        domain: "modeling",
        subjectTruth: "Twilight canal bridge with lanterns",
        purposeMode: "3d_scene_env",
        targetDelivery: "interactive_html_showcase",
        uvPolicy: longUvPolicy,
        htmlShowcaseSpec: {
          hudMode: "clean_gallery",
          presets: ["establishing", { id: "lantern_closeup", fov: 38 }],
        },
      },
    });
    expect(adapted.spec.htmlShowcaseSpec?.presets).toHaveLength(2);
    expect(adapted.spec.htmlShowcaseSpec?.cameraPresetIds).toEqual([
      "establishing",
      "lantern_closeup",
    ]);
    expect(ModelingPromptSpecSchema.safeParse(adapted.spec).success).toBe(true);

    const compiled = compilePromptSpec(adapted.spec);
    expect(compiled.positivePrompt).toContain("presets=[establishing, lantern_closeup]");
    expect(compiled.executionTokens?.forBlender.bakePolicy).toBe(longUvPolicy);
    expect(
      compiled.executionTokens?.forVisualReviewerChecks?.find((c) => c.id === "html_hud_mode")
        ?.evidenceViews,
    ).toEqual(["establishing", "lantern_closeup"]);
  });

  it("F-03: marks supportsShell, keeps agy command(*) denied, prefers shell fallbacks, isolates sandbox notice, and indexes TASK_BRIEF.md", async () => {
    expect(agyCliExecutorPlugin.supportsShell).toBe(false);
    expect(deterministicLocalExecutorPlugin.supportsShell).toBe(false);
    expect(codexCliExecutorPlugin.supportsShell).toBe(true);
    expect(claudeCliExecutorPlugin.supportsShell).toBe(true);

    const agyPerms = buildAgyIsolationSettings({ sandbox: "workspace-write" }).settings
      .permissions as { deny: string[] };
    expect(agyPerms.deny).toContain("command(*)");
    expect(defaultWorkerRoleSlotRegistry.get("blender_scene_coder")?.preferShellCapable).toBe(true);

    // Non-shell fallback is deprioritized behind shell-capable fallback; sandbox notice is per-attempt.
    const tmp = makeTmpDir("af-b2-shell-");
    const cfgPath = makeConfig(tmp, {
      workerPrimary: "mock-primary",
      workerFallback: "mock-noshell",
      adapters: [
        { executorId: "mock-primary", kind: "mock_shell_primary", priority: 1 },
        { executorId: "mock-noshell", kind: "mock_noshell", priority: 2 },
        { executorId: "mock-shell-fb", kind: "mock_shell_fb", priority: 3 },
      ],
    });
    const callOrder: Array<{ executorId: string; hasNotice: boolean; timeoutSec?: number }> = [];
    const registry = new RoleExecutorRegistry();
    for (const [kind, supportsShell] of [
      ["mock_shell_primary", true],
      ["mock_noshell", false],
      ["mock_shell_fb", true],
    ] as const) {
      registry.register(
        makeMockExecutor(kind, supportsShell, async (req) => {
          callOrder.push({
            executorId: req.executorId,
            hasNotice: req.prompt.includes("[Sandbox notice]"),
            timeoutSec: req.timeoutSec,
          });
          return {
            ok: false,
            exitCode: 1,
            stdout: "",
            stderr: "forced fail",
            durationMs: 1,
            timedOut: false,
            aborted: false,
            error: "forced fail",
          };
        }),
      );
    }

    await dispatchWorkerPoolBatch(
      {
        repoRoot: REPO_ROOT,
        dataRoot: path.join(tmp, "data"),
        domain: "modeling",
        slotRole: "blender_scene_coder",
        configPath: cfgPath,
        maxFallbackHops: 2,
        failoverBudgetSec: 300,
        requireWorkersEnabled: false,
        useCircuitBreaker: false,
        tasks: [{ id: "t1", brief: "Build lantern bridge", timeoutSec: 180 }],
      },
      { executorRegistry: registry },
    );
    expect(callOrder.map((c) => c.executorId)).toEqual([
      "mock-primary",
      "mock-shell-fb",
      "mock-noshell",
    ]);
    expect(callOrder.map((c) => c.hasNotice)).toEqual([false, false, true]);

    // Single-scene bundle and dry-run batch emit TASK_BRIEF.md, compiled-spec.json, and workspace-index.json.
    const projDir = path.join(tmp, "proj");
    initModelingProject(projDir, "b2-bundle");
    const compiledSpecPath = path.join(projDir, "prompts", "compiled-spec.json");
    const parsedLampSpec = ModelingPromptSpecSchema.parse({
      domain: "modeling",
      subjectTruth: "Bridge lamp post",
    });
    const compiledSpec = compilePromptSpec(parsedLampSpec);
    const envelope: Record<string, unknown> = {
      compiledAt: new Date().toISOString(),
      spec: parsedLampSpec,
      positivePrompt: compiledSpec.positivePrompt,
      negativePrompt: compiledSpec.negativePrompt,
      executionTokens: compiledSpec.executionTokens,
    };
    envelope.compiledSpecHash = sha256CanonicalJson(envelope);
    fs.mkdirSync(path.dirname(compiledSpecPath), { recursive: true });
    fs.writeFileSync(compiledSpecPath, JSON.stringify(envelope, null, 2), "utf8");

    const single = prepareBlenderSceneWorkerBundle({
      repoRoot: REPO_ROOT,
      dataRoot: path.join(tmp, "data"),
      sceneId: "lamp_post",
      brief: "Model a lamp post",
      compiledSpecPath,
    });
    expect(fs.existsSync(path.join(single.workerDir, "TASK_BRIEF.md"))).toBe(true);
    expect(fs.existsSync(path.join(single.workerDir, "context", "compiled-spec.json"))).toBe(true);
    const singleIndex = JSON.parse(
      fs.readFileSync(path.join(single.workerDir, "context", "workspace-index.json"), "utf8"),
    );
    expect(singleIndex.briefFile).toBe("TASK_BRIEF.md");
    expect(singleIndex.context).toContain("context/compiled-spec.json");
    expect(singleIndex.context).toContain("context/asset-manifest.json");
    expect(singleIndex.context).not.toContain("context/workspace-index.json");

    const dryCfgPath = makeConfig(makeTmpDir("af-b2-dry-"));
    const dry = await dispatchBlenderSceneWorkers({
      repoRoot: REPO_ROOT,
      dataRoot: path.join(tmp, "data"),
      configPath: dryCfgPath,
      compiledSpecPath,
      dryRun: true,
      tasks: [{ sceneId: "lamp_batch", brief: "Model a lamp post batch" }],
    });
    const batchDir = dry.results[0]!.isolatedWorkDir;
    expect(fs.existsSync(path.join(batchDir, "TASK_BRIEF.md"))).toBe(true);
    const batchIndex = JSON.parse(
      fs.readFileSync(path.join(batchDir, "context", "workspace-index.json"), "utf8"),
    );
    expect(batchIndex.briefFile).toBe("TASK_BRIEF.md");
    expect(batchIndex.context).toContain("context/compiled-spec.json");
    expect(batchIndex.context).toContain("context/asset-manifest.json");
  });

  it("F-04: supports configurable idleTimeoutRatio and reserves fallback budget so hop 1 cannot starve hop 2", async () => {
    expect(
      resolveEffectiveIdleTimeoutSec({ kind: "codex_cli", effort: "max", timeoutSec: 600 }),
    ).toBe(450);
    expect(
      resolveEffectiveIdleTimeoutSec({
        kind: "codex_cli",
        effort: "max",
        timeoutSec: 600,
        idleTimeoutRatio: 0.5,
      }),
    ).toBe(300);
    expect(
      resolveEffectiveIdleTimeoutSec({
        kind: "codex_cli",
        effort: "max",
        timeoutSec: 600,
        idleTimeoutRatio: 2,
      }),
    ).toBe(600);
    expect(
      resolveEffectiveIdleTimeoutSec({
        kind: "codex_cli",
        effort: "max",
        timeoutSec: 600,
        idleTimeoutRatio: Number.NaN,
      }),
    ).toBe(450);

    const tmp = makeTmpDir("af-b2-budget-");
    const cfgPath = makeConfig(tmp, {
      workerPrimary: "hop-0",
      workerFallback: "hop-1",
      adapters: [
        { executorId: "hop-0", kind: "mock_budget", priority: 1 },
        { executorId: "hop-1", kind: "mock_budget", priority: 2 },
        { executorId: "hop-2", kind: "mock_budget", priority: 3 },
      ],
    });
    const timeouts: Array<{ executorId: string; timeoutSec?: number }> = [];
    const registry = new RoleExecutorRegistry();
    const loggedTimeouts: Array<{ executorId: string; timeoutSec: number }> = [];
    vi.spyOn(roleProgress, "emitRoleProgress").mockImplementation((_role, event, fields) => {
      if ((event === "start" || event === "fallback") && typeof fields.timeoutSec === "number") {
        loggedTimeouts.push({
          executorId: String(fields.executor),
          timeoutSec: fields.timeoutSec,
        });
      }
    });
    registry.register(
      makeMockExecutor("mock_budget", true, async (req) => {
        timeouts.push({ executorId: req.executorId });
        return {
          ok: false,
          exitCode: 1,
          stdout: "",
          stderr: "fail",
          durationMs: 1,
          timedOut: false,
          aborted: false,
          error: "fail",
        };
      }),
    );
    await dispatchWorkerPoolBatch(
      {
        repoRoot: REPO_ROOT,
        dataRoot: path.join(tmp, "data"),
        domain: "modeling",
        slotRole: "blender_scene_coder",
        configPath: cfgPath,
        maxFallbackHops: 2,
        failoverBudgetSec: 200,
        requireWorkersEnabled: false,
        useCircuitBreaker: false,
        tasks: [{ id: "b1", brief: "budget reserve check", timeoutSec: 180 }],
      },
      { executorRegistry: registry },
    );
    expect(timeouts.map((t) => t.executorId)).toEqual(["hop-0", "hop-1", "hop-2"]);
    expect(loggedTimeouts.map((t) => t.executorId)).toEqual(["hop-0", "hop-1", "hop-2"]);
    // Hop 1 must reserve 90s for hop 2 instead of consuming the full remaining ~200s.
    expect(loggedTimeouts[1]!.timeoutSec).toBeLessThanOrEqual(115);
    expect(loggedTimeouts[2]!.timeoutSec).toBeGreaterThanOrEqual(90);
  });

  it("F-07: recursively verifies sibling Python modules and quarantines broken siblings during partial recovery", async () => {
    const tmp = makeTmpDir("af-b2-sib-");
    const modDir = path.join(tmp, "scene_pkg");
    fs.mkdirSync(path.join(modDir, "subpkg"), { recursive: true });
    const entry = path.join(modDir, "scene.py");
    fs.writeFileSync(entry, "import subpkg.helper\nx = 1\n", "utf8");
    fs.writeFileSync(path.join(modDir, "subpkg", "__init__.py"), "", "utf8");
    fs.writeFileSync(path.join(modDir, "subpkg", "helper.py"), "def broken(:\n  pass\n", "utf8");

    const pyReport = verifyBlenderScript({ scriptPath: entry, repoRoot: REPO_ROOT });
    expect(pyReport.verifierEngine).toBe("python_ast");
    expect(pyReport.ok).toBe(false);
    expect(pyReport.checkedFiles).toEqual(["scene.py", "subpkg/__init__.py", "subpkg/helper.py"]);
    expect(pyReport.blockingIssues.some((msg) => msg.startsWith("[subpkg/helper.py] "))).toBe(true);

    const tsReport = verifyBlenderScript({
      scriptPath: entry,
      repoRoot: REPO_ROOT,
      forceTsFallback: true,
    });
    expect(tsReport.verifierEngine).toBe("ts_fallback");
    expect(tsReport.ok).toBe(false);
    expect(tsReport.checkedFiles).toEqual(["scene.py", "subpkg/__init__.py", "subpkg/helper.py"]);
    expect(tsReport.blockingIssues.some((msg) => msg.startsWith("[subpkg/helper.py] "))).toBe(true);

    // Partial recovery picks module-named entry and rejects broken sibling .py.
    const cfgPath = makeConfig(tmp, {
      workerPrimary: "mock-partial",
      adapters: [{ executorId: "mock-partial", kind: "mock_partial", priority: 1 }],
    });
    const registry = new RoleExecutorRegistry();
    registry.register(
      makeMockExecutor("mock_partial", true, async (req) => {
        const outDir = path.join(req.workDir, "output");
        fs.mkdirSync(outDir, { recursive: true });
        fs.writeFileSync(
          path.join(outDir, "canal_arch.py"),
          "import helper_ok\nVALUE = helper_ok.NUM\n",
          "utf8",
        );
        fs.writeFileSync(path.join(outDir, "helper_ok.py"), "NUM = 42\n", "utf8");
        fs.writeFileSync(path.join(outDir, "helper_bad.py"), "def broken(:\n  pass\n", "utf8");
        return {
          ok: false,
          exitCode: 1,
          stdout: "",
          stderr: "timeout after partial writes",
          durationMs: 1,
          timedOut: true,
          aborted: false,
          error: "timeout after partial writes",
        };
      }),
    );
    const outScriptPath = path.join(tmp, "delivered", "canal_arch.py");
    const batch = await dispatchBlenderSceneWorkers({
      repoRoot: REPO_ROOT,
      dataRoot: path.join(tmp, "data"),
      configPath: cfgPath,
      executorRegistry: registry,
      smokeRender: false,
      tasks: [
        {
          sceneId: "s1",
          moduleId: "canal_arch",
          brief: "Build canal arch",
          outputScriptPath: outScriptPath,
        },
      ],
    });
    const res = batch.results[0]!;
    expect(res.ok).toBe(false);
    expect(res.partialOutputRecovered).toBe(true);
    expect(fs.existsSync(outScriptPath)).toBe(true);
    expect(fs.existsSync(path.join(tmp, "delivered", "helper_ok.py"))).toBe(true);
    expect(fs.existsSync(path.join(tmp, "delivered", "helper_bad.py"))).toBe(false);
    expect(res.rejectedRecoveryFiles?.map((f) => f.file)).toEqual(["helper_bad.py"]);
    expect(res.recoveredFiles).toEqual(
      expect.arrayContaining([outScriptPath, path.join(tmp, "delivered", "helper_ok.py")]),
    );
  });

  it("F-08: detects damaged compiled-spec.json states, warns in QC, and returns compiledSpecNote", async () => {
    const tmp = makeTmpDir("af-b2-spec-");
    const missingSpecPath = path.join(tmp, "missing-spec.json");
    fs.writeFileSync(missingSpecPath, JSON.stringify({ positivePrompt: "no spec field" }), "utf8");
    expect(loadCompiledModelingSpec(missingSpecPath)?.compiledSpecStatus).toBe("missing_spec");

    const invalidSpecPath = path.join(tmp, "invalid-spec.json");
    fs.writeFileSync(invalidSpecPath, JSON.stringify({ spec: { domain: "wrong" } }), "utf8");
    expect(loadCompiledModelingSpec(invalidSpecPath)?.compiledSpecStatus).toBe("invalid_schema");

    const badJsonPath = path.join(tmp, "bad.json");
    fs.writeFileSync(badJsonPath, "{not-valid-json", "utf8");
    expect(loadCompiledModelingSpec(badJsonPath)?.compiledSpecStatus).toBe("parse_error");

    const parsedCompassSpec = ModelingPromptSpecSchema.parse({
      domain: "modeling",
      subjectTruth: "Brass ship compass",
    });
    compilePromptSpec(parsedCompassSpec);
    const hashMismatchPath = path.join(tmp, "hash-mismatch.json");
    const tampered = {
      compiledAt: new Date().toISOString(),
      spec: parsedCompassSpec,
      positivePrompt: "tampered prompt",
      compiledSpecHash: "0".repeat(64),
    };
    fs.writeFileSync(hashMismatchPath, JSON.stringify(tampered), "utf8");
    const mismatchLoaded = loadCompiledModelingSpec(hashMismatchPath);
    expect(mismatchLoaded?.compiledSpecStatus).toBe("hash_mismatch");
    expect(mismatchLoaded?.spec?.subjectTruth).toBe("Brass ship compass");

    // QC surfaces a non-blocking warning when compiled-spec.json is damaged.
    const projDir = path.join(tmp, "qc-proj");
    initModelingProject(projDir, "b2-qc");
    const glbPath = makeValidGlb(path.join(projDir, "outputs", "compass.glb"));
    const projSpecPath = path.join(projDir, "prompts", "compiled-spec.json");
    fs.mkdirSync(path.dirname(projSpecPath), { recursive: true });
    fs.writeFileSync(projSpecPath, JSON.stringify({ envelopeOnly: true }), "utf8");
    const qcReport = runModelingQc({
      projectId: "b2-qc",
      projectDir: projDir,
      glbPath,
      compiledSpecPath: projSpecPath,
    });
    const integrityCheck = qcReport.checks.find((c) => c.id === "compiled_spec_integrity");
    expect(integrityCheck).toBeDefined();
    expect(integrityCheck?.verdict).toBe("warning");
    expect(integrityCheck?.blocking).toBe(false);

    // modeling_prompt compile/save include compiledSpecNote.
    const cfgPath = makeConfig(tmp);
    const m = createModelingHandlers({
      repoRoot: REPO_ROOT,
      dataRoot: path.join(tmp, "data"),
      configPath: cfgPath,
    });
    try {
      const compRes = (
        await m.handlers.modeling_prompt!({
          action: "compile",
          projectDir: projDir,
          spec: {
            domain: "modeling",
            subjectTruth: "Brass ship compass",
          },
        })
      ).data as Record<string, unknown>;
      expect(typeof compRes.compiledSpecNote).toBe("string");
      expect(String(compRes.compiledSpecNote)).toContain("compiledSpecHash");

      const saveRes = (
        await m.handlers.modeling_prompt!({
          action: "save",
          projectDir: projDir,
          spec: {
            domain: "modeling",
            subjectTruth: "Brass ship compass",
          },
        })
      ).data as Record<string, unknown>;
      expect(typeof saveRes.compiledSpecNote).toBe("string");
      expect(String(saveRes.compiledSpecNote)).toContain("compiledSpecHash");
    } finally {
      m.close();
    }
  });
});
