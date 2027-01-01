import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  CreationModeSchema,
  type CreationProject,
  type DomainPatchOperation,
  type DomainPatchResult,
  EntityIdSchema,
  type WorkspaceRef,
} from "../../../../../platform/contracts/index.js";
import { sha256Buffer } from "../../../../../platform/core/hash.js";
import {
  atomicWritePlatformFile,
  normalizePlatformRelativePath,
  PlatformPathError,
  resolveContainedPlatformPath,
} from "../../../../../platform/core/paths.js";
import {
  type GameEngineWorkspaceDriver,
  patchConflict,
  resolveExplicitWorkspaceRoot,
  resolveGamePath,
  resolveGameWorkspace,
} from "../../gameWorkspace.js";
import {
  isWebH5SourcePath,
  validateWebH5PatchFiles,
  WEB_H5_PUBLISH_TARGETS,
  type WebH5SourceFile,
} from "./webH5Sandbox.js";

const renderer = z.enum(["threejs", "canvas2d", "webgl2"]);
const dimension = z.enum(["2d", "3d"]);
const viewportProfile = z.enum(["portrait_mobile", "landscape_pc", "dual_mobile_pc"]);
const viewportSize = z.tuple([z.number().int().positive(), z.number().int().positive()]);
const filePath = z.string().min(1);
const budget = z.number().int().positive();
const patchKind = "web_h5_project_patch";

export const WebH5AssetSchema = z.object({
  relativePath: filePath,
  kind: z.string().min(1),
  sha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/i)
    .optional(),
  artifactId: EntityIdSchema.optional(),
  bundleId: z.string().min(1).optional(),
  license: z.string().min(1).optional(),
});

const projectOptions = z.object({
  renderer: renderer.optional(),
  dimension: dimension.optional(),
  viewportProfile: viewportProfile.optional(),
  viewportSize: viewportSize.optional(),
  publishTargets: z.array(z.enum(WEB_H5_PUBLISH_TARGETS)).optional(),
  canvasOnlyUi: z.boolean().optional(),
  entryHtml: filePath.optional(),
  entryScript: filePath.optional(),
  bundleBudgetKb: budget.optional(),
  forbiddenLiteralCopy: z.array(z.string()).optional(),
  proposalBundleId: z.string().min(1).optional(),
  proposalOptionId: z.string().min(1).optional(),
  promptSpecId: z.string().min(1).optional(),
  creationMode: CreationModeSchema.optional(),
});

export const WebH5WorkspaceSchema = projectOptions.extend({
  schemaVersion: z.literal(1),
  workspaceId: EntityIdSchema,
  engine: z.literal("web_h5"),
  renderer: renderer.default("threejs"),
  dimension: dimension.default("3d"),
  viewportProfile: viewportProfile.default("dual_mobile_pc"),
  viewportSize: viewportSize.default([390, 844]),
  entryHtml: filePath.default("index.html"),
  entryScript: filePath.default("src/main.js"),
  forbiddenLiteralCopy: z.array(z.string()).default([]),
  scripts: z.array(filePath),
  scenes: z.array(filePath),
  assets: z.array(WebH5AssetSchema),
  tests: z.array(filePath),
  revision: z.number().int().positive(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const WebH5PatchSchema = projectOptions.extend({
  patchKind: z.literal(patchKind),
  registerScripts: z.array(filePath).optional(),
  registerScenes: z.array(filePath).optional(),
  registerAssets: z.array(WebH5AssetSchema).optional(),
  registerTests: z.array(filePath).optional(),
  writeFiles: z
    .array(
      z.object({
        relativePath: filePath,
        content: z.string(),
        encoding: z.enum(["utf8", "base64"]).default("utf8"),
      }),
    )
    .optional(),
  deleteFiles: z.array(filePath).optional(),
});

export type WebH5Workspace = z.infer<typeof WebH5WorkspaceSchema>;
export type WebH5ProjectPatch = Omit<z.input<typeof WebH5PatchSchema>, "patchKind">;
export type WebH5ScaffoldOptions = z.input<typeof projectOptions> & {
  projectRoot: string;
  workspaceId?: string;
};

const starterInput = String.raw`// Keep ordered sources so releasing the last direction restores the previous one.
export function createSocdInput() {
  const held = new Map();
  return {
    press(key, source = key) { if (!held.has(source)) held.set(source, key); },
    release(source) { held.delete(source); },
    reset() { held.clear(); },
    get pressed() { return [...new Set(held.values())]; },
    get axes() {
      let x = 0;
      let y = 0;
      for (const key of held.values()) {
        if (key === 'ArrowLeft') x = -1;
        if (key === 'ArrowRight') x = 1;
        if (key === 'ArrowUp') y = -1;
        if (key === 'ArrowDown') y = 1;
      }
      return { x, y };
    },
  };
}

export function createGameState() {
  const input = createSocdInput();
  let player = { x: 0.5, y: 0.5 };
  let running = false;
  let elapsed = 0;
  return {
    input,
    start() { this.reset(); running = true; },
    reset() { input.reset(); player = { x: 0.5, y: 0.5 }; elapsed = 0; running = false; },
    step(seconds) {
      if (!running) return;
      elapsed += seconds;
      const { x, y } = input.axes;
      const speed = 0.6 * seconds / (Math.hypot(x, y) || 1);
      const clamp = (value) => Math.max(0.04, Math.min(0.96, value));
      player = { x: clamp(player.x + x * speed), y: clamp(player.y + y * speed) };
    },
    snapshot() { return { running, elapsed, player: { ...player }, axes: input.axes, pressed: input.pressed }; },
  };
}
`;

const starterMain = String.raw`import { createGameState } from './core/input.js';

const game = createGameState();
const canvas = document.querySelector('canvas');
const context = canvas.getContext('2d');
const status = document.querySelector('#status');
const directions = new Set(['ArrowUp', 'ArrowLeft', 'ArrowDown', 'ArrowRight']);

window.__GAME_TELEMETRY__ = () => game.snapshot();
window.addEventListener('keydown', (event) => {
  if (!directions.has(event.key)) return;
  event.preventDefault();
  if (!event.repeat) game.input.press(event.key);
});
window.addEventListener('keyup', (event) => game.input.release(event.key));
window.addEventListener('blur', () => game.input.reset());
for (const button of document.querySelectorAll('[data-direction]')) {
  button.addEventListener('pointerdown', (event) => {
    button.setPointerCapture(event.pointerId);
    game.input.press(button.dataset.direction, 'pointer-' + event.pointerId);
  });
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    button.addEventListener(type, (event) => game.input.release('pointer-' + event.pointerId));
  }
}
for (const id of ['start', 'restart']) {
  document.getElementById(id).addEventListener('click', () => {
    game.start();
    status.textContent = 'Use the arrow keys or touch controls to move.';
  });
}

// The renderer only consumes a state snapshot, so the surface can be replaced by Three.js.
let previous = performance.now();
function frame(now) {
  game.step(Math.max(0, Math.min((now - previous) / 1000, 0.05)));
  previous = now;
  const { width, height } = canvas;
  const { player } = game.snapshot();
  context.fillStyle = '#101c2b';
  context.fillRect(0, 0, width, height);
  context.strokeStyle = '#284052';
  for (let x = 0; x < width; x += 36) context.strokeRect(x, 0, 0, height);
  for (let y = 0; y < height; y += 36) context.strokeRect(0, y, width, 0);
  context.fillStyle = '#66e3bd';
  context.beginPath();
  context.arc(player.x * width, player.y * height, 12, 0, Math.PI * 2);
  context.fill();
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
`;

const starterHtml = String.raw`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Web/H5 game</title>
  <link rel="icon" href="data:,">
  <style>
    body { background: #0a1320; color: #e3edf5; font: 1rem system-ui; margin: 0; }
    main { max-width: 50rem; margin: auto; padding: 1rem; }
    canvas { display: block; width: 100%; max-height: 55vh; object-fit: contain; }
    button { font: inherit; min-width: 3rem; min-height: 2.75rem; margin: .2rem; touch-action: none; }
  </style>
</head>
<body>
  <main>
    <canvas width="720" height="432" aria-label="Game field"></canvas>
    <p id="status" role="status">Press Start to play.</p>
    <button id="start">Start</button><button id="restart">Restart</button>
    <div aria-label="Direction controls">
      <button data-direction="ArrowUp" aria-label="Up">↑</button>
      <button data-direction="ArrowLeft" aria-label="Left">←</button>
      <button data-direction="ArrowDown" aria-label="Down">↓</button>
      <button data-direction="ArrowRight" aria-label="Right">→</button>
    </div>
  </main>
  <script type="module" src="./src/main.js"></script>
</body>
</html>
`;

const starterTests = String.raw`import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createGameState, createSocdInput } from '../src/core/input.js';

test('last direction wins independently on each axis', () => {
  const input = createSocdInput();
  input.press('ArrowLeft');
  input.press('ArrowRight');
  input.press('ArrowUp');
  input.press('ArrowLeft');
  assert.deepEqual(input.axes, { x: 1, y: -1 });
  input.release('ArrowRight');
  assert.deepEqual(input.axes, { x: -1, y: -1 });
  input.reset();
  assert.deepEqual(input.axes, { x: 0, y: 0 });
});

test('restarting resets elapsed time, motion and held inputs', () => {
  const game = createGameState();
  game.start();
  game.input.press('ArrowRight');
  game.step(0.25);
  assert.ok(game.snapshot().player.x > 0.5);
  game.start();
  assert.deepEqual(game.snapshot(), {
    running: true, elapsed: 0, player: { x: 0.5, y: 0.5 }, axes: { x: 0, y: 0 }, pressed: [],
  });
  game.reset();
  game.step(0.25);
  assert.equal(game.snapshot().running, false);
  assert.equal(game.snapshot().elapsed, 0);
});
`;

const starterFiles = new Map([
  ["index.html", starterHtml],
  ["src/core/input.js", starterInput],
  ["src/main.js", starterMain],
  ["tests/socd_and_loop.test.mjs", starterTests],
]);

const canvasStarterHtml = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Web/H5 game</title>
  <link rel="icon" href="data:,">
  <style>
    body { margin: 0; background: #101c2b; }
    canvas { display: block; width: 100vw; height: 100vh; touch-action: none; }
  </style>
</head>
<body>
  <canvas width="720" height="432" aria-label="Game field"></canvas>
  <script type="module" src="./src/main.js"></script>
</body>
</html>
`;

const canvasStarterInput = `${starterInput}
export function readPointerXY(event) {
  return {
    x: Number.isFinite(event.x) ? event.x : Number.isFinite(event.clientX) ? event.clientX : 0,
    y: Number.isFinite(event.y) ? event.y : Number.isFinite(event.clientY) ? event.clientY : 0,
  };
}
`;

const canvasStarterMain = `import { createGameState, readPointerXY } from './core/input.js';

const game = createGameState();
const canvas = document.querySelector('canvas');
const context = canvas.getContext('2d');
const debugHitbox = new URLSearchParams(window.location.search).get('debugHitbox') === '1';
const directions = new Set(['ArrowUp', 'ArrowLeft', 'ArrowDown', 'ArrowRight']);
const playerRadius = 12;
let activePointer;

function startBounds(width, height) {
  return { x: width * 0.25, y: height * 0.5 - 30, width: width * 0.5, height: 60 };
}

function releasePointerInput() {
  game.input.release('pointer-x');
  game.input.release('pointer-y');
}

function steer(event) {
  if (event.pointerId !== activePointer) return;
  const { x, y } = readPointerXY(event);
  const { left, top, width, height } = canvas.getBoundingClientRect();
  const { player } = game.snapshot();
  const dx = x - left - player.x * width;
  const dy = y - top - player.y * height;
  releasePointerInput();
  if (Math.abs(dx) > playerRadius) game.input.press(dx < 0 ? 'ArrowLeft' : 'ArrowRight', 'pointer-x');
  if (Math.abs(dy) > playerRadius) game.input.press(dy < 0 ? 'ArrowUp' : 'ArrowDown', 'pointer-y');
}

function onPointerDown(event) {
  if (activePointer !== undefined || event.button !== 0) return;
  if (!game.snapshot().running) {
    const point = readPointerXY(event);
    const { left, top, width, height } = canvas.getBoundingClientRect();
    const { x, y, width: w, height: h } = startBounds(width, height);
    const localX = point.x - left;
    const localY = point.y - top;
    if (localX >= x && localX <= x + w && localY >= y && localY <= y + h) game.start();
    return;
  }
  activePointer = event.pointerId;
  canvas.setPointerCapture(event.pointerId);
  steer(event);
}

function onPointerEnd(event) {
  if (event.pointerId !== activePointer) return;
  activePointer = undefined;
  releasePointerInput();
}

function onKeyDown(event) {
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault();
    if (!event.repeat && !game.snapshot().running) game.start();
  } else if (directions.has(event.key)) {
    event.preventDefault();
    if (!event.repeat) game.input.press(event.key);
  }
}

function onKeyUp(event) {
  game.input.release(event.key);
}

function resetInput() {
  const pointer = activePointer;
  activePointer = undefined;
  game.input.reset();
  if (pointer !== undefined && canvas.hasPointerCapture(pointer)) canvas.releasePointerCapture(pointer);
}

let previous;
let frameId;
function frame(now) {
  game.step(Math.max(0, Math.min((now - previous) / 1000, 0.05)));
  previous = now;
  const { width, height } = canvas.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  const pixelWidth = Math.round(width * dpr);
  const pixelHeight = Math.round(height * dpr);
  if (canvas.width !== pixelWidth) canvas.width = pixelWidth;
  if (canvas.height !== pixelHeight) canvas.height = pixelHeight;
  context.setTransform(dpr, 0, 0, dpr, 0, 0);
  context.fillStyle = '#101c2b';
  context.fillRect(0, 0, width, height);

  const { player, running, elapsed } = game.snapshot();
  const x = player.x * width;
  const y = player.y * height;
  context.fillStyle = '#66e3bd';
  context.beginPath();
  context.arc(x, y, playerRadius, 0, Math.PI * 2);
  context.fill();

  context.fillStyle = '#e3edf5';
  context.font = '16px system-ui';
  context.textAlign = 'left';
  context.textBaseline = 'middle';
  context.fillText(running ? 'Time ' + elapsed.toFixed(1) + ' s' : 'Arrow keys or touch to move', 16, 28);
  const start = startBounds(width, height);
  if (!running) {
    context.fillStyle = '#66e3bd';
    context.fillRect(start.x, start.y, start.width, start.height);
    context.fillStyle = '#101c2b';
    context.textAlign = 'center';
    context.fillText('Start', width / 2, height / 2);
  }
  if (debugHitbox) {
    context.strokeStyle = '#ff5470';
    context.lineWidth = 2;
    if (running) context.stroke();
    else context.strokeRect(start.x, start.y, start.width, start.height);
  }
  frameId = requestAnimationFrame(frame);
}

function onPageHide() {
  resetInput();
  cancelAnimationFrame(frameId);
  canvas.removeEventListener('pointerdown', onPointerDown);
  canvas.removeEventListener('pointermove', steer);
  canvas.removeEventListener('pointerup', onPointerEnd);
  canvas.removeEventListener('pointercancel', onPointerEnd);
  canvas.removeEventListener('lostpointercapture', onPointerEnd);
  window.removeEventListener('keydown', onKeyDown);
  window.removeEventListener('keyup', onKeyUp);
  window.removeEventListener('blur', resetInput);
  window.removeEventListener('pagehide', onPageHide);
}

function mount() {
  canvas.addEventListener('pointerdown', onPointerDown);
  canvas.addEventListener('pointermove', steer);
  canvas.addEventListener('pointerup', onPointerEnd);
  canvas.addEventListener('pointercancel', onPointerEnd);
  canvas.addEventListener('lostpointercapture', onPointerEnd);
  window.addEventListener('keydown', onKeyDown);
  window.addEventListener('keyup', onKeyUp);
  window.addEventListener('blur', resetInput);
  window.addEventListener('pagehide', onPageHide);
  previous = performance.now();
  frameId = requestAnimationFrame(frame);
}

window.__GAME_TELEMETRY__ = () => game.snapshot();
window.addEventListener('pageshow', (event) => {
  if (event.persisted) mount();
});
mount();
`;

const canvasStarterTests =
  starterTests.replace(
    "createGameState, createSocdInput",
    "createGameState, createSocdInput, readPointerXY",
  ) +
  `
test('pointer coordinates prefer finite target values, including zero', () => {
  assert.deepEqual(readPointerXY({ x: 0, y: 12, clientX: 24, clientY: 48 }), { x: 0, y: 12 });
  assert.deepEqual(readPointerXY({ x: NaN, y: Infinity, clientX: 24, clientY: 0 }), { x: 24, y: 0 });
  assert.deepEqual(readPointerXY({ clientX: Infinity }), { x: 0, y: 0 });
});
`;

const canvasStarterFiles = new Map([
  ["index.html", canvasStarterHtml],
  ["src/core/input.js", canvasStarterInput],
  ["src/main.js", canvasStarterMain],
  ["tests/socd_and_loop.test.mjs", canvasStarterTests],
]);

function ensureCanvasTargetDirectories(root: string, state: WebH5Workspace) {
  if (state.canvasOnlyUi && state.viewportProfile === "dual_mobile_pc") {
    for (const directory of ["targets/mobile", "targets/pc"]) {
      fs.mkdirSync(resolveContainedPlatformPath(root, directory), { recursive: true });
    }
  }
}

function workspacePath(root: string, relativePath: string): string {
  resolveGamePath(root, relativePath);
  return normalizePlatformRelativePath(relativePath);
}

function patchPath(root: string, relativePath: string): string {
  const normalized = workspacePath(root, relativePath);
  const top = normalized.split("/")[0]?.toLowerCase();
  if (["workspace.json", ".vc-game", ".git", "node_modules"].includes(top ?? "")) {
    throw new PlatformPathError("Reserved Web/H5 workspace path '" + relativePath + "'.");
  }
  return normalized;
}

export function readWebH5Workspace(projectRoot: string): WebH5Workspace | undefined {
  const root = resolveExplicitWorkspaceRoot(projectRoot);
  const filename = resolveContainedPlatformPath(root, "workspace.json");
  if (!fs.existsSync(filename)) return undefined;
  const raw = JSON.parse(fs.readFileSync(filename, "utf8")) as Record<string, unknown>;
  if (raw?.engine !== "web_h5") return undefined;
  return WebH5WorkspaceSchema.parse(raw);
}

// Publish workspace.json last. Restore original contents if a file operation fails.
function commitFiles(root: string, changes: Map<string, Buffer | string | undefined>) {
  const pending = [...changes].map(([relativePath, content]) => {
    const target = resolveContainedPlatformPath(root, relativePath);
    const stat = fs.lstatSync(target, { throwIfNoEntry: false });
    if (stat && !stat.isFile())
      throw new PlatformPathError("Expected a file at '" + relativePath + "'.");
    return { target, content, original: stat ? fs.readFileSync(target) : undefined };
  });
  const applied: typeof pending = [];
  try {
    for (const change of pending) {
      if (change.content !== undefined)
        atomicWritePlatformFile(root, change.target, change.content);
      else if (change.original !== undefined) fs.unlinkSync(change.target);
      applied.push(change);
    }
  } catch (error) {
    const failures: unknown[] = [error];
    for (const { target, original } of applied.reverse()) {
      try {
        if (original !== undefined) atomicWritePlatformFile(root, target, original);
        else fs.rmSync(target, { force: true });
      } catch (rollbackError) {
        failures.push(rollbackError);
      }
    }
    if (failures.length > 1)
      throw new AggregateError(failures, "Web/H5 workspace write and rollback failed.");
    throw error;
  }
}

function starterWorkspace(workspaceId: string, options: z.input<typeof projectOptions> = {}) {
  const now = new Date().toISOString();
  return WebH5WorkspaceSchema.parse({
    ...projectOptions.parse(options),
    schemaVersion: 1,
    workspaceId,
    engine: "web_h5",
    revision: 1,
    scripts: ["src/main.js", "src/core/input.js"],
    scenes: [],
    assets: [],
    tests: ["tests/socd_and_loop.test.mjs"],
    createdAt: now,
    updatedAt: now,
  });
}

function serializeWorkspace(state: WebH5Workspace): string {
  return JSON.stringify(state, null, 2) + "\n";
}

export function scaffoldWebH5Project(options: WebH5ScaffoldOptions): WebH5Workspace {
  if (!path.isAbsolute(options.projectRoot))
    throw new PlatformPathError("Web/H5 projectRoot must be absolute.");
  const root = resolveExplicitWorkspaceRoot(options.projectRoot);
  const existing = readWebH5Workspace(root);
  const workspaceId = options.workspaceId ?? existing?.workspaceId ?? "game";
  if (existing) {
    if (existing.workspaceId !== workspaceId)
      throw new PlatformPathError("Web/H5 workspace ID is already bound.");
    return existing;
  }
  const state = starterWorkspace(workspaceId, options);
  state.entryHtml = patchPath(root, state.entryHtml);
  state.entryScript = patchPath(root, state.entryScript);
  if (
    state.entryScript !== "src/main.js" &&
    !fs.existsSync(resolveContainedPlatformPath(root, state.entryScript))
  ) {
    throw new PlatformPathError(
      "Supply the custom entry script before scaffolding or set it in a workspace patch.",
    );
  }
  if (
    state.entryHtml !== "index.html" &&
    !fs.existsSync(resolveContainedPlatformPath(root, state.entryHtml))
  ) {
    throw new PlatformPathError(
      "Supply the custom entry HTML before scaffolding or set it in a workspace patch.",
    );
  }
  if (
    state.entryHtml === "index.html" &&
    state.entryScript !== "src/main.js" &&
    !fs.existsSync(resolveContainedPlatformPath(root, state.entryHtml))
  ) {
    throw new PlatformPathError(
      "Supply an index.html referencing the custom entry script before scaffolding.",
    );
  }
  for (const directory of [
    "src/core",
    "src/scenes",
    "assets/models",
    "assets/textures",
    "assets/audio",
    "assets/fonts",
    "tests",
    "exports",
  ]) {
    fs.mkdirSync(resolveContainedPlatformPath(root, directory), { recursive: true });
  }
  const changes = new Map<string, Buffer | string | undefined>();
  for (const [relativePath, content] of state.canvasOnlyUi ? canvasStarterFiles : starterFiles) {
    const stat = fs.lstatSync(resolveContainedPlatformPath(root, relativePath), {
      throwIfNoEntry: false,
    });
    if (stat && !stat.isFile())
      throw new PlatformPathError("Expected a file at '" + relativePath + "'.");
    if (!stat) changes.set(relativePath, content);
  }
  const errors = validateWorkspaceFiles(root, state, changes);
  if (errors.length) throw new Error(errors.join("\n"));
  ensureCanvasTargetDirectories(root, state);
  changes.set("workspace.json", serializeWorkspace(state));
  commitFiles(root, changes);
  return state;
}

function validateWorkspaceFiles(
  root: string,
  state: WebH5Workspace,
  changes = new Map<string, Buffer | string | undefined>(),
) {
  const errors: string[] = [];
  const sources: WebH5SourceFile[] = [];
  const files = new Set([
    state.entryHtml,
    state.entryScript,
    ...state.scripts,
    ...state.scenes,
    ...state.tests,
    ...state.assets.map((asset) => asset.relativePath),
  ]);
  const hashes = new Map(state.assets.map((asset) => [asset.relativePath, asset.sha256]));
  for (const [name, content] of changes)
    if (content !== undefined && isWebH5SourcePath(name)) files.add(name);
  for (const name of files) {
    const relative = patchPath(root, name);
    const filename = resolveContainedPlatformPath(root, relative);
    const changed = changes.get(relative);
    const needsContent = isWebH5SourcePath(relative) || Boolean(hashes.get(name));
    let data = changed === undefined ? undefined : Buffer.from(changed);
    const hasFile = changes.has(relative)
      ? data !== undefined
      : fs.statSync(filename, { throwIfNoEntry: false })?.isFile();
    if (!hasFile) {
      errors.push("Missing Web/H5 file '" + relative + "'.");
      continue;
    }
    if (needsContent) data ??= fs.readFileSync(filename);
    const sha256 = hashes.get(name);
    if (sha256 && data && sha256Buffer(data) !== sha256.toLowerCase())
      errors.push("Asset SHA-256 mismatch for '" + relative + "'.");
    if (data && isWebH5SourcePath(relative))
      sources.push({ relativePath: relative, content: data.toString("utf8") });
    if (
      name === state.entryHtml &&
      (!/\.html?$/i.test(relative) ||
        !/<!doctype\s+html\b|<html(?:\s|>)/i.test(data?.toString("utf8") ?? ""))
    ) {
      errors.push("Expected an HTML document at '" + relative + "'.");
    }
  }
  if (!/\.(?:[mc]?js|m?ts)$/i.test(state.entryScript))
    errors.push("The Web/H5 entry script must be JavaScript or TypeScript.");
  const lint = validateWebH5PatchFiles(sources, {
    forbiddenLiteralCopy: state.forbiddenLiteralCopy,
    publishTargets: state.publishTargets,
  });
  errors.push(
    ...lint.blockingIssues.map(
      (issue) => issue.relativePath + ": " + issue.code + " " + issue.message,
    ),
  );
  return errors;
}

export function validateWebH5Workspace(projectRoot: string): {
  verdict: "passed" | "failed";
  summary: string;
  metrics: Record<string, unknown>;
} {
  let errors: string[] = [];
  let workspace: WebH5Workspace | undefined;
  try {
    const root = resolveExplicitWorkspaceRoot(projectRoot);
    workspace = readWebH5Workspace(root);
    errors = workspace
      ? validateWorkspaceFiles(root, workspace)
      : ["Missing Web/H5 workspace.json."];
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
  }
  return {
    verdict: errors.length ? "failed" : "passed",
    summary: errors.length
      ? errors.join("\n")
      : "Web/H5 workspace files, JavaScript syntax and offline source checks passed.",
    metrics: {
      errors,
      scriptCount: workspace?.scripts.length ?? 0,
      assetCount: workspace?.assets.length ?? 0,
      testCount: workspace?.tests.length ?? 0,
    },
  };
}

function workspaceRelativePath(projectId: string, workspaceId: string) {
  return (
    "creation-projects/" +
    EntityIdSchema.parse(projectId) +
    "/workspaces/game/" +
    EntityIdSchema.parse(workspaceId)
  );
}

export class WebH5WorkspaceDriver implements GameEngineWorkspaceDriver {
  readonly engineId = "web_h5";
  readonly toolId = "web-h5-runtime";
  readonly patchKinds = [patchKind] as const;

  constructor(private readonly dataRoot: string) {}

  ensureWorkspace(project: CreationProject, workspaceId: string, root: string): WorkspaceRef {
    const rootRelativePath = workspaceRelativePath(project.id, workspaceId);
    const state = scaffoldWebH5Project({
      projectRoot: root,
      workspaceId,
      creationMode: project.creationMode,
    });
    return {
      kind: "game",
      workspaceId,
      rootRelativePath,
      revision: state.revision,
      metadata: { engine: this.engineId },
    };
  }

  readRevision(_project: CreationProject, _workspaceId: string, root: string): number {
    return readWebH5Workspace(root)?.revision ?? 1;
  }

  applyPatch(
    project: CreationProject,
    operation: DomainPatchOperation,
    options?: { workspaceRootOverride?: string },
  ): DomainPatchResult {
    let revision = 1;
    try {
      const { workspaceId, payload } = operation;
      const rootRelativePath = workspaceRelativePath(project.id, workspaceId);
      const root =
        options?.workspaceRootOverride === undefined
          ? resolveGameWorkspace(this.dataRoot, project.id, workspaceId)
          : resolveExplicitWorkspaceRoot(options.workspaceRootOverride);
      const stored = readWebH5Workspace(root);
      revision = stored?.revision ?? 1;
      if (operation.baseRevision !== revision)
        return patchConflict(
          operation,
          revision,
          "revision_conflict",
          "Web/H5 workspace revision changed.",
        );
      if (
        operation.workspaceKind !== "game" ||
        (stored && stored.workspaceId !== workspaceId) ||
        (payload.engine !== undefined &&
          payload.engine !== this.engineId &&
          payload.engine !== this.toolId)
      ) {
        return patchConflict(
          operation,
          revision,
          "scope_violation",
          "Patch must target this Web/H5 workspace.",
        );
      }
      if (operation.patchKind !== patchKind)
        return patchConflict(
          operation,
          revision,
          "unsupported_patch",
          "Unsupported Web/H5 patch kind.",
        );
      const {
        writeFiles,
        deleteFiles,
        registerScripts,
        registerScenes,
        registerAssets,
        registerTests,
        patchKind: _kind,
        ...settings
      } = WebH5PatchSchema.parse({ patchKind, ...payload });
      const changes = new Map<string, Buffer | string | undefined>();
      if (!stored) {
        for (const [name, content] of settings.canvasOnlyUi ? canvasStarterFiles : starterFiles) {
          if (!fs.existsSync(resolveContainedPlatformPath(root, name))) changes.set(name, content);
        }
      }
      const authored = new Set<string>();
      const deleted = new Set<string>();
      for (const file of writeFiles ?? []) {
        const relative = patchPath(root, file.relativePath);
        const key = relative.toLowerCase();
        if (authored.has(key))
          throw new PlatformPathError("Duplicate Web/H5 write '" + relative + "'.");
        authored.add(key);
        const data =
          file.encoding === "base64" ? Buffer.from(file.content, "base64") : file.content;
        if (typeof data !== "string" && data.toString("base64") !== file.content) {
          return patchConflict(
            operation,
            revision,
            "schema_invalid",
            "Invalid base64 for '" + relative + "'.",
          );
        }
        changes.set(relative, data);
      }
      for (const filename of deleteFiles ?? []) {
        const relative = patchPath(root, filename);
        const key = relative.toLowerCase();
        if (authored.has(key) || deleted.has(key))
          throw new PlatformPathError("Conflicting Web/H5 deletion '" + relative + "'.");
        deleted.add(key);
        changes.set(relative, undefined);
      }
      const state = stored ?? starterWorkspace(workspaceId, { creationMode: project.creationMode });
      const paths = (current: string[], added: string[] = []) =>
        [...new Set([...current, ...added].map((name) => patchPath(root, name)))].filter(
          (name) => !deleted.has(name.toLowerCase()),
        );
      const assets = new Map<string, WebH5Workspace["assets"][number]>();
      for (const asset of [...state.assets, ...(registerAssets ?? [])]) {
        const relativePath = patchPath(root, asset.relativePath);
        if (!deleted.has(relativePath.toLowerCase()))
          assets.set(relativePath.toLowerCase(), { ...asset, relativePath });
      }
      const next = WebH5WorkspaceSchema.parse({
        ...state,
        ...settings,
        entryHtml: patchPath(root, settings.entryHtml ?? state.entryHtml),
        entryScript: patchPath(root, settings.entryScript ?? state.entryScript),
        scripts: paths(state.scripts, registerScripts),
        scenes: paths(state.scenes, registerScenes),
        tests: paths(state.tests, registerTests),
        assets: [...assets.values()],
        revision: revision + 1,
        updatedAt: new Date().toISOString(),
      });
      const errors = validateWorkspaceFiles(root, next, changes);
      if (errors.length)
        return patchConflict(operation, revision, "schema_invalid", errors.join("\n"));
      if (!stored) ensureCanvasTargetDirectories(root, next);
      changes.set("workspace.json", serializeWorkspace(next));
      commitFiles(root, changes);
      return {
        ok: true,
        workspaceKind: "game",
        workspaceId,
        newRevision: next.revision,
        changedPaths: [...changes.keys()].map((name) => rootRelativePath + "/" + name),
        summary: operation.summary || "Updated Web/H5 workspace.",
      };
    } catch (error) {
      if (error instanceof PlatformPathError)
        return patchConflict(operation, revision, "scope_violation", error.message);
      if (error instanceof z.ZodError || error instanceof SyntaxError)
        return patchConflict(operation, revision, "schema_invalid", error.message);
      throw error;
    }
  }
}
