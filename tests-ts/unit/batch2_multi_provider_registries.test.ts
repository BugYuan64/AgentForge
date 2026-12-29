import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import {
  AUDIO_TTS_RESOURCE_SET_ID,
  buildProceduralGlbBox,
  createDefaultModelingProviderRegistry,
  createDefaultPlatformRuntime,
  IMAGE_REFERENCE_RESOURCE_SET_ID,
  ModelingDomainAdapter,
  type ModelingProviderModule,
  videoResourceSets,
} from "../../adapters/index.js";
import { createMediaMcpServer } from "../../domains/video/src/mcp/server.js";
import {
  buildDefaultPluginRegistry,
  loadOrCreatePluginRegistry,
  syncActiveToolchain,
} from "../../domains/video/src/shared/pluginRegistry.js";
import {
  createDefaultTtsProviderRegistry,
  type TtsProviderModule,
} from "../../domains/video/src/shared/ttsRegistry.js";
import { VideoWorkspace } from "../../domains/video/src/shared/workspace.js";
import { QcVerifier } from "../../domains/video/src/video-code/qc.js";
import { VideoRenderer } from "../../domains/video/src/video-code/renderer.js";
import { ResourceDisabledError } from "../../platform/config/runtimeContext.js";
import { CreationProjectSchema } from "../../platform/contracts/index.js";

const REPO_ROOT = process.cwd();
const tempDirs: string[] = [];

function makeTempDir(prefix = "vc-b2-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function parseToolJson(result: unknown): Record<string, unknown> {
  const content = (result as { content?: Array<{ text?: string }> } | undefined)?.content;
  const first = content?.[0];
  return JSON.parse(first?.text ?? "{}") as Record<string, unknown>;
}

afterEach(() => {
  loadOrCreatePluginRegistry(REPO_ROOT, undefined, { skipProbes: true });
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Batch 2: TtsProviderRegistry, ModelingProviderRegistry & Symmetric ResourceSet Projection", () => {
  it("routes independent TTS modules, enforces ResourceDisabledError, and registers a synthetic 4th TTS provider zero-invasively", async () => {
    const registry = createDefaultTtsProviderRegistry();
    expect(registry.list().map((m) => m.id)).toEqual(["edge-tts", "kokoro-local", "openai-tts"]);
    expect(() => registry.register(registry.get("edge-tts")!)).toThrow(/Duplicate TTS provider/);

    const config = buildDefaultPluginRegistry(REPO_ROOT);
    for (const slot of config.audioTools) {
      if (slot.id === "edge-tts") slot.enabled = true;
      if (slot.id === "kokoro-local") slot.enabled = true;
      if (slot.id === "openai-tts") slot.enabled = false;
    }
    syncActiveToolchain(config);

    // Explicit provider resolution
    expect(registry.resolveProvider(config, "deterministic").name).toBe("deterministic");
    expect(registry.resolveProvider(config, "edge-tts").name).toBe("edge-tts");
    expect(registry.resolveProvider(config, "kokoro-local", { repoRoot: REPO_ROOT }).name).toBe(
      "kokoro-local",
    );

    // Auto-selection prioritizes kokoro-local (120) over edge-tts (110)
    expect(registry.resolveProvider(config).name).toBe("kokoro-local");

    // Disabled openai-tts must throw ResourceDisabledError("audioTools", "openai-tts")
    expect(() => registry.resolveProvider(config, "openai-tts")).toThrow(ResourceDisabledError);
    try {
      registry.resolveProvider(config, "openai-tts");
    } catch (error) {
      expect(error).toBeInstanceOf(ResourceDisabledError);
      expect((error as ResourceDisabledError).category).toBe("audioTools");
      expect((error as ResourceDisabledError).resourceId).toBe("openai-tts");
    }

    // Zero-invasive registration of a synthetic 4th TTS provider
    const mockFishModule: TtsProviderModule = {
      id: "mock-fish-tts",
      toolId: "mock-fish-tts",
      name: "Mock Fish Speech TTS",
      description: "Synthetic 4th TTS provider verifying zero-invasive extensibility.",
      features: ["tts", "mock", "zero-shot-clone"],
      priority: 150,
      estimatedCost: "low",
      createProvider: () => ({
        name: "mock-fish-tts",
        async synthesize() {
          return {
            wavBuffer: Buffer.from("RIFF"),
            durationSec: 1.5,
          };
        },
      }),
    };
    registry.register(mockFishModule);
    const resolvedMock = registry.resolveProvider(config, "mock-fish-tts");
    expect(resolvedMock.name).toBe("mock-fish-tts");
    expect((await resolvedMock.synthesize("hello")).durationSec).toBe(1.5);

    // ResourceSet projection reflects all 4 modules and exact enabled states
    const resourceSet = registry.toResourceSet(config);
    expect(resourceSet.id).toBe(AUDIO_TTS_RESOURCE_SET_ID);
    const byId = new Map(resourceSet.providers.map((p) => [p.id, p]));
    expect(byId.get("edge-tts")?.enabled).toBe(true);
    expect(byId.get("kokoro-local")?.enabled).toBe(true);
    expect(byId.get("openai-tts")?.enabled).toBe(false);
    expect(byId.get("mock-fish-tts")?.enabled).toBe(true);

    // Runtime disabled check blocks even when config slot was enabled
    for (const slot of config.audioTools) {
      if (slot.id === "edge-tts") slot.enabled = false;
    }
    syncActiveToolchain(config);
    for (const slot of config.audioTools) {
      if (slot.id === "edge-tts") slot.enabled = true;
    }
    expect(() => registry.resolveProvider(config, "edge-tts")).toThrow(ResourceDisabledError);
  });

  it("enforces ResourceDisabledError in MCP sync_audio_timeline for disabled TTS and succeeds with deterministic", async () => {
    const dataRoot = makeTempDir("vc-b2-mcp-tts-");
    const pluginsPath = path.join(dataRoot, "plugins.json");
    const config = buildDefaultPluginRegistry(REPO_ROOT);
    for (const slot of config.audioTools) {
      if (slot.id === "openai-tts") slot.enabled = false;
    }
    fs.writeFileSync(pluginsPath, JSON.stringify(config, null, 2), "utf8");

    const { server } = createMediaMcpServer({
      repoRoot: REPO_ROOT,
      dataRoot,
      legacyPluginsConfigPath: pluginsPath,
    });
    const client = new Client({ name: "b2-test-client", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const created = await client.callTool({
        name: "media_project",
        arguments: {
          action: "create",
          projectId: "tts_b2_demo",
          name: "TTS Batch 2 Demo",
          templateId: "tpl-motion-poster",
          creationMode: "direct_generate",
        },
      });
      expect(created.isError).toBeFalsy();

      const blocked = await client.callTool({
        name: "audio_manage",
        arguments: {
          action: "sync_timeline",
          projectId: "tts_b2_demo",
          ttsToolId: "openai-tts",
          compact: true,
        },
      });
      expect(blocked.isError).toBe(true);
      const blockedPayload = parseToolJson(blocked);
      expect(blockedPayload.code).toBe("RESOURCE_DISABLED");

      const allowed = await client.callTool({
        name: "audio_manage",
        arguments: {
          action: "sync_timeline",
          projectId: "tts_b2_demo",
          ttsToolId: "deterministic",
          compact: true,
        },
      });
      expect(allowed.isError).toBeFalsy();
      const allowedPayload = parseToolJson(allowed);
      expect(allowedPayload.ok).toBe(true);
      expect(Array.isArray(allowedPayload.syncedShots)).toBe(true);
      expect((allowedPayload.syncedShots as Array<unknown>).length).toBeGreaterThanOrEqual(1);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("splits modeling providers into ModelingProviderRegistry, blocks disabled tools, and runs a synthetic 4th provider end-to-end", async () => {
    const registry = createDefaultModelingProviderRegistry();
    expect(registry.list().map((m) => m.providerId)).toEqual([
      "builtin-procedural",
      "blender-bpy",
      "sculta-parametric",
    ]);
    expect(() => registry.register(registry.get("builtin-procedural")!)).toThrow(
      /Duplicate modeling provider/,
    );
    expect(registry.inferProviderId({ bpyScript: "import bpy" })).toBe("blender-bpy");
    expect(registry.inferProviderId({ scultaScript: "box(1,1,1)" })).toBe("sculta-parametric");
    expect(registry.inferProviderId({ source: "procedural" })).toBe("builtin-procedural");

    // Verify disabled blender-3d and sculta-mcp throw ResourceDisabledError & report disabled probes
    const config = buildDefaultPluginRegistry(REPO_ROOT);
    for (const tool of config.modelingTools) {
      if (tool.id === "blender-3d" || tool.id === "sculta-mcp") tool.enabled = false;
    }
    syncActiveToolchain(config);

    const probes = registry.probeAllTools({ repoRoot: REPO_ROOT });
    expect(probes.find((p) => p.toolId === "blender-3d")?.available).toBe(false);
    expect(probes.find((p) => p.toolId === "sculta-mcp")?.available).toBe(false);
    expect(probes.find((p) => p.toolId === "blender-3d")?.detail).toMatch(/disabled/i);
    expect(probes.find((p) => p.toolId === "sculta-mcp")?.detail).toMatch(/disabled/i);

    const dataRoot = makeTempDir("vc-b2-modeling-");
    const adapter = new ModelingDomainAdapter({
      repoRoot: REPO_ROOT,
      dataRoot,
      providerRegistry: registry,
    });
    const now = new Date().toISOString();
    const project = CreationProjectSchema.parse({
      id: "modeling_b2_demo",
      name: "Modeling Batch 2 Demo",
      goal: "Verify ModelingProviderRegistry",
      workspaceKinds: ["modeling"],
      createdAt: now,
      updatedAt: now,
    });

    await expect(
      adapter.executeTask({
        repoRoot: REPO_ROOT,
        dataRoot,
        workDir: dataRoot,
        project,
        task: {
          id: "t_blender",
          planId: "plan_1",
          projectId: project.id,
          title: "Blender",
          objective: "Should fail when disabled",
          workspaceKind: "modeling",
          capability: "modeling.generate_glb",
          executorPolicy: { mode: "adapter", providerId: "blender-bpy" },
          parameters: { bpyScript: "print('hi')", outputFilename: "b.glb" },
          outputSpec: { kind: "model_3d" },
          budget: { timeoutSec: 30, maxRetries: 0 },
          checks: [],
        } as never,
        attempt: { attemptId: "att_1" } as never,
        stagingDir: path.join(dataRoot, "stage-blender"),
        inputsDir: path.join(dataRoot, "inputs-blender"),
        inputArtifacts: {},
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(ResourceDisabledError);

    await expect(
      adapter.executeTask({
        repoRoot: REPO_ROOT,
        dataRoot,
        workDir: dataRoot,
        project,
        task: {
          id: "t_sculta",
          planId: "plan_1",
          projectId: project.id,
          title: "Sculta",
          objective: "Should fail when disabled",
          workspaceKind: "modeling",
          capability: "modeling.generate_glb",
          executorPolicy: { mode: "adapter", providerId: "sculta-parametric" },
          parameters: { scultaScript: "box(1,1,1)", outputFilename: "s.glb" },
          outputSpec: { kind: "model_3d" },
          budget: { timeoutSec: 30, maxRetries: 0 },
          checks: [],
        } as never,
        attempt: { attemptId: "att_2" } as never,
        stagingDir: path.join(dataRoot, "stage-sculta"),
        inputsDir: path.join(dataRoot, "inputs-sculta"),
        inputArtifacts: {},
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(ResourceDisabledError);

    // Zero-invasive registration of a synthetic 4th modeling provider (mock-cad-provider)
    const mockCadModule: ModelingProviderModule = {
      providerId: "mock-cad-provider",
      name: "Mock CAD Provider",
      description: "Synthetic 4th modeling provider testing zero-invasive adapter routing.",
      features: ["cad", "mock", "parametric"],
      outputKinds: ["model_3d"],
      requiredTools: [],
      priority: 130,
      estimatedCost: "low",
      matchesParameters: (params) => typeof params.cadScript === "string",
      probeTools: () => [],
      async generateGlb({ temporaryGlbPath }) {
        fs.writeFileSync(
          temporaryGlbPath,
          buildProceduralGlbBox({ name: "MockCadPart", size: [2, 1, 1] }),
          { flag: "wx" },
        );
        return { logs: "mock-cad-provider synthesized GLB" };
      },
    };
    registry.register(mockCadModule);
    expect(registry.inferProviderId({ cadScript: "part(2,1,1)" })).toBe("mock-cad-provider");

    // End-to-end execution through createDefaultPlatformRuntime without editing modelingAdapter.ts
    const videoWorkspace = new VideoWorkspace(dataRoot);
    const runtime = createDefaultPlatformRuntime({
      repoRoot: REPO_ROOT,
      dataRoot,
      videoWorkspace,
      renderer: new VideoRenderer(videoWorkspace, { repoRoot: REPO_ROOT }),
      qcVerifier: new QcVerifier(videoWorkspace),
      modelingProviderRegistry: registry,
      getPluginRegistryConfig: () => config,
    });
    try {
      runtime.workspaces.ensureProjectWorkspaces(project);
      const { plan } = runtime.planService.createPlan({
        projectId: project.id,
        title: "Custom CAD provider plan",
        activate: true,
        tasks: [
          {
            id: "cad_gen",
            title: "Generate CAD GLB",
            objective: "Route to mock-cad-provider via ModelingProviderRegistry",
            workspaceKind: "modeling",
            capability: "modeling.generate_glb",
            executorPolicy: {
              mode: "adapter",
              resourceSetId: "modeling.generate_model",
              requiredFeatures: ["cad"],
            },
            parameters: { cadScript: "part(2,1,1)", outputFilename: "cad_part.glb" },
            outputSpec: { kind: "model_3d" },
            checks: [{ checkerId: "modeling.glb_verify", required: true }],
          },
        ],
      });
      const settled = await runtime.coordinator.runPlanUntilSettled(plan.id, {
        pollMs: 10,
        timeoutMs: 10_000,
      });
      expect(settled.plan.status).toBe("completed");
      const attempt = runtime.store.listAttempts({ planId: plan.id })[0]!;
      expect(attempt.providerId).toBe("mock-cad-provider");
      expect(attempt.status).toBe("succeeded");
      expect(attempt.selectionReasons.join(" ")).toContain("mock-cad-provider");
    } finally {
      await runtime.close();
    }
  });

  it("projects all 4 creative multi-provider sets symmetrically with live enabled updates and aligned WorkflowNodeRegistry bindings", async () => {
    // Keep videoResourceSets() aligned with its 6 core sets (image.render_template moved solely to Image domain)
    expect(videoResourceSets().map((set) => set.id)).toEqual([
      "video.generate_clip",
      "video.render_output",
      "video.image",
      "video.compose",
      "video.audio_analysis",
      "video.manim",
    ]);

    const dataRoot = makeTempDir("vc-b2-projection-");
    const liveConfig = buildDefaultPluginRegistry(REPO_ROOT);
    for (const img of liveConfig.imageProviders) {
      img.enabled = img.id === "external-brain-image-gen" || img.id === "agy-image";
    }
    for (const audio of liveConfig.audioTools) {
      if (audio.id === "edge-tts" || audio.id === "kokoro-local") audio.enabled = true;
      if (audio.id === "openai-tts") audio.enabled = false;
    }
    for (const mod of liveConfig.modelingTools) {
      if (mod.id === "blender-3d") mod.enabled = true;
      if (mod.id === "sculta-mcp") mod.enabled = false;
    }
    syncActiveToolchain(liveConfig);

    const videoWorkspace = new VideoWorkspace(dataRoot);
    const runtime = createDefaultPlatformRuntime({
      repoRoot: REPO_ROOT,
      dataRoot,
      videoWorkspace,
      renderer: new VideoRenderer(videoWorkspace, { repoRoot: REPO_ROOT }),
      qcVerifier: new QcVerifier(videoWorkspace),
      getPluginRegistryConfig: () => liveConfig,
    });

    try {
      const sets = runtime.resourceSets.describe();
      const setById = new Map(sets.map((s) => [s.id, s]));

      // 1. image.generate_reference
      const imageSet = setById.get(IMAGE_REFERENCE_RESOURCE_SET_ID);
      expect(imageSet).toBeDefined();
      expect(Object.fromEntries(imageSet!.providers.map((p) => [p.id, p.enabled]))).toEqual({
        "muse-image": false,
        "external-brain-image-gen": true,
        "agy-image": true,
        "codex-image": false,
        "comfyui-mcp": false,
      });

      // 2. audio.tts_synthesize
      const ttsSet = setById.get(AUDIO_TTS_RESOURCE_SET_ID);
      expect(ttsSet).toBeDefined();
      expect(Object.fromEntries(ttsSet!.providers.map((p) => [p.id, p.enabled]))).toEqual({
        "edge-tts": true,
        "kokoro-local": true,
        "openai-tts": false,
      });

      // 3. modeling.generate_model
      const modelingSet = setById.get("modeling.generate_model");
      expect(modelingSet).toBeDefined();
      expect(Object.fromEntries(modelingSet!.providers.map((p) => [p.id, p.enabled]))).toEqual({
        "builtin-procedural": true,
        "blender-bpy": true,
        "sculta-parametric": false,
      });

      // 4. game.godot.*
      expect(setById.has("game.godot.scaffold")).toBe(true);

      // 5. WorkflowNodeRegistry alignment
      const imageNode = runtime.workflowNodes.get("node.image.select_provider");
      const ttsNode = runtime.workflowNodes.get("node.audio.select_tts");
      expect(imageNode?.resourceSetId).toBe(IMAGE_REFERENCE_RESOURCE_SET_ID);
      expect(ttsNode?.resourceSetId).toBe(AUDIO_TTS_RESOURCE_SET_ID);
      expect(setById.has(imageNode!.resourceSetId!)).toBe(true);
      expect(setById.has(ttsNode!.resourceSetId!)).toBe(true);

      // 6. Live runtime enabled mutation immediately reflects without restarting runtime
      const comfy = liveConfig.imageProviders.find((p) => p.id === "comfyui-mcp")!;
      comfy.enabled = true;
      const openaiTts = liveConfig.audioTools.find((p) => p.id === "openai-tts")!;
      openaiTts.enabled = true;
      syncActiveToolchain(liveConfig);

      const refreshed = new Map(runtime.resourceSets.describe().map((s) => [s.id, s]));
      expect(
        refreshed
          .get(IMAGE_REFERENCE_RESOURCE_SET_ID)
          ?.providers.find((p) => p.id === "comfyui-mcp")?.enabled,
      ).toBe(true);
      expect(
        refreshed.get(AUDIO_TTS_RESOURCE_SET_ID)?.providers.find((p) => p.id === "openai-tts")
          ?.enabled,
      ).toBe(true);
    } finally {
      await runtime.close();
    }
  });
});
