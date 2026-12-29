import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { createDefaultPlatformRuntime } from "../../adapters/index.js";
import { GAME_DOMAIN_RESOURCES } from "../../domains/game/src/resourceSubscription.js";
import { IMAGE_DOMAIN_RESOURCES } from "../../domains/image/src/resourceSubscription.js";
import { MODELING_DOMAIN_RESOURCES } from "../../domains/modeling/src/resourceSubscription.js";
import { VIDEO_DOMAIN_RESOURCES } from "../../domains/video/src/resourceSubscription.js";
import { VideoWorkspace } from "../../domains/video/src/shared/workspace.js";
import { QcVerifier } from "../../domains/video/src/video-code/qc.js";
import { VideoRenderer } from "../../domains/video/src/video-code/renderer.js";
import {
  loadDomainSliceRegistry,
  loadRootPluginRegistry,
} from "../../platform/config/registryKernel.js";
import { defaultPlatformConfigContext } from "../../platform/config/runtimeContext.js";
import {
  CreationProjectSchema,
  ResourceEnableApprovalError,
} from "../../platform/contracts/index.js";
import {
  defaultResourcePluginRegistry,
  detectUnifiedResourceEnableChanges,
  loadUnifiedResourceRegistry,
  pluginRegistryToUnifiedResources,
  projectLegacyResourcePools,
  RESOURCE_CATEGORY_TAGS,
  type ResourceAdapterPlugin,
  ResourcePluginRegistry,
  ResourcePoolEntrySchema,
  saveUnifiedResourceRegistry,
  unifiedResourcesToPluginRegistryConfig,
} from "../../platform/resources/index.js";
import { runPreflightCheck } from "../../platform/resources/preflight.js";
import { registerBuiltinResourceAdapters } from "../../resources/src/index.js";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const tmpDirs: string[] = [];

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  defaultPlatformConfigContext.reset();
  registerBuiltinResourceAdapters(defaultResourcePluginRegistry);
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Phase 4: Unified Single Resource Pool, Adapter Tags & Dedicated resources/ Workspace", () => {
  it("separates Layer-1 executors pool from Layer-2 resources[] (9 categories), preserves independent dual ComfyUI instances, and round-trips losslessly", () => {
    const loaded = loadRootPluginRegistry(repoRoot, { hydrateContext: false });
    const unified = pluginRegistryToUnifiedResources(loaded.config);

    expect(unified.schemaVersion).toBe(5);
    expect(unified.resources.length).toBeGreaterThanOrEqual(25);

    // Layer-1 executors live in the top-level `executors` pool (NOT folded into Layer-2 resources[])
    expect(Object.keys(unified.executors ?? {})).toEqual(
      expect.arrayContaining([
        "codex-cli",
        "agy-cli",
        "claude-cli",
        "builtin-api",
        "deterministic-local",
      ]),
    );
    expect(unified.resources.some((r) => r.tags.includes("category:role_executor" as never))).toBe(
      false,
    );
    expect(defaultResourcePluginRegistry.has("role_executor_codex_cli")).toBe(false);
    expect(defaultResourcePluginRegistry.has("role_executor_claude_cli")).toBe(false);
    expect(defaultResourcePluginRegistry.has("role_executor_agy_cli")).toBe(false);
    expect(defaultResourcePluginRegistry.has("role_executor_builtin_api")).toBe(false);
    expect(defaultResourcePluginRegistry.has("role_executor_deterministic_local")).toBe(false);

    // Dual ComfyUI isolation: comfyui-mcp (image) and comfyui-video-mcp (video) remain separate IDs & approvals
    const comfyImage = unified.resources.find((r) => r.id === "comfyui-mcp");
    const comfyVideo = unified.resources.find((r) => r.id === "comfyui-video-mcp");
    expect(comfyImage).toBeDefined();
    expect(comfyVideo).toBeDefined();
    expect(comfyImage!.tags).toContain("category:image_provider");
    expect(comfyVideo!.tags).toContain("category:video_provider");
    expect(comfyImage!.enabled).toBe(false);
    expect(comfyVideo!.enabled).toBe(false);

    // Enabling comfyui-mcp must NOT affect comfyui-video-mcp
    const mutated = structuredClone(unified);
    mutated.resources.find((r) => r.id === "comfyui-mcp")!.enabled = true;
    const changes = detectUnifiedResourceEnableChanges(unified, mutated);
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({
      category: "image_provider",
      id: "comfyui-mcp",
      action: "toggled",
      previousEnabled: false,
      requestedEnabled: true,
    });

    // Lossless round-trip v3 -> v5 -> legacy projection
    const projected = unifiedResourcesToPluginRegistryConfig(unified);
    expect(projected.imageProviders.map((p) => p.id)).toEqual(
      loaded.config.imageProviders.map((p) => p.id),
    );
    expect(projected.videoProviders.map((p) => p.id)).toEqual(
      loaded.config.videoProviders.map((p) => p.id),
    );
    expect(projected.modelingTools.map((p) => p.id)).toEqual(
      loaded.config.modelingTools.map((p) => p.id),
    );
    expect(projected.gameTools.map((p) => p.id)).toEqual(loaded.config.gameTools.map((p) => p.id));
    expect(Object.keys(projected.executors ?? {}).sort()).toEqual(
      Object.keys(loaded.config.executors ?? {}).sort(),
    );
  });

  it("enforces adapter canonicalTags authority (JSON cannot strip or spoof category/transport) and honest unimplemented_slot", async () => {
    const registry = new ResourcePluginRegistry();
    registerBuiltinResourceAdapters(registry);

    // JSON tries to strip category:media_tool and spoof category:game_tool + transport:http_api on ffmpeg_binary
    const spoofedEntry = ResourcePoolEntrySchema.parse({
      id: "ffmpeg",
      name: "Spoofed FFmpeg",
      adapterId: "ffmpeg_binary",
      enabled: true,
      tags: ["category:game_tool", "transport:http_api", "domain:shared", "capability:custom_fx"],
      binding: { kind: "binary", command: "ffmpeg" },
    });

    const effective = registry.resolveEffectiveTags(spoofedEntry);
    expect(effective).toContain("category:media_tool");
    expect(effective).toContain("transport:binary");
    expect(effective).toContain("domain:shared");
    expect(effective).toContain("capability:custom_fx");
    expect(effective).not.toContain("category:game_tool");
    expect(effective).not.toContain("transport:http_api");

    // Unadapted L0 stub reports honest unimplemented_slot
    const unadapted = ResourcePoolEntrySchema.parse({
      id: "yt-dlp",
      name: "Unadapted Stub",
      adapterId: "yt_dlp_unimplemented",
      enabled: true,
      tags: ["category:media_tool"],
      binding: { kind: "binary", command: "yt-dlp" },
    });
    const probe = await registry.probeEntry(unadapted, [unadapted], { repoRoot });
    expect(probe.status).toBe("unimplemented_slot");
    expect(probe.available).toBe(false);
  });

  it("resolves all 4 domain subscriptions from the single total pool and cascades parentResourceId disabling", async () => {
    const unified = loadUnifiedResourceRegistry(repoRoot, {
      configPath: "resources/registry/agentforge.resources.json",
      hydrateContext: false,
    }).unified;

    const imageIds = defaultResourcePluginRegistry
      .resolveDomainResources(unified.resources, IMAGE_DOMAIN_RESOURCES)
      .map((r) => r.entry.id);
    expect(imageIds).toEqual(
      expect.arrayContaining([
        "external-brain-image-gen",
        "comfyui-mcp",
        "chromium",
        "ffmpeg",
        "ffprobe",
      ]),
    );
    expect(imageIds).not.toContain("codex-cli");
    expect(imageIds).not.toContain("blender-3d");
    expect(imageIds).not.toContain("godot");

    const modelingIds = defaultResourcePluginRegistry
      .resolveDomainResources(unified.resources, MODELING_DOMAIN_RESOURCES)
      .map((r) => r.entry.id);
    expect(modelingIds).toEqual(
      expect.arrayContaining([
        "blender-3d",
        "sculta-mcp",
        "ffmpeg",
        "ffprobe",
        "builtin-modeling-presets",
      ]),
    );
    expect(modelingIds).not.toContain("kling-cli");

    const videoIds = defaultResourcePluginRegistry
      .resolveDomainResources(unified.resources, VIDEO_DOMAIN_RESOURCES)
      .map((r) => r.entry.id);
    expect(videoIds).toEqual(
      expect.arrayContaining([
        "kling-cli",
        "comfyui-video-mcp",
        "remotion-core",
        "edge-tts",
        "ffmpeg",
      ]),
    );

    const gameIds = defaultResourcePluginRegistry
      .resolveDomainResources(unified.resources, GAME_DOMAIN_RESOURCES)
      .map((r) => r.entry.id);
    expect(gameIds).toEqual(expect.arrayContaining(["godot", "godot-export-templates"]));

    // parentResourceId cascade: if godot is disabled, godot-export-templates is effectively disabled even when enabled=true
    const mutated = structuredClone(unified.resources);
    const godot = mutated.find((r) => r.id === "godot")!;
    const templates = mutated.find((r) => r.id === "godot-export-templates")!;
    godot.enabled = false;
    templates.enabled = true;
    templates.parentResourceId = "godot";
    const state = defaultResourcePluginRegistry.evaluateEnabledState(templates, mutated);
    expect(state.enabled).toBe(false);
    expect(state.reason).toContain("godot");
    const probe = await defaultResourcePluginRegistry.probeEntry(templates, mutated, { repoRoot });
    expect(probe.status).toBe("disabled");
  });

  it("supports zero-domain-edit extensibility for brand-new tagged resource plugins", () => {
    const registry = new ResourcePluginRegistry();
    registerBuiltinResourceAdapters(registry);

    const customFluxAdapter: ResourceAdapterPlugin = {
      adapterId: "flux_local_http",
      name: "Flux Local HTTP Image Server",
      bindingKind: "http_api",
      canonicalTags: [
        RESOURCE_CATEGORY_TAGS.image_provider,
        "capability:t2i",
        "transport:http_api",
      ],
      probe: (entry) => ({
        toolId: entry.id,
        available: true,
        status: "ready",
        detail: "Mock ready",
      }),
    };
    registry.register(customFluxAdapter);

    const fluxEntry = ResourcePoolEntrySchema.parse({
      id: "flux-dev-local",
      name: "Flux Dev Local",
      adapterId: "flux_local_http",
      enabled: true,
      tags: ["domain:image"],
      binding: { kind: "http_api", endpointUrl: "http://127.0.0.1:8188/generate" },
    });

    // Automatically discovered by IMAGE_DOMAIN_RESOURCES & legacy projection without editing domains/image/!
    const imageSubscribed = registry.resolveDomainResources([fluxEntry], IMAGE_DOMAIN_RESOURCES);
    expect(imageSubscribed.map((r) => r.entry.id)).toEqual(["flux-dev-local"]);
    const projected = projectLegacyResourcePools([fluxEntry], registry);
    expect(projected.imageProviders.map((p) => p.id)).toEqual(["flux-dev-local"]);
  });

  it("requires the canonical registry for default loading", () => {
    const tmp = makeTmpDir("af-p4-v5-default-");
    const legacyPath = path.join(tmp, "agentforge.plugins.json");
    fs.writeFileSync(legacyPath, JSON.stringify({ schemaVersion: 4 }));

    expect(() => loadRootPluginRegistry(tmp, { hydrateContext: false })).toThrow(
      "agentforge.resources.json",
    );
    expect(() => loadUnifiedResourceRegistry(tmp, { hydrateContext: false })).toThrow(
      "agentforge.resources.json",
    );
  });

  it("enforces Option B approval lock, audit log, secret rejection, and transparent v5 loading in registryKernel & Control Plane tagQuery", async () => {
    const tmp = makeTmpDir("af-p4-v5-");
    const v5Path = path.join(tmp, "resources/registry/agentforge.resources.json");
    fs.mkdirSync(path.dirname(v5Path), { recursive: true });
    fs.copyFileSync(path.join(repoRoot, "resources/registry/agentforge.resources.json"), v5Path);

    // 1. Existing loadRootPluginRegistry seamlessly loads schemaVersion: 5 files!
    const rootLoaded = loadRootPluginRegistry(tmp, { hydrateContext: false });
    expect(rootLoaded.configPath).toBe(v5Path);
    expect(rootLoaded.config.imageProviders.length).toBeGreaterThanOrEqual(4);
    expect(rootLoaded.config.modelingTools.some((t) => t.id === "blender-3d")).toBe(true);

    // 2. saveUnifiedResourceRegistry blocks unapproved toggle
    const { unified: baseUnified, sourceSchemaVersion } = loadUnifiedResourceRegistry(tmp, {
      hydrateContext: false,
    });
    expect(sourceSchemaVersion).toBe(5);
    const nextUnified = structuredClone(baseUnified);
    nextUnified.resources.find((r) => r.id === "sculta-mcp")!.enabled = true;

    expect(() =>
      saveUnifiedResourceRegistry({
        repoRoot: tmp,
        configPath: v5Path,
        nextUnified,
        auditDir: tmp,
      }),
    ).toThrow(ResourceEnableApprovalError);

    // 3. Rejects plaintext secrets
    const leaky = structuredClone(baseUnified);
    leaky.resources[0]!.notes = "Bearer sk-proj-supersecret1234567890abcdef";
    expect(() =>
      saveUnifiedResourceRegistry({
        repoRoot: tmp,
        configPath: v5Path,
        nextUnified: leaky,
        userApprovedEnableToggle: true,
        auditDir: tmp,
      }),
    ).toThrow(/plaintext secret/i);

    // 4. Approved save writes .local.json, appends registry-audit.jsonl, and hydrates context
    const saved = saveUnifiedResourceRegistry({
      repoRoot: tmp,
      configPath: v5Path,
      nextUnified,
      userApprovedEnableToggle: true,
      approvalNote: "Phase 4 v5 Option B approval test",
      auditDir: tmp,
    });
    expect(saved.savedPath).toBe(
      path.join(path.dirname(v5Path), "agentforge.resources.local.json"),
    );
    expect(saved.changes).toHaveLength(1);
    expect(fs.existsSync(path.join(tmp, "registry-audit.jsonl"))).toBe(true);
    expect(defaultPlatformConfigContext.isToolDisabled("sculta-mcp")).toBe(false);

    // 5. Control Plane resolveGateOptions supports tagQuery natively
    const dataRoot = makeTmpDir("af-p4-ctrl-");
    const projectDir = makeTmpDir("af-p4-proj-");
    const videoWorkspace = new VideoWorkspace(dataRoot, { repoRoot });
    const runtime = createDefaultPlatformRuntime({
      repoRoot,
      dataRoot,
      videoWorkspace,
      renderer: new VideoRenderer(videoWorkspace, { repoRoot }),
      qcVerifier: new QcVerifier(videoWorkspace),
      getPluginRegistryConfig: () =>
        loadRootPluginRegistry(tmp, { configPath: v5Path, hydrateContext: false }).config,
    });
    try {
      const now = new Date().toISOString();
      const project = runtime.workspaces.ensureProjectWorkspaces(
        CreationProjectSchema.parse({
          id: "tag-gate-proj",
          name: "Tag Gate Test",
          goal: "Verify tagQuery decision gate resolution",
          workspaceKinds: ["image"],
          projectDir,
          createdAt: now,
          updatedAt: now,
        }),
      );
      const { plan } = runtime.planService.createPlan({
        projectId: project.id,
        title: "Tag Query Gate Plan",
        activate: true,
        tasks: [
          {
            id: "gate-img",
            title: "Select enabled image provider via tagQuery",
            objective: "Resolve enabled image providers via tagQuery",
            workspaceKind: "image",
            capability: "workflow.decision_gate",
            controlGate: {
              controllable: true,
              optionSource: "resource_pool",
              tagQuery: { allTags: ["category:image_provider", "capability:t2i"] },
            },
            outputSpec: { kind: "report" },
          },
        ],
      });
      const tick = runtime.coordinator.tick(plan.id);
      const updatedTask = runtime.store.getTask(plan.id, "gate-img")!;
      expect(tick).toBeDefined();
      expect(updatedTask.controlGate?.options.map((o) => o.id)).toContain(
        "external-brain-image-gen",
      );
      expect(updatedTask.controlGate?.options.map((o) => o.id)).not.toContain("comfyui-mcp");
    } finally {
      await runtime.close();
    }

    // 6. Compact v5 catalog has zero config.raw bloat and drives loadDomainSliceRegistry + runPreflightCheck live!
    const rawV5Text = fs.readFileSync(
      path.join(repoRoot, "resources/registry/agentforge.resources.json"),
      "utf8",
    );
    expect(rawV5Text).not.toContain('"raw":');
    const modSlice = loadDomainSliceRegistry({
      repoRoot: tmp,
      domain: "modeling",
      rootConfigPath: v5Path,
      hydrateContext: false,
    });
    expect(Object.keys(modSlice.config.pools)).toEqual(["modelingTools"]);
    expect(modSlice.subscribedResources?.map((r) => r.entry.id)).toEqual(
      expect.arrayContaining(["blender-3d", "sculta-mcp", "ffmpeg", "ffprobe"]),
    );

    const preflight = await runPreflightCheck({
      repoRoot: tmp,
      pluginsConfigPath: v5Path,
      targets: ["remotion-core"],
    });
    expect(preflight.results.find((r) => r.target === "remotion-core")?.status).not.toBe("unknown");

    // 7. Top-level `executors` pool enforces Option B approval lock & local override merging
    const execToggle = structuredClone(baseUnified);
    execToggle.executors!["builtin-api"]!.enabled = true;
    expect(() =>
      saveUnifiedResourceRegistry({
        repoRoot: tmp,
        configPath: v5Path,
        nextUnified: execToggle,
        auditDir: tmp,
      }),
    ).toThrow(ResourceEnableApprovalError);
    const execChanges = detectUnifiedResourceEnableChanges(baseUnified, execToggle);
    expect(execChanges).toEqual([
      {
        category: "executors",
        id: "builtin-api",
        action: "toggled",
        previousEnabled: false,
        requestedEnabled: true,
      },
    ]);
    const execOnlyLocalPath = path.join(path.dirname(v5Path), "agentforge.resources.local.json");
    fs.writeFileSync(
      execOnlyLocalPath,
      JSON.stringify({ executors: { "builtin-api": { enabled: true } } }, null, 2),
      "utf8",
    );
    const mergedExec = loadUnifiedResourceRegistry(tmp, {
      configPath: v5Path,
      hydrateContext: false,
    }).unified;
    expect(mergedExec.executors?.["builtin-api"]?.enabled).toBe(true);
    const mergedRootExec = loadRootPluginRegistry(tmp, {
      configPath: v5Path,
      hydrateContext: false,
    }).config;
    expect(mergedRootExec.executors?.["builtin-api"]?.enabled).toBe(true);

    // 8. Legacy v5 file with folded `category:role_executor` in resources[] auto-lifts cleanly with 0 spurious approval diff
    const legacyV5 = {
      schemaVersion: 5,
      mode: "headless_pluggable",
      roles: baseUnified.roles,
      resources: [
        {
          id: "codex-cli",
          name: "Legacy Codex",
          adapterId: "role_executor_codex_cli",
          enabled: true,
          tags: ["category:role_executor", "domain:shared", "transport:cli_agent"],
          binding: { kind: "cli_agent", command: "codex", args: [], env: {} },
          config: { kind: "codex_cli", tier: "high" },
          notes: "",
        },
      ],
    };
    const liftedConfig = unifiedResourcesToPluginRegistryConfig(legacyV5 as never);
    expect(liftedConfig.executors?.["codex-cli"]?.kind).toBe("codex_cli");
    expect(liftedConfig.executors?.["codex-cli"]?.enabled).toBe(true);
    const hoistedNext = {
      schemaVersion: 5,
      mode: "headless_pluggable",
      roles: baseUnified.roles,
      executors: {
        "codex-cli": { kind: "codex_cli", enabled: true, binary: "codex", tier: "high" },
      },
      resources: [],
    };
    expect(detectUnifiedResourceEnableChanges(legacyV5 as never, hoistedNext as never)).toEqual([]);
  });
});
