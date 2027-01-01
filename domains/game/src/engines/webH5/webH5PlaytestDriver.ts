import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import * as esbuild from "esbuild";
import { chromium, type Page } from "playwright-core";
import { z } from "zod";
import {
  isToolDisabled,
  ResourceDisabledError,
} from "../../../../../platform/config/runtimeContext.js";
import { platformShortId, sha256Buffer } from "../../../../../platform/core/hash.js";
import {
  atomicWritePlatformFile,
  normalizePlatformRelativePath,
  resolveContainedPlatformPath,
} from "../../../../../platform/core/paths.js";
import {
  getChromiumLaunchFlags,
  resolveChromiumExecutable,
} from "../../../../../platform/drivers/chromiumDriver.js";
import { runFfmpegSync } from "../../../../../platform/drivers/ffmpegDriver.js";
import { runWebH5NodeTests } from "../../drivers/webH5Driver.js";
import { resolveExplicitWorkspaceRoot } from "../../gameWorkspace.js";
import {
  auditWebH5OfflineBundle,
  isWebH5SourcePath,
  validateWebH5PatchFiles,
} from "./webH5Sandbox.js";
import {
  readWebH5Workspace,
  validateWebH5Workspace,
  type WebH5Workspace,
} from "./webH5Workspace.js";

const mimeTypes: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".glb": "model/gltf-binary",
  ".gltf": "model/gltf+json",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".mp3": "audio/mpeg",
  ".ogg": "audio/ogg",
  ".wav": "audio/wav",
  ".mp4": "video/mp4",
  ".wasm": "application/wasm",
};

const scriptBlock = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
const scriptSrc = /(?:^|\s)src\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i;
const localAssetLoader: Record<string, esbuild.Loader> = Object.fromEntries(
  [
    ".png",
    ".jpg",
    ".jpeg",
    ".webp",
    ".svg",
    ".glb",
    ".gltf",
    ".woff",
    ".woff2",
    ".mp3",
    ".ogg",
    ".wav",
    ".wasm",
  ].map((ext) => [ext, "dataurl"]),
);

function entryRoute(relativePath: string) {
  return "/" + relativePath.split("/").map(encodeURIComponent).join("/");
}

function localReference(from: string, ref: string): string {
  const url = new URL(ref, "http://web-h5.local" + entryRoute(from));
  if (url.origin !== "http://web-h5.local") throw new Error("External Web/H5 reference: " + ref);
  return normalizePlatformRelativePath(decodeURIComponent(url.pathname.slice(1)));
}

function inlineScript(code: string): string {
  return "<script>\n" + code.replace(/<\/script/gi, "<\\/script") + "\n</script>";
}

function attachBundle(html: string, workspace: WebH5Workspace, code: string): string {
  let replaced = false;
  const result = html.replace(scriptBlock, (tag: string, attributes: string) => {
    const match = scriptSrc.exec(attributes);
    const src = match?.[1] ?? match?.[2] ?? match?.[3];
    if (!src || localReference(workspace.entryHtml, src) !== workspace.entryScript) return tag;
    if (replaced) throw new Error("Entry HTML loads the Web/H5 entry script more than once.");
    replaced = true;
    // Module scripts run after parsing. Preserve this ordering when replacing one with an IIFE.
    return /(?:^|\s)type\s*=\s*["']?module\b/i.test(attributes)
      ? inlineScript(
          "document.addEventListener('DOMContentLoaded', () => {\n" +
            code +
            "\n}, { once: true });",
        )
      : inlineScript(code);
  });
  if (!replaced)
    throw new Error("Entry HTML must load the declared entry script: " + workspace.entryScript);
  return result;
}

function isInside(root: string, filename: string): boolean {
  const relative = path.relative(root, filename);
  return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}

async function compilePage(
  root: string,
  workspace: WebH5Workspace,
  repoRoot?: string,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const entry = resolveContainedPlatformPath(root, workspace.entryScript);
  const moduleRoot = repoRoot && path.resolve(repoRoot, "node_modules");
  const loader: esbuild.Plugin = {
    name: "web-h5-contained-source",
    setup(build) {
      build.onLoad({ filter: /.*/ }, ({ path: filename }) => {
        const real = fs.realpathSync(filename);
        const moduleDirectory =
          moduleRoot && fs.existsSync(moduleRoot) ? fs.realpathSync(moduleRoot) : undefined;
        if (
          moduleDirectory &&
          isInside(moduleDirectory, filename) &&
          isInside(moduleDirectory, real)
        ) {
          // Strip third-party GLSL comment-only attribution URL inside @dgreenheck/ez-tree
          // so offline single-file URL auditing stays strict without false positives.
          if (
            real.replaceAll("\\", "/").includes("/node_modules/@dgreenheck/ez-tree/") &&
            /\.js$/i.test(filename)
          ) {
            const raw = fs.readFileSync(real, "utf8");
            if (raw.includes("// Source: https://github.com/ashima/webgl-noise")) {
              return {
                contents: raw.replaceAll(
                  "// Source: https://github.com/ashima/webgl-noise",
                  "// Source: ashima/webgl-noise (MIT)",
                ),
                loader: "js",
              };
            }
          }
          return null;
        }
        if (!isInside(root, filename) || !isInside(root, real))
          throw new Error("Web/H5 import escapes the workspace: " + filename);
        const relativePath = path.relative(root, filename).split(path.sep).join("/");
        const safe = resolveContainedPlatformPath(root, relativePath);
        if (!isWebH5SourcePath(relativePath)) return null;
        const content = fs.readFileSync(safe, "utf8");
        const validation = validateWebH5PatchFiles([{ relativePath, content }], {
          forbiddenLiteralCopy: workspace.forbiddenLiteralCopy,
        });
        if (!validation.ok)
          throw new Error(
            validation.blockingIssues.map((issue) => issue.code + ": " + issue.message).join("\n"),
          );
        return null;
      });
    },
  };
  const bundle = await esbuild.build({
    absWorkingDir: root,
    entryPoints: [entry],
    bundle: true,
    write: false,
    format: "iife",
    platform: "browser",
    target: "es2022",
    minifyWhitespace: true,
    legalComments: "none",
    logLevel: "silent",
    loader: localAssetLoader,
    nodePaths: moduleRoot ? [moduleRoot] : [],
    plugins: [loader],
    metafile: true,
  });
  signal?.throwIfAborted();
  if (bundle.outputFiles.length !== 1 || !bundle.outputFiles[0])
    throw new Error(
      "The Web/H5 script must produce one JavaScript bundle. Link separate CSS from HTML.",
    );
  if (
    Object.values(bundle.metafile.outputs).some((output) =>
      output.imports.some((item) => item.external),
    )
  ) {
    throw new Error("The Web/H5 bundle has unresolved external imports.");
  }
  const html = fs.readFileSync(resolveContainedPlatformPath(root, workspace.entryHtml), "utf8");
  const page = attachBundle(html, workspace, bundle.outputFiles[0].text);
  assertOffline(workspace.entryHtml, page);
  return page;
}

function assertOffline(filename: string, text: string) {
  const { offlineClean, externalUrls } = auditWebH5OfflineBundle(text);
  if (!offlineClean)
    throw new Error("External URLs in '" + filename + "': " + externalUrls.join(", "));
}

function isPublicFile(relativePath: string): boolean {
  return !relativePath
    .split("/")
    .some(
      (segment) =>
        segment.startsWith(".") ||
        ["node_modules", "tests", "exports", "dist", "workspace.json"].includes(
          segment.toLowerCase(),
        ),
    );
}

async function serveProject(root: string, workspace: WebH5Workspace, html: string) {
  const server = http.createServer((request, response) => {
    try {
      if (request.method !== "GET" && request.method !== "HEAD") {
        response.writeHead(405).end();
        return;
      }
      const pathname = new URL(request.url ?? "/", "http://localhost").pathname;
      const name =
        pathname === "/"
          ? workspace.entryHtml
          : normalizePlatformRelativePath(decodeURIComponent(pathname.slice(1)));
      if (!isPublicFile(name)) {
        response.writeHead(404).end();
        return;
      }
      const filename = resolveContainedPlatformPath(root, name);
      const content =
        name === workspace.entryHtml
          ? Buffer.from(html)
          : fs.statSync(filename, { throwIfNoEntry: false })?.isFile()
            ? fs.readFileSync(filename)
            : undefined;
      if (!content) {
        response.writeHead(404).end();
        return;
      }
      response
        .writeHead(200, {
          "Content-Type": mimeTypes[path.extname(name).toLowerCase()] ?? "application/octet-stream",
          "Content-Length": content.length,
          "X-Content-Type-Options": "nosniff",
          "Cache-Control": "no-store",
        })
        .end(request.method === "HEAD" ? undefined : content);
    } catch {
      response.writeHead(404).end();
    }
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("Could not resolve the Web/H5 preview server port.");
    return { server, origin: "http://127.0.0.1:" + address.port };
  } catch (error) {
    server.close();
    throw error;
  }
}

const keyList = z.union([z.string().min(1), z.array(z.string().min(1)).max(16)]);
const normalizedPoint = z.object({
  x: z.number().min(0).max(1),
  y: z.number().min(0).max(1),
});
const timelineStep = z.object({
  label: z.string().min(1).max(100).optional(),
  press: keyList.optional(),
  release: keyList.optional(),
  holdMs: z.number().int().min(0).max(10_000).optional(),
  clickSelector: z.string().min(1).optional(),
  touchTapSelector: z.string().min(1).optional(),
  tapCanvas: normalizedPoint.optional(),
  swipeCanvas: z
    .object({
      from: normalizedPoint,
      to: normalizedPoint,
      durationMs: z.number().int().min(16).max(3_000).optional(),
      steps: z.number().int().min(2).max(30).optional(),
    })
    .optional(),
  triggerBlur: z.boolean().optional(),
  repeatKey: z
    .object({
      key: z.string().min(1),
      count: z.number().int().min(2).max(10),
    })
    .optional(),
  evalHook: z.union([z.boolean(), z.string().min(1)]).optional(),
});
const viewport = z.object({
  name: z
    .string()
    .regex(/^[a-z0-9_-]{1,48}$/i)
    .optional(),
  width: z.number().int().positive().max(4096),
  height: z.number().int().positive().max(4096),
  deviceScaleFactor: z.number().positive().max(3).optional(),
  dpr: z.number().positive().max(3).optional(),
  isMobile: z.boolean().optional(),
  hasTouch: z.boolean().optional(),
});

export const WebH5PlaytestParametersSchema = z.object({
  jobId: z
    .string()
    .regex(/^[a-z0-9_][a-z0-9_-]{0,79}$/i)
    .optional(),
  entryHtml: z.string().min(1).optional(),
  viewports: z.array(viewport).min(1).max(6).optional(),
  viewportProfile: z.enum(["portrait_mobile", "landscape_pc", "dual_mobile_pc"]).optional(),
  timeline: z.array(timelineStep).max(40).optional(),
  timeoutMs: z.number().int().positive().optional(),
  requireTelemetry: z.boolean().optional(),
  dualDpr: z.boolean().optional(),
  hitboxQueryParam: z
    .string()
    .regex(/^[a-z0-9_=-]{1,48}$/i)
    .optional(),
  captureHitboxOverlay: z.boolean().optional(),
  skipBrowser: z.boolean().optional(),
  testFiles: z.array(z.string().min(1)).optional(),
  maxFirstFrameMs: z.number().int().positive().max(60_000).optional(),
});
export type WebH5PlaytestOptions = z.input<typeof WebH5PlaytestParametersSchema> & {
  projectRoot: string;
  repoRoot?: string;
  signal?: AbortSignal;
};

type Frame = { viewport: string; label: string; path: string; relativePath: string };
type TelemetrySample = { viewport: string; label: string; hook: string; value: unknown };
type StartupTiming = {
  loadMs: number;
  firstAnimationFrameMs: number;
  firstTelemetryMs: number | null;
};
type Point = z.infer<typeof normalizedPoint>;

function saveJson(root: string, name: string, value: unknown): string {
  const file = resolveContainedPlatformPath(root, name);
  atomicWritePlatformFile(root, file, JSON.stringify(value, null, 2) + "\n");
  return file;
}

function defaultViewports(
  workspace: WebH5Workspace,
  profile = workspace.viewportProfile,
  dualDpr = false,
) {
  const [width, height] = workspace.viewportSize;
  const mobile = {
    name: "mobile",
    width: profile === "portrait_mobile" ? width : 390,
    height: profile === "portrait_mobile" ? height : 844,
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
  };
  const pc = {
    name: "pc",
    width: profile === "landscape_pc" && width > height ? width : 1280,
    height: profile === "landscape_pc" && width > height ? height : 720,
    deviceScaleFactor: 1,
    isMobile: false,
    hasTouch: false,
  };
  if (profile === "landscape_pc") return [pc];
  const mobileViews = dualDpr
    ? [
        { ...mobile, name: "mobile-dpr1", deviceScaleFactor: 1 },
        { ...mobile, name: "mobile-dpr2" },
      ]
    : [mobile];
  return profile === "portrait_mobile" ? mobileViews : [...mobileViews, pc];
}

function keySequence(keys: string | string[] | undefined): string[] {
  return typeof keys === "string" ? [keys] : (keys ?? []);
}

async function canvasCoordinates(page: Page) {
  const canvas = page.locator("canvas").filter({ visible: true }).first();
  const box = (await canvas.count()) ? await canvas.boundingBox() : null;
  if (!box || box.width <= 0 || box.height <= 0)
    throw new Error("Canvas gestures require a visible canvas with a non-zero bounding box.");
  return ({ x, y }: Point): Point => ({ x: box.x + x * box.width, y: box.y + y * box.height });
}

async function swipeCanvas(
  page: Page,
  from: Point,
  to: Point,
  steps: number,
  durationMs: number,
  hasTouch: boolean,
  signal: AbortSignal,
) {
  const moveAlongSwipe = async (move: (point: Point) => Promise<unknown>) => {
    const start = performance.now();
    for (let i = 1; i <= steps; i++) {
      const fraction = i / steps;
      const pause = Math.max(0, start + fraction * durationMs - performance.now());
      if (pause > 0) await page.waitForTimeout(pause);
      signal.throwIfAborted();
      await move({
        x: from.x + (to.x - from.x) * fraction,
        y: from.y + (to.y - from.y) * fraction,
      });
    }
  };
  if (hasTouch) {
    const session = await page
      .context()
      .newCDPSession(page)
      .catch(() => undefined);
    if (session) {
      try {
        await session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [from] });
        await moveAlongSwipe((point) =>
          session.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [point] }),
        );
        await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        return;
      } catch {
        await session
          .send("Input.dispatchTouchEvent", { type: "touchCancel", touchPoints: [] })
          .catch(() => undefined);
        signal.throwIfAborted();
      } finally {
        await session.detach().catch(() => undefined);
      }
    }
  }
  signal.throwIfAborted();
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  try {
    await moveAlongSwipe(({ x, y }) => page.mouse.move(x, y));
  } finally {
    await page.mouse.up();
  }
}

async function dispatchStep(
  page: Page,
  step: z.infer<typeof timelineStep>,
  hasTouch: boolean,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  if (step.clickSelector) await page.locator(step.clickSelector).click();
  if (step.touchTapSelector) {
    const locator = page.locator(step.touchTapSelector);
    if (hasTouch) await locator.tap();
    else await locator.click();
  }
  if (step.tapCanvas) {
    const coordinates = await canvasCoordinates(page);
    const { x, y } = coordinates(step.tapCanvas);
    if (hasTouch) await page.touchscreen.tap(x, y);
    else await page.mouse.click(x, y);
  }
  if (step.swipeCanvas) {
    const { from, to, steps = 8, durationMs = 180 } = step.swipeCanvas;
    const coordinates = await canvasCoordinates(page);
    await swipeCanvas(
      page,
      coordinates(from),
      coordinates(to),
      steps,
      durationMs,
      hasTouch,
      signal,
    );
  }
  if (step.repeatKey) {
    const { key } = step.repeatKey;
    await page.keyboard.down(key);
    try {
      await page.evaluate(({ key, count }) => {
        const target = document.activeElement ?? window;
        for (let i = 1; i < count; i++) {
          target.dispatchEvent(
            new KeyboardEvent("keydown", { key, repeat: true, bubbles: true, cancelable: true }),
          );
        }
      }, step.repeatKey);
    } finally {
      await page.keyboard.up(key);
    }
  }
  // Keydowns remain held together until the step's release phase.
  for (const key of keySequence(step.press)) await page.keyboard.down(key);
  if (step.holdMs) await page.waitForTimeout(step.holdMs);
  if (step.triggerBlur) await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  for (const key of keySequence(step.release)) await page.keyboard.up(key);
  signal.throwIfAborted();
}

async function readTelemetry(page: Page, hook: string) {
  return page.evaluate(async (name) => {
    const globals = window as unknown as Record<string, unknown>;
    const candidate = globals[name];
    if (candidate === undefined) return { exposed: false };
    const value = await (typeof candidate === "function" ? candidate.call(window) : candidate);
    if (value === null || typeof value !== "object" || Array.isArray(value))
      throw new Error(name + " must expose a telemetry object.");
    return { exposed: true, value: JSON.parse(JSON.stringify(value)) as unknown };
  }, hook);
}

async function waitForAnimationFrames(page: Page, count: number, timeoutMs: number) {
  await page.evaluate(
    ({ count, timeoutMs }) =>
      new Promise<void>((resolve, reject) => {
        const timer = window.setTimeout(
          () => reject(new Error("Timed out waiting for a Web/H5 animation frame.")),
          timeoutMs,
        );
        const tick = (remainingFrames: number) => {
          window.requestAnimationFrame(() => {
            if (remainingFrames > 1) tick(remainingFrames - 1);
            else {
              window.clearTimeout(timer);
              resolve();
            }
          });
        };
        tick(count);
      }),
    { count, timeoutMs },
  );
}

function discoverTestFiles(root: string, workspace: WebH5Workspace) {
  const testDir = resolveContainedPlatformPath(root, "tests");
  const discovered = fs.existsSync(testDir)
    ? fs
        .readdirSync(testDir)
        .filter((file) => file.endsWith(".test.mjs"))
        .map((file) => "tests/" + file)
    : [];
  return [...new Set([...workspace.tests, ...discovered])].sort();
}

function montage(
  root: string,
  frames: Frame[],
  name: string,
  grid: boolean,
  timeoutMs: number,
): string {
  const selected = frames.slice(0, 16);
  const tiles = selected.map(
    (_, i) =>
      "[" +
      i +
      ":v]scale=320:180:force_original_aspect_ratio=decrease,pad=320:180:(ow-iw)/2:(oh-ih)/2,setsar=1,format=rgb24[v" +
      i +
      "]",
  );
  let mapping = "[v0]";
  if (selected.length > 1) {
    const labels = selected.map((_, i) => "[v" + i + "]").join("");
    const layout = selected.map((_, i) => (i % 4) * 320 + "_" + Math.floor(i / 4) * 180).join("|");
    const filter = grid
      ? "xstack=inputs=" + selected.length + ":layout=" + layout + ":fill=black"
      : "hstack=inputs=" + selected.length;
    tiles.push(labels + filter + "[out]");
    mapping = "[out]";
  }
  const rendered = runFfmpegSync(
    [
      "-v",
      "error",
      "-filter_complex_threads",
      "1",
      ...selected.flatMap((frame) => ["-i", frame.path]),
      "-filter_complex",
      tiles.join(";"),
      "-map",
      mapping,
      "-frames:v",
      "1",
      "-threads",
      "1",
      "-f",
      "image2pipe",
      "-c:v",
      "png",
      "pipe:1",
    ],
    { timeoutMs },
  );
  if (rendered.error || rendered.status !== 0 || !rendered.stdout?.length)
    throw new Error(
      "FFmpeg could not generate " +
        name +
        ": " +
        (rendered.error?.message ?? String(rendered.stderr)),
    );
  const target = resolveContainedPlatformPath(root, name);
  atomicWritePlatformFile(root, target, Buffer.from(rendered.stdout));
  return target;
}

const telemetryHook = "__GAME_TELEMETRY__";

export async function runWebH5Playtest(options: WebH5PlaytestOptions) {
  const params = WebH5PlaytestParametersSchema.parse(options);
  const root = resolveExplicitWorkspaceRoot(options.projectRoot);
  const timeoutMs = params.timeoutMs ?? 45_000;
  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  const started = performance.now();
  const remaining = () => Math.max(1, Math.ceil(timeoutMs - (performance.now() - started)));
  const state = readWebH5Workspace(root);
  if (!state) throw new Error("Scaffold the Web/H5 workspace before playtesting.");
  const workspace = {
    ...state,
    entryHtml: params.entryHtml ? normalizePlatformRelativePath(params.entryHtml) : state.entryHtml,
  };
  const jobId = params.jobId ?? platformShortId("web_h5");
  const relativeDir = ".vc-game/captures/" + jobId;
  const captureDir = resolveContainedPlatformPath(root, relativeDir);
  const errors: string[] = [];
  const browserErrors: string[] = [];
  const frames: Frame[] = [];
  const samples: TelemetrySample[] = [];
  const startupTimingByViewport = new Map<string, StartupTiming>();
  const warnings: string[] = [];
  let verdict: "passed" | "failed" | "unavailable" = "failed";
  let nodeTests: Awaited<ReturnType<typeof runWebH5NodeTests>> | undefined;
  let motionStripPath: string | undefined;
  let contactSheetPath: string | undefined;
  const lint = validateWebH5Workspace(root);
  if (lint.verdict === "failed") errors.push(lint.summary);
  if (errors.length === 0) {
    try {
      nodeTests = await runWebH5NodeTests({
        cwd: root,
        testFiles: params.testFiles?.length ? params.testFiles : discoverTestFiles(root, workspace),
        timeoutMs: remaining(),
        signal,
      });
      if (!nodeTests.ok)
        errors.push(
          "Node tests failed: " + (nodeTests.data.failedFiles.join(", ") || nodeTests.stderr),
        );
      signal.throwIfAborted();
      const executablePath =
        params.skipBrowser || isToolDisabled("chromium") ? undefined : resolveChromiumExecutable();
      if (params.skipBrowser) {
        verdict = nodeTests.ok ? "passed" : "failed";
      } else if (!executablePath) {
        verdict = "unavailable";
        errors.push("Chromium is missing or disabled. Browser playtest is unavailable.");
      } else {
        const html = await compilePage(root, workspace, options.repoRoot, signal);
        const preview = await serveProject(root, workspace, html);
        let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
        const stop = () => {
          if (browser) void browser.close().catch(() => undefined);
        };
        signal.addEventListener("abort", stop, { once: true });
        try {
          try {
            signal.throwIfAborted();
            browser = await chromium.launch({
              executablePath,
              headless: true,
              timeout: remaining(),
              args: getChromiumLaunchFlags({ softwareWebgl: true }),
            });
          } catch (error) {
            if (!signal.aborted) verdict = "unavailable";
            throw error;
          }
          signal.throwIfAborted();
          const viewports: z.infer<typeof viewport>[] =
            params.viewports ?? defaultViewports(workspace, params.viewportProfile, params.dualDpr);
          for (const [index, view] of viewports.entries()) {
            const hasTouch = view.hasTouch ?? view.isMobile ?? false;
            const viewName = view.name ?? "viewport-" + (index + 1);
            const context = await browser.newContext({
              viewport: { width: view.width, height: view.height },
              deviceScaleFactor: view.deviceScaleFactor ?? view.dpr ?? 1,
              hasTouch,
              isMobile: view.isMobile,
              serviceWorkers: "block",
            });
            try {
              await context.route("**/*", (route) => {
                const url = new URL(route.request().url());
                if (url.origin === preview.origin || ["data:", "blob:"].includes(url.protocol))
                  return route.continue();
                browserErrors.push(viewName + ": blocked external request " + url.href);
                return route.abort();
              });
              await context.routeWebSocket("**/*", (socket) => {
                browserErrors.push(viewName + ": blocked WebSocket " + socket.url());
                void socket.close();
              });
              const page = await context.newPage();
              page.setDefaultTimeout(remaining());
              page.on("console", (message) => {
                if (message.type() === "error")
                  browserErrors.push(viewName + ": " + message.text());
              });
              page.on("pageerror", (error) => {
                browserErrors.push(viewName + ": " + error.message);
              });
              page.on("response", (response) => {
                if (response.status() >= 400)
                  browserErrors.push(
                    viewName + ": HTTP " + response.status() + " " + response.url(),
                  );
              });
              const entryUrl = new URL(entryRoute(workspace.entryHtml), preview.origin);
              const navigationStarted = performance.now();
              const elapsed = () => Math.round(performance.now() - navigationStarted);
              await page.goto(entryUrl.href, {
                waitUntil: "load",
                timeout: remaining(),
              });
              const loadMs = elapsed();
              const timing: StartupTiming = {
                loadMs,
                firstAnimationFrameMs: loadMs,
                firstTelemetryMs: null,
              };
              startupTimingByViewport.set(viewName, timing);
              const animationFrame = waitForAnimationFrames(
                page,
                2,
                Math.min(remaining(), 5_000),
              ).then(elapsed, () => {
                signal.throwIfAborted();
                return loadMs;
              });
              const [initialTelemetry, firstAnimationFrameMs] = await Promise.all([
                readTelemetry(page, telemetryHook).then((telemetry) => {
                  if (telemetry.exposed) timing.firstTelemetryMs = elapsed();
                  return telemetry;
                }),
                animationFrame,
              ]);
              timing.firstAnimationFrameMs = firstAnimationFrameMs;
              const maxFirstFrameMs = params.maxFirstFrameMs ?? 1_500;
              if (firstAnimationFrameMs > maxFirstFrameMs)
                warnings.push(
                  `${viewName}: first animation frame at ${firstAnimationFrameMs} ms exceeded the ${maxFirstFrameMs} ms budget.`,
                );
              const capture = async (
                label: string,
                hook = telemetryHook,
                required = false,
                telemetrySample?: Awaited<ReturnType<typeof readTelemetry>>,
              ) => {
                signal.throwIfAborted();
                const telemetry = telemetrySample ?? (await readTelemetry(page, hook));
                if (telemetry.exposed)
                  samples.push({ viewport: viewName, label, hook, value: telemetry.value });
                else if (required)
                  browserErrors.push(viewName + ": telemetry hook " + hook + " is missing.");
                const slug =
                  label
                    .toLowerCase()
                    .replace(/[^a-z0-9_-]+/g, "-")
                    .slice(0, 60) || "frame";
                const name =
                  viewName + "-" + String(frames.length + 1).padStart(3, "0") + "-" + slug + ".png";
                const file = resolveContainedPlatformPath(root, relativeDir + "/" + name);
                atomicWritePlatformFile(
                  root,
                  file,
                  await page.screenshot({ timeout: remaining() }),
                );
                frames.push({
                  viewport: viewName,
                  label,
                  path: file,
                  relativePath: relativeDir + "/" + name,
                });
              };
              await capture("initial", telemetryHook, params.requireTelemetry, initialTelemetry);
              const starter = await page.locator("#start").count();
              const timeline =
                params.timeline ??
                (starter === 1
                  ? [
                      { label: "start", clickSelector: "#start" },
                      { label: "diagonal-chord", press: ["ArrowUp", "ArrowLeft"], holdMs: 150 },
                      { label: "released", release: ["ArrowUp", "ArrowLeft"] },
                      { label: "restart", clickSelector: "#restart" },
                    ]
                  : [{ label: "settled", holdMs: 150 }]);
              for (const [stepIndex, step] of timeline.entries()) {
                await dispatchStep(page, step, hasTouch, signal);
                const hook = typeof step.evalHook === "string" ? step.evalHook : telemetryHook;
                await capture(
                  step.label ?? "step-" + (stepIndex + 1),
                  hook,
                  Boolean(step.evalHook),
                );
              }
              if (index === 0 && params.captureHitboxOverlay) {
                entryUrl.search = params.hitboxQueryParam ?? "debugHitbox=1";
                await page.goto(entryUrl.href, { waitUntil: "load", timeout: remaining() });
                await waitForAnimationFrames(page, 1, Math.min(remaining(), 5_000));
                await capture("hitbox-overlay");
              }
            } finally {
              await context.close();
            }
          }
          if (nodeTests.ok && browserErrors.length === 0) verdict = "passed";
        } finally {
          signal.removeEventListener("abort", stop);
          try {
            await browser?.close();
          } finally {
            preview.server.closeAllConnections();
            await new Promise<void>((resolve) => preview.server.close(() => resolve()));
          }
        }
      }
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
      if (verdict !== "unavailable") verdict = "failed";
    }
  }
  if (frames.length && !signal.aborted) {
    try {
      const sample = (count: number) =>
        frames.length <= count
          ? frames
          : Array.from(
              { length: count },
              (_, i) => frames[Math.round((i * (frames.length - 1)) / (count - 1))]!,
            );
      motionStripPath = montage(
        root,
        sample(8),
        relativeDir + "/motion-strip.png",
        false,
        remaining(),
      );
      contactSheetPath = montage(
        root,
        sample(16),
        relativeDir + "/contact-sheet.png",
        true,
        remaining(),
      );
    } catch (error) {
      verdict = "failed";
      errors.push(error instanceof Error ? error.message : String(error));
    }
  }
  if (signal.aborted) verdict = "failed";
  const startupTiming = Object.fromEntries(startupTimingByViewport);
  const hasHitboxOverlay = frames.some((frame) =>
    /hitbox/i.test(path.basename(frame.relativePath)),
  );
  const summary =
    verdict === "passed"
      ? params.skipBrowser
        ? "Web/H5 Node tests passed."
        : "Node tests and Chromium playtest passed."
      : [...errors, ...browserErrors].join("\n") || "Web/H5 playtest stopped before completion.";
  const telemetryPath = saveJson(root, relativeDir + "/playtest-telemetry.json", {
    schemaVersion: 1,
    jobId,
    workspaceRevision: workspace.revision,
    verdict,
    summary,
    nodeTests,
    samples,
    startupTiming,
    warnings,
    errors,
    browserErrors,
  });
  const captureManifestPath = saveJson(root, relativeDir + "/capture-manifest.json", {
    schemaVersion: 1,
    jobId,
    workspaceRevision: workspace.revision,
    verdict,
    hasHitboxOverlay,
    frames: frames.map(({ path: _file, ...frame }) => frame),
    telemetry: path.basename(telemetryPath),
    motionStrip: motionStripPath && path.basename(motionStripPath),
    contactSheet: contactSheetPath && path.basename(contactSheetPath),
  });
  return {
    verdict,
    summary,
    jobId,
    captureDir,
    telemetryPath,
    captureManifestPath,
    motionStripPath,
    contactSheetPath,
    frames,
    samples,
    hasHitboxOverlay,
    startupTiming,
    warnings,
    nodeTests,
    errors,
    browserErrors,
  };
}

export interface WebH5OfflineBundleOptions {
  projectRoot: string;
  repoRoot?: string;
  outputDir?: string;
  singleFile?: boolean;
  bundleBudgetKb?: number;
  signal?: AbortSignal;
}

function htmlReferences(html: string): string[] {
  const withoutScripts = html.replace(
    scriptBlock,
    (_block, attributes: string) => "<script " + attributes + "></script>",
  );
  const refs = [...withoutScripts.matchAll(/<(?!a\b)[a-z][^>]*>/gi)].flatMap(([tag]) =>
    [...tag.matchAll(/\s(?:src|href|poster|data)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)].map(
      (match) => match[1] ?? match[2] ?? match[3] ?? "",
    ),
  );
  return [...new Set([...refs, ...cssReferences(withoutScripts)])].filter(isLocalReference);
}

function cssReferences(css: string): string[] {
  return [
    ...css.matchAll(
      /url\(\s*(?:"([^"]*)"|'([^']*)'|([^\s)]+))\s*\)|@import\s+(?:"([^"]*)"|'([^']*)')/gi,
    ),
  ]
    .map((match) => match.slice(1).find((value) => value !== undefined) ?? "")
    .filter(isLocalReference);
}

function isLocalReference(ref: string): boolean {
  return Boolean(ref) && !/^(?:data:|blob:|#)/i.test(ref);
}

export async function buildWebH5OfflineBundle(options: WebH5OfflineBundleOptions) {
  if (isToolDisabled("web-h5-runtime"))
    throw new ResourceDisabledError("gameTools", "web-h5-runtime");
  const root = resolveExplicitWorkspaceRoot(options.projectRoot);
  const workspace = readWebH5Workspace(root);
  if (!workspace) throw new Error("Scaffold the Web/H5 workspace before exporting.");
  const lint = validateWebH5Workspace(root);
  if (lint.verdict !== "passed") throw new Error(lint.summary);
  const html = await compilePage(root, workspace, options.repoRoot, options.signal);
  const entry = options.singleFile ? "index.html" : workspace.entryHtml;
  if (entry.toLowerCase() === "export-manifest.json")
    throw new Error("Reserved Web/H5 export entry filename.");
  const files = new Map<string, Buffer>([[entry, Buffer.from(html)]]);
  const references = (from: string, refs: string[]) => refs.map((ref) => localReference(from, ref));
  const pending = [
    ...workspace.assets.map((asset) => asset.relativePath),
    ...references(workspace.entryHtml, htmlReferences(html)),
  ];
  // Include conventionally placed runtime assets that are referenced from JavaScript by string.
  const scan = (directory: string) => {
    const target = resolveContainedPlatformPath(root, directory);
    if (!fs.existsSync(target)) return;
    for (const item of fs.readdirSync(target, { withFileTypes: true })) {
      const name = directory + "/" + item.name;
      if (!isPublicFile(name)) continue;
      if (item.isDirectory()) scan(name);
      else if (item.isFile()) pending.push(name);
      else if (item.isSymbolicLink()) throw new Error("Symlink in Web/H5 assets: " + name);
    }
  };
  scan("assets");
  if (options.singleFile && pending.length)
    throw new Error(
      "Single-file export requires assets embedded in the bundle or HTML. Use a dist export for local sidecar files.",
    );
  for (const name of pending) {
    options.signal?.throwIfAborted();
    if (!isPublicFile(name) || name.toLowerCase() === "export-manifest.json")
      throw new Error("Invalid Web/H5 export asset: " + name);
    if (files.has(name)) continue;
    const bytes = fs.readFileSync(resolveContainedPlatformPath(root, name));
    files.set(name, bytes);
    const extension = path.extname(name).toLowerCase();
    if (isWebH5SourcePath(name) || extension === ".json")
      assertOffline(name, bytes.toString("utf8"));
    if (extension === ".css")
      pending.push(...references(name, cssReferences(bytes.toString("utf8"))));
    if (extension === ".gltf") {
      const gltf = z
        .object({
          buffers: z.array(z.object({ uri: z.string().optional() })).optional(),
          images: z.array(z.object({ uri: z.string().optional() })).optional(),
        })
        .parse(JSON.parse(bytes.toString("utf8")));
      pending.push(
        ...references(
          name,
          [...(gltf.buffers ?? []), ...(gltf.images ?? [])].flatMap(({ uri }) =>
            uri && isLocalReference(uri) ? [uri] : [],
          ),
        ),
      );
    }
    if (/\.html?$/i.test(name))
      pending.push(...references(name, htmlReferences(bytes.toString("utf8"))));
  }
  const outputDir = resolveContainedPlatformPath(root, options.outputDir ?? "dist");
  const assets = [...files].map(([relativePath, bytes]) => ({
    relativePath,
    sha256: sha256Buffer(bytes),
    bytes: bytes.length,
  }));
  const totalBytes = assets.reduce((sum, file) => sum + file.bytes, 0);
  const bundleBudgetKb = options.bundleBudgetKb ?? workspace.bundleBudgetKb;
  if (bundleBudgetKb !== undefined && totalBytes > bundleBudgetKb * 1024)
    throw new Error(
      "Web/H5 export is " +
        totalBytes +
        " bytes, exceeding the " +
        bundleBudgetKb +
        " KiB bundle budget.",
    );
  // Reject source/output overlap and stale files before publishing a new manifest.
  const outputRelative = path.relative(root, outputDir).split(path.sep).join("/");
  if (
    [
      workspace.entryHtml,
      workspace.entryScript,
      ...workspace.scripts,
      ...workspace.tests,
      ...workspace.scenes,
      ...workspace.assets.map((asset) => asset.relativePath),
      "workspace.json",
      "assets",
      "src",
      "tests",
    ].some(
      (source) =>
        source === outputRelative ||
        source.startsWith(outputRelative + "/") ||
        outputRelative.startsWith(source + "/"),
    )
  ) {
    throw new Error("Web/H5 export directory overlaps workspace source files.");
  }
  const previous = resolveContainedPlatformPath(outputDir, "export-manifest.json");
  if (fs.existsSync(previous)) {
    const earlier = z
      .object({ files: z.array(z.object({ relativePath: z.string() })) })
      .parse(JSON.parse(fs.readFileSync(previous, "utf8")));
    if (earlier.files.some(({ relativePath }) => !files.has(relativePath)))
      throw new Error("Choose a fresh export directory for a bundle with a different file list.");
  }
  for (const name of files.keys()) resolveContainedPlatformPath(outputDir, name);
  const manifest = {
    schemaVersion: 1,
    engine: "web_h5",
    workspaceId: workspace.workspaceId,
    revision: workspace.revision,
    entryHtml: entry,
    singleFile: options.singleFile === true,
    offlineClean: true,
    ...(workspace.publishTargets?.some(
      (target) => target === "douyin_mobile" || target === "douyin_pc",
    )
      ? {
          packagingNote:
            "AgentForge emits a single-IIFE offline bundle. For Douyin pack/pack-pc subpackage splitting, load the detail entry with dynamic import() in ES module format.",
        }
      : {}),
    totalBytes,
    bundleBudgetKb,
    sha256: sha256Buffer(html),
    files: assets,
  };
  options.signal?.throwIfAborted();
  for (const [relativePath, bytes] of files)
    atomicWritePlatformFile(
      outputDir,
      resolveContainedPlatformPath(outputDir, relativePath),
      bytes,
    );
  const manifestPath = saveJson(outputDir, "export-manifest.json", manifest);
  return {
    ...manifest,
    outputDir,
    htmlPath: resolveContainedPlatformPath(outputDir, entry),
    manifestPath,
  };
}
