import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { verifyBlenderScript } from "../../domains/modeling/src/blenderVerify.js";
import { dispatchBlenderSceneWorkers } from "../../domains/modeling/src/blenderWorker.js";
import { dispatchHtmlShowcaseWorkerBatch } from "../../domains/modeling/src/htmlShowcaseWorker.js";
import {
  createModelingHandlers,
  createModelingMcpServer,
} from "../../domains/modeling/src/mcp/server.js";
import {
  blenderModelingCommand,
  probeModelingTool,
} from "../../domains/modeling/src/providerRegistry.js";
import {
  auditHtmlOfflineBundle,
  buildHtmlShowcase,
  verifyHtmlShowcaseWebgl,
} from "../../domains/modeling/src/shared/htmlShowcase.js";
import {
  generateParityStarterShowcaseTs,
  loadModelingParityManifest,
  ModelingParityManifestSchema,
} from "../../domains/modeling/src/shared/modelingParity.js";
import {
  recordModelingRoleProvenance,
  renderSceneViaDriver,
  renderSequenceViaDriver,
} from "../../domains/modeling/src/shared/modelingService.js";
import { formatBlenderExecutionGuidance } from "../../domains/modeling/src/shared/promptBridge.js";
import { runModelingQc, showModelingQc } from "../../domains/modeling/src/shared/qc.js";
import { buildModelingReport } from "../../domains/modeling/src/shared/report.js";
import { createGatewayMcpServer, type GatewayDomain } from "../../gateway/src/server.js";
import { findBrowserExecutable } from "../../platform/config/envCheck.js";
import { defaultPlatformConfigContext } from "../../platform/config/runtimeContext.js";
import {
  ModelingPromptSpecSchema,
  PlatformVisualEvidenceBundleSchema,
} from "../../platform/contracts/index.js";
import { RoleExecutorRegistry } from "../../platform/executors/plugin.js";
import { defaultBrainGatePort } from "../../platform/roles/index.js";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const tmpDirs: string[] = [];

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

async function connectInMemory(server: McpServer) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "wave4-test-client", version: "1.0.0" });
  await client.connect(clientTransport);
  return client;
}

function writeMinimalRadianceHdr(filePath: string): void {
  // Valid 4x2 uncompressed Radiance RGBE .hdr image for Three.js RGBELoader/PMREM verification
  const header = "#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y 2 +X 4\n";
  const pixels = Buffer.alloc(4 * 2 * 4);
  for (let i = 0; i < 8; i++) {
    pixels[i * 4 + 0] = 180;
    pixels[i * 4 + 1] = 195;
    pixels[i * 4 + 2] = 215;
    pixels[i * 4 + 3] = 130;
  }
  fs.writeFileSync(filePath, Buffer.concat([Buffer.from(header, "ascii"), pixels]));
}

function readGlbJson(filePath: string): Record<string, unknown> {
  const buf = fs.readFileSync(filePath);
  const jsonLength = buf.readUInt32LE(12);
  return JSON.parse(buf.subarray(20, 20 + jsonLength).toString("utf8")) as Record<string, unknown>;
}

const hasBlender = probeModelingTool("blender-3d", blenderModelingCommand()).available;
const hasChromium = Boolean(findBrowserExecutable());

afterEach(() => {
  defaultPlatformConfigContext.reset();
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Modeling Wave 4: Gateway Bridge, Async Jobs, Assembly/Parity & Live E2E QC", () => {
  it("Gateway supports single-tool schema discovery, argsJson nested arrays, null-array diagnostics, and keeps Gateway <=800 & Modeling <3500 tokens", async () => {
    let receivedArgs: Record<string, unknown> | undefined;
    const gw = createGatewayMcpServer({
      repoRoot,
      spawnDomainChild: async (domain: GatewayDomain) => {
        const childServer = new McpServer({ name: `mock-${domain}`, version: "0.1.0" });
        childServer.registerTool(
          "author_batch",
          {
            description: "Batch tool accepting nested object arrays",
            inputSchema: z.object({
              tasks: z.array(z.object({ sceneId: z.string(), brief: z.string() })),
              projectDir: z.string().optional(),
            }),
          },
          async (args) => {
            receivedArgs = args as Record<string, unknown>;
            return {
              content: [
                { type: "text", text: JSON.stringify({ ok: true, count: args.tasks.length }) },
              ],
            };
          },
        );
        childServer.registerTool(
          "other_tool",
          { description: "Another tool", inputSchema: z.object({ id: z.string().optional() }) },
          async () => ({ content: [{ type: "text", text: "{}" }] }),
        );
        const childClient = await connectInMemory(childServer);
        return {
          client: childClient,
          async close() {
            await childClient.close().catch(() => {});
            await childServer.close().catch(() => {});
          },
        };
      },
    });

    const modData = makeTmpDir("af-mod-tok-");
    const modSrv = createModelingMcpServer({ repoRoot, dataRoot: modData });
    const gwClient = await connectInMemory(gw.server);
    const modClient = await connectInMemory(modSrv.server);

    try {
      // 1. Token budgets strictly maintained
      const { tools: gwTools } = await gwClient.listTools();
      expect(gwTools.length).toBe(4);
      const gwTok = Math.round(
        (Buffer.byteLength(JSON.stringify(gwTools), "utf8") +
          Buffer.byteLength(gwClient.getInstructions() ?? "", "utf8")) /
          4,
      );
      expect(gwTok).toBeLessThanOrEqual(800);

      const { tools: modTools } = await modClient.listTools();
      expect(modTools.length).toBe(11);
      const modTok = Math.round(Buffer.byteLength(JSON.stringify(modTools), "utf8") / 4);
      expect(modTok).toBeLessThan(3500);

      // 2. Single-tool discovery automatically returns full inputSchema for that exact tool
      const singleRes = await gwClient.callTool({
        name: "domain_discover",
        arguments: { domain: "modeling", tool: "author_batch" },
      });
      const singleJson = JSON.parse((singleRes.content as Array<{ text: string }>)[0]!.text);
      expect(singleJson.toolCount).toBe(1);
      expect(singleJson.tools[0].name).toBe("author_batch");
      expect(singleJson.tools[0].inputSchema).toBeDefined();

      // 3. argsJson safely preserves nested object arrays
      const callRes = await gwClient.callTool({
        name: "domain_call",
        arguments: {
          domain: "modeling",
          tool: "author_batch",
          projectDir: "/tmp/proj",
          argsJson: JSON.stringify({
            tasks: [
              { sceneId: "body", brief: "Sculpt bodywork" },
              { sceneId: "wheels", brief: "Build forged wheels" },
            ],
          }),
        },
      });
      expect(callRes.isError).not.toBe(true);
      expect(receivedArgs?.projectDir).toBe("/tmp/proj");
      const receivedTasks = (receivedArgs?.tasks ?? []) as Array<{ sceneId: string }>;
      expect(receivedTasks.map((t) => t.sceneId)).toEqual(["body", "wheels"]);

      // 4. Null items inside array args produce clear actionable argsJson guidance
      const nullRes = await gwClient.callTool({
        name: "domain_call",
        arguments: {
          domain: "modeling",
          tool: "author_batch",
          args: { tasks: [null] },
        },
      });
      expect(nullRes.isError).toBe(true);
      expect((nullRes.content as Array<{ text: string }>)[0]!.text).toContain("argsJson");
    } finally {
      await gwClient.close();
      await modClient.close();
      await gw.server.close();
      await modSrv.server.close();
    }
  });

  it("normalizes ModelingPromptSpec aliases, formats & stages assemblyContract, and relaxes visual review previousIssues", () => {
    const parsed = ModelingPromptSpecSchema.parse({
      domain: "modeling",
      subjectTruth: "Widebody mid-engine supercar on wet coastal tarmac",
      dimensionsMm: { length: 4560, width: 2020, height: 1170 },
      views: ["front", "rear", "3/4"],
      bakePolicy: {
        required: true,
        resolution: 2048,
        maps: ["baseColor", "normal", "roughness", "metallic", "ao", "clearcoat", "emissive"],
      },
      assemblyContract: {
        forwardAxis: "+X",
        upAxis: "Z",
        groundDatumZ: 0,
        sharedDatums: { wheelbaseHalfM: 1.385, trackFrontHalfM: 0.858 },
        closureChecklist: ["Watertight wheel-well liners", "Closed underbody floorpan"],
        modules: [
          {
            moduleId: "car_body",
            role: "Class-A monocoque bodywork",
            polycountBudget: 65000,
            ownedParts: ["HeroBody_Monocoque", "TailLamp_FullWidth_RedLED"],
            forbiddenParts: ["WetTire", "OrangeRedCaliper"],
          },
        ],
      },
    });
    expect(parsed.dimensionsMm).toEqual([4560, 2020, 1170]);
    expect(parsed.views).toEqual(["front", "back", "three_quarter"]);
    expect(parsed.bakePolicy?.maps).toHaveLength(7);

    const guidance = formatBlenderExecutionGuidance({ path: "compiled-spec.json", spec: parsed });
    expect(guidance).toContain("Locked assembly contract");
    expect(guidance).toContain("forwardAxis = +X");
    expect(guidance).toContain("Watertight wheel-well liners");
    expect(guidance).toContain("car_body");

    // 450-char previous issue passes cleanly under relaxed 600-char ceiling
    const longIssue = `supercar_bodywork: ${"x".repeat(420)}`;
    const evidence = PlatformVisualEvidenceBundleSchema.parse({
      domain: "modeling",
      projectId: "proj-01",
      previousIssues: [longIssue],
    });
    expect(evidence.previousIssues[0]).toBe(longIssue);
  });

  it("recovers valid partial Blender worker output on timeout, records failed provenance outcomes, and flags AST warnings without blocking", async () => {
    const workRoot = makeTmpDir("af-w4-recovery-");
    const projectDir = path.join(workRoot, "proj");
    const dataRoot = path.join(workRoot, "data");
    fs.mkdirSync(path.join(projectDir, "prompts"), { recursive: true });
    fs.mkdirSync(path.join(projectDir, "outputs"), { recursive: true });

    const compiledSpecPath = path.join(projectDir, "prompts", "compiled-spec.json");
    fs.writeFileSync(
      compiledSpecPath,
      JSON.stringify(
        {
          domain: "modeling",
          spec: {
            domain: "modeling",
            subjectTruth: "Rainy supercar",
            assemblyContract: {
              forwardAxis: "+X",
              upAxis: "Z",
              groundDatumZ: 0,
              modules: [{ moduleId: "mod_body", role: "Bodywork", polycountBudget: 60000 }],
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const fakeRegistry = new RoleExecutorRegistry();
    fakeRegistry.register({
      kind: "deterministic_local",
      supportsMultimodal: false,
      supportsZeroMcp: true,
      supportsStructuredJson: true,
      async executeDirect(req) {
        // Verify assembly-contract.json was staged in context/
        const contractFile = path.join(req.workDir, "context", "assembly-contract.json");
        expect(fs.existsSync(contractFile)).toBe(true);
        // Write valid scene.py right before timing out
        const outDir = path.join(req.workDir, "output");
        fs.mkdirSync(outDir, { recursive: true });
        fs.writeFileSync(
          path.join(outDir, "scene.py"),
          "import random\nrandom.seed(42)\nx = 1\n",
          "utf8",
        );
        return {
          ok: false,
          exitCode: 124,
          stdout: "",
          stderr: "Executor 'mock_timeout_exec' timed out after 300s.",
          error: "Executor 'mock_timeout_exec' timed out after 300s.",
        };
      },
      parseOutput: ({ stdout }) => ({ rawStdout: stdout, text: stdout }),
      classifyError: () => null,
    });

    const cfgPath = path.join(workRoot, "plugins.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        schemaVersion: 3,
        mode: "headless_pluggable",
        executors: {
          mock_timeout_exec: {
            kind: "deterministic_local",
            enabled: true,
            tier: "high",
            extraArgs: [],
          },
        },
        roles: {
          workers: {
            enabled: true,
            lastUsed: {
              concurrency: 1,
              allocationSet: [{ slotIndex: 0, adapterId: "mock_timeout_exec" }],
            },
            slots: {
              blender_scene_coder: {
                enabled: true,
                primary: "mock_timeout_exec",
                adapters: [{ executorId: "mock_timeout_exec", enabled: true }],
                candidates: [{ executorId: "mock_timeout_exec", enabled: true }],
                skills: ["3d-blender-modeling"],
                maxConcurrency: 1,
                timeoutSec: 30,
              },
            },
          },
        },
      }),
      "utf8",
    );

    const outScript = path.join(projectDir, "outputs", "mod_body.py");
    const batch = await dispatchBlenderSceneWorkers({
      repoRoot,
      dataRoot,
      configPath: cfgPath,
      executorRegistry: fakeRegistry,
      tasks: [
        {
          sceneId: "mod_body",
          brief: "Build body",
          outputScriptPath: outScript,
          compiledSpecPath,
        },
      ],
      smokeRender: false,
    });
    expect(batch.results[0]!.ok).toBe(false);
    expect(batch.results[0]!.partialOutputRecovered).toBe(true);
    expect(fs.existsSync(outScript)).toBe(true);
    expect(batch.results[0]!.deliveredFiles).toContain(fs.realpathSync(outScript));

    // Role provenance outcome tracking & report rendering
    const timedOutEntry = defaultBrainGatePort.evaluateRoleDispatchGate({
      role: "worker",
      roleInstance: "modeling_html_showcase_coder",
      action: "render_studio_still(author_html_showcase)",
      roleEnabled: true,
      readyExecutorIds: ["codex-cli"],
      usedPlatformRole: true,
      outcome: "timed_out",
      executorId: "codex-cli",
      runId: "1-showcase_01",
    }).provenance;
    const fallbackEntry = defaultBrainGatePort.evaluateRoleDispatchGate({
      role: "worker",
      roleInstance: "modeling_html_showcase_coder",
      action: "render_studio_still(build_html_showcase)",
      roleEnabled: true,
      readyExecutorIds: ["codex-cli"],
      usedPlatformRole: false,
      failedRunId: "1-showcase_01",
      bypassReason: "Timed out twice at 240s; authored directly by Orchestrator.",
    }).provenance;
    recordModelingRoleProvenance(projectDir, timedOutEntry);
    recordModelingRoleProvenance(projectDir, fallbackEntry);
    fs.writeFileSync(path.join(projectDir, "outputs", "demo.mp4"), Buffer.from("fake-mp4"));

    const built = buildModelingReport({ projectDir, projectId: "proj-prov" });
    expect(built.report.roleProvenance?.failedPlatformRoleCount).toBe(1);
    expect(built.report.roleProvenance?.justifiedFallbackCount).toBe(1);
    expect(built.report.roleProvenance?.downgraded).toBe(false);
    expect(built.report.artifacts.some((a) => a.kind === "render_video")).toBe(true);
    const md = fs.readFileSync(built.reportMarkdownPath, "utf8");
    expect(md).toContain("failed platform role: 1");
    expect(md).toContain("platform\\_role (timed\\_out)");

    // AST & TS fallback non-blocking warnings
    const riskyPy = [
      "import bpy",
      "mat = bpy.data.materials.new('M')",
      "mat.node_tree.nodes.new('ShaderNodeVolumeScatter')",
      "mesh.color_attributes.new(name='Col', type='FLOAT_COLOR', domain='CORNER')",
      "bpy.ops.export_scene.gltf(filepath='out.glb', export_format='GLB')",
    ].join("\n");
    for (const forceTsFallback of [false, true]) {
      const report = verifyBlenderScript({ scriptCode: riskyPy, repoRoot, forceTsFallback });
      expect(report.ok).toBe(true);
      const codes = report.deprecatedApiIssues.map((i) => i.code);
      expect(codes).toContain("CYCLES_VOLUME_SCATTER_PERF_RISK");
      expect(codes).toContain("GLTF_MISSING_VERTEX_COLOR_EXPORT");
    }
  });

  it("supports async role jobs via modeling_project(role_job_list/status/wait/cancel) and stages parity starter in HTML worker", async () => {
    const workRoot = makeTmpDir("af-w4-async-");
    const projectDir = path.join(workRoot, "proj");
    const dataRoot = path.join(workRoot, "data");
    fs.mkdirSync(projectDir, { recursive: true });

    const parityPath = path.join(projectDir, "parity-manifest.json");
    const parity = ModelingParityManifestSchema.parse({
      resolution: { width: 1280, height: 720 },
      fps: 30,
      world: { hdriPath: "sky.hdr", strength: 1.2, rotationDegZ: -28 },
      cameras: [
        {
          name: "HeroCam",
          active: true,
          lensMm: 36,
          sensorWidthMm: 36,
          vFovDeg: 31.42,
          clipStart: 0.05,
          clipEnd: 500,
          positionThree: [4.7, 0.44, -4.25],
          targetThree: [0.48, 0.32, -0.3],
        },
      ],
    });
    fs.writeFileSync(parityPath, JSON.stringify(parity, null, 2), "utf8");

    // Stage HTML showcase worker dryRun and confirm starter-showcase.ts + parity-manifest.json exist
    const cfgPath = path.join(workRoot, "plugins.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        schemaVersion: 3,
        mode: "headless_pluggable",
        executors: {
          "codex-cli": { kind: "codex_cli", enabled: true, tier: "high", extraArgs: [] },
        },
        roles: {
          workers: {
            enabled: true,
            lastUsed: {
              concurrency: 1,
              allocationSet: [{ slotIndex: 0, adapterId: "codex-cli" }],
            },
            slots: {
              modeling_html_showcase_coder: {
                enabled: true,
                primary: "codex-cli",
                adapters: [{ executorId: "codex-cli", enabled: true }],
                candidates: [{ executorId: "codex-cli", enabled: true }],
                skills: ["3d-webgl-html-showcase"],
                maxConcurrency: 1,
                timeoutSec: 30,
              },
            },
          },
        },
      }),
      "utf8",
    );
    const htmlDry = await dispatchHtmlShowcaseWorkerBatch({
      repoRoot,
      dataRoot,
      configPath: cfgPath,
      dryRun: true,
      stageOnDryRun: true,
      tasks: [
        { id: "showcase_01", objective: "Build rainy car viewer", parityManifestPath: parityPath },
      ],
    });
    const ctxDir = path.join(htmlDry.results[0]!.workerDir, "context");
    expect(fs.existsSync(path.join(ctxDir, "parity-manifest.json"))).toBe(true);
    expect(fs.existsSync(path.join(ctxDir, "starter-showcase.ts"))).toBe(true);

    // Exercise async role job lifecycle via Modeling handlers
    const ctx = createModelingHandlers({ repoRoot, dataRoot, configPath: cfgPath });
    try {
      const badScript = path.join(projectDir, "missing.py");
      const started = (
        await ctx.handlers.render_studio_still!({
          action: "render_scene",
          async: true,
          projectId: "async-proj",
          projectDir,
          scriptPath: badScript,
        })
      ).data as { async: boolean; jobId: string; status: string };
      expect(started.async).toBe(true);
      expect(started.jobId).toBeTruthy();

      const waited = (
        await ctx.handlers.modeling_project!({
          action: "role_job_wait",
          jobId: started.jobId,
          timeoutMs: 10_000,
        })
      ).data as {
        completed: boolean;
        jobs: Array<{ jobId: string; status: string; error?: string }>;
      };
      expect(waited.completed).toBe(true);
      expect(waited.jobs[0]!.jobId).toBe(started.jobId);
      expect(waited.jobs[0]!.status).toBe("failed");

      const status = (
        await ctx.handlers.modeling_project!({ action: "role_job_status", jobId: started.jobId })
      ).data as { jobId: string; status: string };
      expect(status.status).toBe("failed");

      const listed = (
        await ctx.handlers.modeling_project!({ action: "role_job_list", projectId: "async-proj" })
      ).data as { count: number; jobs: Array<{ jobId: string }> };
      expect(listed.count).toBeGreaterThanOrEqual(1);
      expect(listed.jobs.some((j) => j.jobId === started.jobId)).toBe(true);

      // Offline HTML audit helper catches CDN links while ignoring standard XHTML namespace
      const cleanAudit = auditHtmlOfflineBundle(
        `<html xmlns="http://www.w3.org/1999/xhtml"><svg xmlns="http://www.w3.org/2000/svg"></svg></html>`,
      );
      expect(cleanAudit.offlineClean).toBe(true);
      const dirtyAudit = auditHtmlOfflineBundle(
        `<script src="https://cdn.example.com/three.min.js"></script>`,
      );
      expect(dirtyAudit.offlineClean).toBe(false);
      expect(dirtyAudit.externalUrls).toEqual(["https://cdn.example.com/three.min.js"]);
    } finally {
      ctx.close();
    }
  });

  it.skipIf(!hasBlender)(
    "live Blender 5.3 + FFmpeg + Chromium E2E: exports COLOR_0 GLB + parity.json, resumes sequence + MP4 QC + grounding QC, and verifies multi-preset offline HTML showcase",
    async () => {
      const workRoot = makeTmpDir("af-w4-live-");
      const projectDir = path.join(workRoot, "proj");
      fs.mkdirSync(path.join(projectDir, "outputs"), { recursive: true });
      fs.mkdirSync(path.join(projectDir, "renders"), { recursive: true });

      // Tiny fast Blender scene grounded exactly at Z=0.000m with vertex color 'Col' + planar_reflector + animated camera
      const sceneScript = path.join(projectDir, "mini_scene.py");
      fs.writeFileSync(
        sceneScript,
        `import bpy
import math
bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene
scene.frame_start = 1
scene.frame_end = 3
scene.render.fps = 30
bpy.ops.mesh.primitive_cube_add(size=1.0, location=(0.0, 0.0, 0.5))
cube = bpy.context.active_object
cube.name = "HeroBlock"
mat = bpy.data.materials.new("mat_hero")
mat.use_nodes = True
bsdf = mat.node_tree.nodes.get("Principled BSDF")
bsdf.inputs["Base Color"].default_value = (0.7, 0.76, 0.85, 1.0)
bsdf.inputs["Metallic"].default_value = 0.85
bsdf.inputs["Roughness"].default_value = 0.2
cube.data.materials.append(mat)
bpy.ops.mesh.primitive_plane_add(size=3.0, location=(0.0, 1.8, 0.002))
puddle = bpy.context.active_object
puddle.name = "HeroPuddleMirror"
puddle["planar_reflector"] = True
ca = puddle.data.color_attributes.new(name="Col", type="FLOAT_COLOR", domain="CORNER")
puddle.data.color_attributes.active_color = ca
for idx in range(len(ca.data)):
    ca.data[idx].color = (1.0, 1.0, 1.0, 1.0)
cam_data = bpy.data.cameras.new("HeroCam")
cam_data.lens = 36.0
cam_data.sensor_width = 36.0
cam = bpy.data.objects.new("HeroCam", cam_data)
scene.collection.objects.link(cam)
scene.camera = cam
target = bpy.data.objects.new("FocusEmpty", None)
target.location = (0.0, 0.0, 0.5)
scene.collection.objects.link(target)
c = cam.constraints.new("TRACK_TO")
c.target = target
c.track_axis = "TRACK_NEGATIVE_Z"
c.up_axis = "UP_Y"
for f, pos in ((1, (3.2, 2.4, 1.1)), (3, (2.6, 2.8, 1.4))):
    cam.location = pos
    cam.keyframe_insert("location", frame=f)
ld = bpy.data.lights.new("Key", type="SUN")
ld.energy = 3.0
lo = bpy.data.objects.new("Key", ld)
lo.rotation_euler = (0.6, 0.0, 0.7)
scene.collection.objects.link(lo)
`,
        "utf8",
      );

      const glbPath = path.join(projectDir, "outputs", "mini.glb");
      const parityPath = path.join(projectDir, "outputs", "parity-manifest.json");
      const blendPath = path.join(projectDir, "outputs", "mini.blend");
      const stillDir = path.join(projectDir, "renders", "still");

      // 1. Render keyframe + export GLB (JPEG 92 + COLOR_0) + parity-manifest.json + .blend
      const sceneRes = await renderSceneViaDriver({
        repoRoot,
        projectDir,
        projectId: "w4-live",
        scriptPath: sceneScript,
        outDir: stillDir,
        frames: [1],
        width: 320,
        height: 180,
        samples: 8,
        engine: "EEVEE",
        exportGlbPath: glbPath,
        exportParityPath: parityPath,
        saveBlendPath: blendPath,
        glbImageFormat: "JPEG",
        glbImageQuality: 92,
      });
      expect(sceneRes.ok).toBe(true);
      expect(sceneRes.renderedFrames.length).toBe(1);
      expect(fs.existsSync(glbPath)).toBe(true);
      expect(fs.existsSync(parityPath)).toBe(true);
      expect(sceneRes.minZ).toBeCloseTo(0.0, 2);

      // Verify COLOR_0 exported in GLB
      const glbDoc = readGlbJson(glbPath);
      const meshes = (glbDoc.meshes ?? []) as Array<{
        primitives?: Array<{ attributes?: Record<string, number> }>;
      }>;
      const hasColor0 = meshes.some((m) =>
        (m.primitives ?? []).some((p) => p.attributes?.COLOR_0 !== undefined),
      );
      expect(hasColor0).toBe(true);

      // Verify parity manifest matches schema with exact vFOV, trajectory, and planarReflector
      const loadedParity = loadModelingParityManifest(parityPath);
      expect(loadedParity).toBeDefined();
      expect(loadedParity!.cameras[0]!.name).toBe("HeroCam");
      expect(loadedParity!.cameras[0]!.vFovDeg).toBeCloseTo(31.42, 1);
      expect(loadedParity!.cameras[0]!.trajectoryThree?.length).toBeGreaterThanOrEqual(2);
      expect(loadedParity!.planarReflectors?.[0]?.meshName).toBe("HeroPuddleMirror");
      expect(loadedParity!.planarReflectors?.[0]?.hasVertexColorMask).toBe(true);

      // 2. Render 3-frame sequence from saved .blend, then test --resume skip + MP4 encode
      const seqDir = path.join(projectDir, "renders", "seq");
      const mp4Path = path.join(projectDir, "outputs", "mini_3f.mp4");
      const seq1 = await renderSequenceViaDriver({
        repoRoot,
        projectDir,
        projectId: "w4-live",
        blendPath,
        outDir: seqDir,
        frameStart: 1,
        frameEnd: 3,
        width: 320,
        height: 180,
        samples: 4,
        engine: "EEVEE",
        resume: false,
      });
      expect(seq1.ok).toBe(true);
      expect(seq1.renderedFrames.length).toBe(3);

      const seq2 = await renderSequenceViaDriver({
        repoRoot,
        projectDir,
        projectId: "w4-live",
        blendPath,
        outDir: seqDir,
        frameStart: 1,
        frameEnd: 3,
        width: 320,
        height: 180,
        samples: 4,
        engine: "EEVEE",
        resume: true,
        encodeMp4Path: mp4Path,
        fps: 30,
      });
      expect(seq2.ok).toBe(true);
      expect(seq2.renderedFrames.length).toBe(0);
      expect(seq2.skippedFrames.length).toBe(3);
      expect(seq2.encodedMp4Path).toBe(mp4Path);
      expect(seq2.videoProbe?.nbFrames).toBe(3);

      // 3. Run Modeling QC: grounding Z=0 + exact 3-frame MP4 check + staleness detection
      const qcPass = runModelingQc({
        projectDir,
        projectId: "w4-live",
        glbPath,
        expectedGroundZ: 0,
        groundTolerance: 0.02,
        videoPath: mp4Path,
        expectedDurationSec: 0.1,
        expectedFps: 30,
      });
      expect(qcPass.state).toBe("passed");
      expect(qcPass.checks.find((c) => c.id === "glb_grounding_check")?.verdict).toBe("passed");
      expect(qcPass.checks.find((c) => c.id === "rendered_video_qc")?.verdict).toBe("passed");
      expect(showModelingQc(projectDir).effectiveState).toBe("passed");

      // Mismatched duration fails blocking
      const qcFail = runModelingQc({
        projectId: "w4-live",
        videoPath: mp4Path,
        expectedDurationSec: 10.0,
        expectedFps: 30,
      });
      expect(qcFail.state).toBe("failed");
      expect(qcFail.checks.find((c) => c.id === "rendered_video_qc")?.verdict).toBe("failed");

      // 4. Build real offline HTML showcase from starter + HDRI + parity + Cycles still & verify in real Chromium
      if (hasChromium) {
        const hdrPath = path.join(projectDir, "sky.hdr");
        writeMinimalRadianceHdr(hdrPath);
        const entryTs = path.join(projectDir, "showcase.ts");
        fs.writeFileSync(entryTs, generateParityStarterShowcaseTs(loadedParity), "utf8");
        const htmlPath = path.join(projectDir, "outputs", "mini_showcase.html");
        const builtHtml = await buildHtmlShowcase({
          repoRoot,
          projectDir,
          projectId: "w4-live",
          entryScriptPath: entryTs,
          outputHtmlPath: htmlPath,
          glbPath,
          hdriPath: hdrPath,
          parityManifestPath: parityPath,
          cyclesStills: [{ label: "Cycles f001", path: sceneRes.renderedFrames[0]! }],
          minify: true,
        });
        expect(builtHtml.ok).toBe(true);
        expect(builtHtml.offlineClean).toBe(true);
        expect(builtHtml.externalUrls).toEqual([]);
        expect(builtHtml.embeddedHdriBytes).toBeGreaterThan(0);
        expect(builtHtml.embeddedStillCount).toBe(1);

        const paritySheet = path.join(projectDir, "renders", "parity_sheet.png");
        const webgl = await verifyHtmlShowcaseWebgl({
          repoRoot,
          projectDir,
          htmlPath,
          outputDir: path.join(projectDir, "renders", "webgl_qa"),
          width: 640,
          height: 360,
          sampleDelaysMs: [400, 900],
          requireOffline: true,
          presetIds: ["HeroCam"],
          cyclesComparePairs: [
            { cyclesImagePath: sceneRes.renderedFrames[0]!, presetId: "HeroCam" },
          ],
          paritySheetPath: paritySheet,
        });
        expect(webgl.ok).toBe(true);
        expect(webgl.webglAvailable).toBe(true);
        expect(webgl.offlineClean).toBe(true);
        expect(webgl.presetScreenshots?.HeroCam).toBeTruthy();
        expect(fs.existsSync(paritySheet)).toBe(true);
      }
    },
    120_000,
  );
});
