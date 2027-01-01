import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, describe, expect, it } from "vitest";
import {
  classifyGodotFailure,
  godotToolDriver,
  verifyPngFileHeader,
} from "../../domains/game/src/drivers/godotDriver.js";
import { registerGameDomainExtensions } from "../../domains/game/src/extensions.js";
import { godot4ResourceSets } from "../../domains/game/src/gameProviders.js";
import {
  GodotWorkspaceDriver,
  listExportPresetNames,
  upsertExportPresetConfig,
  validateGodotWorkspace,
} from "../../domains/game/src/gameWorkspace.js";
import { createGameMcpServer } from "../../domains/game/src/mcp/server.js";
import {
  classifyGameAssetKind,
  prepareGameAssetImports,
} from "../../domains/game/src/shared/assetPipeline.js";
import { cleanupGameProject } from "../../domains/game/src/shared/gameCleanup.js";
import {
  computeGameJobCacheKey,
  computeGameWorkspaceContentHash,
  GameJobLedger,
} from "../../domains/game/src/shared/gameJobLedger.js";
import { buildGameReport, showGameReport } from "../../domains/game/src/shared/gameReport.js";
import { dispatchGameWorkerBatch } from "../../domains/game/src/shared/gameWorkers.js";
import { validateGamePatchFiles } from "../../domains/game/src/shared/gdscriptSandbox.js";
import {
  defaultPlatformConfigContext,
  ResourceDisabledError,
} from "../../platform/config/runtimeContext.js";
import {
  CreationProjectSchema,
  CreativeProposalBundleSchema,
  evaluateProposalBundleRichness,
  PlatformSlotRoleSchema,
} from "../../platform/contracts/index.js";
import { exportHandoffBundle } from "../../platform/core/handoff.js";
import { sha256Buffer } from "../../platform/core/hash.js";
import { RoleExecutorRegistry } from "../../platform/executors/plugin.js";
import { defaultWorkerRoleSlotRegistry } from "../../platform/roles/worker/slotRegistry.js";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const tmpDirs: string[] = [];

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function minimalValidPngBuffer(width = 2, height = 2): Buffer {
  // Valid PNG signature + IHDR chunk (enough for strict PNG header verification).
  const buf = Buffer.alloc(33);
  Buffer.from("89504e470d0a1a0a", "hex").copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  buf[24] = 8; // bit depth
  buf[25] = 6; // RGBA
  return buf;
}

function minimalValidGlbBuffer(): Buffer {
  const buf = Buffer.alloc(28);
  buf.write("glTF", 0, "ascii");
  buf.writeUInt32LE(2, 4);
  buf.writeUInt32LE(28, 8);
  buf.writeUInt32LE(8, 12);
  buf.write("JSON", 16, "ascii");
  buf.write("{}      ", 20, "ascii");
  return buf;
}

function writeEnabledGameConfig(dir: string): string {
  const cfgPath = path.join(dir, "game.plugins.json");
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      schemaVersion: 1,
      domain: "game",
      pools: {
        gameTools: [
          {
            id: "godot",
            name: "Godot 4.x",
            category: "game_engine",
            engineId: "godot4",
            enabled: true,
            required: false,
            command: "godot",
          },
          {
            id: "godot-export-templates",
            name: "Godot Templates",
            category: "game_engine_addon",
            parentToolId: "godot",
            enabled: true,
            required: false,
            command: dir,
          },
        ],
      },
      assetPacks: [],
    }),
    "utf8",
  );
  return cfgPath;
}

function writeDisabledGameConfig(dir: string): string {
  const cfgPath = path.join(dir, "game.plugins.json");
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      schemaVersion: 1,
      domain: "game",
      pools: {
        gameTools: [
          {
            id: "godot",
            name: "Godot 4.x",
            category: "game_engine",
            engineId: "godot4",
            enabled: false,
            required: false,
            command: "godot",
          },
        ],
      },
      assetPacks: [],
    }),
    "utf8",
  );
  return cfgPath;
}

async function connectInMemory(server: McpServer) {
  const [cT, sT] = InMemoryTransport.createLinkedPair();
  await server.connect(sT);
  const client = new Client({ name: "game-closure-test", version: "1.0.0" });
  await client.connect(cT);
  return client;
}

function parseResultJson(res: unknown): Record<string, unknown> {
  const content = (res as { content?: Array<{ type: string; text?: string }> }).content ?? [];
  return JSON.parse(content[0]?.text ?? "{}") as Record<string, unknown>;
}

afterEach(() => {
  defaultPlatformConfigContext.reset();
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Game Domain Lifecycle Closure (P0–P2)", () => {
  it("registers open domain worker role slots without modifying platform enums", () => {
    registerGameDomainExtensions({ force: true });
    expect(defaultWorkerRoleSlotRegistry.has("game_script_coder")).toBe(true);
    expect(defaultWorkerRoleSlotRegistry.has("game_scene_coder")).toBe(true);
    expect(PlatformSlotRoleSchema.parse("game_script_coder")).toBe("game_script_coder");
    expect(PlatformSlotRoleSchema.parse("custom_audio_worker")).toBe("custom_audio_worker");
    expect(() => PlatformSlotRoleSchema.parse("Invalid-Role")).toThrow();

    // Custom non-game slot registers cleanly via open registry
    defaultWorkerRoleSlotRegistry.register(
      {
        role: "custom_test_coder",
        domain: "game",
        description: "Test custom worker slot",
        defaultSkills: ["game-godot-4"],
        defaultMaxConcurrency: 2,
        defaultTimeoutSec: 60,
      },
      { replace: true },
    );
    expect(defaultWorkerRoleSlotRegistry.get("custom_test_coder")?.domain).toBe("game");
  });

  it("audits game proposal bundles via domain-registered richness auditor", () => {
    registerGameDomainExtensions({ force: true });
    const bundle = CreativeProposalBundleSchema.parse({
      domain: "game",
      briefSummary: "Mini 2D arena game",
      recommendedProposalId: "p1",
      comparisonSummary: "Three distinct loops",
      proposals: [
        {
          id: "p1",
          title: "Dash Arena",
          visualWorld: { medium: "Crisp 2D vector" },
          lookAndCraft: { colorArc: "Slate backdrop with coral hazards" },
          styleDirection: "Minimalist 2D top-down arena with WASD movement and dash attack",
          flowStructure: ["Boot into arena", "Survive 3 waves with score loop", "Win or retry"],
          differentiators: ["Input buffer", "Headless logic check + visual_capture"],
          toolingAndAssets: ["godot4", "game_script_coder"],
          tradeoffs: "Compact scope",
          roleModelPlan: [
            { role: "game_script_coder", executorId: "codex-cli", currentModel: "cli-default" },
          ],
        },
        {
          id: "p2",
          title: "Gravity Hopper",
          visualWorld: { medium: "Clean side-scroller" },
          lookAndCraft: { lightingArchitecture: "High-contrast silhouette rim" },
          styleDirection: "Side-scrolling 2D platformer with flip-gravity jump control",
          flowStructure: ["Start pad", "Flip gravity across hazards", "Goal gate or reset"],
          differentiators: ["Coyote time", "Dual-track verification"],
          toolingAndAssets: ["godot4", "game_scene_coder"],
          tradeoffs: "Tighter level tuning",
        },
        {
          id: "p3",
          title: "Tactical Grid",
          visualWorld: { medium: "Isometric board" },
          lookAndCraft: { microSurface: "Matte ceramic tiles" },
          styleDirection: "Turn-based 3D orthographic puzzle combat with mouse click commands",
          flowStructure: ["Show grid objective", "Execute move/attack turns", "Victory or restart"],
          differentiators: ["Deterministic replay", "Headless tests + capture_sheet"],
          toolingAndAssets: ["godot4", "blender-3d"],
          tradeoffs: "Slower pace",
        },
      ],
    });
    const audit = evaluateProposalBundleRichness(bundle);
    expect(audit.passed).toBe(true);
    expect(audit.score).toBeGreaterThanOrEqual(60);
  });

  it("strictly blocks direct MCP godot_* mutations when godot.enabled === false", async () => {
    const dataRoot = makeTmpDir("af-game-dis-");
    const cfgDir = makeTmpDir("af-game-dis-cfg-");
    const userDir = makeTmpDir("af-game-dis-user-");
    const cfgPath = writeDisabledGameConfig(cfgDir);
    const srv = createGameMcpServer({ repoRoot, dataRoot, configPath: cfgPath });
    const client = await connectInMemory(srv.server);
    try {
      const scaffoldRes = await client.callTool({
        name: "game_scaffold",
        arguments: { projectId: "p-dis", engineId: "godot4", projectDir: userDir },
      });
      expect(scaffoldRes.isError).toBe(true);
      expect(JSON.stringify(scaffoldRes)).toMatch(/RESOURCE_DISABLED|enabled=false/i);

      const authorRes = await client.callTool({
        name: "game_author",
        arguments: { projectId: "p-dis", engineId: "godot4", projectDir: userDir, writeFiles: [] },
      });
      expect(authorRes.isError).toBe(true);

      const exportRes = await client.callTool({
        name: "game_export",
        arguments: {
          projectId: "p-dis",
          projectDir: userDir,
          action: "export_preset_upsert",
          preset: "Windows",
        },
      });
      expect(exportRes.isError).toBe(true);
    } finally {
      await client.close();
      await srv.server.close();
    }
  });

  it("keeps 11 engine-neutral game tools under 3500 schema tokens and exposes game_export & game_project", async () => {
    const srv = createGameMcpServer({ repoRoot, dataRoot: makeTmpDir("af-game-tok-") });
    const client = await connectInMemory(srv.server);
    try {
      const { tools } = await client.listTools();
      expect(tools).toHaveLength(11);
      expect(tools.map((t) => t.name)).toEqual(
        expect.arrayContaining(["game_project", "game_export"]),
      );
      const tokens = Math.round(Buffer.byteLength(JSON.stringify(tools), "utf8") / 4);
      expect(tokens).toBeLessThan(3500);
    } finally {
      await client.close();
      await srv.server.close();
    }
  });

  it("validates GDScript sandbox rules, shaders, scenes, and resource files", () => {
    const bad = validateGamePatchFiles([
      {
        relativePath: "scripts/evil.gd",
        content:
          'extends Node\nfunc _ready():\n\tOS.execute("cmd.exe", [])\n\tvar h := HTTPRequest.new()\n',
      },
      { relativePath: "assets/shaders/bad.gdshader", content: "void fragment() {}\n" },
      { relativePath: "scenes/bad.tscn", content: 'node name="Oops"\n' },
    ]);
    expect(bad.ok).toBe(false);
    expect(bad.blockingIssues.map((i) => i.code)).toEqual(
      expect.arrayContaining([
        "GDSCRIPT_OS_EXECUTE",
        "GDSCRIPT_NETWORK_API",
        "SHADER_INVALID_TYPE",
        "SCENE_INVALID_HEADER",
      ]),
    );

    const safe = validateGamePatchFiles([
      {
        relativePath: "scripts/ok.gd",
        content:
          'extends SceneTree\n# OS.execute("ignored in comment")\nfunc _initialize():\n\tvar a := OS.get_cmdline_user_args()\n\tvar s := "HTTPRequest is just text"\n\tprint(a, s, DisplayServer.get_name())\n',
      },
      {
        relativePath: "assets/shaders/ok.gdshader",
        content: "shader_type canvas_item;\nvoid fragment() {}\n",
      },
    ]);
    expect(safe.ok).toBe(true);
  });

  it("enforces non-destructive scaffold, strict baseRevision, lint rollback, and multi-asset import dedup/collision", async () => {
    const dataRoot = makeTmpDir("af-game-life-");
    const cfgDir = makeTmpDir("af-game-life-cfg-");
    const userDir = makeTmpDir("af-game-life-user-");
    const assetSrc = makeTmpDir("af-game-assets-");
    const cfgPath = writeEnabledGameConfig(cfgDir);

    const glbFile = path.join(assetSrc, "hero.glb");
    const pngFile = path.join(assetSrc, "hero_tex.png");
    const wavFile = path.join(assetSrc, "hit.wav");
    const shaderFile = path.join(assetSrc, "outline.gdshader");
    fs.writeFileSync(glbFile, minimalValidGlbBuffer());
    fs.writeFileSync(pngFile, minimalValidPngBuffer(4, 4));
    const wavBuf = Buffer.alloc(16);
    wavBuf.write("RIFF", 0, "ascii");
    wavBuf.writeUInt32LE(8, 4);
    wavBuf.write("WAVE", 8, "ascii");
    fs.writeFileSync(wavFile, wavBuf);
    fs.writeFileSync(shaderFile, "shader_type spatial;\nvoid fragment() {}\n");

    const bundleDir = exportHandoffBundle({
      outputDir: makeTmpDir("af-game-handoff-"),
      bundleId: "multi-pack",
      producer: { domain: "modeling", projectId: "m-1" },
      assets: [
        { sourcePath: glbFile, kind: "model_3d" },
        { sourcePath: pngFile, kind: "image" },
        { sourcePath: wavFile, kind: "audio" },
        { sourcePath: shaderFile, kind: "shader" },
      ],
    }).bundleDir;

    const srv = createGameMcpServer({ repoRoot, dataRoot, configPath: cfgPath });
    const client = await connectInMemory(srv.server);
    try {
      // Prompt manifest compile
      const promptRes = await client.callTool({
        name: "game_prompt",
        arguments: {
          action: "compile",
          projectId: "g-life",
          projectDir: userDir,
          spec: {
            domain: "game",
            coreLoop: "Move, dodge, dash, score waves",
            playerControls: ["WASD move", "Space dash", "R restart"],
            winConditions: ["Survive 3 waves to win; 0 HP loses; R resets"],
            cameraViewportSpec: "2D top-down fixed arena camera",
            figureGroundReadability: "Muted floor, bright hazards and player silhouette",
            targetEngineId: "godot4",
            verificationCriteria: ["Headless logic boot test", "Visual capture HUD contrast check"],
          },
        },
      });
      expect(promptRes.isError).not.toBe(true);
      expect(fs.existsSync(path.join(userDir, "prompts", "game-design-manifest.json"))).toBe(true);

      // Non-destructive scaffold
      const sc1 = await client.callTool({
        name: "game_scaffold",
        arguments: {
          projectId: "g-life",
          engineId: "godot4",
          projectDir: userDir,
          dimension: "2d",
        },
      });
      expect(sc1.isError).not.toBe(true);
      const mainGdPath = path.join(userDir, "scripts", "main.gd");
      fs.writeFileSync(mainGdPath, "extends Node2D\n# custom user edit\n");
      const sc2 = await client.callTool({
        name: "game_scaffold",
        arguments: {
          projectId: "g-life",
          engineId: "godot4",
          projectDir: userDir,
          dimension: "2d",
        },
      });
      expect(sc2.isError).not.toBe(true);
      expect(fs.readFileSync(mainGdPath, "utf8")).toContain("custom user edit");

      // Multi-asset handoff import
      const imp1 = await client.callTool({
        name: "game_import_asset",
        arguments: { projectId: "g-life", handoffBundlePath: bundleDir },
      });
      expect(imp1.isError).not.toBe(true);
      const imp1Json = parseResultJson(imp1);
      expect((imp1Json.imported as unknown[]).length).toBe(4);
      expect(fs.existsSync(path.join(userDir, "assets", "models", "hero.glb"))).toBe(true);
      expect(fs.existsSync(path.join(userDir, "assets", "textures", "hero_tex.png"))).toBe(true);
      expect(fs.existsSync(path.join(userDir, "assets", "audio", "hit.wav"))).toBe(true);
      expect(fs.existsSync(path.join(userDir, "assets", "shaders", "outline.gdshader"))).toBe(true);

      // Re-importing identical assets deduplicates cleanly
      const prepDedup = prepareGameAssetImports({
        projectRoot: userDir,
        existingAssets: [],
        handoffBundlePath: bundleDir,
      });
      expect(prepDedup.assets.every((a) => a.reused)).toBe(true);

      // Collision rejection when target exists with different bytes
      const badPng = path.join(assetSrc, "bad_dir", "hero_tex.png");
      fs.mkdirSync(path.dirname(badPng), { recursive: true });
      fs.writeFileSync(badPng, minimalValidPngBuffer(8, 8));
      expect(() => prepareGameAssetImports({ projectRoot: userDir, filePath: badPng })).toThrow(
        /collision/i,
      );

      // Broken .png ext_resource rolls back game_author patch
      const badScene = await client.callTool({
        name: "game_author",
        arguments: {
          projectId: "g-life",
          writeFiles: [
            {
              relativePath: "scenes/broken.tscn",
              content:
                '[gd_scene format=3]\n[ext_resource type="Texture2D" path="res://assets/textures/missing.png" id="1"]\n[node name="B" type="Node2D"]\n',
            },
          ],
          registerScenes: ["scenes/broken.tscn"],
        },
      });
      expect(badScene.isError).toBe(true);
      expect(fs.existsSync(path.join(userDir, "scenes", "broken.tscn"))).toBe(false);

      // Stale baseRevision conflict rejected strictly
      const stale = await client.callTool({
        name: "game_author",
        arguments: {
          projectId: "g-life",
          baseRevision: 1,
          writeFiles: [{ relativePath: "scripts/x.gd", content: "extends Node\n" }],
        },
      });
      expect(stale.isError).toBe(true);
      expect(JSON.stringify(stale)).toMatch(/revision conflict/i);

      // validateGodotWorkspace detects broken .wav ext_resource
      fs.writeFileSync(
        path.join(userDir, "scenes", "sound_check.tscn"),
        '[gd_scene format=3]\n[ext_resource type="AudioStream" path="res://assets/audio/missing.wav" id="1"]\n[node name="S" type="Node"]\n',
      );
      expect(validateGodotWorkspace(userDir).verdict).toBe("failed");
      expect(classifyGameAssetKind("font.woff2")).toBe("font");
    } finally {
      await client.close();
      await srv.server.close();
    }
  });

  it("enforces GameJobLedger gates, tamper checks, report staleness, export presets, and dryRun cleanup", async () => {
    const projectRoot = makeTmpDir("af-game-ledger-");
    const stateDir = path.join(projectRoot, ".vc-game");
    const driver = new GodotWorkspaceDriver(makeTmpDir("af-game-ledger-data-"));
    const project = CreationProjectSchema.parse({
      id: "g-ledger",
      name: "Ledger Test",
      goal: "Verify ledger & report & cleanup",
      workspaceKinds: ["game"],
      createdAt: "2026-12-24T00:00:00.000Z",
      updatedAt: "2026-12-24T00:00:00.000Z",
    });
    driver.ensureWorkspace(project, "main", projectRoot);
    fs.writeFileSync(path.join(projectRoot, "scripts", "main.gd"), "extends Node\n");

    const up = upsertExportPresetConfig(projectRoot, {
      name: "Windows Desktop",
      platform: "Windows Desktop",
      exportPath: "exports/game.exe",
    });
    expect(up.created).toBe(true);
    expect(listExportPresetNames(projectRoot)).toEqual(["Windows Desktop"]);

    const ledger = new GameJobLedger(stateDir);
    const contentHash = computeGameWorkspaceContentHash(projectRoot);
    const keyA = computeGameJobCacheKey({
      kind: "export_release",
      workspaceRevision: 1,
      contentHash,
      engineId: "godot4",
      preset: "Windows Desktop",
    });
    const keyB = computeGameJobCacheKey({
      kind: "export_release",
      workspaceRevision: 1,
      contentHash,
      engineId: "godot4",
      preset: "Web",
    });
    expect(keyA).not.toBe(keyB);

    const capDir = path.join(stateDir, "captures", "job-1");
    fs.mkdirSync(capDir, { recursive: true });
    const pngPath = path.join(capDir, "boot.png");
    const pngBytes = minimalValidPngBuffer(4, 4);
    fs.writeFileSync(pngPath, pngBytes);
    expect(verifyPngFileHeader(pngPath).ok).toBe(true);

    const pngSha = sha256Buffer(pngBytes);
    ledger.upsert({
      jobId: "job-1",
      kind: "visual_capture",
      status: "completed",
      cacheKey: keyA,
      workspaceRevision: 1,
      contentHash,
      engineId: "godot4",
      artifacts: [{ relativePath: pngPath, sha256: pngSha, bytes: pngBytes.length, kind: "image" }],
      createdAt: "2026-12-24T00:00:00.000Z",
      updatedAt: "2026-12-24T00:00:00.000Z",
    });

    // Cancelled protection
    ledger.upsert({
      jobId: "job-cancel",
      kind: "headless_check",
      status: "running",
      cacheKey: keyB,
      workspaceRevision: 1,
      contentHash,
      engineId: "godot4",
      artifacts: [],
      createdAt: "2026-12-24T00:00:00.000Z",
      updatedAt: "2026-12-24T00:00:00.000Z",
    });
    ledger.markCancelled("job-cancel", "user cancel");
    const skipped = ledger.updateStatus("job-cancel", { status: "completed" });
    expect(skipped.skippedBecauseCancelled).toBe(true);
    expect(skipped.job.status).toBe("cancelled");

    // Slice approval requires explicit verdict and verifies live SHA-256
    expect(() =>
      ledger.approveSlice({
        jobId: "job-1",
        verdict: undefined as unknown as "approved",
        expectedContentHash: contentHash,
      }),
    ).toThrow(/explicit verdict/i);
    expect(() => ledger.assertCanExport({ expectedContentHash: contentHash })).toThrow(
      /Export blocked/i,
    );

    const approved = ledger.approveSlice({
      jobId: "job-1",
      verdict: "approved",
      expectedContentHash: contentHash,
      headlessPassed: true,
    });
    expect(approved.receipt.captureVerdict).toBe("passed");
    expect(
      ledger.assertCanExport({ expectedContentHash: contentHash, requireVisualVerified: true }),
    ).toBeDefined();

    // Build & inspect report, then verify stale detection after workspace edit
    const rep = buildGameReport({ projectId: "g-ledger", projectRoot, stateDir });
    expect(rep.effectiveState).toBe("passed");
    expect(showGameReport({ projectId: "g-ledger", projectRoot, stateDir }).effectiveState).toBe(
      "passed",
    );

    // Cleanup dryRun=true protects receipt-referenced capture and preserves files
    const staleCapDir = path.join(stateDir, "captures", "old-job");
    fs.mkdirSync(staleCapDir, { recursive: true });
    fs.writeFileSync(path.join(staleCapDir, "old.png"), pngBytes);
    const dry = cleanupGameProject({ projectId: "g-ledger", projectRoot, stateDir });
    expect(dry.dryRun).toBe(true);
    expect(dry.removedPaths).toContain(staleCapDir);
    expect(fs.existsSync(staleCapDir)).toBe(true);
    expect(fs.existsSync(pngPath)).toBe(true);

    // Workspace mutation marks report stale & blocks export
    fs.writeFileSync(path.join(projectRoot, "scripts", "main.gd"), "extends Node\n# modified\n");
    const afterEdit = showGameReport({ projectId: "g-ledger", projectRoot, stateDir });
    expect(afterEdit.effectiveState).toBe("stale");
    const liveHash = computeGameWorkspaceContentHash(projectRoot);
    expect(() => ledger.assertCanExport({ expectedContentHash: liveHash })).toThrow(/stale/i);

    // Tampered PNG fails report verification
    fs.writeFileSync(pngPath, minimalValidPngBuffer(9, 9));
    expect(() =>
      ledger.approveSlice({
        jobId: "job-1",
        verdict: "approved",
        expectedContentHash: contentHash,
      }),
    ).toThrow(/tamper/i);

    // Layer-2A driver verifyArtifact & classifyError & Layer-2B live projection
    const pckPath = path.join(makeTmpDir("af-pck-"), "game.pck");
    fs.writeFileSync(pckPath, Buffer.from("GDPC1234"));
    expect((await godotToolDriver.verifyArtifact!({ filePath: pckPath })).ok).toBe(true);
    expect(classifyGodotFailure({ stderr: "PARSE ERROR: Unexpected token" }).code).toBe(
      "SCRIPT_PARSE_ERROR",
    );
    expect(
      godot4ResourceSets({ isEnabled: () => false }).every((s) =>
        s.providers.every((p) => !p.enabled),
      ),
    ).toBe(true);
  });

  it("enforces roles.workers.enabled lock, duplicate/traversal rejection, dryRun, and sandbox validation in dispatchGameWorkerBatch", async () => {
    const dataRoot = makeTmpDir("af-gw-data-");
    const projectRoot = makeTmpDir("af-gw-proj-");
    const cfgDir = makeTmpDir("af-gw-cfg-");
    const cfgDisabled = path.join(cfgDir, "disabled.json");
    fs.writeFileSync(
      cfgDisabled,
      JSON.stringify({
        schemaVersion: 3,
        executors: { "mock-worker": { kind: "mock_direct", enabled: true } },
        roles: {
          workers: {
            enabled: false,
            adapters: [{ executorId: "mock-worker", enabled: true }],
            slots: {
              game_script_coder: {
                enabled: true,
                primary: "mock-worker",
                candidates: [{ executorId: "mock-worker", enabled: true }],
              },
            },
          },
        },
      }),
      "utf8",
    );

    const mockRegistry = new RoleExecutorRegistry();
    mockRegistry.register({
      kind: "mock_direct",
      supportsMultimodal: false,
      supportsZeroMcp: true,
      supportsStructuredJson: false,
      async executeDirect(req) {
        const briefPath = path.join(req.workDir, "TASK_BRIEF.md");
        const taskText = `${req.prompt}\n${fs.existsSync(briefPath) ? fs.readFileSync(briefPath, "utf8") : ""}`;
        const isBad = taskText.includes("BAD_SCRIPT");
        const text = isBad
          ? 'extends Node\nfunc _ready():\n\tOS.execute("whoami", [])\n'
          : "extends Node\nfunc _ready() -> void:\n\tpass\n";
        return {
          ok: true,
          exitCode: 0,
          stdout: text,
          text,
        };
      },
      parseOutput(raw) {
        return { text: raw.stdout, rawStdout: raw.stdout };
      },
      classifyError() {
        return null;
      },
    });

    // Disabled workers must throw ResourceDisabledError
    await expect(
      dispatchGameWorkerBatch({
        repoRoot,
        dataRoot,
        projectRoot,
        configPath: cfgDisabled,
        registry: mockRegistry,
        tasks: [
          {
            id: "t1",
            role: "game_script_coder",
            targetPath: "scripts/player.gd",
            objective: "Write player controller",
            contextFiles: {},
          },
        ],
      }),
    ).rejects.toThrow(ResourceDisabledError);

    // Duplicate targetPath & traversal rejected
    const cfgEnabled = path.join(cfgDir, "enabled.json");
    fs.writeFileSync(
      cfgEnabled,
      JSON.stringify({
        schemaVersion: 3,
        executors: { "mock-worker": { kind: "mock_direct", enabled: true } },
        roles: {
          workers: {
            enabled: true,
            adapters: [{ executorId: "mock-worker", enabled: true }],
            lastUsed: {
              allocationSet: [{ slotIndex: 0, adapterId: "mock-worker" }],
            },
            slots: {
              game_script_coder: {
                enabled: true,
                primary: "mock-worker",
                candidates: [{ executorId: "mock-worker", enabled: true }],
              },
            },
          },
        },
      }),
      "utf8",
    );

    await expect(
      dispatchGameWorkerBatch({
        repoRoot,
        dataRoot,
        projectRoot,
        configPath: cfgEnabled,
        registry: mockRegistry,
        tasks: [
          {
            id: "d1",
            role: "game_script_coder",
            targetPath: "scripts/a.gd",
            objective: "ok",
            contextFiles: {},
          },
          {
            id: "d2",
            role: "game_script_coder",
            targetPath: "scripts/A.gd",
            objective: "dup",
            contextFiles: {},
          },
        ],
      }),
    ).rejects.toThrow(/Duplicate/i);

    await expect(
      dispatchGameWorkerBatch({
        repoRoot,
        dataRoot,
        projectRoot,
        configPath: cfgEnabled,
        registry: mockRegistry,
        tasks: [
          {
            id: "x1",
            role: "game_script_coder",
            targetPath: "../escape.gd",
            objective: "bad",
            contextFiles: {},
          },
        ],
      }),
    ).rejects.toThrow(/Unsafe|traversal|escape/i);

    // dryRun plans cleanly without invoking executor
    const dry = await dispatchGameWorkerBatch({
      repoRoot,
      dataRoot,
      projectRoot,
      configPath: cfgEnabled,
      registry: mockRegistry,
      dryRun: true,
      tasks: [
        {
          id: "p1",
          role: "game_script_coder",
          targetPath: "scripts/player.gd",
          objective: "ok",
          contextFiles: {},
        },
      ],
    });
    expect(dry.ok).toBe(true);
    expect(dry.stagedFiles).toHaveLength(0);

    // Live batch: valid script staged, unsafe OS.execute script rejected by gdscriptSandbox
    const res = await dispatchGameWorkerBatch({
      repoRoot,
      dataRoot,
      projectRoot,
      configPath: cfgEnabled,
      registry: mockRegistry,
      tasks: [
        {
          id: "ok1",
          role: "game_script_coder",
          targetPath: "scripts/player.gd",
          objective: "SAFE_SCRIPT",
          contextFiles: {},
        },
        {
          id: "bad1",
          role: "game_script_coder",
          targetPath: "scripts/evil.gd",
          objective: "BAD_SCRIPT",
          contextFiles: {},
        },
      ],
    });
    expect(res.ok).toBe(false);
    expect(res.succeeded).toBe(1);
    expect(res.failed).toBe(1);
    expect(res.registerScripts).toEqual(["scripts/player.gd"]);
    expect(res.results[1]?.validationIssues?.[0]).toContain("GDSCRIPT_OS_EXECUTE");
  });
});
