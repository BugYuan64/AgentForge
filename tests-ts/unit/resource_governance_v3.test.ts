import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { createMediaMcpServer } from "../../domains/video/src/mcp/server.js";
import {
  collectMcpCapableResources,
  EnableAuditRecordSchema,
  ResourceEnableApprovalError,
} from "../../domains/video/src/shared/contracts/plugins.js";
import {
  buildDefaultPluginRegistry,
  detectEnableChanges,
  loadOrCreatePluginRegistry,
  migratePluginRegistryV2ToV3,
  patchPluginRegistry,
  resolveConfiguredBrowserExecutable,
  resolveRuntimeToolCommand,
  syncActiveToolchain,
  toOptionalAgentsConfig,
} from "../../domains/video/src/shared/pluginRegistry.js";
import { resolveActiveDiffusionProvider } from "../../domains/video/src/shared/reference.js";
import { VideoWorkspace } from "../../domains/video/src/shared/workspace.js";
import { QcVerifier } from "../../domains/video/src/video-code/qc.js";
import { VideoRenderer } from "../../domains/video/src/video-code/renderer.js";
import { ReportBuilder } from "../../domains/video/src/video-code/report.js";
import { resolveAllWorkerRuntimes } from "../../domains/video/src/video-code/workerRuntime.js";
import { resolveSkillSourceFile } from "../../domains/video/src/workers/injector.js";
import { PipelineOrchestrator } from "../../domains/video/src/workers/orchestrator.js";
import { runPreflightCheck } from "../../domains/video/src/workers/preflight.js";
import {
  PlatformConfigContext,
  ResourceDisabledError,
} from "../../platform/config/runtimeContext.js";
import { pluginRegistryToUnifiedResources } from "../../platform/resources/migration.js";

const REPO_ROOT = process.cwd();
const tempDirs: string[] = [];

function makeTempDir(prefix = "vc-gov-v3-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  // Restore active repo toolchain after any test mutates PlatformConfigContext.
  loadOrCreatePluginRegistry(REPO_ROOT, undefined, { skipProbes: true });
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Resource registry governance and legacy config migration", () => {
  it("migrates legacy v2 configs losslessly into functional domain pools with zero protocol-only mcps bucket", () => {
    const legacyV2 = {
      schemaVersion: 2,
      mode: "headless_pluggable",
      brains: [
        {
          id: "external-mcp-brain",
          name: "External Brain",
          protocol: "mcp",
          enabled: true,
          preferred: true,
        },
      ],
      diffusionProviders: [
        {
          id: "external-brain-image-gen",
          name: "External Brain Image",
          kind: "external_brain_agent",
          enabled: true,
          isDefault: true,
        },
        {
          id: "comfyui-mcp",
          name: "ComfyUI MCP",
          kind: "mcp_tool",
          enabled: true,
          mcpServerId: "comfy-mcp",
          mcpToolName: "generate_image",
        },
        {
          id: "comfyui-cli",
          name: "Unused CLI",
          kind: "cli_agent",
          enabled: false,
        },
      ],
      mcps: [
        {
          id: "comfy-mcp",
          name: "ComfyUI Server",
          enabled: false,
          transport: "stdio",
          command: "uvx",
          args: ["comfy-mcp"],
          env: { DO_NOT_TRACK: "1" },
          purpose: "ComfyUI image gen",
        },
        {
          id: "sculta-mcp",
          name: "Sculta 3D MCP",
          enabled: true,
          transport: "stdio",
          command: "sculta-mcp",
          args: [],
          purpose: "Parametric 3D",
        },
        {
          id: "playwright-mcp",
          name: "Playwright MCP",
          enabled: true,
          transport: "stdio",
          command: "npx",
          args: ["-y", "@playwright/mcp"],
          purpose: "Browser capture",
        },
      ],
      engines: [
        {
          id: "remotion-core",
          name: "Remotion Core",
          kind: "remotion_core",
          enabled: true,
        },
        {
          id: "sculta-3d-companion",
          name: "Duplicate Sculta Companion",
          kind: "sculta_3d_companion",
          enabled: true,
        },
      ],
      tools: [
        {
          id: "ffmpeg",
          name: "FFmpeg",
          category: "media_processor",
          enabled: true,
          required: true,
          command: "ffmpeg",
        },
        {
          id: "chromium",
          name: "Chromium",
          category: "browser_runtime",
          enabled: true,
          required: true,
        },
        {
          id: "blender-3d",
          name: "Blender",
          category: "modeling_3d",
          enabled: true,
          command: "blender",
        },
        { id: "edge-tts", name: "Edge TTS", category: "tts", enabled: true, command: "edge-tts" },
        { id: "godot", name: "Godot", category: "game_engine", enabled: false, command: "godot" },
      ],
      skills: [],
      workers: {
        enabled: false,
        executors: {
          "codex-cli": { kind: "codex_cli", binary: "codex" },
        },
      },
    };

    const migrated = migratePluginRegistryV2ToV3(legacyV2);
    expect(migrated.schemaVersion).toBe(3);
    expect(migrated.mcps).toBeUndefined();
    expect(migrated.diffusionProviders).toBeUndefined();
    expect(migrated.tools).toBeUndefined();

    // ComfyUI folds linked MCP transport AND preserves AND semantics (true && false === false).
    const comfy = migrated.imageProviders.find((p) => p.id === "comfyui-mcp");
    expect(comfy?.enabled).toBe(false);
    expect(comfy?.transport).toBe("stdio");
    expect(comfy?.command).toBe("uvx");
    expect(comfy?.args).toEqual(["comfy-mcp"]);
    expect(comfy?.mcpServerId).toBeUndefined();
    expect(migrated.imageProviders.some((p) => p.id === "comfyui-cli")).toBe(false);

    // MCP tools land in their functional domain pools and duplicate sculta-3d-companion is pruned.
    expect(migrated.modelingTools.map((t) => t.id).sort()).toEqual(["blender-3d", "sculta-mcp"]);
    expect(migrated.browserCapture.map((t) => t.id).sort()).toEqual(["chromium", "playwright-mcp"]);
    expect(migrated.audioTools.map((t) => t.id)).toContain("edge-tts");
    expect(migrated.audioTools.map((t) => t.id)).toContain("kokoro-local");
    expect(migrated.mediaTools.map((t) => t.id)).toEqual(["ffmpeg"]);
    expect(migrated.gameTools.map((t) => t.id)).toEqual(["godot"]);
    expect(migrated.engines.some((e) => e.id === "sculta-3d-companion")).toBe(false);
    expect(migrated.workers.executors["codex-cli"]?.enabled).toBe(true);

    // Dynamic MCP projection returns only enabled MCP-capable resources when enabledOnly=true.
    const enabledMcps = collectMcpCapableResources(migrated, { enabledOnly: true });
    expect(enabledMcps.map((m) => m.id).sort()).toEqual(["playwright-mcp", "sculta-mcp"]);
  });

  it("loads the canonical v5 config with five independent image providers", () => {
    const baseRaw = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, "resources/registry/agentforge.resources.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(baseRaw.schemaVersion).toBe(5);
    expect(baseRaw.mcps).toBeUndefined();
    expect(baseRaw.diffusionProviders).toBeUndefined();
    expect(baseRaw.tools).toBeUndefined();

    const tmpCfgRoot = makeTempDir();
    const isolatedCfg = path.join(tmpCfgRoot, "resources/registry/agentforge.resources.json");
    fs.mkdirSync(path.dirname(isolatedCfg), { recursive: true });
    fs.copyFileSync(
      path.join(REPO_ROOT, "resources/registry/agentforge.resources.json"),
      isolatedCfg,
    );
    const snapshot = loadOrCreatePluginRegistry(tmpCfgRoot, undefined, { skipProbes: true });
    expect(snapshot.configPath).toBe(isolatedCfg);
    expect(snapshot.config.imageProviders.map((p) => p.id)).toEqual([
      "external-brain-image-gen",
      "agy-image",
      "codex-image",
      "comfyui-mcp",
      "muse-image",
      "google-flow",
      "comfyui-http",
    ]);
    expect(snapshot.config.modelingTools.map((t) => t.id).sort()).toEqual([
      "blender-3d",
      "sculta-mcp",
    ]);
    expect(snapshot.config.browserCapture.map((t) => t.id).sort()).toEqual(["chromium"]);
    expect(snapshot.config.audioTools.some((t) => t.id === "kokoro-local")).toBe(true);
    expect(snapshot.config.engines.some((e) => e.id === "sculta-3d-companion")).toBe(false);
    // Truly unadapted L0 stubs are excluded from default pools.
    const allDefaultTools = [
      ...snapshot.config.browserCapture,
      ...snapshot.config.audioTools,
      ...snapshot.config.mediaTools,
    ];
    for (const stubId of ["playwright-mcp", "yt-dlp", "python-audio"]) {
      expect(allDefaultTools.some((t) => t.id === stubId)).toBe(false);
    }
    // Adapted optional Layer-2A drivers are explicitly listed with enabled: false (Option B governed).
    for (const optInId of ["imagemagick", "sox", "asr-whisper"]) {
      expect(allDefaultTools.some((t) => t.id === optInId && t.enabled === false)).toBe(true);
    }
  });

  it("enforces Option B approval lock on all enabled toggles and writes registry-audit.jsonl when approved", () => {
    const root = makeTempDir();
    const auditRoot = path.join(root, "data");
    const configPath = path.join(root, "agentforge.resources.json");
    const initial = buildDefaultPluginRegistry(REPO_ROOT);
    fs.writeFileSync(
      configPath,
      JSON.stringify(pluginRegistryToUnifiedResources(initial), null, 2),
      "utf8",
    );

    // 1. Non-enabled metadata update succeeds without userApprovedEnableToggle.
    const metaPatch = patchPluginRegistry(root, configPath, {
      mergeMode: "merge",
      audioTools: [
        {
          ...initial.audioTools.find((t) => t.id === "edge-tts")!,
          defaultVoice: "zh-CN-YunjianNeural",
        },
      ],
      auditRoot,
    });
    expect(metaPatch.config.audioTools.find((t) => t.id === "edge-tts")?.defaultVoice).toBe(
      "zh-CN-YunjianNeural",
    );
    expect(fs.existsSync(path.join(auditRoot, "registry-audit.jsonl"))).toBe(false);

    // 2. Adding a new disabled entry is allowed without approval.
    const addedDisabled = patchPluginRegistry(root, configPath, {
      mergeMode: "merge",
      mediaTools: [
        {
          id: "custom-disabled-cli",
          name: "Custom Disabled CLI",
          category: "custom_cli",
          enabled: false,
          required: false,
          args: [],
          probeArgs: ["--version"],
          notes: "staged disabled",
        },
      ],
      auditRoot,
    });
    expect(addedDisabled.config.mediaTools.some((t) => t.id === "custom-disabled-cli")).toBe(true);

    // 3. Unapproved toggle (false -> true) throws ResourceEnableApprovalError and does not mutate disk.
    const beforeRaw = fs.readFileSync(configPath, "utf8");
    const comfy = addedDisabled.config.imageProviders.find((p) => p.id === "comfyui-mcp")!;
    let caught: unknown;
    try {
      patchPluginRegistry(root, configPath, {
        mergeMode: "merge",
        imageProviders: [{ ...comfy, enabled: true }],
        auditRoot,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ResourceEnableApprovalError);
    const err = caught as ResourceEnableApprovalError;
    expect(err.code).toBe("RESOURCE_ENABLE_APPROVAL_REQUIRED");
    expect(err.pendingApproval).toEqual([
      {
        category: "imageProviders",
        id: "comfyui-mcp",
        action: "toggled",
        previousEnabled: false,
        requestedEnabled: true,
      },
    ]);
    expect(fs.readFileSync(configPath, "utf8")).toBe(beforeRaw);

    // 4. Missing approvalNote is still rejected even when userApprovedEnableToggle=true.
    expect(() =>
      patchPluginRegistry(root, configPath, {
        mergeMode: "merge",
        imageProviders: [{ ...comfy, enabled: true }],
        userApprovedEnableToggle: true,
        approvalNote: "   ",
        auditRoot,
      }),
    ).toThrow(ResourceEnableApprovalError);

    // 5. Executor enabled toggle and removing an entry are also guarded.
    expect(() =>
      patchPluginRegistry(root, configPath, {
        mergeMode: "merge",
        workers: {
          executors: {
            "codex-cli": { ...initial.workers.executors["codex-cli"]!, enabled: false },
          },
        },
        auditRoot,
      }),
    ).toThrow(ResourceEnableApprovalError);

    const changesOnRemove = detectEnableChanges(addedDisabled.config, {
      ...addedDisabled.config,
      mediaTools: addedDisabled.config.mediaTools.filter((t) => t.id !== "custom-disabled-cli"),
    });
    expect(changesOnRemove).toEqual([
      {
        category: "mediaTools",
        id: "custom-disabled-cli",
        action: "removed",
        previousEnabled: false,
        requestedEnabled: null,
      },
    ]);

    // 6. Explicit user approval succeeds and appends a schema-valid JSONL audit record.
    const approved = patchPluginRegistry(root, configPath, {
      mergeMode: "merge",
      imageProviders: [{ ...comfy, enabled: true }],
      userApprovedEnableToggle: true,
      approvalNote: "User explicitly approved enabling comfyui-mcp",
      auditRoot,
    });
    expect(approved.config.imageProviders.find((p) => p.id === "comfyui-mcp")?.enabled).toBe(true);
    const auditLines = fs
      .readFileSync(path.join(auditRoot, "registry-audit.jsonl"), "utf8")
      .trim()
      .split(/\r?\n/);
    expect(auditLines).toHaveLength(1);
    const record = EnableAuditRecordSchema.parse(JSON.parse(auditLines[0]!));
    expect(record.category).toBe("imageProviders");
    expect(record.id).toBe("comfyui-mcp");
    expect(record.previousEnabled).toBe(false);
    expect(record.nextEnabled).toBe(true);
    expect(record.approvalNote).toContain("comfyui-mcp");
  });

  it("closes runtime bypasses across PlatformConfigContext, skills, workers, preflight, and imageProviders", async () => {
    const root = makeTempDir();
    const dataRoot = path.join(root, "data");
    const configPath = path.join(root, "agentforge.resources.json");
    const base = buildDefaultPluginRegistry(REPO_ROOT);

    // Disable blender-3d, chromium, product-promo skill, codex-image, comfyui-mcp, and codex-cli executor.
    const cfg = structuredClone(base);
    cfg.modelingTools = cfg.modelingTools.map((t) =>
      t.id === "blender-3d" ? { ...t, enabled: false } : t,
    );
    cfg.browserCapture = cfg.browserCapture.map((t) =>
      t.id === "chromium" ? { ...t, enabled: false } : t,
    );
    cfg.skills = cfg.skills.map((s) => (s.id === "product-promo" ? { ...s, enabled: false } : s));
    cfg.workers.enabled = true;
    cfg.workers.executors["codex-cli"] = {
      ...cfg.workers.executors["codex-cli"]!,
      enabled: false,
    };
    cfg.workers.executors["deterministic-local"] = {
      ...cfg.workers.executors["deterministic-local"]!,
      enabled: false,
    };
    fs.writeFileSync(
      configPath,
      JSON.stringify(pluginRegistryToUnifiedResources(cfg), null, 2),
      "utf8",
    );

    // Bypass #1: PlatformConfigContext refuses disabled tools instead of falling back to PATH / Chrome.
    const ctx = new PlatformConfigContext();
    ctx.setConfiguredTools([
      { id: "blender-3d", enabled: false, command: "blender" },
      { id: "chromium", enabled: false, command: "chrome" },
    ]);
    expect(() => ctx.resolveRuntimeToolCommand("blender-3d", "blender")).toThrow(
      ResourceDisabledError,
    );
    expect(() => ctx.resolveConfiguredBrowserExecutable()).toThrow(ResourceDisabledError);

    syncActiveToolchain(cfg, REPO_ROOT);
    expect(() => resolveRuntimeToolCommand("blender-3d", "blender")).toThrow(ResourceDisabledError);
    expect(() => resolveConfiguredBrowserExecutable()).toThrow(ResourceDisabledError);

    // Bypass #2: resolveSkillSourceFile returns undefined for disabled built-in skills (no disk fallback).
    expect(resolveSkillSourceFile(REPO_ROOT, "product-promo", cfg.skills)).toBeUndefined();
    expect(resolveSkillSourceFile(REPO_ROOT, "tech-explainer", cfg.skills)?.source).toBeTruthy();

    // Bypass #3: MCP read_skill refuses disabled skill bodies.
    const { server } = createMediaMcpServer({
      repoRoot: REPO_ROOT,
      dataRoot,
      legacyPluginsConfigPath: configPath,
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "gov-v3-client", version: "1.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const disabledSkillRes = await client.callTool({
        name: "media_catalog",
        arguments: { action: "read_skill", skillId: "product-promo" },
      });
      expect(disabledSkillRes.isError).toBe(true);
      expect(
        ((disabledSkillRes.content as Array<{ text: string }>)[0] ?? { text: "" }).text,
      ).toMatch(/disabled|enabled=false/i);
    } finally {
      await client.close();
      await server.close();
    }

    // Bypass #4: Disabled executors are reported unavailable and refused by orchestrator.
    const runtimes = resolveAllWorkerRuntimes(cfg.workers.executors, { probeAgy: false });
    const codexRt = runtimes.find((r) => r.executorId === "codex-cli");
    expect(codexRt?.enabled).toBe(false);
    expect(codexRt?.available).toBe(false);

    const ws = new VideoWorkspace(dataRoot);
    ws.createProject({
      id: "gov-disabled-exec",
      name: "Gov Test",
      templateId: "tpl-product-promo",
    });
    const orchestrator = new PipelineOrchestrator({
      workspace: ws,
      renderer: new VideoRenderer(ws),
      qcVerifier: new QcVerifier(ws),
      reportBuilder: new ReportBuilder(ws),
      repoRoot: REPO_ROOT,
      config: toOptionalAgentsConfig(cfg)!,
      pluginRegistry: cfg,
    });
    await expect(
      orchestrator.dispatchWorker({
        projectId: "gov-disabled-exec",
        role: "director",
        executorId: "codex-cli",
        brief: "Should be blocked",
        triggeredBy: "external_brain",
        dryRun: true,
      }),
    ).rejects.toThrow(ResourceDisabledError);

    // Bypass #5: preflight_check short-circuits disabled targets with status="disabled" and latencyMs=0.
    const preflight = await runPreflightCheck({
      repoRoot: REPO_ROOT,
      pluginsConfigPath: configPath,
      targets: ["comfyui-mcp", "codex-image", "blender-3d", "codex-cli"],
    });
    for (const targetId of ["comfyui-mcp", "codex-image", "blender-3d", "codex-cli"]) {
      const entry = preflight.results.find((r) => r.target === targetId);
      expect(entry?.status).toBe("disabled");
      expect(entry?.latencyMs).toBe(0);
    }

    // Bypass #6: Disabled image providers throw ResourceDisabledError; auto-selection picks enabled only.
    expect(() =>
      resolveActiveDiffusionProvider(cfg, { providerId: "comfyui-mcp", mediaKind: "image" }),
    ).toThrow(ResourceDisabledError);
    expect(() =>
      resolveActiveDiffusionProvider(cfg, { providerId: "codex-image", mediaKind: "image" }),
    ).toThrow(ResourceDisabledError);
    expect(() =>
      resolveActiveDiffusionProvider(cfg, {
        providerId: "openai-compatible-image",
        mediaKind: "image",
      }),
    ).toThrow(ResourceDisabledError);
    const autoPicked = resolveActiveDiffusionProvider(cfg, { mediaKind: "image" });
    expect(autoPicked.enabled).toBe(true);
    expect(autoPicked.id).toBe("muse-image");
  });
});
