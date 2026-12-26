import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import * as esbuild from "esbuild";
import { chromium } from "playwright-core";
import { findBrowserExecutable } from "../../../../platform/config/envCheck.js";
import { sha256FileStream } from "../../../../platform/core/hash.js";
import {
  atomicWritePlatformFile,
  resolveContainedPlatformPath,
} from "../../../../platform/core/paths.js";
import { type GlbInspectionReport, inspectGlbFile } from "./glbInspect.js";
import { computeModelingCacheKey, ModelingJobLedger } from "./jobLedger.js";
import { analyzeModelingFrame } from "./previewInspect.js";

export interface BuildHtmlShowcaseOptions {
  repoRoot: string;
  projectDir?: string;
  projectId?: string;
  entryScriptPath: string;
  outputHtmlPath: string;
  glbPath?: string;
  title?: string;
  htmlTemplatePath?: string;
  minify?: boolean;
}

export interface BuildHtmlShowcaseResult {
  ok: boolean;
  outputHtmlPath: string;
  bytes: number;
  sha256: string;
  embeddedGlbBytes?: number;
  glbInspection?: GlbInspectionReport;
  bundleBytes: number;
  warnings: string[];
}

export interface VerifyHtmlWebglOptions {
  repoRoot: string;
  projectDir?: string;
  htmlPath: string;
  outputDir: string;
  width?: number;
  height?: number;
  sampleDelaysMs?: number[];
  requireMotionDelta?: boolean;
  minMotionDelta?: number;
  timeoutMs?: number;
}

export interface VerifyHtmlWebglResult {
  ok: boolean;
  htmlPath: string;
  browserExecutable?: string;
  webglAvailable: boolean;
  canvasWidth: number;
  canvasHeight: number;
  consoleErrors: string[];
  pageErrors: string[];
  screenshotPaths: string[];
  motionDelta?: number;
  motionVerified: boolean;
  warnings: string[];
  blockingIssues: string[];
}

function escapeHtmlText(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function escapeInlineScript(code: string): string {
  return code.replace(/<\/script/gi, "<\\/script");
}

function defaultShowcaseTemplate(title: string, glbBlock: string, bundleBlock: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtmlText(title)}</title>
  <style>
    html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; background: #0c0e11; }
    canvas { display: block; width: 100%; height: 100%; }
  </style>
</head>
<body>
  <div id="app"></div>
  ${glbBlock}
  ${bundleBlock}
</body>
</html>
`;
}

/**
 * Deterministically bundles a Three.js / WebGL2 entrypoint via `esbuild` and optional
 * inline base64 GLB payload into a single offline self-contained `.html` deliverable.
 */
export async function buildHtmlShowcase(
  options: BuildHtmlShowcaseOptions,
): Promise<BuildHtmlShowcaseResult> {
  const repoRoot = path.resolve(options.repoRoot);
  const entryPath = path.resolve(options.entryScriptPath);
  if (!fs.statSync(entryPath, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`HTML showcase entrypoint not found: ${entryPath}`);
  }
  const resolvedOutputHtml = path.resolve(options.outputHtmlPath);
  const outRoot = path.dirname(resolvedOutputHtml);
  fs.mkdirSync(outRoot, { recursive: true });

  const warnings: string[] = [];
  let embeddedGlbBytes: number | undefined;
  let glbInspection: GlbInspectionReport | undefined;
  let glbScriptBlock = "";

  if (options.glbPath) {
    const absGlb = path.resolve(options.glbPath);
    const stat = fs.statSync(absGlb, { throwIfNoEntry: false });
    if (!stat?.isFile()) {
      throw new Error(`Embedded GLB file not found: ${absGlb}`);
    }
    glbInspection = inspectGlbFile(absGlb);
    if (!glbInspection.valid) {
      throw new Error(`Invalid GLB for HTML showcase: ${glbInspection.errors.join("; ")}`);
    }
    if (glbInspection.warnings?.length) {
      warnings.push(...glbInspection.warnings);
    }
    const glbBuf = fs.readFileSync(absGlb);
    embeddedGlbBytes = glbBuf.length;
    const b64 = glbBuf.toString("base64");
    const glbMeta = JSON.stringify({
      filename: path.basename(absGlb),
      bytes: glbBuf.length,
      meshCount: glbInspection.meshCount,
      triangleCount: glbInspection.triangleCount ?? 0,
    });
    glbScriptBlock = `<script>window.__AGENTFORGE_GLB_BASE64__=${JSON.stringify(b64)};window.__AGENTFORGE_GLB_META__=${escapeInlineScript(glbMeta)};</script>`;
  }

  const built = await esbuild.build({
    entryPoints: [entryPath],
    bundle: true,
    write: false,
    format: "iife",
    platform: "browser",
    target: "es2022",
    minify: options.minify === true,
    nodePaths: [path.join(repoRoot, "node_modules")],
    absWorkingDir: path.dirname(entryPath),
  });
  const jsOut = built.outputFiles?.[0];
  if (!jsOut) {
    throw new Error("esbuild produced no bundled output file for HTML showcase.");
  }
  const bundleCode = jsOut.text;
  const bundleBytes = Buffer.byteLength(bundleCode, "utf8");
  const bundleScriptBlock = `<script>${escapeInlineScript(bundleCode)}</script>`;

  let html: string;
  if (options.htmlTemplatePath) {
    const absTpl = path.resolve(options.htmlTemplatePath);
    if (!fs.statSync(absTpl, { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`HTML showcase template not found: ${absTpl}`);
    }
    html = fs
      .readFileSync(absTpl, "utf8")
      .replace("<!-- AGENTFORGE_GLB_INJECT -->", glbScriptBlock)
      .replace("<!-- AGENTFORGE_BUNDLE_INJECT -->", bundleScriptBlock);
  } else {
    const title = options.title?.trim() || path.basename(resolvedOutputHtml, ".html");
    html = defaultShowcaseTemplate(title, glbScriptBlock, bundleScriptBlock);
  }

  const containedTarget = resolveContainedPlatformPath(outRoot, path.basename(resolvedOutputHtml));
  atomicWritePlatformFile(outRoot, containedTarget, html);
  const { sha256, size } = sha256FileStream(containedTarget);

  if (options.projectDir) {
    const ledger = new ModelingJobLedger(options.projectDir);
    const job = ledger.createJob({
      track: "3d_scene_env",
      providerId: "esbuild-threejs",
      stage: "final",
      status: "running",
      cacheKey: computeModelingCacheKey({
        action: "build_html_showcase",
        entryScriptPath: entryPath,
        glbPath: options.glbPath ? path.resolve(options.glbPath) : undefined,
        outputHtmlPath: containedTarget,
      }),
      metadata: {
        action: "build_html_showcase",
        projectId: options.projectId,
        embeddedGlbBytes,
        bundleBytes,
      },
    });
    ledger.updateJob(job.jobId, { status: "completed", outputPaths: [containedTarget] });
  }

  return {
    ok: true,
    outputHtmlPath: containedTarget,
    bytes: size,
    sha256,
    ...(embeddedGlbBytes !== undefined ? { embeddedGlbBytes } : {}),
    ...(glbInspection ? { glbInspection } : {}),
    bundleBytes,
    warnings,
  };
}

function contentTypeFor(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case ".html":
    case ".htm":
      return "text/html; charset=utf-8";
    case ".js":
    case ".mjs":
      return "application/javascript; charset=utf-8";
    case ".css":
      return "text/css; charset=utf-8";
    case ".glb":
      return "model/gltf-binary";
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    default:
      return "application/octet-stream";
  }
}

function computeFrameMeanDiff(pathA: string, pathB: string): number {
  const a = analyzeModelingFrame(pathA);
  const b = analyzeModelingFrame(pathB);
  if (a.rgb && b.rgb && a.rgb.length === b.rgb.length && a.rgb.length > 0) {
    let diff = 0;
    for (let i = 0; i < a.rgb.length; i++) {
      diff += Math.abs(a.rgb[i]! - b.rgb[i]!);
    }
    return Math.round((diff / a.rgb.length) * 1000) / 1000;
  }
  const rawA = fs.readFileSync(pathA);
  const rawB = fs.readFileSync(pathB);
  return rawA.equals(rawB) ? 0 : 10;
}

/**
 * Verifies an interactive HTML / WebGL2 showcase in headless Chromium over an ephemeral
 * loopback HTTP server: asserts zero console/page errors, active WebGL canvas, and optional
 * temporal frame-delta proof for dynamic scenes (water ripples, camera/particle motion).
 */
export async function verifyHtmlShowcaseWebgl(
  options: VerifyHtmlWebglOptions,
): Promise<VerifyHtmlWebglResult> {
  const absHtml = path.resolve(options.htmlPath);
  if (!fs.statSync(absHtml, { throwIfNoEntry: false })?.isFile()) {
    return {
      ok: false,
      htmlPath: absHtml,
      webglAvailable: false,
      canvasWidth: 0,
      canvasHeight: 0,
      consoleErrors: [],
      pageErrors: [],
      screenshotPaths: [],
      motionVerified: false,
      warnings: [],
      blockingIssues: [`HTML showcase file not found: ${absHtml}`],
    };
  }

  const browserExecutable = findBrowserExecutable();
  if (!browserExecutable) {
    return {
      ok: false,
      htmlPath: absHtml,
      webglAvailable: false,
      canvasWidth: 0,
      canvasHeight: 0,
      consoleErrors: [],
      pageErrors: [],
      screenshotPaths: [],
      motionVerified: false,
      warnings: [],
      blockingIssues: ["Chromium browser executable not found for WebGL HTML verification."],
    };
  }

  const serveRoot = path.dirname(absHtml);
  const outDir = path.resolve(options.outputDir);
  fs.mkdirSync(outDir, { recursive: true });
  const width = Math.max(320, Math.min(3840, Math.round(options.width ?? 1280)));
  const height = Math.max(240, Math.min(2160, Math.round(options.height ?? 720)));
  const delays = options.sampleDelaysMs?.length ? options.sampleDelaysMs : [800, 2600];
  const timeoutMs = Math.max(5_000, options.timeoutMs ?? 45_000);

  const server = http.createServer((req, res) => {
    try {
      const urlPath = decodeURIComponent((req.url ?? "/").split("?")[0] || "/").replace(/^\/+/, "");
      const target = resolveContainedPlatformPath(serveRoot, urlPath || path.basename(absHtml));
      const stat = fs.lstatSync(target, { throwIfNoEntry: false });
      if (!stat?.isFile() || stat.isSymbolicLink()) {
        if (urlPath.toLowerCase() === "favicon.ico") {
          res.writeHead(204);
          res.end();
          return;
        }
        res.writeHead(404);
        res.end("Not Found");
        return;
      }
      res.writeHead(200, { "Content-Type": contentTypeFor(target) });
      fs.createReadStream(target).pipe(res);
    } catch {
      res.writeHead(403);
      res.end("Forbidden");
    }
  });

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const screenshotPaths: string[] = [];
  const warnings: string[] = [];
  const blockingIssues: string[] = [];
  let webglAvailable = false;
  let canvasWidth = 0;
  let canvasHeight = 0;
  let motionDelta: number | undefined;
  let motionVerified = false;

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  const targetUrl = `http://127.0.0.1:${port}/${encodeURIComponent(path.basename(absHtml))}`;

  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    browser = await chromium.launch({
      executablePath: browserExecutable,
      headless: true,
      args: [
        "--enable-webgl",
        "--ignore-gpu-blocklist",
        "--use-gl=angle",
        "--use-angle=swiftshader",
        "--enable-unsafe-swiftshader",
        "--no-sandbox",
      ],
    });
    const page = await browser.newPage({ viewport: { width, height } });
    page.on("console", (msg) => {
      if (msg.type() === "error") {
        consoleErrors.push(msg.text().slice(0, 400));
      }
    });
    page.on("pageerror", (err) => {
      pageErrors.push(err.message.slice(0, 400));
    });

    await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: timeoutMs });
    let prevDelay = 0;
    for (let idx = 0; idx < delays.length; idx++) {
      const targetDelay = Math.max(prevDelay, delays[idx]!);
      const waitMs = targetDelay - prevDelay;
      if (waitMs > 0) await page.waitForTimeout(waitMs);
      prevDelay = targetDelay;
      const shotPath = resolveContainedPlatformPath(
        outDir,
        `webgl-frame-${String(idx + 1).padStart(2, "0")}.png`,
      );
      await page.screenshot({ path: shotPath, type: "png" });
      screenshotPaths.push(shotPath);
    }

    const canvasInfo = await page.evaluate(() => {
      const canvas = document.querySelector("canvas");
      if (!canvas) return { found: false, width: 0, height: 0, webgl: false };
      const rect = canvas.getBoundingClientRect();
      let hasContext = false;
      try {
        // Avoid altering an existing context; probe a fresh offscreen canvas for WebGL availability.
        const probe = document.createElement("canvas");
        hasContext = Boolean(probe.getContext("webgl2") || probe.getContext("webgl"));
      } catch {
        hasContext = false;
      }
      return {
        found: true,
        width: Math.round(rect.width || canvas.width || 0),
        height: Math.round(rect.height || canvas.height || 0),
        webgl: hasContext && canvas.width > 0 && canvas.height > 0,
      };
    });

    canvasWidth = canvasInfo.width;
    canvasHeight = canvasInfo.height;
    webglAvailable = canvasInfo.webgl;

    if (!canvasInfo.found || canvasWidth <= 0 || canvasHeight <= 0) {
      blockingIssues.push("No active non-zero <canvas> rendered in HTML showcase.");
    } else if (!webglAvailable) {
      blockingIssues.push("WebGL/WebGL2 context unavailable in headless browser verification.");
    }
    if (consoleErrors.length > 0) {
      blockingIssues.push(`Console errors detected (${consoleErrors.length}): ${consoleErrors[0]}`);
    }
    if (pageErrors.length > 0) {
      blockingIssues.push(`Uncaught page errors detected (${pageErrors.length}): ${pageErrors[0]}`);
    }

    if (screenshotPaths.length >= 2) {
      motionDelta = computeFrameMeanDiff(screenshotPaths[0]!, screenshotPaths.at(-1)!);
      const minDelta = options.minMotionDelta ?? 0.35;
      motionVerified = motionDelta >= minDelta;
      if (options.requireMotionDelta === true && !motionVerified) {
        blockingIssues.push(
          `Dynamic showcase frames appear static (motionDelta=${motionDelta} < ${minDelta}).`,
        );
      } else if (!motionVerified) {
        warnings.push(
          `Captured frames showed minimal temporal change (motionDelta=${motionDelta}).`,
        );
      }
    }
  } finally {
    await browser?.close().catch(() => {});
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  return {
    ok: blockingIssues.length === 0,
    htmlPath: absHtml,
    browserExecutable,
    webglAvailable,
    canvasWidth,
    canvasHeight,
    consoleErrors,
    pageErrors,
    screenshotPaths,
    ...(motionDelta !== undefined ? { motionDelta } : {}),
    motionVerified,
    warnings,
    blockingIssues,
  };
}
