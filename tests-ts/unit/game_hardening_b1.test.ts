import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { registerGameDomainExtensions } from "../../domains/game/src/extensions.js";
import { GodotWorkspaceDriver } from "../../domains/game/src/gameWorkspace.js";
import { createAuthoringHandlers } from "../../domains/game/src/mcp/handlers/authoringHandlers.js";
import { dispatchGameWorkerBatch } from "../../domains/game/src/shared/gameWorkers.js";
import {
  extractFencedGameCode,
  validateCrossFileGameReferences,
} from "../../domains/game/src/shared/gdscriptSandbox.js";
import { CreationProjectSchema } from "../../platform/contracts/index.js";
import { ROLE_NEEDS_INPUT_FILENAME } from "../../platform/contracts/roles.js";
import { RoleExecutorRegistry } from "../../platform/executors/plugin.js";
import { defaultBrainGatePort } from "../../platform/roles/index.js";
import { PersistedWorkerJobManager } from "../../platform/roles/shared/asyncJobs.js";
import { defaultWorkerRoleSlotRegistry } from "../../platform/roles/worker/slotRegistry.js";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const tmpDirs: string[] = [];

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function writeEnabledWorkersConfig(dir: string): string {
  const cfgPath = path.join(dir, "workers.json");
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      schemaVersion: 3,
      executors: { "mock-game-worker": { kind: "mock_direct", enabled: true } },
      roles: {
        workers: {
          enabled: true,
          adapters: [{ executorId: "mock-game-worker", enabled: true }],
          lastUsed: { allocationSet: [{ slotIndex: 0, adapterId: "mock-game-worker" }] },
        },
      },
    }),
    "utf8",
  );
  return cfgPath;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Game Domain Hardening Batch 1", () => {
  it("registers game_world_architect compatible with BrainGatePort worker role matching", () => {
    registerGameDomainExtensions({ force: true });
    const slot = defaultWorkerRoleSlotRegistry.get("game_world_architect");
    expect(slot?.domain).toBe("game");
    expect(slot?.defaultMaxConcurrency).toBe(1);
    expect(defaultWorkerRoleSlotRegistry.get("game_script_coder")?.defaultSkills).toEqual([
      "game-gdscript-logic",
      "game-godot-4",
    ]);
    expect(defaultWorkerRoleSlotRegistry.get("game_scene_coder")?.defaultSkills).toEqual([
      "game-scene-shader",
      "game-godot-4",
    ]);

    const dataRoot = makeTmpDir("af-b1-gate-");
    const mgr = new PersistedWorkerJobManager(dataRoot);
    const job = mgr.createJob({
      projectId: "g-b1",
      domain: "game",
      role: "game_world_architect",
      executorId: "mock-game-worker",
    });
    const gate = defaultBrainGatePort.evaluateRoleDispatchGate({
      projectId: "g-b1",
      role: "worker",
      roleInstance: "game_world_architect",
      action: "godot_author(patch)",
      roleEnabled: true,
      readyExecutorIds: ["mock-game-worker"],
      usedPlatformRole: false,
      failedRunId: job.jobId,
      verifyFailedRunId: () => true,
    });
    expect(gate.provenance.roleInstance).toBe("game_world_architect");
  });

  it("extracts fenced game code and validates cross-file InputMap, AudioBus, and stub scripts", () => {
    const fenced = "Here is the code:\n```gdscript\nextends Node2D\nfunc _ready():\n\tpass\n```\n";
    expect(extractFencedGameCode(fenced, "scripts/player.gd")).toContain("extends Node2D");

    const projectRoot = makeTmpDir("af-b1-xref-");
    const driver = new GodotWorkspaceDriver(makeTmpDir("af-b1-xref-data-"));
    const project = CreationProjectSchema.parse({
      id: "g-xref",
      name: "XRef Game",
      goal: "Cross-file check",
      workspaceKinds: ["game"],
      createdAt: "2026-12-30T00:00:00.000Z",
      updatedAt: "2026-12-30T00:00:00.000Z",
    });
    driver.ensureWorkspace(project, "main", projectRoot);
    driver.applyPatch(
      project,
      {
        workspaceKind: "game",
        workspaceId: "main",
        patchKind: "godot_project_patch",
        baseRevision: 1,
        summary: "Write input & bus refs",
        payload: {
          audioBuses: ["Master", "SFX"],
          inputActions: { jump: ["Space"] },
          writeFiles: [
            {
              relativePath: "scripts/player.gd",
              content: [
                "extends CharacterBody2D",
                "func _physics_process(_delta: float) -> void:",
                '\tif Input.is_action_just_pressed("jump"):',
                '\t\tprint("ok")',
                '\tif Input.is_action_pressed("missing_dash"):',
                '\t\tprint("bad")',
                '\tvar _b := AudioServer.get_bus_index("MissingBus")',
              ].join("\n"),
            },
            {
              relativePath: "scripts/empty_stub.gd",
              content: "extends Node\nfunc _ready() -> void:\n\tpass\n",
            },
          ],
          registerScripts: ["scripts/player.gd", "scripts/empty_stub.gd"],
        },
      },
      { workspaceRootOverride: projectRoot },
    );

    const issues = validateCrossFileGameReferences(projectRoot, { strictInputMap: true });
    expect(
      issues.some((i) => i.code === "GDSCRIPT_UNDECLARED_INPUT_ACTION" && i.severity === "error"),
    ).toBe(true);
    expect(issues.some((i) => i.code === "GDSCRIPT_UNDECLARED_AUDIO_BUS")).toBe(true);
    expect(issues.some((i) => i.code === "GDSCRIPT_STUB_ONLY")).toBe(true);
  });

  it("auto-stages shared project context, preserves needs_input resumeWorkDir, and replays resolvedAnswers", async () => {
    const dataRoot = makeTmpDir("af-b1-ni-data-");
    const projectRoot = makeTmpDir("af-b1-ni-proj-");
    const cfgDir = makeTmpDir("af-b1-ni-cfg-");
    fs.mkdirSync(path.join(projectRoot, "scripts", "autoload"), { recursive: true });
    fs.writeFileSync(
      path.join(projectRoot, "scripts", "autoload", "event_bus.gd"),
      "extends Node\nsignal scored(points: int)\n",
    );
    const cfgPath = writeEnabledWorkersConfig(cfgDir);

    let sawSharedEventBus = false;
    let sawResolvedAnswers = false;
    const registry = new RoleExecutorRegistry();
    registry.register({
      kind: "mock_direct",
      supportsMultimodal: false,
      supportsZeroMcp: true,
      supportsStructuredJson: false,
      async executeDirect(req) {
        const sharedBus = path.join(
          req.workDir,
          "context",
          "shared",
          "scripts",
          "autoload",
          "event_bus.gd",
        );
        if (fs.existsSync(sharedBus)) sawSharedEventBus = true;
        const answersPath = path.join(req.workDir, "context", "resolved-answers.json");
        if (fs.existsSync(answersPath)) {
          sawResolvedAnswers = true;
          const outFile = path.join(req.workDir, "output", "player.gd");
          fs.writeFileSync(outFile, "extends Node2D\nfunc _ready() -> void:\n\tpass\n", "utf8");
          return { ok: true, exitCode: 0, stdout: "ok", text: "ok" };
        }
        const niPath = path.join(req.workDir, "output", ROLE_NEEDS_INPUT_FILENAME);
        fs.writeFileSync(
          niPath,
          JSON.stringify({
            status: "needs_input",
            summary: "Need player speed decision",
            blockingQuestions: [
              {
                id: "speed",
                question: "What movement speed?",
                required: true,
                options: ["200", "350"],
              },
            ],
          }),
          "utf8",
        );
        return { ok: true, exitCode: 0, stdout: "", text: "" };
      },
      parseOutput: (raw) => ({ text: raw.stdout, rawStdout: raw.stdout }),
      classifyError: () => null,
    });

    const first = await dispatchGameWorkerBatch({
      repoRoot,
      dataRoot,
      projectRoot,
      configPath: cfgPath,
      registry,
      runGodotHeadlessCheck: false,
      tasks: [
        {
          id: "t-ni",
          role: "game_script_coder",
          targetPath: "scripts/player.gd",
          objective: "Implement player",
          contextFiles: {},
        },
      ],
    });
    expect(sawSharedEventBus).toBe(true);
    expect(first.results[0]?.status).toBe("needs_input");
    expect(first.results[0]?.resumeWorkDir).toBeTruthy();
    expect(fs.existsSync(first.results[0]!.resumeWorkDir!)).toBe(true);

    const resumed = await dispatchGameWorkerBatch({
      repoRoot,
      dataRoot,
      projectRoot,
      configPath: cfgPath,
      registry,
      runGodotHeadlessCheck: false,
      resumeFromWorkDir: first.results[0]!.resumeWorkDir,
      resolvedAnswers: { speed: "350" },
      tasks: [
        {
          id: "t-ni",
          role: "game_script_coder",
          targetPath: "scripts/player.gd",
          objective: "Implement player",
          contextFiles: {},
        },
      ],
    });
    expect(sawResolvedAnswers).toBe(true);
    expect(resumed.ok).toBe(true);
    expect(resumed.results[0]?.status).toBe("succeeded");
    expect(resumed.results[0]?.deliveredFiles).toEqual(["scripts/player.gd"]);
  });

  it("attributes godot_author(patch) to game_scene_coder for .tscn/.tres/.gdshader and game_script_coder for .gd", async () => {
    const dataRoot = makeTmpDir("af-b1-attr-data-");
    const projectRoot = makeTmpDir("af-b1-attr-proj-");
    const cfgDir = makeTmpDir("af-b1-attr-cfg-");
    const cfgPath = writeEnabledWorkersConfig(cfgDir);

    const handlers = createAuthoringHandlers({
      options: { repoRoot, dataRoot, configPath: cfgPath, bypassDisabledCheck: true },
      repoRoot,
      dataRoot,
      explicitCustomConfigPath: cfgPath,
      projectRoots: new Map(),
      makeGameFailedRunVerifier: () => () => false,
      enqueueAsyncGameRoleJob: () => ({ data: {} }),
      resolveGodotProjectRoot: () => projectRoot,
      effectiveProbeOptions: () => ({}),
      bypassOpt: () => true,
      ensureGameEnabled: () => {},
    } as unknown as Parameters<typeof createAuthoringHandlers>[0]);

    await handlers.godot_scaffold!({
      projectId: "g-attr",
      workspaceId: "main",
      projectDir: projectRoot,
    });

    const scenePatch = (await handlers.godot_author!({
      projectId: "g-attr",
      workspaceId: "main",
      projectDir: projectRoot,
      action: "patch",
      writeFiles: [
        {
          relativePath: "scenes/hud.tscn",
          content: '[gd_scene format=3]\n[node name="HUD" type="CanvasLayer"]\n',
        },
      ],
      registerScenes: ["scenes/hud.tscn"],
      bypassRoleReason: "unit test",
    })) as { data: { roleProvenance: { roleInstance?: string } } };
    expect(scenePatch.data.roleProvenance.roleInstance).toBe("game_scene_coder");

    const scriptPatch = (await handlers.godot_author!({
      projectId: "g-attr",
      workspaceId: "main",
      projectDir: projectRoot,
      action: "patch",
      writeFiles: [
        {
          relativePath: "scripts/hud.gd",
          content: "extends CanvasLayer\nfunc _ready() -> void:\n\tpass\n",
        },
      ],
      registerScripts: ["scripts/hud.gd"],
      bypassRoleReason: "unit test",
    })) as { data: { roleProvenance: { roleInstance?: string } } };
    expect(scriptPatch.data.roleProvenance.roleInstance).toBe("game_script_coder");
  });

  it("repairs GDScript parse failure via Godot --check-only smoke loop on attempt 2", async () => {
    const dataRoot = makeTmpDir("af-b1-smoke-data-");
    const projectRoot = makeTmpDir("af-b1-smoke-proj-");
    const cfgDir = makeTmpDir("af-b1-smoke-cfg-");
    const cfgPath = writeEnabledWorkersConfig(cfgDir);

    const mockDir = makeTmpDir("af-b1-mockgodot-");
    const isWin = process.platform === "win32";
    const mockGodot = path.join(mockDir, isWin ? "mock-godot.cmd" : "mock-godot.sh");
    if (isWin) {
      fs.writeFileSync(
        mockGodot,
        [
          "@echo off",
          'if "%~1"=="--version" (',
          "  echo 4.3.stable.official",
          "  exit /b 0",
          ")",
          'if "%~4"=="--check-only" (',
          '  findstr /C:"BROKEN_SYNTAX_MARKER" "%~6" >nul 2>&1',
          "  if not errorlevel 1 (",
          "    echo PARSE ERROR: Unexpected token near BROKEN_SYNTAX_MARKER 1>&2",
          "    exit /b 1",
          "  )",
          "  exit /b 0",
          ")",
          "exit /b 0",
          "",
        ].join("\r\n"),
        "utf8",
      );
    } else {
      fs.writeFileSync(
        mockGodot,
        [
          "#!/bin/sh",
          'if [ "$1" = "--version" ]; then',
          '  echo "4.3.stable.official"',
          "  exit 0",
          "fi",
          'if grep -q "BROKEN_SYNTAX_MARKER" "$6"; then',
          '  echo "PARSE ERROR: Unexpected token near BROKEN_SYNTAX_MARKER" >&2',
          "  exit 1",
          "fi",
          "exit 0",
          "",
        ].join("\n"),
        { encoding: "utf8", mode: 0o755 },
      );
    }

    let calls = 0;
    const registry = new RoleExecutorRegistry();
    registry.register({
      kind: "mock_direct",
      supportsMultimodal: false,
      supportsZeroMcp: true,
      supportsStructuredJson: false,
      async executeDirect(req) {
        calls += 1;
        const outFile = path.join(req.workDir, "output", "player.gd");
        fs.mkdirSync(path.dirname(outFile), { recursive: true });
        if (calls === 1) {
          fs.writeFileSync(
            outFile,
            "extends Node2D\n# BROKEN_SYNTAX_MARKER\nfunc _ready() -> void:\n\tpass\n",
            "utf8",
          );
        } else {
          expect(req.prompt).toContain("Godot --check-only failed");
          fs.writeFileSync(outFile, "extends Node2D\nfunc _ready() -> void:\n\tpass\n", "utf8");
        }
        return { ok: true, exitCode: 0, stdout: "ok", text: "ok" };
      },
      parseOutput: (raw) => ({ text: raw.stdout, rawStdout: raw.stdout }),
      classifyError: () => null,
    });

    const batch = await dispatchGameWorkerBatch({
      repoRoot,
      dataRoot,
      projectRoot,
      configPath: cfgPath,
      registry,
      runGodotHeadlessCheck: true,
      godotProbeOptions: { godotCommand: mockGodot },
      tasks: [
        {
          id: "t-smoke",
          role: "game_script_coder",
          targetPath: "scripts/player.gd",
          objective: "Implement player script",
          contextFiles: {},
        },
      ],
    });
    expect(calls).toBe(2);
    expect(batch.ok).toBe(true);
    expect(batch.results[0]?.attempts).toBe(2);
    expect(batch.results[0]?.deliveredFiles).toEqual(["scripts/player.gd"]);
  });
});
