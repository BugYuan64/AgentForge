import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GameDomainAdapter } from "../../domains/game/src/gameAdapter.js";
import { createGameMcpServer } from "../../domains/game/src/mcp/server.js";
import { gameDirectorProfile } from "../../domains/game/src/roleProfiles.js";
import {
  adaptRefinedGameSpecToPromptInput,
  formatGameWorkerGuidance,
  loadCompiledGameSpec,
  persistCompiledGameSpec,
  persistRefinedGameSpec,
} from "../../domains/game/src/shared/promptBridge.js";
import { GamePromptSpecSchema } from "../../platform/contracts/prompt.js";
import { BUILT_IN_PLAN_TEMPLATES } from "../../platform/orchestration/planTemplates.js";
import { compilePromptSpec } from "../../platform/prompt/compiler.js";
import { assessPromptEntryClarity } from "../../platform/prompt/methodology.js";

const repoRoot = process.cwd();
const tmpDirs: string[] = [];

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Game Domain Hardening Batch 3", () => {
  it("compiles GamePromptSpec with 3-tier priority blocks, forGodot tokens, and capture-state reviewer checks", () => {
    const spec = GamePromptSpecSchema.parse({
      domain: "game",
      title: "Beacon Runner",
      targetEngineId: "godot4",
      dimension: "2d",
      viewportSize: [1280, 720],
      renderingMethod: "gl_compatibility",
      coreLoop: "Dodge hazards and collect energy beacons before the timer hits zero.",
      artDirection: "High-contrast slate arena with amber beacons",
      figureGroundReadability: "Bright amber player and beacons over matte dark slate floor",
      cameraViewportSpec: "Fixed 2D orthographic arena camera",
      playerControls: ["WASD move", "Space dash"],
      winConditions: ["Collect 5 beacons", "Lose on 0 HP with retry"],
      audioCues: ["Beacon pickup chime", "Damage thud"],
      gameFeel: ["Hitstop 50ms", "Coyote time 120ms"],
      verificationCriteria: ["60fps headless scene boot", "Moved capture differs from boot"],
      architectureContract: {
        autoloads: { EventBus: "res://scripts/autoload/event_bus.gd" },
        inputActions: { move_right: ["D", "Right"], action_dash: ["Space"] },
        physicsLayers: { "1": "world", "2": "player" },
        audioBuses: ["Master", "BGM", "SFX", "UI"],
        modules: [
          {
            moduleId: "player",
            role: "game_script_coder",
            ownedPaths: ["scripts/player.gd"],
            dependsOn: [],
            acceptanceChecks: ["Moves right on D"],
          },
        ],
      },
      captureStates: [
        {
          label: "boot",
          scene: "scenes/main.tscn",
          expectedVisualCue: "Player centered on arena floor",
        },
        {
          label: "moved_dash",
          scene: "scenes/main.tscn",
          actions: [{ action: "move_right", holdFrames: 16 }],
          debugCollisions: true,
          expectedVisualCue: "Player shifted right with visible collision wireframe",
        },
      ],
    });

    const compiled = compilePromptSpec(spec);
    expect(compiled.executionTokens?.forGodot?.dimension).toBe("2d");
    expect(compiled.executionTokens?.forGodot?.viewportSize).toEqual([1280, 720]);
    expect(compiled.executionTokens?.forGodot?.renderingMethod).toBe("gl_compatibility");
    expect(compiled.executionTokens?.forGodot?.autoloads).toEqual({
      EventBus: "res://scripts/autoload/event_bus.gd",
    });
    expect(compiled.executionTokens?.forGodot?.captureStates).toContain("moved_dash");
    const checks = compiled.executionTokens?.forVisualReviewerChecks ?? [];
    expect(checks.some((c) => c.evidenceViews?.includes("moved_dash"))).toBe(true);
    expect(compiled.positivePrompt).toContain("Beacon Runner");
    expect(compiled.positivePrompt).toContain("High-contrast slate arena");
  });

  it("recognizes bilingual Game core-loop and delivery clarity cues in assessPromptEntryClarity", () => {
    const clarity = assessPromptEntryClarity({
      userMetaPrompt:
        "做一个 Godot 2D 闯关游戏，核心循环是躲避波次并得分，支持失败重开，键鼠和手柄控制，60fps 导出 Windows",
      targetDomain: "game",
      requirePerSceneReference: false,
      allowCodeOnlyExemption: false,
    });
    expect(clarity.specifiedDimensions).toContain("structure_and_pacing");
    expect(clarity.specifiedDimensions).toContain("constraints_and_delivery");
  });

  it("normalizes aliases, persists immutable prompt revisions, detects hash mismatch, and formats module guidance", () => {
    const projectRoot = makeTmpDir("af-b3-bridge-");
    const { spec } = adaptRefinedGameSpecToPromptInput({
      title: "Pulse Grid",
      core_loop: "Claim tiles and outscore the clock",
      controls: "WASD move",
      win_conditions: "Score 100 or retry on timeout",
      art_direction: "Tactile grid",
      architecture_contract: {
        modules: [
          {
            moduleId: "grid",
            role: "game_script_coder",
            ownedPaths: ["scripts/grid.gd"],
            dependsOn: [],
            acceptanceChecks: ["Tile flips cleanly"],
          },
          {
            moduleId: "hud",
            role: "game_scene_coder",
            ownedPaths: ["scenes/hud.tscn"],
            dependsOn: ["grid"],
            acceptanceChecks: ["Score label updates"],
          },
        ],
      },
      capture_states: [{ label: "active_play", scene: "scenes/main.tscn" }],
    });
    expect(spec.coreLoop).toBe("Claim tiles and outscore the clock");
    expect(spec.playerControls).toEqual(["WASD move"]);

    const refined = persistRefinedGameSpec(projectRoot, { spec }, { projectId: "g-bridge" });
    expect(fs.existsSync(refined.refinedSpecPath)).toBe(true);
    expect(fs.existsSync(refined.revisionPath)).toBe(true);

    const outRoot = path.join(projectRoot, "prompts");
    const compiled = persistCompiledGameSpec(
      outRoot,
      { spec, executionTokens: { forGodot: { dimension: "2d" } } },
      { projectId: "g-bridge" },
    );
    expect(fs.existsSync(compiled.compiledSpecRevisionPath)).toBe(true);

    const loaded = loadCompiledGameSpec(projectRoot);
    expect(loaded.status).toBe("ok");
    const guidance = formatGameWorkerGuidance(loaded, { moduleId: "hud" });
    expect(guidance).toContain("hud");
    expect(guidance).not.toContain("Tile flips cleanly");
    expect(guidance).toContain("active_play");

    // Mutate compiled-spec.json to trigger hash_mismatch
    const raw = JSON.parse(fs.readFileSync(compiled.persistedSpecPath, "utf8")) as {
      spec: Record<string, unknown>;
    };
    raw.spec.coreLoop = "Tampered loop";
    fs.writeFileSync(compiled.persistedSpecPath, JSON.stringify(raw), "utf8");
    expect(loadCompiledGameSpec(projectRoot).status).toBe("hash_mismatch");
  });

  it("provides Godot plan-mode rules and rejects duplicate moduleId or cyclic dependsOn in refine validation", async () => {
    const tmpDir = makeTmpDir("af-b3-dir-");
    const planRules = gameDirectorProfile.buildModeRules!({
      domain: "game",
      mode: "plan",
      brief: "",
    });
    expect(planRules.length).toBeGreaterThan(80);
    expect(planRules).toContain("game_world_architect");

    const dup = await gameDirectorProfile.validateOutput!({
      domain: "game",
      mode: "refine",
      workerDir: tmpDir,
      outputDir: tmpDir,
      rawObj: {
        coreLoop: "Dodge",
        winConditions: ["Survive 30s"],
        architectureContract: {
          modules: [
            { moduleId: "a", role: "worker", ownedPaths: ["scripts/a.gd"], dependsOn: [] },
            { moduleId: "a", role: "worker", ownedPaths: ["scripts/b.gd"], dependsOn: [] },
          ],
        },
      },
      parsedArtifact: {},
    });
    expect(dup.ok).toBe(false);
    expect(dup.blockingIssues.some((msg) => msg.includes("duplicates"))).toBe(true);

    const cycle = await gameDirectorProfile.validateOutput!({
      domain: "game",
      mode: "refine",
      workerDir: tmpDir,
      outputDir: tmpDir,
      rawObj: {
        coreLoop: "Dodge",
        winConditions: ["Survive 30s"],
        architectureContract: {
          modules: [
            { moduleId: "a", role: "worker", ownedPaths: ["scripts/a.gd"], dependsOn: ["b"] },
            { moduleId: "b", role: "worker", ownedPaths: ["scripts/b.gd"], dependsOn: ["a"] },
          ],
        },
      },
      parsedArtifact: {},
    });
    expect(cycle.ok).toBe(false);
    expect(cycle.blockingIssues.some((msg) => /cycle|circular/i.test(msg))).toBe(true);
  });

  it("exposes rolesSummary and sourceMode in game_env(info) and probes candidates in game_env(preflight)", async () => {
    const dataRoot = makeTmpDir("af-b3-env-");
    const srv = createGameMcpServer({ repoRoot, dataRoot });
    try {
      const envSpec = srv.toolSpecs.find((s) => s.name === "game_env");
      expect(envSpec).toBeDefined();
      const infoRes = (await envSpec!.handler({ action: "info" })) as {
        data: { sourceMode?: string | null; rolesSummary?: Record<string, unknown> };
      };
      expect("sourceMode" in infoRes.data).toBe(true);
      expect(infoRes.data.rolesSummary).toBeDefined();
      expect(Object.keys(infoRes.data.rolesSummary!)).toEqual(
        expect.arrayContaining(["director", "visualReviewer", "workers"]),
      );

      const preflightRes = (await envSpec!.handler({ action: "preflight" })) as {
        data: { ok?: boolean; templates?: unknown };
      };
      expect(preflightRes.data).toBeDefined();
    } finally {
      await srv.server.close();
    }
  });

  it("registers capture_sheet/batch_check adapter capabilities and upgraded 2D/3D DAG plan templates", () => {
    const adapter = new GameDomainAdapter({
      repoRoot,
      dataRoot: makeTmpDir("af-b3-adapter-"),
    });
    const capIds = adapter.capabilities().map((c) => c.capability);
    expect(capIds).toContain("game.godot.capture_sheet");
    expect(capIds).toContain("game.godot.batch_check");

    const sliceTpl = BUILT_IN_PLAN_TEMPLATES.find((t) => t.id === "dag-godot-4-playable-slice");
    expect(sliceTpl).toBeDefined();
    const sliceCaps = sliceTpl!.tasks.map((t) => t.capability);
    expect(sliceCaps).toContain("game.godot.author_scene");
    expect(sliceCaps).toContain("game.godot.visual_review");
    expect(sliceCaps).toContain("game.godot.report");

    const img2dTpl = BUILT_IN_PLAN_TEMPLATES.find((t) => t.id === "dag-image-to-game-2d-slice");
    expect(img2dTpl).toBeDefined();
    expect(img2dTpl!.workspaceKinds).toEqual(["image", "game"]);
    expect(img2dTpl!.tasks.some((t) => t.capability === "image.generate")).toBe(true);
    expect(img2dTpl!.tasks.some((t) => t.capability === "game.godot.import_asset")).toBe(true);
  });
});
