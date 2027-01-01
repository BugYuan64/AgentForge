import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { createGameMcpServer } from "../../domains/game/src/mcp/server.js";
import { defaultPlatformConfigContext } from "../../platform/config/runtimeContext.js";
import { resolveChromiumExecutable } from "../../platform/drivers/chromiumDriver.js";

const REPO_ROOT = path.resolve(fileURLToPath(new URL("../../", import.meta.url)));
const tmpDirs: string[] = [];

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function parseToolJson(res: unknown): Record<string, unknown> {
  const content = (res as { content?: Array<{ text?: string }> } | undefined)?.content;
  const text = content?.[0]?.text ?? "{}";
  return JSON.parse(text) as Record<string, unknown>;
}

afterEach(() => {
  defaultPlatformConfigContext.reset();
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

const KART_PHYSICS_JS = `export function createSocdStack() {
  const stack = [];
  return {
    press(dir) {
      const idx = stack.indexOf(dir);
      if (idx !== -1) stack.splice(idx, 1);
      stack.push(dir);
    },
    release(dir) {
      const idx = stack.indexOf(dir);
      if (idx !== -1) stack.splice(idx, 1);
    },
    value() {
      if (stack.length === 0) return 0;
      return stack[stack.length - 1] === "left" ? -1 : 1;
    },
  };
}

export function createKartState() {
  return { x: 180, y: 260, heading: -Math.PI / 2, speed: 0, driftCharge: 0, nitroTimer: 0, lap: 1 };
}

export function stepKart(state, input, dt) {
  const accel = input.throttle ? 260 : -140;
  const maxSpeed = state.nitroTimer > 0 ? 360 : 240;
  state.speed = Math.max(0, Math.min(maxSpeed, state.speed + accel * dt));
  const steerRate = input.drift ? 3.2 : 2.0;
  state.heading += input.steer * steerRate * dt;
  if (input.drift && Math.abs(input.steer) > 0 && state.speed > 60) {
    state.driftCharge += dt;
  } else if (state.driftCharge >= 0.45) {
    state.nitroTimer = 1.5;
    state.driftCharge = 0;
  } else {
    state.driftCharge = 0;
  }
  if (state.nitroTimer > 0) state.nitroTimer = Math.max(0, state.nitroTimer - dt);
  state.x += Math.cos(state.heading) * state.speed * dt;
  state.y += Math.sin(state.heading) * state.speed * dt;
  return state;
}
`;

const KART_MAIN_JS = `import { createKartState, createSocdStack, stepKart } from "./kartPhysics.js";

const canvas = document.getElementById("game-canvas");
const ctx = canvas.getContext("2d");
const startBtn = document.getElementById("start-btn");
const hud = document.getElementById("hud-status");

const socd = createSocdStack();
const kart = createKartState();
const keys = new Set();
let running = false;
let frameCount = 0;

function syncSize() {
  canvas.width = Math.max(320, Math.min(window.innerWidth, 1280));
  canvas.height = Math.max(320, Math.min(window.innerHeight, 900));
}
syncSize();
window.addEventListener("resize", syncSize);

startBtn.addEventListener("click", () => {
  running = true;
  startBtn.style.display = "none";
});

window.addEventListener("keydown", (e) => {
  keys.add(e.key);
  if (e.key === "ArrowLeft" || e.key === "a") socd.press("left");
  if (e.key === "ArrowRight" || e.key === "d") socd.press("right");
  if (e.key === "Enter" || e.key === " ") running = true;
});
window.addEventListener("keyup", (e) => {
  keys.delete(e.key);
  if (e.key === "ArrowLeft" || e.key === "a") socd.release("left");
  if (e.key === "ArrowRight" || e.key === "d") socd.release("right");
});

function render() {
  frameCount += 1;
  if (running) {
    stepKart(
      kart,
      {
        throttle: keys.has("ArrowUp") || keys.has("w") || true,
        steer: socd.value(),
        drift: keys.has(" ") || keys.has("Shift"),
      },
      1 / 60,
    );
  }
  ctx.fillStyle = "#1c2d4a";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  // Stylized snowy cartoon road ribbon
  ctx.fillStyle = "#dce8f5";
  ctx.fillRect(0, 0, canvas.width, canvas.height * 0.28);
  ctx.fillStyle = "#3a455a";
  ctx.fillRect(canvas.width * 0.2, canvas.height * 0.28, canvas.width * 0.6, canvas.height * 0.72);
  // Vermilion symbolic lanterns on roadside
  ctx.fillStyle = "#d9362e";
  ctx.beginPath();
  ctx.arc(canvas.width * 0.14, canvas.height * 0.42, 16, 0, Math.PI * 2);
  ctx.arc(canvas.width * 0.86, canvas.height * 0.42, 16, 0, Math.PI * 2);
  ctx.fill();
  // Kart body
  const kx = ((kart.x % (canvas.width - 80)) + (canvas.width - 80)) % (canvas.width - 80) + 40;
  const ky = ((kart.y % (canvas.height - 140)) + (canvas.height - 140)) % (canvas.height - 140) + 90;
  ctx.save();
  ctx.translate(kx, ky);
  ctx.rotate(kart.heading + Math.PI / 2);
  ctx.fillStyle = kart.nitroTimer > 0 ? "#ffb703" : "#e63946";
  ctx.fillRect(-18, -26, 36, 52);
  ctx.fillStyle = "#f1faee";
  ctx.fillRect(-10, -14, 20, 18);
  ctx.restore();
  hud.textContent = "LAP " + kart.lap + "/3 | SPD " + Math.round(kart.speed);
  requestAnimationFrame(render);
}
requestAnimationFrame(render);

window.__GAME_TELEMETRY__ = () => ({
  running,
  frameCount,
  x: Math.round(kart.x * 10) / 10,
  y: Math.round(kart.y * 10) / 10,
  heading: Math.round(kart.heading * 100) / 100,
  speed: Math.round(kart.speed),
  steer: socd.value(),
  nitroTimer: Math.round(kart.nitroTimer * 100) / 100,
});
`;

const KART_INDEX_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover" />
  <title>Lantern Drift Kart</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { background: #1c2d4a; color: #fff; font-family: sans-serif; overflow: hidden; }
    #hud-status { position: fixed; top: 12px; left: 12px; padding: 6px 10px; background: rgba(15,23,42,0.75); border-radius: 8px; font-weight: 700; }
    #start-btn { position: fixed; left: 50%; top: 50%; transform: translate(-50%,-50%); padding: 14px 28px; font-size: 18px; border: 0; border-radius: 12px; background: #e63946; color: #fff; cursor: pointer; }
    canvas { display: block; width: 100vw; height: 100vh; }
  </style>
</head>
<body>
  <canvas id="game-canvas"></canvas>
  <div id="hud-status">LAP 1/3 | SPD 0</div>
  <button id="start-btn" type="button">START RACE</button>
  <script type="module" src="./src/main.js"></script>
</body>
</html>
`;

const KART_TEST_MJS = `import test from "node:test";
import assert from "node:assert/strict";
import { createKartState, createSocdStack, stepKart } from "../src/kartPhysics.js";

test("SOCD last-input-wins restores prior key on release", () => {
  const s = createSocdStack();
  s.press("left");
  assert.equal(s.value(), -1);
  s.press("right");
  assert.equal(s.value(), 1);
  s.release("right");
  assert.equal(s.value(), -1);
  s.release("left");
  assert.equal(s.value(), 0);
});

test("Free-heading drift charges nitro boost on release without rail auto-steer", () => {
  const k = createKartState();
  const initialHeading = k.heading;
  for (let i = 0; i < 40; i++) stepKart(k, { throttle: true, steer: 0, drift: false }, 1 / 60);
  assert.equal(k.heading, initialHeading);
  for (let i = 0; i < 40; i++) stepKart(k, { throttle: true, steer: 1, drift: true }, 1 / 60);
  assert.ok(k.heading > initialHeading);
  stepKart(k, { throttle: true, steer: 0, drift: false }, 1 / 60);
  assert.ok(k.nitroTimer > 1.0);
});
`;

describe("Web/H5 Dual-Platform Playable Game Real Chromium E2E", () => {
  it("runs scaffold -> author (SOCD + forbiddenLiteralCopy guard) -> headless_check -> real Chromium dual-viewport playtest_verify -> game_qc -> 7-axis submit_review -> approve_slice -> export_bundle -> build_report -> game_project", async () => {
    let hasChromium = false;
    try {
      hasChromium = Boolean(resolveChromiumExecutable());
    } catch {
      hasChromium = false;
    }

    const dataRoot = makeTmpDir("af-webh5-e2e-data-");
    const projDir = makeTmpDir("af-webh5-e2e-proj-");
    const srv = createGameMcpServer({ repoRoot: REPO_ROOT, dataRoot });
    const client = new Client({ name: "webh5-e2e", version: "1.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([srv.server.connect(st), client.connect(ct)]);

    try {
      // 1. Scaffold Web/H5 dual-platform game with forbiddenLiteralCopy
      const scafRes = await client.callTool({
        name: "game_scaffold",
        arguments: {
          projectId: "kart-h5-e2e",
          engineId: "web_h5",
          renderer: "canvas2d",
          dimension: "2d",
          viewportProfile: "dual_mobile_pc",
          bundleBudgetKb: 512,
          forbiddenLiteralCopy: ["新年快乐"],
          projectDir: projDir,
        },
      });
      expect(scafRes.isError).not.toBe(true);
      const scafJson = parseToolJson(scafRes);
      expect(scafJson.engineId).toBe("web_h5");
      expect((scafJson.lint as { verdict: string }).verdict).toBe("passed");

      // 2. Forbidden literal copy is rejected by Web/H5 sandbox
      const badLiteral = await client.callTool({
        name: "game_author",
        arguments: {
          projectId: "kart-h5-e2e",
          projectDir: projDir,
          writeFiles: [
            {
              relativePath: "src/badBanner.js",
              content: 'export const banner = "新年快乐";\n',
            },
          ],
        },
      });
      expect(badLiteral.isError).toBe(true);

      // 3. Author modular kart SOCD physics, dual-platform Canvas renderer, and Node physics tests
      const authorRes = await client.callTool({
        name: "game_author",
        arguments: {
          projectId: "kart-h5-e2e",
          projectDir: projDir,
          summary: "Author modular kart SOCD physics and dual-platform Canvas 2D runtime",
          registerScripts: ["src/kartPhysics.js", "src/main.js"],
          registerTests: ["tests/kart.test.mjs"],
          writeFiles: [
            { relativePath: "index.html", content: KART_INDEX_HTML },
            { relativePath: "src/kartPhysics.js", content: KART_PHYSICS_JS },
            { relativePath: "src/main.js", content: KART_MAIN_JS },
            { relativePath: "tests/kart.test.mjs", content: KART_TEST_MJS },
          ],
        },
      });
      expect(authorRes.isError).not.toBe(true);
      const authorJson = parseToolJson(authorRes);
      expect((authorJson.lint as { verdict: string }).verdict).toBe("passed");

      // 4. Deterministic headless Node test check
      const headRes = parseToolJson(
        await client.callTool({
          name: "game_verify",
          arguments: {
            projectId: "kart-h5-e2e",
            projectDir: projDir,
            check: "headless_check",
          },
        }),
      );
      expect((headRes.result as { verdict: string }).verdict).toBe("passed");

      // 5. Real Chromium dual-viewport playtest_verify (mobile portrait + PC landscape + multi-key chord!)
      const playRes = await client.callTool({
        name: "game_verify",
        arguments: {
          projectId: "kart-h5-e2e",
          projectDir: projDir,
          check: "playtest_verify",
          captureOptions: {
            viewportProfile: "dual_mobile_pc",
            requireTelemetry: true,
            timeline: [
              { label: "title", holdMs: 120, evalHook: true },
              { label: "start", clickSelector: "#start-btn", holdMs: 150, evalHook: true },
              {
                label: "drift_right_chord",
                press: ["ArrowUp", "ArrowRight", " "],
                holdMs: 550,
                evalHook: true,
              },
              {
                label: "socd_switch_left",
                press: ["ArrowLeft"],
                holdMs: 300,
                release: ["ArrowLeft", "ArrowRight", "ArrowUp", " "],
                evalHook: true,
              },
            ],
          },
        },
      });
      const playBlocks = playRes.content as Array<{
        type: string;
        text?: string;
        mimeType?: string;
      }>;
      const playJson = JSON.parse(playBlocks[0]!.text!) as {
        result: {
          verdict: string;
          telemetryPath: string;
          motionStripPath?: string;
          contactSheetPath?: string;
          frames: Array<{ viewport: string; path: string }>;
          samples: Array<{ viewport: string; label: string; value: Record<string, unknown> }>;
        };
        job: { jobId: string };
      };

      if (hasChromium) {
        expect(playJson.result.verdict).toBe("passed");
        expect(fs.existsSync(playJson.result.telemetryPath)).toBe(true);
        expect(playJson.result.frames.length).toBeGreaterThanOrEqual(4);
        expect(playJson.result.frames.some((f) => f.viewport === "mobile")).toBe(true);
        expect(playJson.result.frames.some((f) => f.viewport === "pc")).toBe(true);
        expect(playBlocks.some((b) => b.type === "image" && b.mimeType === "image/png")).toBe(true);
        expect(playJson.result.samples.length).toBeGreaterThanOrEqual(4);

        // 6. Game QC on real browser captures
        const qcJson = parseToolJson(
          await client.callTool({
            name: "game_verify",
            arguments: { projectId: "kart-h5-e2e", projectDir: projDir, check: "game_qc" },
          }),
        );
        expect((qcJson.result as { state: string }).state).toBe("passed");

        // 7. 7-axis visual review submission
        const revJson = parseToolJson(
          await client.callTool({
            name: "game_verify",
            arguments: {
              projectId: "kart-h5-e2e",
              projectDir: projDir,
              check: "submit_review",
              verdict: "approve",
              summary:
                "Dual-viewport kart silhouette, SOCD steering, drift/nitro telemetry verified.",
              selfReviewReason: "E2E automated test verification",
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
        const reviewId = (revJson.review as { reviewId: string; verdict: string }).reviewId;
        expect((revJson.review as { verdict: string }).verdict).toBe("approve");

        // 8. Approve slice -> export_bundle -> build_report -> game_project(status)
        const sliceJson = parseToolJson(
          await client.callTool({
            name: "game_verify",
            arguments: {
              projectId: "kart-h5-e2e",
              projectDir: projDir,
              check: "approve_slice",
              jobId: playJson.job.jobId,
              verdict: "approved",
              headlessPassed: true,
              visualReviewId: reviewId,
              visualReviewVerdict: "approve",
            },
          }),
        );
        expect((sliceJson.receipt as { verdict: string }).verdict).toBe("approved");

        const exportJson = parseToolJson(
          await client.callTool({
            name: "game_export",
            arguments: {
              projectId: "kart-h5-e2e",
              projectDir: projDir,
              action: "export_bundle",
              bundleBudgetKb: 512,
              requireVisualVerified: true,
            },
          }),
        );
        expect(exportJson.ok).toBe(true);
        expect(exportJson.offlineClean).toBe(true);
        expect(fs.existsSync(String(exportJson.htmlPath))).toBe(true);
        expect(fs.existsSync(String(exportJson.manifestPath))).toBe(true);

        const reportJson = parseToolJson(
          await client.callTool({
            name: "game_export",
            arguments: { projectId: "kart-h5-e2e", projectDir: projDir, action: "build_report" },
          }),
        );
        expect(reportJson.effectiveState).toBe("passed");
        expect(reportJson.engineId).toBe("web_h5");

        const projStatus = parseToolJson(
          await client.callTool({
            name: "game_project",
            arguments: { action: "status", projectId: "kart-h5-e2e", projectDir: projDir },
          }),
        );
        expect(projStatus.initialized).toBe(true);
        expect(projStatus.engineId).toBe("web_h5");
        expect((projStatus.captures as { hasTelemetry: boolean }).hasTelemetry).toBe(true);
      } else {
        expect(playJson.result.verdict).toBe("unavailable");
      }
    } finally {
      await client.close();
      await srv.server.close();
    }
  }, 90_000);

  it("verifies canvasOnlyUi zero-DOM starter with dualDpr, tapCanvas, swipeCanvas, repeatKey, triggerBlur, captureHitboxOverlay, and startupTiming in real Chromium", async () => {
    let hasChromium = false;
    try {
      hasChromium = Boolean(resolveChromiumExecutable());
    } catch {
      hasChromium = false;
    }
    if (!hasChromium) return;

    const { scaffoldWebH5Project, runWebH5Playtest } = await import(
      "../../domains/game/src/engines/webH5/webH5EngineModule.js"
    );
    const projDir = makeTmpDir("af-webh5-canvas-e2e-");
    scaffoldWebH5Project({
      projectRoot: projDir,
      workspaceId: "main",
      viewportProfile: "dual_mobile_pc",
      publishTargets: ["douyin_mobile", "douyin_pc"],
      canvasOnlyUi: true,
    });
    const run = await runWebH5Playtest({
      projectRoot: projDir,
      repoRoot: REPO_ROOT,
      dualDpr: true,
      captureHitboxOverlay: true,
      requireTelemetry: true,
      timeline: [
        { label: "tap_start", tapCanvas: { x: 0.5, y: 0.5 }, holdMs: 100, evalHook: true },
        {
          label: "swipe_left",
          swipeCanvas: {
            from: { x: 0.7, y: 0.5 },
            to: { x: 0.3, y: 0.5 },
            durationMs: 120,
            steps: 6,
          },
          holdMs: 80,
          evalHook: true,
        },
        {
          label: "repeat_right",
          repeatKey: { key: "ArrowRight", count: 3 },
          holdMs: 60,
          evalHook: true,
        },
        { label: "blur_clear", triggerBlur: true, holdMs: 50, evalHook: true },
      ],
    });
    expect(run.verdict, run.summary).toBe("passed");
    expect(run.hasHitboxOverlay).toBe(true);
    expect(run.frames.some((f) => f.viewport === "mobile-dpr1")).toBe(true);
    expect(run.frames.some((f) => f.viewport === "mobile-dpr2")).toBe(true);
    expect(run.frames.some((f) => f.viewport === "pc")).toBe(true);
    expect(run.frames.some((f) => /hitbox/i.test(path.basename(f.relativePath)))).toBe(true);
    expect(run.startupTiming).toBeDefined();
    expect(typeof run.startupTiming?.["mobile-dpr1"]?.loadMs).toBe("number");
    expect(typeof run.startupTiming?.["mobile-dpr1"]?.firstAnimationFrameMs).toBe("number");
    expect(typeof run.startupTiming?.pc?.firstAnimationFrameMs).toBe("number");
    const telemetry = JSON.parse(fs.readFileSync(run.telemetryPath, "utf8")) as {
      startupTiming?: Record<string, unknown>;
    };
    expect(telemetry.startupTiming).toBeDefined();
    const manifest = JSON.parse(fs.readFileSync(run.captureManifestPath, "utf8")) as {
      hasHitboxOverlay?: boolean;
    };
    expect(manifest.hasHitboxOverlay).toBe(true);
  }, 90_000);
});
