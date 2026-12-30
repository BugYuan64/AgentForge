import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  godotToolDriver,
  probeGodotBinary,
  probeGodotGraphicsSession,
} from "../../domains/game/src/drivers/godotDriver.js";
import { GAME_PRESETS_ROOT, listGamePresets } from "../../domains/game/src/gamePresets.js";
import {
  analyzeGameCaptureFrame,
  runGameQc,
  showGameQc,
} from "../../domains/game/src/shared/gameQc.js";
import {
  approveGameSlice,
  authorGameWorkspace,
  buildGameDeliveryReport,
  type GameDesignManifest,
  recordGameVisualReview,
  runGameCaptureSheet,
  runGameHeadlessCheck,
  scaffoldGameProject,
  showGameDeliveryReport,
} from "../../domains/game/src/shared/gameService.js";
import { validateGameWriteFile } from "../../domains/game/src/shared/gdscriptSandbox.js";
import { CreationProjectSchema } from "../../platform/contracts/index.js";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const pathProbe = probeGodotBinary({ bypassDisabledCheck: true });
const godotProbe =
  !pathProbe.available && process.platform === "win32" && !process.env.GODOT4_BIN
    ? probeGodotBinary({ configuredCommand: "godot_console.exe", bypassDisabledCheck: true })
    : pathProbe;
const tempDirs: string[] = [];
const projectId = "real-godot-e2e";
const scene = "scenes/main.tscn";
const mainScript = "scripts/main.gd";
const testScript = "scripts/slice_test.gd";
const inputActions = {
  move_right: ["D", "Right"],
  move_left: ["A", "Left"],
  action_jump: ["Space"],
};

const arenaScene = `[gd_scene load_steps=5 format=3]

[ext_resource type="Script" path="res://scripts/main.gd" id="1"]

[sub_resource type="RectangleShape2D" id="FloorShape"]
size = Vector2(576, 16)

[sub_resource type="RectangleShape2D" id="WallShape"]
size = Vector2(16, 140)

[sub_resource type="RectangleShape2D" id="PlayerShape"]
size = Vector2(44, 44)

[node name="Arena" type="Node2D"]
script = ExtResource("1")

[node name="Backdrop" type="ColorRect" parent="."]
offset_right = 640.0
offset_bottom = 360.0
color = Color(0.23, 0.34, 0.46, 1)

[node name="Floor" type="StaticBody2D" parent="."]
position = Vector2(320, 288)

[node name="Surface" type="ColorRect" parent="Floor"]
offset_left = -288.0
offset_top = -8.0
offset_right = 288.0
offset_bottom = 8.0
color = Color(0.96, 0.59, 0.18, 1)

[node name="CollisionShape2D" type="CollisionShape2D" parent="Floor"]
shape = SubResource("FloorShape")

[node name="LeftWall" type="StaticBody2D" parent="."]
position = Vector2(40, 210)

[node name="Surface" type="ColorRect" parent="LeftWall"]
offset_left = -8.0
offset_top = -70.0
offset_right = 8.0
offset_bottom = 70.0
color = Color(0.96, 0.59, 0.18, 1)

[node name="CollisionShape2D" type="CollisionShape2D" parent="LeftWall"]
shape = SubResource("WallShape")

[node name="RightWall" type="StaticBody2D" parent="."]
position = Vector2(600, 210)

[node name="Surface" type="ColorRect" parent="RightWall"]
offset_left = -8.0
offset_top = -70.0
offset_right = 8.0
offset_bottom = 70.0
color = Color(0.96, 0.59, 0.18, 1)

[node name="CollisionShape2D" type="CollisionShape2D" parent="RightWall"]
shape = SubResource("WallShape")

[node name="Goal" type="ColorRect" parent="."]
offset_left = 526.0
offset_top = 190.0
offset_right = 576.0
offset_bottom = 280.0
color = Color(0.20, 0.76, 0.64, 1)

[node name="Player" type="CharacterBody2D" parent="."]
position = Vector2(104, 258)

[node name="Body" type="ColorRect" parent="Player"]
offset_left = -22.0
offset_top = -22.0
offset_right = 22.0
offset_bottom = 22.0
color = Color(1, 0.95, 0.72, 1)

[node name="CollisionShape2D" type="CollisionShape2D" parent="Player"]
shape = SubResource("PlayerShape")

[node name="HUD" type="Label" parent="."]
offset_left = 32.0
offset_top = 32.0
theme_override_font_sizes/font_size = 24
text = "A / D  Move     SPACE  Jump"
`;

const arenaScript = `extends Node2D

const SPEED := 380.0
const GRAVITY := 1200.0

@onready var player: CharacterBody2D = $Player
@onready var goal: ColorRect = $Goal
@onready var hud: Label = $HUD
@onready var spawn_position: Vector2 = player.position
var state := "play"

func _physics_process(delta: float) -> void:
\tif state != "play":
\t\treturn
\tplayer.velocity.x = Input.get_axis("move_left", "move_right") * SPEED
\tplayer.velocity.y += GRAVITY * delta
\tif player.is_on_floor() and Input.is_action_just_pressed("action_jump"):
\t\tplayer.velocity.y = -480.0
\tplayer.move_and_slide()
\tif player.position.x >= 535.0 and player.is_on_floor():
\t\t_vc_enter_state("win")

func _vc_enter_state(state_name: String) -> void:
\tmatch state_name:
\t\t"win":
\t\t\tstate = "win"
\t\t\tgoal.color = Color(0.92, 1, 0.42, 1)
\t\t\thud.text = "GOAL REACHED"
\t\t"reset":
\t\t\tstate = "play"
\t\t\tplayer.position = spawn_position
\t\t\tplayer.velocity = Vector2.ZERO
\t\t\tgoal.color = Color(0.20, 0.76, 0.64, 1)
\t\t\thud.text = "A / D  Move     SPACE  Jump"
`;

const headlessScript = `extends SceneTree

func _initialize() -> void:
\tverify_slice.call_deferred()

func require(condition: bool, diagnostic: String) -> bool:
\tif not condition:
\t\tpush_error(diagnostic)
\t\tquit(1)
\treturn condition

func verify_slice() -> void:
\tif not require(AudioServer.bus_count >= 4, "Expected four loaded audio buses"):
\t\treturn
\tfor bus in [&"Master", &"BGM", &"SFX", &"UI"]:
\t\tif not require(AudioServer.get_bus_index(bus) >= 0, "Missing audio bus: %s" % bus):
\t\t\treturn
\tfor action in [&"move_right", &"move_left", &"action_jump"]:
\t\tif not require(InputMap.has_action(action), "Missing input action: %s" % action):
\t\t\treturn
\t\tif not require(not InputMap.action_get_events(action).is_empty(), "Unbound input action: %s" % action):
\t\t\treturn
\tif not require(change_scene_to_file("res://scenes/main.tscn") == OK, "Failed to load the arena"):
\t\treturn
\tfor _frame in range(2):
\t\tawait process_frame
\tvar arena := current_scene
\tif not require(arena != null, "Arena did not enter the scene tree"):
\t\treturn
\tvar player := arena.get_node_or_null("Player") as CharacterBody2D
\tif not require(player != null, "Arena has no CharacterBody2D player"):
\t\treturn
\tvar initial_position: Vector2 = arena.get("spawn_position")
\tInput.action_press("move_right")
\tfor _frame in range(8):
\t\tawait physics_frame
\tInput.action_release("move_right")
\tif not require(player.position.x > initial_position.x + 10.0, "Player did not move right"):
\t\treturn
\tarena.call("_vc_enter_state", "win")
\tvar hud := arena.get_node("HUD") as Label
\tif not require(arena.get("state") == "win" and hud.text == "GOAL REACHED", "Win state was not applied"):
\t\treturn
\tarena.call("_vc_enter_state", "reset")
\tif not require(arena.get("state") == "play" and player.position.is_equal_approx(initial_position), "Reset did not restore the initial state and position"):
\t\treturn
\tquit(0)
`;

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "af-real-godot-"));
  tempDirs.push(dir);
  return dir;
}

function createPlayableSlice(projectRoot: string, dataRoot: string): void {
  const now = new Date().toISOString();
  const project = CreationProjectSchema.parse({
    id: projectId,
    name: "Slate Arena",
    goal: "Reach the marker on the right",
    workspaceKinds: ["game"],
    createdAt: now,
    updatedAt: now,
  });
  const manifest: GameDesignManifest = {
    schemaVersion: 1,
    projectId,
    engineId: "godot4",
    dimension: "2d",
    coreLoop: "Cross the arena to reach the goal.",
    playerControls: ["A or Left", "D or Right", "Space"],
    winConditions: ["Reach the goal marker"],
    audioCues: ["Goal reached"],
    levels: ["Arena"],
    entities: ["Player", "Goal"],
    verificationCriteria: ["Move the player, win, and reset"],
    positivePrompt: "A slate and amber 2D arena",
    negativePrompt: "",
    compiledAt: now,
  };
  fs.mkdirSync(path.join(projectRoot, "prompts"), { recursive: true });
  fs.writeFileSync(
    path.join(projectRoot, "prompts", "game-design-manifest.json"),
    JSON.stringify(manifest),
  );

  const workspace = {
    dataRoot,
    project,
    projectRoot,
    workspaceId: "main",
    bypassDisabledCheck: true,
  };
  // The scaffold service uses the manifest's audio cues to generate Master, BGM, SFX, and UI.
  const scaffold = scaffoldGameProject({
    ...workspace,
    dimension: "2d",
    viewportSize: [640, 360],
    renderingMethod: "gl_compatibility",
  });
  expect(scaffold.lint.verdict, scaffold.lint.summary).toBe("passed");
  expect(fs.existsSync(path.join(projectRoot, "default_bus_layout.tres"))).toBe(true);

  const authored = authorGameWorkspace({
    ...workspace,
    baseRevision: scaffold.revision,
    payload: {
      inputActions,
      registerScripts: [testScript],
      writeFiles: [
        { relativePath: scene, content: arenaScene },
        { relativePath: mainScript, content: arenaScript },
        { relativePath: testScript, content: headlessScript },
      ],
    },
  });
  expect(authored.lint.verdict, authored.lint.summary).toBe("passed");
  const config = fs.readFileSync(path.join(projectRoot, "project.godot"), "utf8");
  expect(config).toMatch(
    /^\[audio\][\r\n]+[^[]*buses\/default_bus_layout="res:\/\/default_bus_layout\.tres"/m,
  );
  expect(config).toMatch(/^\[display\][\r\n]+[^[]*window\/stretch\/mode="canvas_items"/m);
  expect(config).toContain('window/stretch/aspect="keep"');
  expect(config).toContain("window/size/viewport_width=640");
  expect(config).toContain("window/size/viewport_height=360");
}

function capturedRgb(captures: { label: string; capturePath?: string }[], label: string): Buffer {
  const capturePath = captures.find((capture) => capture.label === label)?.capturePath;
  assert(capturePath, `Missing capture for ${label}`);
  const { rgb64, skippedReason } = analyzeGameCaptureFrame(capturePath);
  assert(rgb64, `Could not decode ${label} capture: ${skippedReason}`);
  return rgb64;
}

function meanRgbDelta(first: Buffer, second: Buffer): number {
  expect(first.length).toBe(second.length);
  let total = 0;
  for (let index = 0; index < first.length; index++) {
    total += Math.abs(first[index]! - second[index]!);
  }
  return total / first.length;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
});

describe.skipIf(!godotProbe.available)("Real Godot 4.x E2E", () => {
  it("passes source validation and the Godot parser for every bundled preset script", async () => {
    const godotCommand = godotProbe.resolvedPath;
    assert(godotCommand, godotProbe.detail);
    const projectRoot = makeTempDir();
    const presetsRoot = path.join(repoRoot, GAME_PRESETS_ROOT);
    const presets = listGamePresets(repoRoot, undefined, { assetPacks: [] });
    expect(
      presets.length,
      "Expected the built-in preset catalog to contain entries",
    ).toBeGreaterThan(0);
    fs.cpSync(presetsRoot, path.join(projectRoot, "presets"), { recursive: true });
    fs.writeFileSync(path.join(projectRoot, "project.godot"), "config_version=5\n");
    const scripts = fs
      .globSync("presets/**/*.gd", { cwd: projectRoot })
      .sort()
      .map((script) => script.replaceAll("\\", "/"));
    expect(scripts.length, "Expected at least one bundled GDScript file").toBeGreaterThan(0);

    for (const scriptPath of scripts) {
      const source = fs.readFileSync(path.join(projectRoot, scriptPath), "utf8");
      const validation = validateGameWriteFile(scriptPath, source);
      expect.soft(validation.ok, JSON.stringify(validation.blockingIssues)).toBe(true);
      const check = await godotToolDriver.invoke!(undefined, {
        action: "check_script",
        cwd: projectRoot,
        timeoutMs: 20_000,
        args: {
          projectDir: projectRoot,
          scriptPath,
          godotCommand,
          bypassDisabledCheck: true,
        },
      });
      expect
        .soft(
          check.ok,
          [scriptPath, check.error, check.stderr, check.stdout].filter(Boolean).join("\n"),
        )
        .toBe(true);
    }
  }, 180_000);

  it("runs the playable slice, verifies rendered states, and invalidates approval after an edit", async () => {
    const godotCommand = godotProbe.resolvedPath;
    assert(godotCommand, godotProbe.detail);
    const tempDir = makeTempDir();
    const projectRoot = path.join(tempDir, "project");
    createPlayableSlice(projectRoot, path.join(tempDir, "data"));

    const { outcome } = await runGameHeadlessCheck({
      projectRoot,
      repoRoot,
      testScript,
      quitAfter: 0,
      timeoutMs: 30_000,
      probeOptions: { godotCommand },
    });
    expect(outcome.verdict, JSON.stringify(outcome)).toBe("passed");

    const graphics = await probeGodotGraphicsSession(godotCommand);
    if (!graphics.available) {
      console.info(
        `[Real Godot 4.x E2E] Capture, pixel QC, and delivery approval skipped: ${graphics.detail}`,
      );
      return;
    }

    const { sheet, job } = await runGameCaptureSheet({
      projectRoot,
      repoRoot,
      states: [
        { label: "boot", scene, waitFrames: 6 },
        {
          label: "moved",
          scene,
          actions: [{ action: "move_right", holdFrames: 24, waitAfterFrames: 4 }],
          waitFrames: 6,
        },
        {
          label: "win",
          scene,
          callMethod: { method: "_vc_enter_state", args: ["win"] },
          waitFrames: 6,
        },
      ],
      includeHitboxOverlay: true,
      timeoutMs: 20_000,
      probeOptions: { godotCommand, hasDisplaySession: graphics.available },
    });
    expect(sheet.verdict, sheet.summary).toBe("passed");
    expect(sheet.hasHitboxOverlay).toBe(true);
    expect(sheet.capturePaths.length).toBeGreaterThanOrEqual(4);
    assert(sheet.contactSheetPath, "Expected FFmpeg to create a contact sheet");
    expect(fs.existsSync(sheet.contactSheetPath)).toBe(true);

    const qc = runGameQc({ projectId, projectRoot, capturePaths: sheet.capturePaths });
    expect(qc.state, JSON.stringify(qc.checks)).toBe("passed");
    expect(qc.frameAnalyses).toHaveLength(sheet.capturePaths.length);
    for (const frame of qc.frameAnalyses) {
      expect(frame, frame.path).toMatchObject({
        decoded: true,
        isNearBlack: false,
        isDefaultGodotGrey: false,
      });
    }
    const boot = capturedRgb(sheet.captures, "boot");
    const moved = capturedRgb(sheet.captures, "moved");
    expect(
      meanRgbDelta(boot, moved),
      "Holding move_right should visibly move the player",
    ).toBeGreaterThan(0.5);
    expect(showGameQc(projectRoot)?.effectiveState).toBe("passed");

    const reviewVerdict = "approve";
    const review = recordGameVisualReview(projectRoot, {
      reviewId: "real-godot-slice-review",
      reviewer: "e2e-fixture",
      verdict: reviewVerdict,
      summary: "Approve the verified arena fixture to exercise the delivery gate.",
      blockingCount: 0,
      contentHash: qc.contentHash,
      gameScorecard: {
        figureGroundReadability: 8,
        hudSafeZones: 8,
        hitboxAlignment: 8,
        stateClarity: 8,
        visualCohesion: 8,
      },
    });
    const { receipt } = approveGameSlice({
      projectRoot,
      jobId: job.jobId,
      verdict: "approved",
      expectedContentHash: qc.contentHash,
      expectedSha256Map: sheet.captureSha256Map,
      headlessPassed: true,
      visualReviewId: review.reviewId,
      visualReviewVerdict: reviewVerdict,
    });
    expect(receipt.captureVerdict).toBe("passed");
    const report = buildGameDeliveryReport({ projectId, projectRoot });
    expect(report.effectiveState).toBe("passed");
    expect(report.deliveryGateStatus).toBe("delivery_approved");

    fs.appendFileSync(path.join(projectRoot, mainScript), "\n# Edit after slice approval\n");
    const stale = showGameDeliveryReport({ projectId, projectRoot });
    expect(stale.effectiveState).toBe("stale");
    expect(stale.deliveryGateStatus).toBe("stale");
  }, 180_000);
});
