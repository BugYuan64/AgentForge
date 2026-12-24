import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { pipeline } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { chromium, type Page } from "playwright-core";
import {
  isToolDisabled,
  ResourceDisabledError,
} from "../../../../platform/config/runtimeContext.js";
import { getChromiumLaunchFlags } from "../../../../platform/drivers/chromiumDriver.js";
import type { AssetRecord, ProjectState } from "../shared/contracts/index.js";
import { sha256String, shortId } from "../shared/hash.js";
import type { IVideoWorkspace } from "../shared/interfaces.js";
import { normalizeSafeRelativePath, resolveContainedPath } from "../shared/paths.js";
import {
  resolveConfiguredBrowserExecutable,
  resolveRuntimeToolCommand,
} from "../shared/pluginRegistry.js";
import { isCommercialSafe } from "../shared/presetCatalog.js";
import {
  builtScene,
  cleanSceneCanvases,
  findLibraryProject,
  resolveLibraryEntryFile,
} from "../shared/resourceLibrary.js";
import { probeMedia } from "../video-code/qc.js";

export interface CaptureAction {
  type: "click" | "fill" | "wait";
  selector?: string;
  text?: string;
  ms?: number;
}

export interface CaptureUiOptions {
  beforeCapture?: (page: Page) => Promise<void>;
  kind?: "image" | "ui_capture";
  url?: string;
  htmlContent?: string;
  assetId?: string;
  filename?: string;
  width?: number;
  height?: number;
  waitForSelector?: string;
  waitMs?: number;
  fullPage?: boolean;
  actions?: CaptureAction[];
  browserExecutablePath?: string;
}

const CAPTURE_PROTOCOLS = new Set(["http:", "https:", "data:", "file:"]);
const ACTION_TIMEOUT_MS = 10_000;

function validateWait(ms: number): void {
  if (!Number.isFinite(ms) || ms < 0 || ms > ACTION_TIMEOUT_MS) {
    throw new RangeError(`Capture waits must be between 0 and ${ACTION_TIMEOUT_MS} ms`);
  }
}

function validateAction(action: CaptureAction): void {
  switch (action.type) {
    case "wait":
      validateWait(action.ms ?? 0);
      break;
    case "fill":
      if (typeof action.text !== "string") {
        throw new Error("A capture fill action requires text");
      }
      if (!action.selector?.trim()) {
        throw new Error(`A capture ${action.type} action requires a selector`);
      }
      break;
    case "click":
      if (!action.selector?.trim()) {
        throw new Error(`A capture ${action.type} action requires a selector`);
      }
      break;
    default:
      throw new Error("Unsupported capture action");
  }
}

async function runAction(page: Page, action: CaptureAction): Promise<void> {
  switch (action.type) {
    case "click":
      await page.locator(action.selector!).click();
      break;
    case "fill":
      await page.locator(action.selector!).fill(action.text!);
      break;
    case "wait":
      await page.waitForTimeout(action.ms ?? 0);
      break;
  }
}

export async function captureUiPage(
  workspace: IVideoWorkspace,
  projectId: string,
  options: CaptureUiOptions,
): Promise<{ project: ProjectState; asset: AssetRecord; absolutePath: string }> {
  let sourceUrl: string | undefined;
  if (options.url !== undefined) {
    const url = URL.canParse(options.url) ? new URL(options.url) : undefined;
    if (!url || !CAPTURE_PROTOCOLS.has(url.protocol)) {
      throw new Error("Capture URL must be a valid HTTP, HTTPS, data, or file URL");
    }
    sourceUrl = options.url;
  } else if (typeof options.htmlContent !== "string") {
    throw new Error("UI capture requires a URL or htmlContent");
  }

  const viewport = { width: options.width ?? 1440, height: options.height ?? 900 };
  if (!Object.values(viewport).every((value) => Number.isSafeInteger(value) && value > 0)) {
    throw new RangeError("Capture viewport width and height must be positive integers");
  }
  const actions = options.actions ?? [];
  if (actions.length > 10) {
    throw new Error("UI capture supports at most 10 actions");
  }
  const waitMs = options.waitMs ?? 0;
  validateWait(waitMs);
  actions.forEach(validateAction);
  workspace.loadProject(projectId);

  if (isToolDisabled("chromium")) {
    throw new ResourceDisabledError("browserCapture", "chromium");
  }
  const browser = await chromium.launch({
    executablePath: options.browserExecutablePath ?? resolveConfiguredBrowserExecutable(),
    headless: true,
    args: getChromiumLaunchFlags(),
  });
  let png: Buffer;
  try {
    const page = await browser.newPage({ viewport, deviceScaleFactor: 1 });
    page.setDefaultTimeout(ACTION_TIMEOUT_MS);
    if (sourceUrl !== undefined) {
      await page.goto(sourceUrl, { waitUntil: "load" });
    } else {
      await page.setContent(options.htmlContent!, { waitUntil: "load" });
    }
    for (const action of actions) {
      await runAction(page, action);
    }
    if (options.waitForSelector) {
      await page.locator(options.waitForSelector).waitFor({ state: "visible" });
    }
    if (waitMs > 0) {
      await page.waitForTimeout(waitMs);
    }
    await options.beforeCapture?.(page);
    png = await page.screenshot({ type: "png", fullPage: options.fullPage ?? false });
  } finally {
    await browser.close();
  }

  const id = options.assetId ?? shortId("capture");
  const filename = options.filename ?? `capture-${sha256String(id).slice(0, 16)}.png`;
  const { project, asset } = workspace.writeAssetBuffer(projectId, png, {
    id,
    filename,
    kind: options.kind ?? "ui_capture",
    width: png.readUInt32BE(16),
    height: png.readUInt32BE(20),
    sourceUrl,
  });
  return { project, asset, absolutePath: workspace.resolveAssetAbsolutePath(projectId, asset.id) };
}

export interface RecordWebSceneOptions {
  preparePage?: (page: Page) => Promise<void>;
  libraryItemId?: string;
  clean?: boolean;
  frameMode?: "realtime" | "renderAt";
  url?: string;
  htmlContent?: string;
  localDir?: string;
  entryFile?: string;
  repoRoot?: string;
  assetId?: string;
  filename?: string;
  width?: number;
  height?: number;
  fps?: number;
  durationSec?: number;
  waitForSelector?: string;
  waitMs?: number;
  actions?: CaptureAction[];
  browserExecutablePath?: string;
}

const SCENE_MIME_TYPES = new Map([
  [".html", "text/html; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".mjs", "text/javascript; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".json", "application/json"],
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".webp", "image/webp"],
  [".svg", "image/svg+xml"],
  [".glb", "model/gltf-binary"],
  [".gltf", "model/gltf+json"],
  [".bin", "application/octet-stream"],
  [".wasm", "application/wasm"],
  [".woff2", "font/woff2"],
  [".hdr", "application/octet-stream"],
]);
const runFile = promisify(execFile);

// Install before the demo module runs. Advance any animations in steps of at most 1/60s,
// independent of screenshot latency, including on machines using software WebGL.
const demoClock = `(() => {
  let now = 0, serial = 0, seed = 0x7663;
  const frames = new Map();
  Math.random = () => ((seed = (Math.imul(seed,1664525) + 1013904223) >>> 0) / 4294967296);
  performance.now = () => now;
  Date.now = () => 1704067200000 + Math.floor(now);
  window.requestAnimationFrame = callback => { frames.set(++serial,callback); return serial; };
  window.cancelAnimationFrame = id => frames.delete(id);
  window.renderAt = seconds => {
    const end = seconds * 1000;
    do {
      now = Math.min(now + 1000 / 60,end);
      const ids = [...frames.keys()];
      for (const id of ids) {
        const callback = frames.get(id);
        frames.delete(id);
        if (callback) callback(now);
      }
    } while (now < end - 1e-6);
  };
})();`;

export async function renderPageAt(page: Page, seconds: number) {
  await page.evaluate(async (time) => {
    const scene = window as Window & { renderAt?: (t: number) => void | Promise<void> };
    if (typeof scene.renderAt !== "function")
      throw new Error("The page must define window.renderAt(seconds) for frameMode=renderAt");
    let timer: number | undefined;
    try {
      await Promise.race([
        scene.renderAt(time),
        new Promise((_, reject) => {
          timer = window.setTimeout(() => reject(new Error("renderAt timed out")), 10000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }, seconds);
}

async function isolateCanvas(page: Page, selector: string) {
  await page
    .locator(selector)
    .first()
    .evaluate((canvas) => {
      for (
        let node: Element | null = canvas;
        node && node !== document.documentElement;
        node = node.parentElement
      ) {
        for (const other of node.parentElement?.children ?? []) {
          if (other !== node && other instanceof HTMLElement)
            other.style.setProperty("display", "none", "important");
        }
        if (node instanceof HTMLElement) {
          node.style.cssText +=
            ";position:fixed!important;inset:0!important;max-width:none!important;max-height:none!important;width:100vw!important;height:100vh!important;margin:0!important;padding:0!important;border:0!important;border-radius:0!important;transform:none!important;overflow:hidden!important";
        }
      }
      window.dispatchEvent(new Event("resize"));
    });
  await page.addStyleTag({ content: "*::before,*::after{display:none!important}" });
}

async function serveLocalScene(directory: string, entryFile: string) {
  const root = fs.realpathSync(directory);
  const relativeEntry = normalizeSafeRelativePath(entryFile);
  if (
    !fs.statSync(root).isDirectory() ||
    !fs.statSync(resolveContainedPath(root, relativeEntry), { throwIfNoEntry: false })?.isFile()
  ) {
    throw new Error(`Local web scene entry file '${entryFile}' was not found in '${directory}'`);
  }
  const server = http.createServer((req, res) => {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { Allow: "GET, HEAD" }).end();
      return;
    }
    let filename: string;
    let stat: fs.Stats | undefined;
    try {
      const requestPath = (req.url ?? "").split("?", 1)[0]!;
      if (!requestPath.startsWith("/")) throw new Error("Invalid request path");
      const relativePath = decodeURIComponent(requestPath.slice(1)) || relativeEntry;
      filename = resolveContainedPath(root, relativePath);
      stat = fs.statSync(filename, { throwIfNoEntry: false });
    } catch {
      res.writeHead(404).end();
      return;
    }
    if (!stat?.isFile()) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, {
      "Content-Type":
        SCENE_MIME_TYPES.get(path.extname(filename).toLowerCase()) ?? "application/octet-stream",
      "Content-Length": stat.size,
    });
    if (req.method === "HEAD") res.end();
    else pipeline(fs.createReadStream(filename), res, () => {});
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("Failed to bind local web scene server");
  }
  return {
    url: `http://127.0.0.1:${address.port}/${relativeEntry.split("/").map(encodeURIComponent).join("/")}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

export async function recordWebScene(
  workspace: IVideoWorkspace,
  projectId: string,
  options: RecordWebSceneOptions,
): Promise<{
  project: ProjectState;
  asset: AssetRecord;
  absolutePath: string;
  frameCount: number;
  fps: number;
  durationSec: number;
  frameMode: "realtime" | "renderAt";
  library?: { id: string; creator: string; license: string; commercialSafe: boolean };
}> {
  if (isToolDisabled("chromium")) {
    throw new ResourceDisabledError("browserCapture", "chromium");
  }
  const { url, htmlContent, libraryItemId, repoRoot = process.cwd() } = options;
  if (
    [url, htmlContent, options.localDir, libraryItemId].filter((value) => value !== undefined)
      .length !== 1
  ) {
    throw new Error(
      "Web scene recording requires exactly one of url, htmlContent, localDir or libraryItemId",
    );
  }
  const item = libraryItemId ? findLibraryProject(repoRoot, libraryItemId) : undefined;
  const demoCanvas = item && cleanSceneCanvases[item.id];
  const built = item && builtScene(repoRoot, item.id);
  const clean = options.clean ?? built?.options.clean ?? !!demoCanvas;
  const preferredMode = built?.options.frameMode ?? (demoCanvas ? "renderAt" : "realtime");
  const frameMode = options.frameMode ?? (clean ? preferredMode : "realtime");
  let localDir = options.localDir;
  let entryFile = options.entryFile ?? "index.html";
  if (item) {
    const needsBuild =
      item.browserQa?.mode === "vite_source_project" ||
      item.techStack?.some((name) => /^vite\b/i.test(name));
    if (!built && needsBuild) {
      throw new Error(
        `Library item '${item.id}' requires a Vite build at .local/vite-scenes/${item.id}/dist/index.html`,
      );
    }
    if (built && clean && !built.options.clean) {
      throw new Error(
        `Library item '${item.id}' has no clean recording mode. Use clean=false to capture the interface.`,
      );
    }
    const entry = built?.entry ?? resolveLibraryEntryFile(repoRoot, item);
    if (!/\.html?$/i.test(entry))
      throw new Error(`Library item '${item.id}' needs a built HTML entry`);
    localDir = path.dirname(entry);
    entryFile = path.basename(entry);
  }
  if (url !== undefined && (!URL.canParse(url) || !CAPTURE_PROTOCOLS.has(new URL(url).protocol))) {
    throw new Error("Capture URL must be a valid HTTP, HTTPS, data, or file URL");
  }
  const {
    width = 1280,
    height = 720,
    fps = 30,
    durationSec = 4,
    actions = [],
    waitMs = 0,
  } = options;
  if (
    !Number.isInteger(width) ||
    width < 2 ||
    width > 3840 ||
    !Number.isInteger(height) ||
    height < 2 ||
    height > 2160
  ) {
    throw new RangeError("Web scene width must be an integer in 2..3840 and height in 2..2160");
  }
  if (!Number.isFinite(fps) || fps < 5 || fps > 60) {
    throw new RangeError("Web scene fps must be in 5..60");
  }
  if (!Number.isFinite(durationSec) || durationSec < 0.5 || durationSec > 30) {
    throw new RangeError("Web scene duration must be in 0.5..30 seconds");
  }
  if (actions.length > 10) throw new Error("Web scene recording supports at most 10 actions");
  validateWait(waitMs);
  actions.forEach(validateAction);
  workspace.loadProject(projectId);

  const { projectDir } = workspace.getProjectPaths(projectId);
  const tempRoot = resolveContainedPath(projectDir, ".tmp");
  fs.mkdirSync(tempRoot, { recursive: true });
  const tempDir = fs.mkdtempSync(path.join(tempRoot, "web-scene-"));
  const frameCount = Math.max(2, Math.round(durationSec * fps));
  let localServer: Awaited<ReturnType<typeof serveLocalScene>> | undefined;
  try {
    if (localDir !== undefined) {
      localServer = await serveLocalScene(path.resolve(repoRoot, localDir), entryFile);
    }
    const sourceUrl = localServer?.url ?? url;
    const browser = await chromium.launch({
      executablePath: options.browserExecutablePath ?? resolveConfiguredBrowserExecutable(),
      headless: true,
      // The default Windows D3D backend can spend several minutes linking Brushwild's shaders.
      args: getChromiumLaunchFlags({
        preferAngleGl: process.platform === "win32" && item?.id === "26-brushwild-procedural-rpg",
      }),
    });
    try {
      const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1 });
      page.setDefaultTimeout(built ? 90000 : ACTION_TIMEOUT_MS);
      if (item && localServer) {
        const origin = new URL(localServer.url).origin;
        await page.route("**/*", (route) =>
          new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
        );
      }
      if (demoCanvas && frameMode === "renderAt") await page.addInitScript(demoClock);
      if (sourceUrl !== undefined)
        await page.goto(clean && localServer ? `${sourceUrl}?clean=1` : sourceUrl, {
          waitUntil: "load",
        });
      else await page.setContent(htmlContent!, { waitUntil: "load" });
      await options.preparePage?.(page);
      for (const action of actions) await runAction(page, action);
      if (clean && !built) await isolateCanvas(page, demoCanvas ?? "canvas");
      if (built?.options.waitForSelector)
        await page.locator(built.options.waitForSelector).waitFor({ state: "attached" });
      if (options.waitForSelector) {
        await page.locator(options.waitForSelector).waitFor({ state: "visible" });
      }
      if (waitMs > 0) await page.waitForTimeout(waitMs);

      const startMs = performance.now();
      for (let frame = 0; frame < frameCount; frame++) {
        const targetMs = (frame * 1000) / fps;
        if (frameMode === "renderAt") {
          await renderPageAt(page, frame / fps);
        } else {
          const wait = Math.max(0, targetMs - (performance.now() - startMs));
          if (wait > 0) await delay(wait);
        }
        await page.screenshot({
          path: path.join(tempDir, `frame-${String(frame).padStart(5, "0")}.jpg`),
          type: "jpeg",
          quality: 92,
        });
      }
    } finally {
      await browser.close();
    }

    const outMp4 = path.join(tempDir, "scene.mp4");
    await runFile(
      resolveRuntimeToolCommand("ffmpeg", "ffmpeg"),
      [
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-framerate",
        String(fps),
        "-i",
        path.join(tempDir, "frame-%05d.jpg"),
        "-vf",
        "scale=trunc(iw/2)*2:trunc(ih/2)*2",
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        "-movflags",
        "+faststart",
        outMp4,
      ],
      { windowsHide: true },
    );
    const probe = probeMedia(outMp4);
    const id = options.assetId ?? shortId("web-scene");
    const { project, asset } = workspace.registerAssetFromFile(projectId, outMp4, {
      id,
      filename: options.filename ?? `web-scene-${sha256String(id).slice(0, 16)}.mp4`,
      kind: "video",
      width: probe.width,
      height: probe.height,
      durationSec: probe.durationSec,
      sourceUrl: item ? `videocreator://resource-library/${item.id}` : sourceUrl,
    });
    return {
      project,
      asset,
      absolutePath: workspace.resolveAssetAbsolutePath(projectId, asset.id),
      frameCount,
      frameMode,
      library: item
        ? {
            id: item.id,
            creator: item.creator,
            license: item.license,
            commercialSafe: isCommercialSafe(item),
          }
        : undefined,
      fps,
      durationSec: probe.durationSec,
    };
  } finally {
    try {
      await localServer?.close();
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}
