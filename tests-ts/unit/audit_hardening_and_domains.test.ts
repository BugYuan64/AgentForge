import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildProceduralGlbBox,
  createDefaultPlatformRuntime,
  gameResourceSets,
  modelingResourceSets,
  VideoDomainAdapter,
  videoResourceSets,
} from "../../adapters/index.js";
import { allDomainTools } from "../../domains/video/src/shared/contracts/index.js";
import {
  loadOrCreatePluginRegistry,
  patchPluginRegistry,
  validatePluginRegistryConfig,
} from "../../domains/video/src/shared/pluginRegistry.js";
import { VideoWorkspace } from "../../domains/video/src/shared/workspace.js";
import { QcVerifier } from "../../domains/video/src/video-code/qc.js";
import { VideoRenderer } from "../../domains/video/src/video-code/renderer.js";
import { runPreflightCheck } from "../../domains/video/src/workers/preflight.js";
import { loadRootPluginRegistry } from "../../platform/config/index.js";
import { CreationProjectSchema } from "../../platform/contracts/index.js";
import { normalizePlatformRelativePath } from "../../platform/core/paths.js";
import { buildSafeSpawnInvocation } from "../../platform/executors/processUtils.js";
import {
  BUILT_IN_PLAN_TEMPLATES,
  seedBuiltInPlanTemplates,
} from "../../platform/orchestration/planTemplates.js";

const repoRoot = path.resolve(process.cwd());
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

describe("Audit Hardening, 4-Domain Completeness & Preflight/Config Contracts", () => {
  it("blocks explicit _workerCommand in default production runtime and enforces Windows path & spawn safety", async () => {
    const dataRoot = makeTempDir("vc-audit-rce-");
    const videoWorkspace = new VideoWorkspace(dataRoot);
    const baseCfg = loadRootPluginRegistry(repoRoot, { hydrateContext: false }).config;
    const runtime = createDefaultPlatformRuntime({
      repoRoot,
      dataRoot,
      videoWorkspace,
      renderer: new VideoRenderer(videoWorkspace, { repoRoot }),
      qcVerifier: new QcVerifier(videoWorkspace),
      getPluginRegistryConfig: () => ({
        ...baseCfg,
        workers: { ...baseCfg.workers, enabled: true },
      }),
    });
    try {
      const now = new Date().toISOString();
      const project = runtime.workspaces.ensureProjectWorkspaces(
        CreationProjectSchema.parse({
          id: "audit-rce",
          name: "Audit RCE Guard",
          goal: "Verify _workerCommand cannot execute arbitrary OS commands in production",
          workspaceKinds: ["custom"],
          createdAt: now,
          updatedAt: now,
        }),
      );
      const { plan } = runtime.planService.createPlan({
        projectId: project.id,
        title: "Reject explicit command",
        activate: true,
        tasks: [
          {
            id: "bad-worker",
            title: "Attempt explicit command injection",
            workspaceKind: "custom",
            capability: "custom.report",
            objective: "Must fail before spawning",
            executorPolicy: { mode: "worker" },
            parameters: {
              _workerCommand: { command: process.execPath, args: ["-e", "process.exit(0)"] },
            },
            outputSpec: { kind: "report", autoAccept: false },
            budget: { maxAttempts: 1 },
          },
        ],
      });
      const settled = await runtime.coordinator.runPlanUntilSettled(plan.id, {
        pollMs: 25,
        timeoutMs: 10_000,
      });
      expect(settled.tasks[0]?.status).toBe("failed");
      expect(settled.tasks[0]?.lastError).toMatch(/'_workerCommand' is disabled/i);
    } finally {
      await runtime.close();
    }

    // Path security: platform relative paths now reject NUL, colons, trailing dots, and Windows reserved names
    expect(() => normalizePlatformRelativePath("CON.txt")).toThrow(/Invalid path segment/);
    expect(() => normalizePlatformRelativePath("nested/nul")).toThrow(/Invalid path segment/);
    expect(() => normalizePlatformRelativePath("bad:name.txt")).toThrow(/Disallowed characters/);
    expect(() => normalizePlatformRelativePath("bad\0name.txt")).toThrow(/Disallowed characters/);

    // Windows safe batch invocation rejects newlines and quotes metacharacters cleanly
    const safe = buildSafeSpawnInvocation("tool.cmd", ["hello", "%PATH%"]);
    if (process.platform === "win32") {
      expect(safe.windowsVerbatimArguments).toBe(true);
      expect(safe.args.slice(0, 4)).toEqual(["/d", "/v:off", "/s", "/c"]);
      expect(safe.args[4]).toContain("%%cd:~,%PATH%%cd:~,%");
      expect(() => buildSafeSpawnInvocation("tool.cmd", ["bad\narg"])).toThrow(/one line/);
    }
  });

  it("recursively rejects plaintext secrets anywhere in plugin config and supports ID-based mergeMode", () => {
    const dir = makeTempDir("vc-audit-plugins-");
    const cfgRelativePath = "resources/registry/agentforge.resources.json";
    const cfgPath = path.join(dir, cfgRelativePath);
    fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
    fs.copyFileSync(path.join(repoRoot, cfgRelativePath), cfgPath);
    const loaded = loadOrCreatePluginRegistry(repoRoot, cfgPath, { skipProbes: true });
    const baseToolCount = allDomainTools(loaded.config).length;
    expect(baseToolCount).toBeGreaterThanOrEqual(10);

    // Recursive secret scanner catches nested secrets in args/url/notes
    expect(() =>
      validatePluginRegistryConfig({
        ...loaded.config,
        modelingTools: loaded.config.modelingTools.map((m, idx) =>
          idx === 0 ? { ...m, args: ["--token", "github_pat_1234567890abcdefghijklmno"] } : m,
        ),
      }),
    ).toThrow(/Refusing plaintext secret/);

    // ID-based mergeMode preserves untouched tools when updating a single tool
    const patched = patchPluginRegistry(repoRoot, cfgPath, {
      mergeMode: "merge",
      userApprovedEnableToggle: true,
      approvalNote: "test",
      gameTools: [
        {
          id: "godot",
          name: "Godot 4.x Custom",
          category: "game_engine",
          enabled: true,
          required: false,
          command: "godot4",
          args: [],
          probeArgs: ["--version"],
          notes: "merged test",
        },
      ],
    });
    expect(allDomainTools(patched.config).length).toBe(baseToolCount);
    expect(patched.config.mediaTools.find((t) => t.id === "ffmpeg")).toBeDefined();
    expect(patched.config.gameTools.find((t) => t.id === "godot")?.enabled).toBe(true);
  });

  it("wires chromium probing, upstream GLB material embedding, 4-domain resource sets, and all 7 executable DAG templates", async () => {
    const dataRoot = makeTempDir("vc-audit-domains-");
    const videoWorkspace = new VideoWorkspace(dataRoot);
    const renderer = new VideoRenderer(videoWorkspace, { repoRoot });
    const qcVerifier = new QcVerifier(videoWorkspace);
    const videoAdapter = new VideoDomainAdapter({
      repoRoot,
      dataRoot,
      videoWorkspace,
      renderer,
      qcVerifier,
    });
    const probe = videoAdapter.probe();
    expect(probe.tools.some((t) => t.toolId === "chromium")).toBe(true);
    expect(videoAdapter.capabilities().map((c) => c.capability)).toEqual(
      expect.arrayContaining([
        "video.analyze_audio",
        "video.render_manim",
        "video.render_still",
        "video.render_final",
      ]),
    );
    expect(videoAdapter.capabilities().map((c) => c.capability)).not.toContain(
      "image.render_template",
    );

    // Resource sets cover modeling (7 sets), video (6 sets), and game (6 sets with godot_check_report)
    expect(modelingResourceSets().map((s) => s.id)).toEqual([
      "modeling.generate_model",
      "modeling.apply_material",
      "modeling.render_still",
      "modeling.render_scene",
      "modeling.turntable",
      "modeling.convert",
      "modeling.qc",
    ]);
    expect(videoResourceSets().map((s) => s.id)).toEqual(
      expect.arrayContaining(["video.audio_analysis", "video.manim"]),
    );
    expect(videoResourceSets().map((s) => s.id)).not.toContain("image.typeset");
    const headlessSet = gameResourceSets().find((s) => s.id === "game.godot.logic_check");
    expect(headlessSet?.providers[0]?.outputKinds).toContain("godot_check_report");

    // Modeling upstream GLB material embedding works on a freshly generated procedural GLB
    const runtime = createDefaultPlatformRuntime({
      repoRoot,
      dataRoot,
      videoWorkspace,
      renderer,
      qcVerifier,
    });
    try {
      seedBuiltInPlanTemplates(runtime.store);
      const templates = runtime.store.listPlanTemplates();
      expect(templates.length).toBeGreaterThanOrEqual(7);
      expect(BUILT_IN_PLAN_TEMPLATES.map((t) => t.id)).toEqual(
        expect.arrayContaining([
          "dag-series-contact-sheet",
          "dag-tension-keyframe-hybrid",
          "dag-narrative-story-film",
          "dag-science-knowledge-explainer",
          "dag-3d-product-studio",
          "dag-godot-4-playable-slice",
          "dag-cross-domain-3d-to-video-and-game",
        ]),
      );

      // End-to-end modeling.generate_glb -> modeling.apply_material on upstream GLB
      const now = new Date().toISOString();
      const project = runtime.workspaces.ensureProjectWorkspaces(
        CreationProjectSchema.parse({
          id: "audit-3d-mat",
          name: "Upstream GLB Material Test",
          goal: "Apply catalog PBR material to upstream generated GLB",
          workspaceKinds: ["modeling"],
          createdAt: now,
          updatedAt: now,
        }),
      );
      const glbBuffer = buildProceduralGlbBox({ name: "Cube", size: [1, 1, 1] });
      const { artifact: inputGlb } = runtime.artifacts.registerDirectArtifact({
        projectId: project.id,
        kind: "model_3d",
        filename: "cube.glb",
        buffer: glbBuffer,
      });
      const { plan } = runtime.planService.createPlan({
        projectId: project.id,
        title: "Apply PBR material to upstream GLB",
        activate: true,
        tasks: [
          {
            id: "apply-mat",
            title: "Embed brushed metal PBR into upstream cube GLB",
            workspaceKind: "modeling",
            capability: "modeling.apply_material",
            objective: "Embed catalog PBR maps into staged cube.glb",
            inputArtifacts: [{ artifactId: inputGlb.id, alias: "model" }],
            parameters: { materialId: "brushed-metal", outputFilename: "cube-metal.glb" },
            outputSpec: { kind: "model_3d", autoAccept: true },
            checks: [{ checkerId: "modeling.glb_verify", required: true }],
            executorPolicy: { mode: "adapter" },
          },
        ],
      });
      const settled = await runtime.coordinator.runPlanUntilSettled(plan.id, {
        pollMs: 25,
        timeoutMs: 15_000,
      });
      expect(settled.plan.status).toBe("completed");
      expect(settled.tasks[0]?.status).toBe("succeeded");
      const outArtifact = settled.artifacts.find((a) => a.filename === "cube-metal.glb");
      expect(outArtifact?.verified).toBe(true);
      expect(outArtifact!.size).toBeGreaterThan(glbBuffer.length);
    } finally {
      await runtime.close();
    }

    // Domain-grouped preflight_check expands "image" and "modeling" cleanly
    const preflight = await runPreflightCheck({
      repoRoot,
      targets: ["image", "modeling"],
    });
    expect(preflight.results.map((r) => r.target)).toEqual(
      expect.arrayContaining(["chromium", "external-brain-image-gen", "blender-3d", "sculta-mcp"]),
    );
  });
});
