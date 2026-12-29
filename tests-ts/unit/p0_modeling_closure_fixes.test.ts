import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  scanBlenderSecurityIssues,
  verifyBlenderScript,
} from "../../domains/modeling/src/blenderVerify.js";
import { dispatchBlenderSceneWorker } from "../../domains/modeling/src/blenderWorker.js";
import { blenderToolDriver } from "../../domains/modeling/src/drivers/blenderDriver.js";
import { createModelingMcpServer } from "../../domains/modeling/src/mcp/server.js";
import { ModelingDomainAdapter } from "../../domains/modeling/src/modelingAdapter.js";
import { findModelingPreset } from "../../domains/modeling/src/modelingPresets.js";
import { embedMaterialBuffer } from "../../domains/modeling/src/modelMaterial.js";
import {
  blenderBpyModelingModule,
  runModelingTool,
} from "../../domains/modeling/src/providerRegistry.js";
import { defaultPlatformConfigContext } from "../../platform/config/runtimeContext.js";
import { CreationProjectSchema, PlanTaskRecordSchema } from "../../platform/contracts/index.js";
import type { RoleExecutorPlugin } from "../../platform/executors/index.js";
import { RoleExecutorRegistry } from "../../platform/executors/index.js";
import { sanitizeWorkerEnv } from "../../platform/executors/processUtils.js";
import { BUILT_IN_PLAN_TEMPLATES } from "../../platform/orchestration/planTemplates.js";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const tempDirs: string[] = [];

function makeTempDir(prefix = "af-p0-mod-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  defaultPlatformConfigContext.reset();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe("Modeling Domain P0 Closure Fixes", () => {
  it("reclaims orphaned texture blobs on repeated embedGlbPbrMaterial calls while preserving geometry and Screen", () => {
    const phonePath = path.join(repoRoot, "domains/modeling/presets/models/phone.glb");
    const phoneBuf = fs.readFileSync(phonePath);
    const matA = findModelingPreset(repoRoot, "materials", "brushed-metal");
    const matB = findModelingPreset(repoRoot, "materials", "anodized-aluminum");

    const pass1 = embedMaterialBuffer(phoneBuf, repoRoot, matA, { label: "phone.glb" });
    const pass2 = embedMaterialBuffer(pass1, repoRoot, matB, { label: "phone.glb" });
    const pass3 = embedMaterialBuffer(pass2, repoRoot, matA, { label: "phone.glb" });
    const pass4 = embedMaterialBuffer(pass3, repoRoot, matB, { label: "phone.glb" });

    // Re-materializing must NOT accumulate stale textures/images/bufferViews linearly.
    const doc1 = JSON.parse(pass1.subarray(20, 20 + pass1.readUInt32LE(12)).toString("utf8")) as {
      textures?: unknown[];
      images?: unknown[];
      bufferViews: unknown[];
      materials: Array<{ name?: string }>;
    };
    const doc3 = JSON.parse(
      pass3.subarray(20, 20 + pass3.readUInt32LE(12)).toString("utf8"),
    ) as typeof doc1;
    const doc4 = JSON.parse(
      pass4.subarray(20, 20 + pass4.readUInt32LE(12)).toString("utf8"),
    ) as typeof doc1;

    expect(doc3.textures?.length).toBe(doc1.textures?.length);
    expect(doc3.images?.length).toBe(doc1.images?.length);
    expect(doc3.bufferViews.length).toBe(doc1.bufferViews.length);
    expect(pass3.length).toBe(pass1.length);
    expect(pass4.length).toBe(pass2.length);
    expect(doc4.materials.some((m) => m.name === "Screen")).toBe(true);
    expect(pass4.readUInt32LE(8)).toBe(pass4.length);
  });

  it("blocks unsafe bpyScript pre-execution inside blenderBpyModelingModule before probing/spawning Blender", async () => {
    const workDir = makeTempDir("af-p0-bpy-block-");
    const now = new Date().toISOString();
    const project = CreationProjectSchema.parse({
      id: "proj-p0-sec",
      name: "Security test",
      goal: "Block unsafe bpyScript",
      workspaceKinds: ["modeling"],
      createdAt: now,
      updatedAt: now,
    });
    const task = PlanTaskRecordSchema.parse({
      id: "t-unsafe",
      planId: "p-1",
      projectId: project.id,
      planRevision: 1,
      title: "unsafe bpy",
      objective: "test",
      workspaceKind: "modeling",
      capability: "modeling.generate_glb",
      parameters: {
        bpyScript: "import subprocess\nsubprocess.run(['whoami'])\n",
      },
      outputSpec: { kind: "model_3d" },
      status: "running",
      attemptCount: 1,
      createdAt: now,
      updatedAt: now,
    });
    await expect(
      blenderBpyModelingModule.generateGlb({
        repoRoot,
        dataRoot: workDir,
        root: workDir,
        temporaryGlbPath: path.join(workDir, "out.glb"),
        presetGlb: () => {
          throw new Error("unused");
        },
        taskContext: {
          repoRoot,
          dataRoot: workDir,
          project,
          task,
          attempt: {
            attemptId: "att-1",
            projectId: project.id,
            planId: "p-1",
            planRevision: 1,
            taskId: task.id,
            attemptNumber: 1,
            ownerId: "test",
            executorId: "modeling",
            status: "running",
            summary: "",
            inputHashes: {},
            outputArtifactIds: [],
            checkIds: [],
            stagingDir: workDir,
            selectionReasons: [],
            startedAt: now,
          },
          workDir,
          inputsDir: workDir,
          stagingDir: workDir,
          inputArtifacts: {},
          signal: new AbortController().signal,
        },
      }),
    ).rejects.toThrow(/failed pre-execution verification/i);
    expect(fs.existsSync(path.join(workDir, "provider-script.py"))).toBe(false);
  });

  it("strips secret host env vars in sanitizeWorkerEnv / runModelingTool subprocesses", async () => {
    const prevSecret = process.env.AGENTFORGE_TEST_API_KEY;
    process.env.AGENTFORGE_TEST_API_KEY = "super-secret-value";
    try {
      const clean = sanitizeWorkerEnv({ PYTHONDONTWRITEBYTECODE: "1" });
      expect(clean.AGENTFORGE_TEST_API_KEY).toBeUndefined();

      const workDir = makeTempDir("af-p0-env-");
      const now = new Date().toISOString();
      const project = CreationProjectSchema.parse({
        id: "proj-p0-env",
        name: "Env sanitization test",
        goal: "Strip secrets",
        workspaceKinds: ["modeling"],
        createdAt: now,
        updatedAt: now,
      });
      const task = PlanTaskRecordSchema.parse({
        id: "t-env",
        planId: "p-1",
        projectId: project.id,
        planRevision: 1,
        title: "env check",
        objective: "env check",
        workspaceKind: "modeling",
        capability: "modeling.generate_glb",
        parameters: {},
        outputSpec: { kind: "model_3d" },
        status: "running",
        attemptCount: 1,
        createdAt: now,
        updatedAt: now,
      });
      const out = await runModelingTool(
        {
          filename: process.execPath,
          args: ["-e", "console.log(process.env.AGENTFORGE_TEST_API_KEY ?? 'MISSING')"],
          resolvedPath: process.execPath,
        },
        [],
        {
          repoRoot,
          dataRoot: workDir,
          project,
          task,
          attempt: {
            attemptId: "att-env",
            projectId: project.id,
            planId: "p-1",
            planRevision: 1,
            taskId: task.id,
            attemptNumber: 1,
            ownerId: "test",
            executorId: "modeling",
            status: "running",
            summary: "",
            inputHashes: {},
            outputArtifactIds: [],
            checkIds: [],
            stagingDir: workDir,
            selectionReasons: [],
            startedAt: now,
          },
          workDir,
          inputsDir: workDir,
          stagingDir: workDir,
          inputArtifacts: {},
          signal: new AbortController().signal,
        },
      );
      expect(out.trim()).toBe("MISSING");
    } finally {
      if (prevSecret === undefined) delete process.env.AGENTFORGE_TEST_API_KEY;
      else process.env.AGENTFORGE_TEST_API_KEY = prevSecret;
    }
  });

  it("enforces security/determinism, chained action.fcurves, guard accuracy, and 16-bit/unsupported PNG warnings across python_ast and ts_fallback", () => {
    const unsafeCode = [
      "import subprocess",
      "import socket",
      "import urllib.request",
      "import random",
      "import bpy",
      "x = eval('1+1')",
      "os.system('echo hi')",
      "shutil.rmtree('tmp')",
      "bpy.ops.wm.save_as_mainfile(filepath='../escape.blend')",
      "val = random.random()",
      "fc = obj.animation_data.action.fcurves",
    ].join("\n");

    const tsSecurity = scanBlenderSecurityIssues(unsafeCode);
    expect(tsSecurity.some((i) => i.code === "SECURITY_FORBIDDEN_IMPORT")).toBe(true);
    expect(tsSecurity.some((i) => i.code === "SECURITY_FORBIDDEN_CALL")).toBe(true);
    expect(tsSecurity.some((i) => i.code === "SECURITY_DYNAMIC_EXEC")).toBe(true);
    expect(tsSecurity.some((i) => i.code === "SECURITY_UNSAFE_SAVE_PATH")).toBe(true);
    expect(
      tsSecurity.some((i) => i.code === "DETERMINISM_UNSEEDED_RANDOM" && i.severity === "warning"),
    ).toBe(true);

    // Benign Blender shader socket variable names MUST NOT false-positive.
    const benignSocketCode = [
      "def wire(tree, bsdf):",
      "    socket = bsdf.inputs['Base Color']",
      "    socket.default_value = (1, 0, 0, 1)",
      "    return socket",
    ].join("\n");
    expect(scanBlenderSecurityIssues(benignSocketCode)).toEqual([]);

    const tmp = makeTempDir("af-p0-verify-");
    const pyCheck = verifyBlenderScript({
      scriptCode: unsafeCode,
      repoRoot,
    });
    expect(pyCheck.ok).toBe(false);
    expect(pyCheck.verifierEngine).toBe("python_ast");
    expect(
      pyCheck.deprecatedApiIssues.some((i) => i.code === "BLENDER_5_LAYERED_ACTION_FCURVES"),
    ).toBe(true);
    expect(pyCheck.deprecatedApiIssues.some((i) => i.code === "SECURITY_FORBIDDEN_IMPORT")).toBe(
      true,
    );
    expect(pyCheck.deprecatedApiIssues.some((i) => i.code === "SECURITY_DYNAMIC_EXEC")).toBe(true);
    expect(pyCheck.deprecatedApiIssues.some((i) => i.code === "SECURITY_UNSAFE_SAVE_PATH")).toBe(
      true,
    );
    expect(pyCheck.deprecatedApiIssues.some((i) => i.code === "DETERMINISM_UNSEEDED_RANDOM")).toBe(
      true,
    );

    // Guard check must NOT false-positive on single-letter substring overlap inside AST dumps.
    const guardRegression = verifyBlenderScript({
      scriptCode: [
        "import bpy",
        "v = hasattr(bpy.context.scene, 'compositing_node_group')",
        "if value > 0:",
        '    bpy.context.scene.node_tree.nodes.new("CompositorNodeComposite")',
      ].join("\n"),
      repoRoot,
    });
    expect(guardRegression.ok).toBe(false);
    expect(
      guardRegression.blockingIssues.some((b) => b.includes("BLENDER_53_REMOVED_COMPOSITE_NODE")),
    ).toBe(true);

    // 16-bit PNG near-black detection via pure stdlib python_ast verifier (if ffmpeg available).
    const black16 = path.join(tmp, "black16.png");
    const ff = spawnSync(
      "ffmpeg",
      [
        "-y",
        "-f",
        "lavfi",
        "-i",
        "color=c=0x000000:s=32x32:d=1",
        "-pix_fmt",
        "rgb48be",
        "-frames:v",
        "1",
        black16,
      ],
      { windowsHide: true, stdio: "ignore" },
    );
    if (ff.status === 0 && fs.existsSync(black16)) {
      const check16 = verifyBlenderScript({
        scriptCode: "import bpy\n",
        framePaths: [black16],
        repoRoot,
      });
      expect(check16.ok).toBe(false);
      expect(check16.frameChecks[0]?.isNearBlack).toBe(true);
    }

    // Truncated PNG chunk must emit a warning instead of crashing or silently passing.
    const corruptPng = path.join(tmp, "trunc.png");
    const badBuf = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.from([0x00, 0x00, 0x00, 0x20]), // claims 32 bytes
      Buffer.from("IHDR"),
      Buffer.from([1, 2, 3, 4]), // truncated
    ]);
    fs.writeFileSync(corruptPng, badBuf);
    const truncCheck = verifyBlenderScript({
      scriptCode: "import bpy\n",
      framePaths: [corruptPng],
      repoRoot,
    });
    expect(truncCheck.ok).toBe(false);
    expect(truncCheck.frameChecks[0]?.warnings.some((w) => /truncated|corrupt/i.test(w))).toBe(
      true,
    );
  });

  it("reports the fallback activeExecutorId and executorKind on Blender worker success and failure", async () => {
    const dataRoot = makeTempDir("af-p0-fb-");
    const cfgPath = path.join(dataRoot, "resources/registry/agentforge.resources.json");
    fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        schemaVersion: 5,
        mode: "headless_pluggable",
        executors: {
          "mock-primary": {
            enabled: true,
            kind: "codex_cli",
            binary: "mock-primary",
            tier: "high",
            maxConcurrency: 2,
            capabilities: [],
            recommendedRoles: ["blender_scene_coder"],
            notes: "",
            extraArgs: [],
          },
          "mock-fallback": {
            enabled: true,
            kind: "claude_cli",
            binary: "mock-fallback",
            tier: "high",
            maxConcurrency: 2,
            capabilities: [],
            recommendedRoles: ["blender_scene_coder"],
            notes: "",
            extraArgs: [],
          },
        },
        roles: {
          workers: {
            enabled: true,
            slots: {
              blender_scene_coder: {
                enabled: true,
                primary: "mock-primary",
                fallback: "mock-fallback",
                adapters: [
                  { executorId: "mock-primary", enabled: true },
                  { executorId: "mock-fallback", enabled: true },
                ],
                candidates: [
                  { executorId: "mock-primary", enabled: true },
                  { executorId: "mock-fallback", enabled: true },
                ],
                skills: ["3d-blender-modeling"],
                maxConcurrency: 2,
                timeoutSec: 30,
              },
            },
          },
        },
      }),
    );

    const makeMockRegistry = (scriptText: string): RoleExecutorRegistry => {
      const reg = new RoleExecutorRegistry();
      const primary: RoleExecutorPlugin = {
        kind: "codex_cli",
        supportsMultimodal: false,
        supportsZeroMcp: true,
        supportsStructuredJson: true,
        async executeDirect() {
          return { ok: false, stdout: "", exitCode: 1, error: "primary failed" };
        },
        parseOutput: ({ stdout }) => ({ rawStdout: stdout, text: stdout }),
        classifyError: () => null,
      };
      const fallback: RoleExecutorPlugin = {
        kind: "claude_cli",
        supportsMultimodal: false,
        supportsZeroMcp: true,
        supportsStructuredJson: true,
        async executeDirect(req) {
          fs.mkdirSync(path.join(req.workDir, "output"), { recursive: true });
          fs.writeFileSync(path.join(req.workDir, "output", "scene.py"), scriptText, "utf8");
          return { ok: true, stdout: '{"summary":"ok"}', exitCode: 0 };
        },
        parseOutput: ({ stdout }) => ({ rawStdout: stdout, text: stdout }),
        classifyError: () => null,
      };
      reg.register(primary);
      reg.register(fallback);
      return reg;
    };

    const okRes = await dispatchBlenderSceneWorker({
      repoRoot,
      dataRoot,
      configPath: cfgPath,
      sceneId: "fb_ok",
      brief: "fallback ok",
      smokeRender: false,
      maxSelfRepairs: 0,
      executorRegistry: makeMockRegistry("import bpy\nprint('ok')\n"),
    });
    expect(okRes.ok).toBe(true);
    expect(okRes.selectedExecutorId).toBe("mock-fallback");
    expect(okRes.executorKind).toBe("claude_cli");

    const failRes = await dispatchBlenderSceneWorker({
      repoRoot,
      dataRoot,
      configPath: cfgPath,
      sceneId: "fb_fail",
      brief: "fallback fail",
      smokeRender: false,
      maxSelfRepairs: 0,
      executorRegistry: makeMockRegistry("import subprocess\n"),
    });
    expect(failRes.ok).toBe(false);
    expect(failRes.selectedExecutorId).toBe("mock-fallback");
    expect(failRes.executorKind).toBe("claude_cli");
  });

  it("reports active root configPath in modeling_env(info), accepts placement='lower'/screenImagePath, and validates driver options", async () => {
    const dataRoot = makeTempDir("af-p0-mcp-");
    const srv = createModelingMcpServer({ repoRoot, dataRoot });
    const client = new Client({ name: "p0-mod-closure-test", version: "1.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([srv.server.connect(st), client.connect(ct)]);
    try {
      const infoRes = await client.callTool({
        name: "modeling_env",
        arguments: { action: "info" },
      });
      const info = JSON.parse((infoRes.content as Array<{ text: string }>)[0]!.text) as {
        configPath: string;
        sourceMode?: string;
      };
      expect(path.resolve(info.configPath)).toBe(
        path.resolve(repoRoot, "resources/registry/agentforge.resources.json"),
      );
      expect(info.sourceMode).toBe("root_single_source");

      const { tools } = await client.listTools();
      const renderTool = tools.find((t) => t.name === "render_studio_still")!;
      const props = (renderTool.inputSchema as { properties?: Record<string, { enum?: string[] }> })
        .properties;
      expect(props?.placement?.enum).toContain("lower");
      expect(props?.screenImagePath).toBeDefined();

      // entryMode must be forwarded into director entry-context.json
      const dirRes = await client.callTool({
        name: "modeling_ideation",
        arguments: {
          action: "dispatch_director",
          projectId: "proj-entry-mode",
          directorMode: "ideation",
          entryMode: "direct_refine",
          brief: "Precision machined enclosure 80x40x20mm",
          dryRun: true,
        },
      });
      const dirData = JSON.parse((dirRes.content as Array<{ text: string }>)[0]!.text) as {
        isolatedWorkDir: string;
      };
      const entryCtx = JSON.parse(
        fs.readFileSync(path.join(dirData.isolatedWorkDir, "context/entry-context.json"), "utf8"),
      ) as { entryMode?: string };
      expect(entryCtx.entryMode).toBe("direct_refine");
    } finally {
      await client.close();
      await srv.server.close();
      defaultPlatformConfigContext.reset();
    }

    await expect(
      blenderToolDriver.invoke?.(
        { id: "blender-3d", enabled: true },
        { action: "render_product_studio", args: {} },
      ),
    ).rejects.toThrow(/requires inputGlbPath, outputPngPath, and hdriPath/);

    const adapter = new ModelingDomainAdapter({ repoRoot, dataRoot });
    expect(adapter).toBeDefined();
  });

  it("closes dag-cross-domain-3d-to-video-and-game with actual video.render_final, video.verify_qc, and game.godot.headless_check tasks", () => {
    const tpl = BUILT_IN_PLAN_TEMPLATES.find(
      (item) => item.id === "dag-cross-domain-3d-to-video-and-game",
    );
    expect(tpl).toBeDefined();
    const caps = new Set(tpl!.tasks.map((t) => t.capability));
    expect(caps.has("modeling.generate_glb")).toBe(true);
    expect(caps.has("video.import_model_showcase")).toBe(true);
    expect(caps.has("video.render_final")).toBe(true);
    expect(caps.has("video.verify_qc")).toBe(true);
    expect(caps.has("game.godot.scaffold")).toBe(true);
    expect(caps.has("game.godot.import_asset")).toBe(true);
    expect(caps.has("game.godot.headless_check")).toBe(true);

    const qcTask = tpl!.tasks.find((t) => t.capability === "video.verify_qc")!;
    expect(qcTask.dependsOn).toContain("stage2a2-video-render");
    expect(qcTask.inputArtifacts).toEqual([
      { artifactId: "stage2a2-video-render", alias: "video", required: true },
    ]);

    const godotCheckTask = tpl!.tasks.find((t) => t.capability === "game.godot.headless_check")!;
    expect(godotCheckTask.dependsOn).toContain("stage3b-godot-import-glb");
  });
});
