import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import {
  probeWetPixelsBinary,
  WET_PIXELS_TOOL_ID,
  wetPixelsToolDriver,
} from "../../domains/game/src/drivers/wetPixelsDriver.js";
import {
  buildWebH5OfflineBundle,
  scaffoldWebH5Project,
  validateWebH5PatchFiles,
} from "../../domains/game/src/engines/webH5/webH5EngineModule.js";
import { inspectGamePresetReadiness, listGamePresets } from "../../domains/game/src/gamePresets.js";
import { createGameMcpServer } from "../../domains/game/src/mcp/server.js";
import { validateGamePatchFiles } from "../../domains/game/src/shared/gdscriptSandbox.js";
import {
  buildHtmlShowcase,
  verifyHtmlShowcaseWebgl,
} from "../../domains/modeling/src/shared/htmlShowcase.js";
import { generateParityStarterShowcaseTs } from "../../domains/modeling/src/shared/modelingParity.js";
import { findBrowserExecutable } from "../../platform/config/envCheck.js";
import {
  defaultPlatformConfigContext,
  ResourceDisabledError,
} from "../../platform/config/runtimeContext.js";
import { loadUnifiedResourceRegistry } from "../../platform/resources/index.js";
import { matchDomainStyleSkills } from "../../platform/skills/resolver.js";

const REPO_ROOT = path.resolve(fileURLToPath(new URL("../../", import.meta.url)));
const tmpDirs: string[] = [];

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

const VALID_1X1_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
  "base64",
);

function parseToolJson(res: unknown): Record<string, unknown> {
  const content = (res as { content?: Array<{ text?: string }> } | undefined)?.content;
  return JSON.parse(content?.[0]?.text ?? "{}") as Record<string, unknown>;
}

function createMockWetPixelsCli(baseDir: string): string {
  const scriptPath = path.join(baseDir, "mock-wet-pixels.mjs");
  const scriptSource = `import fs from "node:fs";
import path from "node:path";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
  "base64",
);
const args = process.argv.slice(2);
const cmd = args[0];
function flagValue(name) {
  const idx = args.indexOf(name);
  return idx >= 0 ? args[idx + 1] : undefined;
}

if (cmd === "doctor") {
  console.log(JSON.stringify({
    ok: true,
    version: "0.2.0",
    godot_ready: true,
    godot_version: "4.8.stable",
    web_ready: true,
    project: { addon_matches: true },
  }));
  process.exit(0);
}
if (cmd === "catalog") {
  const out = flagValue("-o");
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify({ members: [{ id: "Hero/Run.png", cell: [32, 32] }] }));
  process.exit(0);
}
if (cmd === "import") {
  const out = flagValue("-o");
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, "drawing.json"), JSON.stringify({ size: [32, 32], pivot: [16, 32] }));
  process.exit(0);
}
if (cmd === "proof") {
  const out = flagValue("-o");
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, PNG);
  process.exit(0);
}
if (cmd === "export") {
  const out = flagValue("-o");
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, "hero_sheet.png"), PNG);
  fs.writeFileSync(
    path.join(out, "hero_actor.json"),
    JSON.stringify({
      size: [32, 32],
      pivot: [16, 32],
      frames: [
        { x: 0, y: 0, w: 32, h: 32, ms: 90, contacts: ["left_foot"] },
        { x: 32, y: 0, w: 32, h: 32, ms: 90, contacts: ["right_foot"] },
      ],
      sockets: { hand: [[18, 16], [19, 15]] },
    }),
  );
  process.exit(0);
}
if (cmd === "plan") {
  const out = flagValue("-o");
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify({ schema: "wet-pixels.plan.v1", cycle: args.includes("--cycle") }));
  process.exit(0);
}
if (cmd === "stage") {
  const out = flagValue("-o");
  fs.mkdirSync(path.dirname(out), { recursive: true });
  if (out.endsWith(".html")) {
    fs.writeFileSync(out, "<!doctype html><html><body><canvas></canvas></body></html>");
  } else {
    fs.writeFileSync(out, PNG);
  }
  process.exit(0);
}
if (cmd === "godot" && args[1] === "sync-stage") {
  const projectDir = flagValue("--project");
  const dryRun = args.includes("--dry-run");
  if (!dryRun && projectDir) {
    const addonDir = path.join(projectDir, "addons", "wet_pixels");
    fs.mkdirSync(addonDir, { recursive: true });
    fs.writeFileSync(path.join(addonDir, "plugin.cfg"), '[plugin]\\nname="Wet Pixels"\\n');
  }
  console.log(dryRun ? "DRY_RUN: would sync addons/wet_pixels" : "SYNCED: addons/wet_pixels");
  process.exit(0);
}
console.error("Unknown mock command:", args.join(" "));
process.exit(2);
`;
  fs.writeFileSync(scriptPath, scriptSource, "utf8");
  if (process.platform === "win32") {
    const wrapper = path.join(baseDir, "mock-wet-pixels.cmd");
    fs.writeFileSync(wrapper, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`, "utf8");
    return wrapper;
  }
  const wrapper = path.join(baseDir, "mock-wet-pixels.sh");
  fs.writeFileSync(
    wrapper,
    `#!/usr/bin/env sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`,
    {
      mode: 0o755,
    },
  );
  return wrapper;
}

function writeEnabledWetPixelsConfig(baseDir: string, mockCmd: string): string {
  const canonical = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "resources/registry/agentforge.resources.json"), "utf8"),
  ) as {
    resources: Array<{
      id: string;
      enabled: boolean;
      binding?: Record<string, unknown>;
    }>;
  };
  for (const res of canonical.resources) {
    if (res.id === "wet-pixels") {
      res.enabled = true;
      res.binding = { ...(res.binding ?? {}), kind: "binary", command: mockCmd };
    }
    if (res.id === "godot") {
      res.enabled = true;
    }
  }
  const cfgPath = path.join(baseDir, "agentforge.resources.test.json");
  fs.writeFileSync(cfgPath, JSON.stringify(canonical, null, 2), "utf8");
  return cfgPath;
}

afterEach(() => {
  defaultPlatformConfigContext.reset();
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Phase 1: Gameplay hooks reference and dual-engine MIT presets", () => {
  it("verifies all new preset checksums, engine filtering, GDScript safety, and JS runtime behavior", async () => {
    const allPresets = listGamePresets(REPO_ROOT);
    const expectedIds = [
      "combo_meter_web_h5",
      "combo_meter_godot4",
      "ghost_recorder_web_h5",
      "ghost_recorder_godot4",
      "instant_retry_progress_web_h5",
      "instant_retry_progress_godot4",
      "zzfx_audio_bridge",
      "wfc_tile_solver",
      "web_h5_virtual_joystick",
      "web_h5_procedural_vfx",
    ];
    for (const id of expectedIds) {
      const preset = allPresets.find((entry) => entry.id === id);
      expect(preset, `preset ${id} missing`).toBeDefined();
      const readiness = inspectGamePresetReadiness(REPO_ROOT, preset!.category, preset!, {
        verifyChecksum: true,
      });
      expect(readiness.ready, readiness.reason).toBe(true);
      expect(readiness.checksumVerified).toBe(true);
    }

    const webOnlyIds = new Set(
      listGamePresets(REPO_ROOT, undefined, { engineId: "web_h5" }).map((p) => p.id),
    );
    const godotOnlyIds = new Set(
      listGamePresets(REPO_ROOT, undefined, { engineId: "godot4" }).map((p) => p.id),
    );
    expect(webOnlyIds.has("combo_meter_web_h5")).toBe(true);
    expect(webOnlyIds.has("combo_meter_godot4")).toBe(false);
    expect(godotOnlyIds.has("combo_meter_godot4")).toBe(true);
    expect(godotOnlyIds.has("zzfx_audio_bridge")).toBe(false);

    // GDScript sandbox validation on the 3 new .gd presets
    const gdFiles = ["combo_meter.gd", "ghost_recorder.gd", "instant_retry_progress.gd"].map(
      (name) => ({
        relativePath: `scripts/systems/${name}`,
        content: fs.readFileSync(
          path.join(REPO_ROOT, "domains/game/presets/systems", name),
          "utf8",
        ),
      }),
    );
    const gdValidation = validateGamePatchFiles(gdFiles);
    expect(gdValidation.ok, JSON.stringify(gdValidation.blockingIssues)).toBe(true);

    // Web/H5 platform compatibility on virtual joystick & procedural VFX & audio bridge
    const webPresetFiles = [
      "domains/game/presets/ui/web_h5_virtual_joystick.js",
      "domains/game/presets/shaders/web_h5_procedural_vfx.js",
      "domains/game/presets/systems/zzfx_audio_bridge.js",
      "domains/game/presets/systems/wfc_tile_solver.js",
    ].map((rel) => ({
      relativePath: `src/${path.basename(rel)}`,
      content: fs.readFileSync(path.join(REPO_ROOT, rel), "utf8"),
    }));
    const compat = validateWebH5PatchFiles(webPresetFiles, {
      publishTargets: ["douyin_mobile", "douyin_pc"],
    });
    expect(compat.ok, JSON.stringify(compat.blockingIssues)).toBe(true);
    expect(compat.warnings.some((w) => w.code === "WEB_H5_PC_RAW_CLIENT_XY")).toBe(false);
    expect(compat.warnings.some((w) => w.code === "WEB_H5_NON_DETERMINISTIC_RENDER_RANDOM")).toBe(
      false,
    );

    // Functional runtime tests of every pure JS preset in Node
    const loadPreset = async (rel: string) =>
      (await import(pathToFileURL(path.join(REPO_ROOT, rel)).href)) as Record<string, any>;

    const { createComboMeter } = await loadPreset("domains/game/presets/systems/combo_meter.js");
    const combo = createComboMeter({ baseDecaySec: 2, stepPerTier: 2, maxMultiplier: 4 });
    const h1 = combo.registerHit(100);
    const h2 = combo.registerHit(100);
    expect(h1.count).toBe(1);
    expect(h2.count).toBe(2);
    expect(h2.multiplier).toBeGreaterThanOrEqual(h1.multiplier);
    expect(h2.pitchScale).toBeGreaterThanOrEqual(h1.pitchScale);
    combo.step(3);
    expect(combo.snapshot().count).toBe(0);

    const { createGhostRecorder } = await loadPreset(
      "domains/game/presets/systems/ghost_recorder.js",
    );
    const ghost = createGhostRecorder({ sampleIntervalSec: 0.1 });
    ghost.recordSample({ t: 0, x: 0, y: 0, z: 0, yaw: 0, progress: 0 });
    ghost.recordSample({ t: 1, x: 10, y: 0, z: 0, yaw: 1, progress: 1 });
    expect(ghost.finishRun(true)).toBe(true);
    const mid = ghost.sampleBestAt(0.5);
    expect(mid?.x).toBeCloseTo(5, 3);
    expect(ghost.computeTimeDelta(0.4, 0.5)).toBeLessThan(0);
    const saved = ghost.exportBestJson();
    const ghost2 = createGhostRecorder();
    expect(ghost2.importBestJson(saved)).toBe(true);
    expect(ghost2.sampleBestAt(0.5)?.x).toBeCloseTo(5, 3);

    const { createInstantRetryTracker } = await loadPreset(
      "domains/game/presets/systems/instant_retry_progress.js",
    );
    const retry = createInstantRetryTracker({ maxRetryBudgetMs: 1000 });
    retry.beginAttempt(100);
    retry.updateProgress(0.92);
    const fail = retry.recordFailure(0.92, 500);
    expect(fail.bestProgress).toBeCloseTo(0.92, 3);
    let resetCalled = false;
    const retryRes = retry.triggerInstantRetry(() => {
      resetCalled = true;
    }, 520);
    expect(resetCalled).toBe(true);
    expect(retryRes.withinRetryBudget).toBe(true);

    const { createZzfxAudioBridge, ZZFX_PRESETS } = await loadPreset(
      "domains/game/presets/systems/zzfx_audio_bridge.js",
    );
    const played: number[][] = [];
    const audio = createZzfxAudioBridge({
      zzfxFn: (...params: number[]) => played.push(params),
      minCooldownMs: 50,
    });
    expect(audio.play("combo", { pitchScale: 1.5, nowMs: 100 })).toBe(true);
    expect(audio.play("combo", { pitchScale: 1.5, nowMs: 120 })).toBe(false); // cooldown
    expect(audio.play("combo", { pitchScale: 1.5, nowMs: 160 })).toBe(true);
    expect(played).toHaveLength(2);
    expect(played[0]![2]).toBeCloseTo(ZZFX_PRESETS.combo[2] * 1.5, 4);
    audio.setMuted(true);
    expect(audio.play("click", { nowMs: 300 })).toBe(false);

    const { solveWaveFunctionCollapse } = await loadPreset(
      "domains/game/presets/systems/wfc_tile_solver.js",
    );
    const tiles = [
      {
        id: "water",
        weight: 1,
        neighbors: {
          N: ["water", "sand"],
          E: ["water", "sand"],
          S: ["water", "sand"],
          W: ["water", "sand"],
        },
      },
      {
        id: "sand",
        weight: 1,
        neighbors: {
          N: ["water", "sand", "grass"],
          E: ["water", "sand", "grass"],
          S: ["water", "sand", "grass"],
          W: ["water", "sand", "grass"],
        },
      },
      {
        id: "grass",
        weight: 1,
        neighbors: {
          N: ["sand", "grass"],
          E: ["sand", "grass"],
          S: ["sand", "grass"],
          W: ["sand", "grass"],
        },
      },
    ];
    const wfcA = solveWaveFunctionCollapse({ width: 5, height: 5, tiles, seed: 42 });
    const wfcB = solveWaveFunctionCollapse({ width: 5, height: 5, tiles, seed: 42 });
    expect(wfcA.ok).toBe(true);
    expect(wfcA.grid).toEqual(wfcB.grid);

    const vfxMod = await loadPreset("domains/game/presets/shaders/web_h5_procedural_vfx.js");
    for (const fnName of [
      "createExplosionBurstVfx",
      "createHitSparksVfx",
      "createShieldRingVfx",
      "createWaterSplashVfx",
    ]) {
      const fx = vfxMod[fnName]({ durationSec: 0.2, seed: 7 });
      expect(fx.finished).toBe(false);
      fx.update(0.1);
      expect(fx.finished).toBe(false);
      fx.update(0.2);
      expect(fx.finished).toBe(true);
      fx.reset();
      expect(fx.finished).toBe(false);
      fx.dispose();
      expect(fx.finished).toBe(true);
    }
    const trail = vfxMod.createRibbonTrailVfx({ maxPoints: 8, durationSec: 0.5 });
    trail.pushPoint(0, 0, 0);
    trail.pushPoint(1, 0, 0);
    trail.pushPoint(2, 0, 1);
    trail.update(0.1);
    trail.dispose();
    expect(trail.finished).toBe(true);

    // Reference file integrity
    const hooksRef = fs.readFileSync(
      path.join(
        REPO_ROOT,
        "domains/game/skills/domain/game-director-workflow/references/gameplay-hooks-and-retention-patterns.md",
      ),
      "utf8",
    );
    expect(hooksRef).toMatch(/Risk/i);
    expect(hooksRef).toMatch(/Telegraph/i);
    expect(hooksRef).toMatch(/Instant Retry/i);
    expect(hooksRef).toMatch(/Ghost/i);
  });
});

describe("Phase 2: Offline bundling of curated root packages and real browser WebGL QA", () => {
  it("bundles web_h5 with three + camera-controls + postprocessing + zzfx offline cleanly under 2048 KB", async () => {
    const projectRoot = makeTmpDir("af-webh5-lite-");
    scaffoldWebH5Project({ projectRoot, workspaceId: "main", bundleBudgetKb: 2048 });
    fs.writeFileSync(
      path.join(projectRoot, "src/main.js"),
      `import * as THREE from "three";
import CameraControls from "camera-controls";
import { EffectComposer, RenderPass, EffectPass, BloomEffect } from "postprocessing";
import { zzfx } from "zzfx";
CameraControls.install({ THREE });
window.__GAME_TELEMETRY__ = () => ({ state: "play", libs: [typeof CameraControls, typeof EffectComposer, typeof RenderPass, typeof EffectPass, typeof BloomEffect, typeof zzfx] });
`,
      "utf8",
    );
    const bundle = await buildWebH5OfflineBundle({
      projectRoot,
      repoRoot: REPO_ROOT,
      outputDir: "exports/single",
      singleFile: true,
    });
    expect(bundle.offlineClean).toBe(true);
    expect(bundle.totalBytes).toBeLessThan(2048 * 1024);
  });

  it("bundles heavy on-demand packages (rapier3d-compat, rapier2d-compat, ez-tree) offline with zero external URLs and enforces bundleBudgetKb", async () => {
    const projectRoot = makeTmpDir("af-webh5-heavy-");
    scaffoldWebH5Project({ projectRoot, workspaceId: "main", bundleBudgetKb: 16384 });
    fs.writeFileSync(
      path.join(projectRoot, "src/main.js"),
      `import * as THREE from "three";
import RAPIER3D from "@dimforge/rapier3d-compat";
import RAPIER2D from "@dimforge/rapier2d-compat";
import { Tree } from "@dgreenheck/ez-tree";
window.__GAME_TELEMETRY__ = () => ({ state: "play", ok: Boolean(THREE && RAPIER3D && RAPIER2D && Tree) });
`,
      "utf8",
    );
    const bundle = await buildWebH5OfflineBundle({
      projectRoot,
      repoRoot: REPO_ROOT,
      outputDir: "exports/heavy",
      singleFile: true,
    });
    expect(bundle.offlineClean).toBe(true);
    expect(bundle.totalBytes).toBeGreaterThan(2048 * 1024);

    await expect(
      buildWebH5OfflineBundle({
        projectRoot,
        repoRoot: REPO_ROOT,
        outputDir: "exports/tight",
        singleFile: true,
        bundleBudgetKb: 2048,
      }),
    ).rejects.toThrow(/exceeding the 2048 KiB bundle budget/i);
  });

  it("runs live headless Chromium WebGL verification on the camera-controls modeling showcase when a browser is present", async () => {
    const browser = findBrowserExecutable();
    if (!browser) return;
    const tempDir = makeTmpDir("af-modeling-browser-qa-");
    const entryScriptPath = path.join(tempDir, "showcase.ts");
    const outputHtmlPath = path.join(tempDir, "showcase.html");
    fs.writeFileSync(entryScriptPath, generateParityStarterShowcaseTs(), "utf8");
    const built = await buildHtmlShowcase({
      repoRoot: REPO_ROOT,
      entryScriptPath,
      outputHtmlPath,
      title: "CameraControls QA",
    });
    expect(built.ok).toBe(true);
    expect(built.offlineClean).toBe(true);

    const qa = await verifyHtmlShowcaseWebgl({
      repoRoot: REPO_ROOT,
      htmlPath: outputHtmlPath,
      outputDir: path.join(tempDir, "qa"),
      width: 640,
      height: 360,
      requireMotionDelta: false,
      expectedHudMode: "clean_gallery",
    });
    expect(qa.ok, JSON.stringify(qa.blockingIssues)).toBe(true);
    expect(qa.offlineClean).toBe(true);
    expect(qa.consoleErrors).toEqual([]);
    expect(qa.pageErrors).toEqual([]);
    expect(qa.hudAudit?.cleanGalleryPassed).toBe(true);
  }, 60_000);
});

describe("Phase 3: wet-pixels Option B governance, dual-engine sprite pipeline, Godot 4.8 stage sync, and style skill", () => {
  it("keeps wet-pixels disabled by default under Option B and matches style-lit-25d-pixel-stage strictly on demand", () => {
    const loaded = loadUnifiedResourceRegistry(REPO_ROOT, { hydrateContext: true });
    const entry = loaded.unified.resources.find((r) => r.id === WET_PIXELS_TOOL_ID);
    expect(entry).toBeDefined();
    expect(entry?.enabled).toBe(false);
    expect(entry?.tags).toContain("governance:opt_in_disabled");

    const probe = probeWetPixelsBinary();
    expect(probe.available).toBe(false);
    expect(probe.disabled).toBe(true);

    const matchedEn = matchDomainStyleSkills({
      repoRoot: REPO_ROOT,
      domain: "game",
      taskText: "Build a rainy 2.5d pixel action stage with wet pixels dynamic lighting",
      skillSearchRoots: [path.join(REPO_ROOT, "domains/game/skills")],
    });
    expect(matchedEn.matchedStyleSkillIds).toContain("style-lit-25d-pixel-stage");

    const matchedZh = matchDomainStyleSkills({
      repoRoot: REPO_ROOT,
      domain: "game",
      taskText: "做一个雨夜像素动态光影的2.5D像素冒险游戏",
      skillSearchRoots: [path.join(REPO_ROOT, "domains/game/skills")],
    });
    expect(matchedZh.matchedStyleSkillIds).toContain("style-lit-25d-pixel-stage");

    const neutral = matchDomainStyleSkills({
      repoRoot: REPO_ROOT,
      domain: "game",
      taskText: "create a simple 2d platformer prototype with smooth movement",
      skillSearchRoots: [path.join(REPO_ROOT, "domains/game/skills")],
    });
    expect(neutral.matchedStyleSkillIds).toEqual([]);
  });

  it("blocks wet-pixels MCP calls when disabled, and executes Track A (--no-godot web_h5 & godot4) + Track B (Godot 4.8 sync) when enabled", async () => {
    const baseDir = makeTmpDir("af-wet-pixels-e2e-");
    const mockCmd = createMockWetPixelsCli(baseDir);
    const inputPng = path.join(baseDir, "raw_hero.png");
    fs.writeFileSync(inputPng, VALID_1X1_PNG);

    // 1. Default disabled config rejects invocation via Option B ResourceDisabledError
    const disabledData = path.join(baseDir, "data-disabled");
    const disabledSrv = createGameMcpServer({ repoRoot: REPO_ROOT, dataRoot: disabledData });
    try {
      const [ct, st] = InMemoryTransport.createLinkedPair();
      await disabledSrv.server.connect(st);
      const client = new Client({ name: "wp-disabled", version: "1.0.0" });
      await client.connect(ct);
      const probeRes = parseToolJson(
        await client.callTool({ name: "game_env", arguments: { action: "probe_wet_pixels" } }),
      );
      expect(probeRes.available).toBe(false);
      expect(probeRes.disabled).toBe(true);

      const cardRes = parseToolJson(
        await client.callTool({
          name: "game_env",
          arguments: { action: "describe_resource", resourceId: "wet-pixels" },
        }),
      );
      expect(cardRes.id).toBe("wet-pixels");
      expect(cardRes.enabled).toBe(false);

      await expect(
        wetPixelsToolDriver.invoke(
          { id: "wet-pixels", enabled: false },
          { action: "doctor", cwd: baseDir, repoRoot: REPO_ROOT },
        ),
      ).rejects.toThrow(ResourceDisabledError);
      await client.close();
    } finally {
      await disabledSrv.server.close();
    }

    // 2. Enabled isolated config exercises Track A (web_h5 + godot4) & Track B (Godot 4.8 stage sync)
    defaultPlatformConfigContext.reset();
    const enabledCfg = writeEnabledWetPixelsConfig(baseDir, mockCmd);
    const enabledData = path.join(baseDir, "data-enabled");
    const srv = createGameMcpServer({
      repoRoot: REPO_ROOT,
      dataRoot: enabledData,
      configPath: enabledCfg,
    });
    try {
      const [ct, st] = InMemoryTransport.createLinkedPair();
      await srv.server.connect(st);
      const client = new Client({ name: "wp-enabled", version: "1.0.0" });
      await client.connect(ct);

      const probeRes = parseToolJson(
        await client.callTool({
          name: "game_env",
          arguments: { action: "probe_wet_pixels", requireGodot: true },
        }),
      );
      expect(probeRes.available).toBe(true);
      expect(probeRes.version).toBe("0.2.0");

      // Track A1: Web/H5 workspace sprite-sheet compile & SHA-256 import (--no-godot)
      const webDir = path.join(baseDir, "web-game");
      await client.callTool({
        name: "game_scaffold",
        arguments: { projectId: "wp-web", projectDir: webDir, engineId: "web_h5" },
      });
      const webImport = parseToolJson(
        await client.callTool({
          name: "game_import_asset",
          arguments: {
            projectId: "wp-web",
            projectDir: webDir,
            engineId: "web_h5",
            wetPixelsExport: { inputPath: inputPng, clipName: "hero" },
          },
        }),
      );
      const webImported = (webImport.imported as Array<{ relativePath: string }>) ?? [];
      expect(webImported.some((a) => a.relativePath.endsWith("hero_sheet.png"))).toBe(true);
      expect(webImported.some((a) => a.relativePath.endsWith("hero_actor.json"))).toBe(true);

      // Web/H5 must reject Godot-only stage sync
      const webSyncFail = await client.callTool({
        name: "game_author",
        arguments: {
          action: "sync_wet_pixels_stage",
          projectId: "wp-web",
          projectDir: webDir,
          engineId: "web_h5",
          stageName: "moon_gate",
          planPath: path.join(baseDir, "plan.json"),
        },
      });
      expect((webSyncFail as { isError?: boolean }).isError).toBe(true);

      // Track A2 + Track B: Godot 4.8 workspace sprite-sheet import + plan/render/sync-stage
      const godotDir = path.join(baseDir, "godot-game");
      await client.callTool({
        name: "game_scaffold",
        arguments: {
          projectId: "wp-godot",
          projectDir: godotDir,
          engineId: "godot4",
          renderingMethod: "gl_compatibility",
        },
      });
      const godotImport = parseToolJson(
        await client.callTool({
          name: "game_import_asset",
          arguments: {
            projectId: "wp-godot",
            projectDir: godotDir,
            engineId: "godot4",
            wetPixelsExport: { inputPath: inputPng, clipName: "hero" },
          },
        }),
      );
      const godotImported = (godotImport.imported as Array<{ relativePath: string }>) ?? [];
      expect(godotImported.some((a) => a.relativePath.endsWith("hero_sheet.png"))).toBe(true);
      expect(godotImported.some((a) => a.relativePath.endsWith("hero_actor.json"))).toBe(true);

      const planPath = path.join(baseDir, "moon_gate.plan.json");
      const slot = { id: "wet-pixels", enabled: true, command: mockCmd };
      const planned = await wetPixelsToolDriver.invoke(slot, {
        action: "plan_stage",
        cwd: baseDir,
        repoRoot: REPO_ROOT,
        args: { sourcePath: inputPng, outputPlanPath: planPath, cycle: true, interaction: true },
      });
      expect(planned.ok, planned.error).toBe(true);

      const rendered = await wetPixelsToolDriver.invoke(slot, {
        action: "render_stage",
        cwd: baseDir,
        repoRoot: REPO_ROOT,
        args: {
          planPath,
          outputPath: path.join(baseDir, "lit.png"),
          view: "reflection",
          atMs: 1200,
        },
      });
      expect(rendered.ok, rendered.error).toBe(true);

      const drySync = parseToolJson(
        await client.callTool({
          name: "game_author",
          arguments: {
            action: "sync_wet_pixels_stage",
            projectId: "wp-godot",
            projectDir: godotDir,
            engineId: "godot4",
            stageName: "moon_gate",
            planPath,
            dryRun: true,
          },
        }),
      );
      expect((drySync.wetPixelsSync as { dryRun?: boolean }).dryRun).toBe(true);
      expect(fs.existsSync(path.join(godotDir, "addons", "wet_pixels"))).toBe(false);

      const liveSync = parseToolJson(
        await client.callTool({
          name: "game_author",
          arguments: {
            action: "sync_wet_pixels_stage",
            projectId: "wp-godot",
            projectDir: godotDir,
            engineId: "godot4",
            stageName: "moon_gate",
            planPath,
            dryRun: false,
          },
        }),
      );
      expect((liveSync.wetPixelsSync as { dryRun?: boolean }).dryRun).toBe(false);
      expect(fs.existsSync(path.join(godotDir, "addons", "wet_pixels", "plugin.cfg"))).toBe(true);

      await client.close();
    } finally {
      await srv.server.close();
    }
  });
});
