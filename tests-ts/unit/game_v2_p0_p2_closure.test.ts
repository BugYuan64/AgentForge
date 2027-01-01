import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  buildGameCatalogInventory,
  inspectGamePresetReadiness,
  listGamePresets,
} from "../../domains/game/src/gamePresets.js";
import {
  buildGodotProjectConfig,
  GodotWorkspaceDriver,
} from "../../domains/game/src/gameWorkspace.js";
import { createGameMcpServer } from "../../domains/game/src/mcp/server.js";
import {
  evaluateGameApprovalPolicy,
  gameDirectorProfile,
  gameReviewProfile,
} from "../../domains/game/src/roleProfiles.js";
import {
  computeGameJobCacheKey,
  computeGameWorkspaceContentHash,
  GameJobLedger,
  resolveGameStateDir,
} from "../../domains/game/src/shared/gameJobLedger.js";
import { runGameQc } from "../../domains/game/src/shared/gameQc.js";
import {
  approveGameSlice,
  authorGameWorkspace,
  recordGameVisualReview,
} from "../../domains/game/src/shared/gameService.js";
import { startGameWorkerBatchAsync } from "../../domains/game/src/shared/gameWorkers.js";
import { validateGamePatchFiles } from "../../domains/game/src/shared/gdscriptSandbox.js";
import { createGatewayMcpServer, type GatewayDomain } from "../../gateway/src/server.js";
import { defaultPlatformConfigContext } from "../../platform/config/runtimeContext.js";
import {
  CreationProjectSchema,
  GameHandoffMetadataSchema,
  GamePromptSpecSchema,
  PlatformVisualReviewReportSchema,
} from "../../platform/contracts/index.js";
import { RoleExecutorRegistry } from "../../platform/executors/plugin.js";
import { BUILT_IN_PLAN_TEMPLATES } from "../../platform/orchestration/planTemplates.js";
import { BUILT_IN_WORKFLOW_NODES } from "../../platform/orchestration/workflowNodeRegistry.js";
import { compilePromptSpec } from "../../platform/prompt/compiler.js";
import {
  PersistedWorkerJobManager,
  resolveWorkerAllocationSet,
} from "../../platform/roles/index.js";

const REPO_ROOT = path.resolve(fileURLToPath(new URL("../../", import.meta.url)));
const tmpDirs: string[] = [];

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

async function connectInMemory(server: McpServer) {
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: "game-v2-audit", version: "1.0.0" });
  await client.connect(ct);
  return client;
}

function parseToolJson(res: unknown): Record<string, unknown> {
  const content = (res as { content?: Array<{ text?: string }> } | undefined)?.content;
  const text = content?.[0]?.text ?? "{}";
  return JSON.parse(text) as Record<string, unknown>;
}

function makeProject(id = "p-v2") {
  const now = new Date().toISOString();
  return CreationProjectSchema.parse({
    id,
    name: "Game V2 Audit",
    goal: "Audit P0-P2",
    workspaceKinds: ["game"],
    createdAt: now,
    updatedAt: now,
  });
}

afterEach(() => {
  defaultPlatformConfigContext.reset();
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Game Domain V2 Upgrade Closure (P0 + P1 + P2)", () => {
  it("B1 + P2: filters out Video .glsl shaders from game presets and verifies all 7 new dual-engine presets SHA-256", () => {
    const allGamePresets = listGamePresets(REPO_ROOT);
    expect(allGamePresets.length).toBeGreaterThanOrEqual(7);
    expect(allGamePresets.some((p) => p.packId === "builtin-production-presets")).toBe(false);
    expect(allGamePresets.some((p) => p.relativePath.toLowerCase().endsWith(".glsl"))).toBe(false);

    const godotPresets = listGamePresets(REPO_ROOT, undefined, { engineId: "godot4" });
    expect(godotPresets.some((p) => p.id === "kart_drift_controller_3d")).toBe(true);
    expect(godotPresets.some((p) => p.id === "cel_outline_3d")).toBe(true);
    expect(godotPresets.some((p) => p.relativePath.endsWith(".js"))).toBe(false);

    const webPresets = listGamePresets(REPO_ROOT, undefined, { engineId: "web_h5" });
    for (const id of [
      "web_h5_kart_physics",
      "socd_input_stack",
      "spline_curvature_validator",
      "web_h5_portrait_safe_hud",
      "web_h5_playtest_harness",
    ]) {
      const found = webPresets.find((p) => p.id === id);
      expect(found, `Missing Web/H5 preset '${id}'`).toBeDefined();
      const readiness = inspectGamePresetReadiness(REPO_ROOT, found!.category, found!, {
        verifyChecksum: true,
      });
      expect(readiness.ready, `Preset '${id}' not ready: ${readiness.reason}`).toBe(true);
      expect(readiness.checksumVerified).toBe(true);
    }
    expect(webPresets.some((p) => p.relativePath.endsWith(".gd"))).toBe(false);

    const inv = buildGameCatalogInventory(REPO_ROOT, { engineId: "web_h5", verifyChecksum: true });
    expect(inv.summary.totalReady).toBeGreaterThanOrEqual(5);
  });

  it("B2 + B10 + B11: preserves custom project.godot sections, rolls back default_bus_layout.tres, supports allowAutoRebase, and hardens GDScript sandbox", () => {
    const existingCfg = [
      "config_version=5",
      "",
      "[application]",
      'config/name="Custom Kart"',
      'run/main_scene="res://scenes/main.tscn"',
      "",
      "[display]",
      'window/stretch/mode="canvas_items"',
      'window/stretch/aspect="expand"',
      "",
      "[custom_gameplay]",
      "drift_boost=1.45",
      "",
    ].join("\n");
    const rebuilt = buildGodotProjectConfig(
      "Custom Kart",
      {
        mainScene: "scenes/main.tscn",
        dimension: "3d",
        viewportSize: [1080, 1920],
        autoloads: {},
        inputActions: {},
      },
      existingCfg,
    );
    expect(rebuilt).toContain('window/stretch/mode="canvas_items"');
    expect(rebuilt).toContain("[custom_gameplay]");
    expect(rebuilt).toContain("drift_boost=1.45");

    // B11: sandbox blocks ClassDB.instantiate, Thread.new, absolute FileAccess paths, ProjectSettings.globalize_path
    const evil = validateGamePatchFiles([
      {
        relativePath: "scripts/bypass.gd",
        content: [
          "extends Node",
          "func _ready() -> void:",
          '\tvar x = ClassDB.instantiate("OS")',
          "\tvar t := Thread.new()",
          '\tvar f := FileAccess.open("C:/Windows/win.ini", FileAccess.READ)',
          '\tvar g := ProjectSettings.globalize_path("user://save.dat")',
          "",
        ].join("\n"),
      },
    ]);
    expect(evil.ok).toBe(false);
    expect(evil.blockingIssues.length).toBeGreaterThanOrEqual(4);

    // B10: rollback restores default_bus_layout.tres on broken patch + allowAutoRebase works
    const root = makeTmpDir("af-v2-rollback-");
    const dataRoot = makeTmpDir("af-v2-rdata-");
    const project = makeProject("p-rb");
    const driver = new GodotWorkspaceDriver(dataRoot);
    driver.ensureWorkspace(project, "main", root);
    fs.mkdirSync(path.join(root, "scenes"), { recursive: true });
    fs.writeFileSync(
      path.join(root, "scenes", "main.tscn"),
      '[gd_scene format=3]\n[node name="Main" type="Node3D"]\n',
    );
    const okPatch = authorGameWorkspace({
      dataRoot,
      project,
      workspaceId: "main",
      projectRoot: root,
      payload: {
        audioBuses: ["Master", "SFX"],
        writeFiles: [{ relativePath: "scripts/a.gd", content: "extends Node\n" }],
      },
      bypassDisabledCheck: true,
    });
    expect(okPatch.revision).toBe(2);
    const busBefore = fs.readFileSync(path.join(root, "default_bus_layout.tres"), "utf8");

    expect(() =>
      authorGameWorkspace({
        dataRoot,
        project,
        workspaceId: "main",
        projectRoot: root,
        baseRevision: 2,
        payload: {
          audioBuses: ["Master", "SFX", "BrokenBus"],
          writeFiles: [
            {
              relativePath: "scenes/bad.tscn",
              content:
                '[gd_scene format=3]\n[ext_resource type="Script" path="res://scripts/does_not_exist.gd" id="1"]\n[node name="Bad" type="Node"]\n',
            },
          ],
        },
        bypassDisabledCheck: true,
      }),
    ).toThrow(/lint|reference|missing/i);
    expect(fs.readFileSync(path.join(root, "default_bus_layout.tres"), "utf8")).toBe(busBefore);

    const rebased = authorGameWorkspace({
      dataRoot,
      project,
      workspaceId: "main",
      projectRoot: root,
      baseRevision: 1,
      allowAutoRebase: true,
      payload: {
        writeFiles: [{ relativePath: "scripts/b.gd", content: "extends Node\n" }],
      },
      bypassDisabledCheck: true,
    });
    expect(rebased.revision).toBe(3);
    expect(rebased.rebasedFromRevision).toBe(1);
  });

  it("B4 + B5 + B9 + P1 7-axis: enforces hitbox evidenceFlags, blocks forged reviews/failed headless in approveGameSlice, and accepts top-level findingResolutions & 7-axis scorecard", async () => {
    const report = PlatformVisualReviewReportSchema.parse({
      reviewId: "rev-7axis",
      domain: "game",
      projectId: "p-7",
      round: 1,
      reviewerExecutor: "mock",
      multimodalVerified: true,
      verdict: "approve",
      summary: "7-axis test",
      evidenceImagePaths: ["captures/frame_01.png"],
      gameScorecard: {
        figureGroundReadability: 8,
        hudSafeZones: 8,
        hitboxAlignment: 9,
        stateClarity: 8,
        visualCohesion: 8,
        controlsAndFeel: 8,
        assetAndStyleFidelity: 8,
      },
      createdAt: new Date().toISOString(),
    });

    // B4: evidenceFlags.hasHitboxOverlay = true preserves hitboxAlignment=9 even when filename lacks "hitbox"
    const preserved = gameReviewProfile.evaluateDomainVerdict!(report, {
      domain: "game",
      projectId: "p-7",
      round: 1,
      evidenceImages: [{ path: "captures/frame_01.png", kind: "keyframe" }],
      referenceImagePaths: [],
      styleFidelityChecks: [],
      previousIssues: [],
      openFindings: [],
      graphicalSessionAvailable: true,
      evidenceFlags: { hasHitboxOverlay: true, headlessPassed: true, requireSevenAxis: true },
    });
    expect(preserved.verdict).toBe("approve");
    expect(preserved.gameScorecard?.hitboxAlignment).toBe(9);
    expect(preserved.domainAssessment?.hitboxBasis).toBe("hitbox_overlay");

    // 7-axis floor: controlsAndFeel < 6 blocks approval
    const weakFeel = evaluateGameApprovalPolicy(
      {
        ...report,
        gameScorecard: { ...report.gameScorecard!, controlsAndFeel: 5 },
      },
      { captureCount: 2, hasHitboxOverlay: true, requireSevenAxis: true },
    );
    expect(weakFeel.verdict).toBe("revise");
    expect(weakFeel.issues.some((i) => i.message.includes("controlsAndFeel"))).toBe(true);

    // B5: approveGameSlice blocks forged reviewId & failed headless check
    const root = makeTmpDir("af-v2-slice-");
    const dataRoot = makeTmpDir("af-v2-sdata-");
    const project = makeProject("p-slice");
    const driver = new GodotWorkspaceDriver(dataRoot);
    driver.ensureWorkspace(project, "main", root);
    fs.mkdirSync(path.join(root, "scenes"), { recursive: true });
    fs.writeFileSync(
      path.join(root, "scenes", "main.tscn"),
      '[gd_scene format=3]\n[node name="Main" type="Node3D"]\n',
    );
    const contentHash = computeGameWorkspaceContentHash(root);
    const stateDir = resolveGameStateDir(root);
    const ledger = new GameJobLedger(stateDir);
    const now = new Date().toISOString();
    ledger.upsert({
      jobId: "job-head-fail",
      kind: "headless_check",
      status: "failed",
      cacheKey: computeGameJobCacheKey({
        kind: "headless_check",
        workspaceRevision: 1,
        contentHash,
        engineId: "godot4",
      }),
      workspaceRevision: 1,
      contentHash,
      engineId: "godot4",
      artifacts: [],
      summary: "Headless failed",
      error: "Test failure",
      createdAt: now,
      updatedAt: now,
    });
    ledger.upsert({
      jobId: "job-cap-1",
      kind: "visual_capture",
      status: "completed",
      cacheKey: computeGameJobCacheKey({
        kind: "visual_capture",
        workspaceRevision: 1,
        contentHash,
        engineId: "godot4",
      }),
      workspaceRevision: 1,
      contentHash,
      engineId: "godot4",
      artifacts: [],
      summary: "Capture ok",
      createdAt: now,
      updatedAt: now,
    });

    // Forged visualReviewId must be rejected
    expect(() =>
      approveGameSlice({
        projectRoot: root,
        jobId: "job-cap-1",
        verdict: "approved",
        headlessPassed: true,
        allowVisualUnverified: true,
        visualReviewId: "rev-forged-does-not-exist",
        visualReviewVerdict: "approve",
      }),
    ).toThrow(/visual review|not found|failed/i);

    // Failed headless check cannot be overridden with headlessPassed: true
    recordGameVisualReview(root, {
      reviewId: "rev-real-1",
      reviewer: "critic",
      verdict: "approve",
      summary: "ok",
      blockingCount: 0,
    });
    expect(() =>
      approveGameSlice({
        projectRoot: root,
        jobId: "job-cap-1",
        verdict: "approved",
        headlessPassed: true,
        allowVisualUnverified: true,
        visualReviewId: "rev-real-1",
        visualReviewVerdict: "approve",
      }),
    ).toThrow(/headless/i);

    // B9: top-level findingResolutions in submit_review closes prior open findings
    const srv = createGameMcpServer({ repoRoot: REPO_ROOT, dataRoot: makeTmpDir("af-v2-sub-") });
    const client = await connectInMemory(srv.server);
    try {
      const projDir = makeTmpDir("af-v2-subproj-");
      await client.callTool({
        name: "game_scaffold",
        arguments: { projectId: "p-sub", engineId: "web_h5", projectDir: projDir },
      });
      // Persist a real capture ledger entry so submit_review has captureCount >= 1
      const fakePng = path.join(projDir, ".vc-game", "captures", "cap-sub", "boot.png");
      fs.mkdirSync(path.dirname(fakePng), { recursive: true });
      const pngBuf = Buffer.alloc(33);
      pngBuf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
      pngBuf.writeUInt32BE(13, 8);
      pngBuf.write("IHDR", 12, "ascii");
      pngBuf.writeUInt32BE(64, 16);
      pngBuf.writeUInt32BE(64, 20);
      fs.writeFileSync(fakePng, pngBuf);
      const subHash = computeGameWorkspaceContentHash(projDir);
      const subLedger = new GameJobLedger(resolveGameStateDir(projDir));
      const { sha256Buffer } = await import("../../platform/core/hash.js");
      subLedger.upsert({
        jobId: "cap-sub",
        kind: "visual_capture",
        status: "completed",
        cacheKey: computeGameJobCacheKey({
          kind: "visual_capture",
          workspaceRevision: 1,
          contentHash: subHash,
          engineId: "web_h5",
        }),
        workspaceRevision: 1,
        contentHash: subHash,
        engineId: "web_h5",
        artifacts: [
          {
            relativePath: fakePng,
            sha256: sha256Buffer(pngBuf),
            bytes: pngBuf.length,
            kind: "image",
          },
        ],
        summary: "Stub capture",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      runGameQc({ projectId: "p-sub", projectRoot: projDir });
      const r1 = parseToolJson(
        await client.callTool({
          name: "game_verify",
          arguments: {
            projectId: "p-sub",
            projectDir: projDir,
            check: "submit_review",
            verdict: "revise",
            summary: "Fix drift boost indicator",
            selfReviewReason: "test",
            issues: [
              {
                targetId: "p-sub",
                severity: "blocking",
                category: "style_fidelity",
                message: "Drift nitro bar overlaps speed label",
                suggestedFix: "Shift bar 16px down",
              },
            ],
            gameScorecard: {
              figureGroundReadability: 7,
              hudSafeZones: 5,
              hitboxAlignment: 7,
              stateClarity: 7,
              visualCohesion: 7,
              controlsAndFeel: 7,
              assetAndStyleFidelity: 7,
            },
          },
        }),
      );
      expect((r1.review as { verdict: string }).verdict).toBe("revise");
      const openFindingId = (
        (r1.review as { issues: Array<{ findingId?: string }> }).issues[0] as Record<
          string,
          unknown
        >
      )?.findingId;

      // Also verify quitAfter=0 is accepted by game_verify Zod schema (B3)
      const gameSpecs = srv.toolSpecs.find((t) => t.name === "game_verify")!;
      expect(() =>
        gameSpecs.inputSchema.parse({
          projectId: "p-sub",
          check: "headless_check",
          quitAfter: 0,
        }),
      ).not.toThrow();

      // Submit round 2 with top-level findingResolutions
      if (typeof openFindingId === "string") {
        const r2 = parseToolJson(
          await client.callTool({
            name: "game_verify",
            arguments: {
              projectId: "p-sub",
              projectDir: projDir,
              check: "submit_review",
              verdict: "approve",
              summary: "Fixed nitro bar",
              selfReviewReason: "test",
              findingResolutions: [
                {
                  findingId: openFindingId,
                  status: "resolved",
                  evidenceRef: "captures/r2.png",
                },
              ],
              gameScorecard: {
                figureGroundReadability: 8,
                hudSafeZones: 8,
                hitboxAlignment: 7,
                stateClarity: 8,
                visualCohesion: 8,
                controlsAndFeel: 8,
                assetAndStyleFidelity: 8,
              },
            },
          }),
        );
        expect(r2.recorded).toBe(true);
      }
    } finally {
      await client.close();
      await srv.server.close();
    }
  });

  it("P1 + P2: supports slotPreferences, quantitative prompt compilation (forWebGame), per-task async game workers, Gateway legacy godot_* alias routing, game_project, multi-asset handoff, and 2 new flagship DAG templates", async () => {
    // 1. Quantitative GamePromptSpec + forWebGame execution tokens
    const spec = GamePromptSpecSchema.parse({
      domain: "game",
      targetEngineId: "web_h5",
      targetPlatforms: ["mobile_portrait", "desktop_landscape"],
      bundleBudgetKb: 2048,
      forbiddenLiteralCopy: ["新年快乐", "春节特辑"],
      symbolicMotifs: ["vermilion lanterns", "red lacquered arches", "golden koi banners"],
      coreLoop: "Arcade kart drift-boost racing across 3 laps",
      playerControls: ["A/D or Left/Right (SOCD last-input-wins)", "Space drift", "Touch buttons"],
      winConditions: ["Complete 3 laps"],
      gameplayFeelContract: {
        inputMode: "free_heading",
        socdRule: "last_input_wins",
        autoSteerAssist: false,
        minTurnRadius: 8.5,
        maxTrackCurvature: 0.08,
        driftRadius: 6.2,
        nitroDurationSec: 1.8,
        nitroSpeedBoost: 1.38,
      },
      assetRequirements: [
        {
          id: "hero-karts",
          domain: "modeling",
          kind: "model_3d",
          count: 3,
          description: "3 selectable karts with uniform craft parity",
        },
      ],
    });
    const compiled = compilePromptSpec(spec);
    expect(compiled.executionTokens?.forWebGame).toBeDefined();
    expect(compiled.executionTokens?.forWebGame?.forbiddenLiteralCopy).toEqual([
      "新年快乐",
      "春节特辑",
    ]);
    expect(compiled.executionTokens?.forWebGame?.bundleBudgetKb).toBe(2048);

    // 2. Director two-instance resolution
    expect(gameDirectorProfile.resolveRoleInstance?.({ domain: "game", mode: "ideation" })).toBe(
      "game_concept_designer",
    );
    expect(gameDirectorProfile.resolveRoleInstance?.({ domain: "game", mode: "refine" })).toBe(
      "game_systems_architect",
    );

    // 3. roles.workers.slotPreferences heterogeneous routing
    const cfgDir = makeTmpDir("af-v2-slotpref-");
    const cfgPath = path.join(cfgDir, "resources/registry/agentforge.resources.json");
    fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
    const baseCfg = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, "resources/registry/agentforge.resources.json"), "utf8"),
    );
    baseCfg.roles.workers.enabled = true;
    baseCfg.roles.workers.slotPreferences = {
      game_scene_ui_coder: [{ slotIndex: 0, adapterId: "agy-cli", effort: "xhigh" }],
      game_gameplay_coder: [{ slotIndex: 0, adapterId: "codex-cli", effort: "max" }],
    };
    fs.writeFileSync(cfgPath, JSON.stringify(baseCfg, null, 2), "utf8");
    const uiSlot = resolveWorkerAllocationSet({
      repoRoot: cfgDir,
      configPath: cfgPath,
      role: "game_scene_ui_coder",
    });
    const gpSlot = resolveWorkerAllocationSet({
      repoRoot: cfgDir,
      configPath: cfgPath,
      role: "game_gameplay_coder",
    });
    expect(uiSlot.source).toBe("slot_preference");
    expect(uiSlot.allocationSet[0]?.adapterId).toBe("agy-cli");
    expect(gpSlot.source).toBe("slot_preference");
    expect(gpSlot.allocationSet[0]?.adapterId).toBe("codex-cli");

    // 4. Per-task sharded startGameWorkerBatchAsync
    const wRoot = makeTmpDir("af-v2-wasync-");
    const wData = makeTmpDir("af-v2-wdata-");
    const registry = new RoleExecutorRegistry();
    registry.register({
      kind: "deterministic_local",
      supportsMultimodal: false,
      supportsZeroMcp: true,
      supportsStructuredJson: false,
      parseOutput: (raw) => ({ rawText: raw.stdout, rawStdout: raw.stdout }),
      classifyError: () => null,
      async executeDirect(req) {
        fs.mkdirSync(path.join(req.workDir, "output"), { recursive: true });
        fs.writeFileSync(
          path.join(req.workDir, "output", "kart.js"),
          "export function stepKart(dt) { return dt; }\n",
        );
        return {
          ok: true,
          stdout: "export function stepKart(dt) { return dt; }\n",
          exitCode: 0,
          durationMs: 5,
        };
      },
    });
    const detCfgPath = path.join(cfgDir, "det-workers.json");
    baseCfg.roles.workers.adapters = [
      ...(baseCfg.roles.workers.adapters ?? []),
      {
        candidateId: "deterministic-local",
        executorId: "deterministic-local",
        enabled: true,
        priority: 100,
      },
    ];
    baseCfg.roles.workers.lastUsed = {
      concurrency: 2,
      allocationSet: [{ slotIndex: 0, adapterId: "deterministic-local" }],
    };
    baseCfg.roles.workers.slotPreferences = undefined;
    fs.writeFileSync(detCfgPath, JSON.stringify(baseCfg, null, 2), "utf8");
    fs.writeFileSync(
      path.join(wRoot, "workspace.json"),
      JSON.stringify({
        schemaVersion: 1,
        workspaceId: "main",
        engine: "web_h5",
        renderer: "canvas2d",
        dimension: "2d",
        viewportProfile: "dual_mobile_pc",
        viewportSize: [390, 844],
        entryHtml: "index.html",
        entryScript: "src/main.js",
        forbiddenLiteralCopy: [],
        scripts: ["src/main.js"],
        scenes: [],
        assets: [],
        tests: [],
        revision: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
    );
    const jobManager = new PersistedWorkerJobManager(wData);
    const started = startGameWorkerBatchAsync({
      projectId: "p-async-w",
      repoRoot: REPO_ROOT,
      dataRoot: wData,
      projectRoot: wRoot,
      configPath: detCfgPath,
      engineId: "web_h5",
      role: "game_gameplay_coder",
      jobManager,
      registry,
      tasks: [
        {
          id: "t-kart",
          role: "game_gameplay_coder",
          targetPath: "src/kart.js",
          objective: "Write kart physics module",
          contextFiles: {},
        },
      ],
    });
    expect(started.batchId).toBeTruthy();
    expect(started.jobs).toHaveLength(1);
    const waited = await jobManager.waitForJobs(
      started.jobs.map((j) => j.jobId),
      15_000,
    );
    expect(waited.completed).toBe(true);
    expect(waited.jobs[0]?.status, JSON.stringify(waited.jobs[0])).toBe("succeeded");

    // 5. Gateway legacy godot_* -> game_* alias forwarding + <= 800 token budget
    let forwardedTool = "";
    const gw = createGatewayMcpServer({
      repoRoot: REPO_ROOT,
      spawnDomainChild: async (domain: GatewayDomain) => {
        const childSrv = new McpServer({ name: `mock-${domain}`, version: "0.1.0" });
        childSrv.registerTool(
          "game_scaffold",
          { description: "Scaffold game", inputSchema: z.object({ projectId: z.string() }) },
          async ({ projectId }) => {
            forwardedTool = "game_scaffold";
            return { content: [{ type: "text", text: JSON.stringify({ ok: true, projectId }) }] };
          },
        );
        const childClient = await connectInMemory(childSrv);
        return {
          client: childClient,
          async close() {
            await childClient.close().catch(() => {});
            await childSrv.close().catch(() => {});
          },
        };
      },
    });
    const gwClient = await connectInMemory(gw.server);
    try {
      const { tools } = await gwClient.listTools();
      const approxTokens = Math.round(
        (Buffer.byteLength(JSON.stringify(tools), "utf8") +
          Buffer.byteLength(gwClient.getInstructions() ?? "", "utf8")) /
          4,
      );
      expect(approxTokens).toBeLessThanOrEqual(800);

      const aliasRes = await gwClient.callTool({
        name: "domain_call",
        arguments: { domain: "game", tool: "godot_scaffold", args: { projectId: "legacy-1" } },
      });
      expect(aliasRes.isError).not.toBe(true);
      expect(forwardedTool).toBe("game_scaffold");
    } finally {
      await gwClient.close();
      await gw.server.close();
    }

    // 6. game_project & multi-asset handoff_bundle + GameHandoffMetadataSchema
    const gSrv = createGameMcpServer({ repoRoot: REPO_ROOT, dataRoot: makeTmpDir("af-v2-gp-") });
    const gClient = await connectInMemory(gSrv.server);
    try {
      const pDir = makeTmpDir("af-v2-gproj-");
      const sc = await gClient.callTool({
        name: "game_scaffold",
        arguments: { projectId: "gp-1", engineId: "web_h5", projectDir: pDir },
      });
      expect(sc.isError).not.toBe(true);

      const statusRes = parseToolJson(
        await gClient.callTool({
          name: "game_project",
          arguments: { action: "status", projectId: "gp-1", projectDir: pDir },
        }),
      );
      expect(statusRes.initialized).toBe(true);
      expect(statusRes.engineId).toBe("web_h5");

      const f1 = path.join(pDir, "src", "main.js");
      const f2 = path.join(pDir, "index.html");
      const meta = GameHandoffMetadataSchema.parse({
        targetEngine: "web_h5",
        lodTier: "hero",
        unitScale: 1,
        facingAxis: "-Z",
      });
      const hoRes = parseToolJson(
        await gClient.callTool({
          name: "handoff_bundle",
          arguments: {
            action: "export",
            projectId: "gp-1",
            projectDir: pDir,
            sourcePaths: [f1, f2],
            kind: "other",
            metadata: meta,
          },
        }),
      );
      expect((hoRes.manifest as { assets: unknown[] }).assets.length).toBe(2);
    } finally {
      await gClient.close();
      await gSrv.server.close();
    }

    // 7. 2 new flagship DAG templates + 4 new workflow nodes
    const templateIds = BUILT_IN_PLAN_TEMPLATES.map((t) => t.id);
    expect(BUILT_IN_PLAN_TEMPLATES).toHaveLength(18);
    expect(templateIds).toContain("dag-web-h5-playable-game");
    expect(templateIds).toContain("dag-cross-domain-3d-game-production");

    const nodeIds = BUILT_IN_WORKFLOW_NODES.map((n) => n.id);
    expect(nodeIds).toEqual(
      expect.arrayContaining([
        "node.game.playtest_verify",
        "node.game.web_h5_scaffold",
        "node.game.web_h5_author",
        "node.game.web_h5_export",
      ]),
    );
  });
});
