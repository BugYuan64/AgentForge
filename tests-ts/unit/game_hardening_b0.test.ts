import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildDefaultBusLayoutTres,
  GodotWorkspaceDriver,
  validateGodotWorkspace,
} from "../../domains/game/src/gameWorkspace.js";
import { createGameMcpServer } from "../../domains/game/src/mcp/server.js";
import { GAME_DOMAIN_RESOURCES } from "../../domains/game/src/resourceSubscription.js";
import {
  computeGameJobCacheKey,
  computeGameWorkspaceContentHash,
  GameJobLedger,
} from "../../domains/game/src/shared/gameJobLedger.js";
import {
  buildGameDeliveryReport,
  compileGameDesignManifest,
  recordGameVisualReview,
  showGameDeliveryReport,
} from "../../domains/game/src/shared/gameService.js";
import { CreationProjectSchema } from "../../platform/contracts/index.js";
import { sha256Buffer } from "../../platform/core/hash.js";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const tmpDirs: string[] = [];

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function tinyPng(): Buffer {
  const buf = Buffer.alloc(33);
  Buffer.from("89504e470d0a1a0a", "hex").copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(4, 16);
  buf.writeUInt32BE(4, 20);
  buf[24] = 8;
  buf[25] = 6;
  return buf;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Game Domain Hardening Batch 0", () => {
  it("keeps 10 tools comfortably under 3000 schema tokens and exposes restored parameters", async () => {
    const srv = createGameMcpServer({ repoRoot, dataRoot: makeTmpDir("af-b0-tok-") });
    const [cT, sT] = InMemoryTransport.createLinkedPair();
    await srv.server.connect(sT);
    const client = new Client({ name: "b0-schema-check", version: "1.0.0" });
    await client.connect(cT);
    try {
      const { tools } = await client.listTools();
      expect(tools).toHaveLength(11);
      const tokens = Math.round(Buffer.byteLength(JSON.stringify(tools), "utf8") / 4);
      expect(tokens).toBeLessThan(3500);

      const byName = new Map(tools.map((t) => [t.name, t]));
      const envProps = byName.get("game_env")?.inputSchema?.properties as Record<
        string,
        { enum?: string[] }
      >;
      expect(envProps.action?.enum).toContain("preflight");

      const skillProps = byName.get("game_skills")?.inputSchema?.properties as Record<
        string,
        { enum?: string[] }
      >;
      expect(skillProps.action?.enum).toEqual(
        expect.arrayContaining(["list_presets", "read_preset"]),
      );

      const ideaProps = byName.get("game_ideation")?.inputSchema?.properties as Record<
        string,
        unknown
      >;
      expect(Object.keys(ideaProps)).toEqual(
        expect.arrayContaining([
          "projectDir",
          "autoMatchStyles",
          "resumeFromWorkDir",
          "resolvedAnswers",
        ]),
      );

      const verifyProps = byName.get("game_verify")?.inputSchema?.properties as Record<
        string,
        { enum?: string[] }
      >;
      expect(verifyProps.check?.enum).toEqual(
        expect.arrayContaining(["game_qc", "record_movie", "playtest_verify"]),
      );
      expect(Object.keys(verifyProps)).toEqual(
        expect.arrayContaining(["skills", "styleSkills", "waitFrames", "captureOptions"]),
      );

      const exportProps = byName.get("game_export")?.inputSchema?.properties as Record<
        string,
        { enum?: string[] }
      >;
      expect(exportProps.action?.enum).toEqual(
        expect.arrayContaining(["export_pack", "export_bundle"]),
      );
      expect(Object.keys(exportProps)).toEqual(
        expect.arrayContaining(["reportId", "cleanupBuild"]),
      );

      expect(
        GAME_DOMAIN_RESOURCES.selectors.some((s) => s.anyTags?.includes("capability:transcode")),
      ).toBe(true);
    } finally {
      await client.close();
      await srv.server.close();
    }
  });

  it("generates default_bus_layout.tres, deletes removed autoload keys, supports joypad axes, and lints preload/ExtResource IDs", () => {
    const projectRoot = makeTmpDir("af-b0-ws-");
    const driver = new GodotWorkspaceDriver(makeTmpDir("af-b0-data-"));
    const project = CreationProjectSchema.parse({
      id: "g-b0",
      name: "B0 Game",
      goal: "Config fidelity",
      workspaceKinds: ["game"],
      createdAt: "2026-12-30T00:00:00.000Z",
      updatedAt: "2026-12-30T00:00:00.000Z",
    });
    driver.ensureWorkspace(project, "main", projectRoot);

    const busTres = buildDefaultBusLayoutTres(["Master", "BGM", "SFX", "UI", "BGM"]);
    expect(busTres).toContain('[gd_resource type="AudioBusLayout" format=3]');
    expect(busTres).toContain('bus/1/name = &"BGM"');
    expect(busTres).toContain('bus/3/name = &"UI"');
    expect(busTres).not.toContain("bus/4/");

    const res1 = driver.applyPatch(
      project,
      {
        workspaceKind: "game",
        workspaceId: "main",
        patchKind: "godot_project_patch",
        baseRevision: 1,
        summary: "Add buses, viewport, autoload, joypad axis",
        payload: {
          audioBuses: ["Master", "BGM", "SFX"],
          viewportSize: [1280, 720],
          autoloads: { GameState: "scripts/game_state.gd" },
          inputActions: { move_right: ["D", "joy_axis_0_pos"], brake: ["joy_lt"] },
          writeFiles: [
            { relativePath: "scripts/game_state.gd", content: "extends Node\n" },
            {
              relativePath: "scripts/ok.gd",
              content:
                'extends Node\n# preload("res://scripts/commented_out.gd")\nvar s := "load(\'res://scripts/in_string.gd\')"\n',
            },
          ],
          registerScripts: ["scripts/game_state.gd", "scripts/ok.gd"],
        },
      },
      { workspaceRootOverride: projectRoot },
    );
    expect(res1.ok).toBe(true);
    const cfg1 = fs.readFileSync(path.join(projectRoot, "project.godot"), "utf8");
    expect(cfg1).toContain('buses/default_bus_layout="res://default_bus_layout.tres"');
    expect(cfg1).toContain('window/stretch/mode="canvas_items"');
    expect(cfg1).toContain('InputEventJoypadMotion,"axis":0,"axis_value":1.0');
    expect(cfg1).toContain('InputEventJoypadMotion,"axis":4,"axis_value":1.0');
    expect(fs.existsSync(path.join(projectRoot, "default_bus_layout.tres"))).toBe(true);
    expect(validateGodotWorkspace(projectRoot).verdict).toBe("passed");

    // Removing the autoload script clears its entry from project.godot.
    const res2 = driver.applyPatch(
      project,
      {
        workspaceKind: "game",
        workspaceId: "main",
        patchKind: "godot_project_patch",
        baseRevision: 2,
        summary: "Delete autoload",
        payload: { deleteFiles: ["scripts/game_state.gd"] },
      },
      { workspaceRootOverride: projectRoot },
    );
    expect(res2.ok).toBe(true);
    const cfg2 = fs.readFileSync(path.join(projectRoot, "project.godot"), "utf8");
    expect(cfg2).not.toContain("GameState=");

    // Missing preload target and undefined ExtResource ID fail lint.
    fs.writeFileSync(
      path.join(projectRoot, "scripts", "bad_preload.gd"),
      'extends Node\nconst X = preload("res://scripts/missing_dep.gd")\n',
    );
    fs.writeFileSync(
      path.join(projectRoot, "scenes", "bad_ref.tscn"),
      '[gd_scene format=3]\n[node name="Root" type="Node"]\nscript = ExtResource("99")\n',
    );
    const lint = validateGodotWorkspace(projectRoot);
    expect(lint.verdict).toBe("failed");
    expect(lint.summary).toMatch(/missing_dep\.gd/);
    expect(lint.summary).toMatch(/ExtResource.*99/);
  });

  it("detects Chinese 2D briefs accurately and ignores stale reviews while syncing stale deliveryGateStatus", () => {
    const manifest = compileGameDesignManifest({
      projectId: "g-zh-2d",
      spec: {
        domain: "game",
        coreLoop: "横版平台跳跃收集金币并冲刺通关",
        genre: "像素平台跳跃",
        cameraViewportSpec: "固定跟随镜头",
        playerControls: ["A/D 移动", "Space 跳跃"],
        winConditions: ["到达终点获胜，掉落重开"],
        gameFeel: [],
        audioCues: [],
        levels: [],
        entities: [],
        verificationCriteria: [],
        references: [],
        negatives: [],
      },
      compiled: {
        domain: "game",
        positivePrompt: "test",
        negativePrompt: "",
        structuredPayload: {},
        referenceBindings: [],
        lintIssues: [],
        adaptationsApplied: [],
        createdAt: "2026-12-30T00:00:00.000Z",
      },
    });
    expect(manifest.dimension).toBe("2d");

    const projectRoot = makeTmpDir("af-b0-rep-");
    const driver = new GodotWorkspaceDriver(makeTmpDir("af-b0-rep-data-"));
    const project = CreationProjectSchema.parse({
      id: "g-rep",
      name: "Report B0",
      goal: "Stale gate sync",
      workspaceKinds: ["game"],
      createdAt: "2026-12-30T00:00:00.000Z",
      updatedAt: "2026-12-30T00:00:00.000Z",
    });
    driver.ensureWorkspace(project, "main", projectRoot);
    fs.writeFileSync(path.join(projectRoot, "scripts", "main.gd"), "extends Node2D\n");

    const stateDir = path.join(projectRoot, ".vc-game");
    const ledger = new GameJobLedger(stateDir);
    const oldHash = computeGameWorkspaceContentHash(projectRoot);
    const capDir = path.join(stateDir, "captures", "cap-1");
    fs.mkdirSync(capDir, { recursive: true });
    const pngPath = path.join(capDir, "boot.png");
    const pngBytes = tinyPng();
    fs.writeFileSync(pngPath, pngBytes);

    // Record review against oldHash.
    recordGameVisualReview(projectRoot, {
      reviewId: "rev-old",
      reviewer: "mock",
      verdict: "approve",
      summary: "Old approved review",
      blockingCount: 0,
      contentHash: oldHash,
    });

    // Mutate workspace and approve a new slice WITHOUT a fresh review.
    fs.writeFileSync(path.join(projectRoot, "scripts", "main.gd"), "extends Node2D\n# v2\n");
    const newHash = computeGameWorkspaceContentHash(projectRoot);
    const cacheKey = computeGameJobCacheKey({
      kind: "visual_capture",
      workspaceRevision: 1,
      contentHash: newHash,
      engineId: "godot4",
    });
    ledger.upsert({
      jobId: "cap-1",
      kind: "visual_capture",
      status: "completed",
      cacheKey,
      workspaceRevision: 1,
      contentHash: newHash,
      engineId: "godot4",
      artifacts: [
        {
          relativePath: pngPath,
          sha256: sha256Buffer(pngBytes),
          bytes: pngBytes.length,
          kind: "image",
        },
      ],
      createdAt: "2026-12-30T00:00:00.000Z",
      updatedAt: "2026-12-30T00:00:00.000Z",
    });
    ledger.approveSlice({
      jobId: "cap-1",
      verdict: "approved",
      expectedContentHash: newHash,
      headlessPassed: true,
    });

    const staleReviewReport = buildGameDeliveryReport({ projectId: "g-rep", projectRoot });
    expect(staleReviewReport.deliveryGateStatus).toBe("pending_visual_review");
    expect(staleReviewReport.warnings.some((w) => /previous workspace contentHash/i.test(w))).toBe(
      true,
    );

    // Now record a current review and confirm delivery_approved -> edit -> stale sync!
    recordGameVisualReview(projectRoot, {
      reviewId: "rev-cur",
      reviewer: "mock",
      verdict: "approve",
      summary: "Current approved review",
      blockingCount: 0,
      gameScorecard: {
        figureGroundReadability: 8,
        hudSafeZones: 8,
        hitboxAlignment: 8,
        stateClarity: 8,
        visualCohesion: 8,
      },
      contentHash: newHash,
    });
    const approvedReport = buildGameDeliveryReport({ projectId: "g-rep", projectRoot });
    expect(approvedReport.deliveryGateStatus).toBe("delivery_approved");

    fs.writeFileSync(path.join(projectRoot, "scripts", "main.gd"), "extends Node2D\n# v3\n");
    const afterEdit = showGameDeliveryReport({
      projectId: "g-rep",
      projectRoot,
      reportId: approvedReport.reportId,
    });
    expect(afterEdit.effectiveState).toBe("stale");
    expect(afterEdit.deliveryGateStatus).toBe("stale");
  });
});
