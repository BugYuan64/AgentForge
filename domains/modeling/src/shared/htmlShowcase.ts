import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import * as esbuild from "esbuild";
import { chromium, errors } from "playwright-core";
import { isToolDisabled } from "../../../../platform/config/runtimeContext.js";
import type { ModelingHtmlHudMode } from "../../../../platform/contracts/prompt.js";
import { sha256Buffer, sha256FileStream } from "../../../../platform/core/hash.js";
import {
  atomicWritePlatformFile,
  resolveContainedPlatformPath,
} from "../../../../platform/core/paths.js";
import {
  getChromiumLaunchFlags,
  resolveChromiumExecutable,
} from "../../../../platform/drivers/chromiumDriver.js";
import { runFfmpegSync } from "../../../../platform/drivers/ffmpegDriver.js";
import { type GlbInspectionReport, inspectGlbFile } from "./glbInspect.js";
import { computeModelingCacheKey, ModelingJobLedger } from "./jobLedger.js";
import { readModelingParityManifest } from "./modelingParity.js";
import { analyzeModelingFrame } from "./previewInspect.js";

export interface BuildHtmlShowcaseOptions {
  repoRoot: string;
  projectDir?: string;
  projectId?: string;
  entryScriptPath: string;
  outputHtmlPath: string;
  glbPath?: string;
  hdriPath?: string;
  lightmapPath?: string;
  parityManifestPath?: string;
  hudMode?: ModelingHtmlHudMode;
  cyclesVideoPath?: string;
  cyclesStills?: Array<{ label: string; path: string }>;
  maxInlineVideoBytes?: number;
  autoTranscodeInlinePreview?: boolean;
  singleFileOffline?: boolean;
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
  embeddedHdriBytes?: number;
  embeddedVideoBytes?: number;
  embeddedStillCount?: number;
  embeddedAssets?: Array<{ kind: string; path: string; sha256: string; bytes: number }>;
  packagingWarnings: string[];
  glbInspection?: GlbInspectionReport;
  bundleBytes: number;
  offlineClean: boolean;
  externalUrls: string[];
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
  presetIds?: string[];
  expectedPresets?: string[];
  requireOffline?: boolean;
  requireParityStrict?: boolean;
  expectedHudMode?: ModelingHtmlHudMode;
  cyclesComparisonPairs?: CyclesComparisonPair[];
  cyclesComparePairs?: CyclesComparisonPair[];
  paritySheetPath?: string;
}

type CyclesComparisonPair = { cyclesImagePath: string; presetId: string };

export interface HtmlShowcaseHudAudit {
  expectedMode: ModelingHtmlHudMode;
  overlayAreaRatio: number;
  overlapsHeroCenter: boolean;
  telemetryTextMatches: string[];
  cleanGalleryPassed: boolean;
}

export interface HtmlShowcaseVideoAudit {
  videoCount: number;
  videos: Array<{
    index: number;
    readyState: number;
    networkState: number;
    errorCode: number | null;
    videoWidth: number;
    videoHeight: number;
    duration: number | null;
    hasSrc: boolean;
  }>;
  allHealthy: boolean;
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
  offlineClean: boolean;
  externalUrls: string[];
  presetScreenshots?: Record<string, string>;
  paritySheetPath?: string;
  hudAudit?: HtmlShowcaseHudAudit;
  videoAudit?: HtmlShowcaseVideoAudit;
  overlayHidden?: boolean;
  overlayWaitMs?: number;
  motionDelta?: number;
  motionSource?: "canvas" | "page";
  motionVerified: boolean;
  warnings: string[];
  blockingIssues: string[];
}

const OFFLINE_NAMESPACE_URIS = new Set([
  "http://www.w3.org/1999/xhtml",
  "http://www.w3.org/2000/svg",
  "http://www.w3.org/1999/xlink",
  "http://www.w3.org/2000/xmlns/",
]);

export function auditHtmlOfflineBundle(html: string): {
  offlineClean: boolean;
  externalUrls: string[];
} {
  const externalUrls = new Set<string>();
  for (const [url] of html.matchAll(/https?:\/\/[^\s"'<>`)\\]+/gi)) {
    if (!OFFLINE_NAMESPACE_URIS.has(url) && !url.startsWith("https://www.khronos.org/")) {
      externalUrls.add(url);
    }
  }
  return { offlineClean: externalUrls.size === 0, externalUrls: [...externalUrls].sort() };
}

function offlineAuditMessage(externalUrls: string[]): string {
  return `HTML showcase contains external URLs: ${externalUrls.join(", ")}`;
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

function defaultShowcaseTemplate(title: string, dataBlock: string, bundleBlock: string): string {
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
  ${dataBlock}
  ${bundleBlock}
</body>
</html>
`;
}

function readShowcaseTexture(
  explicitPath: string | undefined,
  manifestAssetPath: string | null | undefined,
  manifestPath: string | undefined,
  projectDir: string | undefined,
): { path: string; bytes: Buffer } | undefined {
  const assetPath = explicitPath ?? manifestAssetPath;
  if (!assetPath?.trim()) return undefined;
  const roots = [
    ...(explicitPath || path.isAbsolute(assetPath) ? [process.cwd()] : []),
    ...(manifestPath ? [path.dirname(manifestPath)] : []),
    ...(projectDir ? [projectDir] : []),
  ];
  for (const candidate of new Set(roots.map((root) => path.resolve(root, assetPath)))) {
    try {
      if (fs.statSync(candidate, { throwIfNoEntry: false })?.isFile()) {
        return { path: candidate, bytes: fs.readFileSync(candidate) };
      }
    } catch (error) {
      if (explicitPath) throw error;
    }
  }
  return undefined;
}

function transcodeInlinePreview(
  videoPath: string,
  maxBytes: number,
  warnings: string[],
): Buffer | undefined {
  const tempRoot = os.tmpdir();
  let tempDir: string | undefined;
  try {
    tempDir = fs.mkdtempSync(path.join(tempRoot, "agentforge-inline-video-"));
    const tempOut = path.join(tempDir, "preview.mp4");
    const result = runFfmpegSync([
      "-y",
      "-i",
      videoPath,
      "-vf",
      "scale='min(1280,iw)':-2",
      "-c:v",
      "libx264",
      "-preset",
      "medium",
      "-crf",
      "21",
      "-pix_fmt",
      "yuv420p",
      "-movflags",
      "+faststart",
      "-an",
      tempOut,
    ]);
    if (result.error || result.status !== 0) {
      throw new Error(result.error?.message ?? `FFmpeg exited with status ${result.status}`);
    }
    const tempStat = fs.statSync(tempOut, { throwIfNoEntry: false });
    if (!tempStat?.isFile() || tempStat.size === 0) {
      throw new Error("FFmpeg produced no preview video");
    }
    if (tempStat.size > maxBytes) {
      throw new Error(
        `the preview is ${tempStat.size} bytes and exceeds the ${maxBytes}-byte limit`,
      );
    }
    const preview = fs.readFileSync(tempOut);
    warnings.push(
      `Cycles video was auto-transcoded to an inline preview (${preview.length} bytes, limit ${maxBytes} bytes).`,
    );
    return preview;
  } catch (error) {
    warnings.push(
      `Could not inline the auto-transcoded Cycles preview: ${error instanceof Error ? error.message : String(error)}.`,
    );
    return undefined;
  } finally {
    if (tempDir) {
      const containedTempDir = resolveContainedPlatformPath(tempRoot, path.basename(tempDir));
      fs.rmSync(containedTempDir, { recursive: true, force: true });
    }
  }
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
  const packagingWarnings: string[] = [];
  const embeddedAssets: NonNullable<BuildHtmlShowcaseResult["embeddedAssets"]> = [];
  function recordAsset(kind: string, sourcePath: string, bytes: Buffer) {
    embeddedAssets.push({
      kind,
      path: sourcePath,
      sha256: sha256Buffer(bytes),
      bytes: bytes.length,
    });
  }
  let embeddedGlbBytes: number | undefined;
  let embeddedHdriBytes: number | undefined;
  let embeddedVideoBytes: number | undefined;
  let embeddedStillCount: number | undefined;
  let glbInspection: GlbInspectionReport | undefined;
  const data: Record<string, unknown> = {};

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
    recordAsset("glb", absGlb, glbBuf);
    embeddedGlbBytes = glbBuf.length;
    data.__AGENTFORGE_GLB_BASE64__ = glbBuf.toString("base64");
    data.__AGENTFORGE_GLB_META__ = {
      filename: path.basename(absGlb),
      bytes: glbBuf.length,
      meshCount: glbInspection.meshCount,
      triangleCount: glbInspection.triangleCount ?? 0,
    };
  }

  const manifestPath = options.parityManifestPath ?? options.projectDir;
  const paritySource =
    readModelingParityManifest(manifestPath) ??
    (options.parityManifestPath &&
    options.projectDir &&
    !path.isAbsolute(options.parityManifestPath)
      ? readModelingParityManifest(path.resolve(options.projectDir, options.parityManifestPath))
      : undefined);
  const parity = paritySource?.manifest;
  const hudMode = options.hudMode;
  if (paritySource) {
    recordAsset("parityManifest", paritySource.path, paritySource.bytes);
    data.__AGENTFORGE_PARITY_MANIFEST__ = hudMode ? { ...paritySource.manifest, hudMode } : parity;
  }
  if (hudMode) data.__AGENTFORGE_HUD_MODE__ = hudMode;

  const hdri = readShowcaseTexture(
    options.hdriPath,
    parity?.world?.hdriPath,
    paritySource?.path,
    options.projectDir,
  );
  if (hdri) {
    recordAsset("hdri", hdri.path, hdri.bytes);
    embeddedHdriBytes = hdri.bytes.length;
    data.__AGENTFORGE_HDRI_BASE64__ = hdri.bytes.toString("base64");
  }

  const lightmap = readShowcaseTexture(
    options.lightmapPath,
    parity?.indirectLighting?.path,
    paritySource?.path,
    options.projectDir,
  );
  if (lightmap) {
    recordAsset("lightmap", lightmap.path, lightmap.bytes);
    data.__AGENTFORGE_LIGHTMAP_BASE64__ = lightmap.bytes.toString("base64");
  }

  const videoPath = options.cyclesVideoPath;
  const videoStat = videoPath ? fs.statSync(videoPath, { throwIfNoEntry: false }) : undefined;
  if (videoPath && videoStat?.isFile()) {
    const maxBytes = options.maxInlineVideoBytes ?? 16 * 1024 * 1024;
    let video: Buffer | undefined;
    if (videoStat.size <= maxBytes) {
      video = fs.readFileSync(videoPath);
    } else if (options.autoTranscodeInlinePreview === true) {
      video = transcodeInlinePreview(videoPath, maxBytes, warnings);
    }
    if (video) {
      embeddedVideoBytes = video.length;
      data.__AGENTFORGE_CYCLES_VIDEO_URL__ = `data:video/mp4;base64,${video.toString("base64")}`;
    } else {
      const relativePath = path.relative(outRoot, path.resolve(videoPath));
      data.__AGENTFORGE_CYCLES_VIDEO_URL__ = relativePath
        .split(path.sep)
        .map(encodeURIComponent)
        .join("/");
      const detail = `Cycles video exceeds the ${maxBytes}-byte inline limit and is linked at ${relativePath}.`;
      if (options.singleFileOffline !== false) {
        const warning = `${detail} The HTML requires this sidecar for playback and is not a complete single-file package.`;
        packagingWarnings.push(warning);
        warnings.push(warning);
      } else {
        warnings.push(detail);
      }
    }
  }

  if (options.cyclesStills) {
    const stills = options.cyclesStills.flatMap(({ label, path: stillPath }) => {
      if (!fs.statSync(stillPath, { throwIfNoEntry: false })?.isFile()) return [];
      const ext = path.extname(stillPath).toLowerCase();
      const mime = ext === ".jpg" || ext === ".jpeg" ? "image/jpeg" : "image/png";
      const src = `data:${mime};base64,${fs.readFileSync(stillPath).toString("base64")}`;
      return [{ label, src, url: src }];
    });
    data.__AGENTFORGE_CYCLES_STILLS__ = stills;
    embeddedStillCount = stills.length;
  }

  const dataCode = Object.entries(data)
    .map(([name, value]) => `window.${name}=${JSON.stringify(value).replaceAll("<", "\\u003c")};`)
    .join("");
  const dataScriptBlock = dataCode ? `<script>${dataCode}</script>` : "";

  const stripEzTreeGlslUrl: esbuild.Plugin = {
    name: "agentforge-ez-tree-glsl-comment",
    setup(build) {
      build.onLoad({ filter: /@dgreenheck[\\/]ez-tree[\\/].*\.js$/i }, ({ path: filename }) => {
        const raw = fs.readFileSync(filename, "utf8");
        if (!raw.includes("// Source: https://github.com/ashima/webgl-noise")) return null;
        return {
          contents: raw.replaceAll(
            "// Source: https://github.com/ashima/webgl-noise",
            "// Source: ashima/webgl-noise (MIT)",
          ),
          loader: "js",
        };
      });
    },
  };

  const built = await esbuild.build({
    entryPoints: [entryPath],
    bundle: true,
    write: false,
    format: "iife",
    platform: "browser",
    target: "es2022",
    minify: options.minify === true,
    // Drop dependency comments while retaining readable identifiers when minify is off.
    minifyWhitespace: true,
    legalComments: "none",
    nodePaths: [path.join(repoRoot, "node_modules")],
    absWorkingDir: path.dirname(entryPath),
    plugins: [stripEzTreeGlslUrl],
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
      .replace("<!-- AGENTFORGE_GLB_INJECT -->", () => dataScriptBlock)
      .replace("<!-- AGENTFORGE_BUNDLE_INJECT -->", () => bundleScriptBlock);
  } else {
    const title = options.title?.trim() || path.basename(resolvedOutputHtml, ".html");
    html = defaultShowcaseTemplate(title, dataScriptBlock, bundleScriptBlock);
  }

  const audit = auditHtmlOfflineBundle(html);
  if (!audit.offlineClean) warnings.push(offlineAuditMessage(audit.externalUrls));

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
    ...(embeddedHdriBytes !== undefined ? { embeddedHdriBytes } : {}),
    ...(embeddedVideoBytes !== undefined ? { embeddedVideoBytes } : {}),
    ...(embeddedStillCount !== undefined ? { embeddedStillCount } : {}),
    ...(embeddedAssets.length ? { embeddedAssets } : {}),
    packagingWarnings,
    ...(glbInspection ? { glbInspection } : {}),
    bundleBytes,
    ...audit,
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
    case ".mp4":
      return "video/mp4";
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

function composeParitySheet(imagePaths: string[], outputPath: string): void {
  const scales = imagePaths.map((_, i) => `[${i}:v]scale=960:540,setsar=1,format=rgb24[panel${i}]`);
  const panels = imagePaths.map((_, i) => `[panel${i}]`).join("");
  const layout = imagePaths.map((_, i) => `${(i % 2) * 960}_${Math.floor(i / 2) * 540}`).join("|");
  const filter = `${scales.join(";")};${panels}xstack=inputs=${imagePaths.length}:layout=${layout}[sheet]`;
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  const result = runFfmpegSync(
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      ...imagePaths.flatMap((file) => ["-i", file]),
      "-filter_complex_threads",
      "1",
      "-filter_complex",
      filter,
      "-map",
      "[sheet]",
      "-frames:v",
      "1",
      "-c:v",
      "png",
      "-f",
      "image2",
      "-update",
      "1",
      outputPath,
    ],
    { encoding: "utf8" },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(String(result.stderr ?? "").trim() || `ffmpeg exited with ${result.status}.`);
  }
}

// Send browser source directly so host-side transpilation cannot inject runtime helpers.
const ARE_SHOWCASE_LOADING_OVERLAYS_HIDDEN_EXPR = `(() => {
  const overlays = document.querySelectorAll(
    "[data-loading-overlay], #loading-overlay, .loading-overlay",
  );
  return Array.from(overlays).every((overlay) => {
    const style = getComputedStyle(overlay);
    const rect = overlay.getBoundingClientRect();
    return (
      overlay.hasAttribute("hidden") ||
      overlay.getAttribute("aria-hidden") === "true" ||
      style.display === "none" ||
      style.visibility === "hidden" ||
      Number(style.opacity) <= 0.01 ||
      rect.width === 0 ||
      rect.height === 0
    );
  });
})()`;

function buildInspectShowcaseHudExpr(expectedMode: ModelingHtmlHudMode): string {
  return String.raw`((expectedMode) => {
  const width = window.innerWidth;
  const height = window.innerHeight;
  const viewport = { left: 0, top: 0, right: width, bottom: height };
  const hero = { left: width * 0.25, top: height * 0.2, right: width * 0.75, bottom: height * 0.8 };
  const rects = [];
  const telemetry = /\b\d[\d,]*\s*(?:tris|triangles|meshes|draws|vertices)\b|blender\s*\d+\.\d+/gi;
  const intersects = (a, b) =>
    a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
  const addRect = (rect, clip) => {
    const left = Math.max(rect.left, clip.left);
    const top = Math.max(rect.top, clip.top);
    const right = Math.min(rect.right, clip.right);
    const bottom = Math.min(rect.bottom, clip.bottom);
    if (right <= left || bottom <= top) return false;
    rects.push({ left, top, right, bottom });
    return true;
  };
  const range = document.createRange();
  const transparent = (color) => color === "transparent" || color === "rgba(0, 0, 0, 0)";
  const telemetryTextMatches = new Set();
  function visit(element, overlay, clip) {
    if (element.matches("canvas, script, style, template, [hidden], dialog:not([open])")) return "";
    const style = getComputedStyle(element);
    if (
      style.display === "none" ||
      Number(style.opacity) === 0 ||
      style.contentVisibility === "hidden"
    )
      return "";
    const fixed = style.position === "fixed";
    const positioned = overlay || fixed || style.position === "absolute";
    const parentClip = fixed ? viewport : clip;
    const bounds = element.getBoundingClientRect();
    const innerClip = {
      left:
        style.overflowX === "visible" ? parentClip.left : Math.max(parentClip.left, bounds.left),
      right:
        style.overflowX === "visible" ? parentClip.right : Math.min(parentClip.right, bounds.right),
      top: style.overflowY === "visible" ? parentClip.top : Math.max(parentClip.top, bounds.top),
      bottom:
        style.overflowY === "visible"
          ? parentClip.bottom
          : Math.min(parentClip.bottom, bounds.bottom),
    };
    const rendered = positioned && style.visibility === "visible";
    if (rendered) {
      const paintsBox =
        !transparent(style.backgroundColor) ||
        style.backgroundImage !== "none" ||
        style.backdropFilter !== "none" ||
        style.boxShadow !== "none" ||
        [
          style.borderTopWidth,
          style.borderRightWidth,
          style.borderBottomWidth,
          style.borderLeftWidth,
        ].some((border) => Number.parseFloat(border) > 0) ||
        element.matches(
          "button, input, select, textarea, img, picture, svg, video, iframe, progress",
        );
      if (paintsBox) addRect(bounds, parentClip);
    }
    const text = [];
    for (const node of element.childNodes) {
      if (node instanceof Element) {
        text.push(visit(node, positioned, innerClip));
      } else if (
        rendered &&
        node.nodeType === Node.TEXT_NODE &&
        node.textContent?.trim() &&
        !transparent(style.color)
      ) {
        range.selectNodeContents(node);
        const visible = Array.from(range.getClientRects()).map((rect) => addRect(rect, innerClip));
        if (visible.some(Boolean)) text.push(node.textContent);
      }
    }
    if (!positioned) return "";
    const visibleText = text.filter(Boolean).join(" ");
    if (overlay) return visibleText;
    for (const [match] of visibleText.matchAll(telemetry)) telemetryTextMatches.add(match);
    return "";
  }
  visit(document.body, false, viewport);

  // Count the union so nested controls and overlapping overlays are only measured once.
  const edges = [...new Set(rects.flatMap(({ left, right }) => [left, right]))].sort(
    (a, b) => a - b,
  );
  let area = 0;
  for (let i = 1; i < edges.length; i++) {
    const left = edges[i - 1];
    const right = edges[i];
    const spanning = rects
      .filter((r) => r.left < right && r.right > left)
      .sort((a, b) => a.top - b.top);
    let bottom = 0;
    for (const rect of spanning) {
      area += (right - left) * Math.max(0, rect.bottom - Math.max(bottom, rect.top));
      bottom = Math.max(bottom, rect.bottom);
    }
  }
  const overlayAreaRatio = area / (width * height);
  const overlapsHeroCenter = rects.some((rect) => intersects(rect, hero));
  return {
    expectedMode,
    overlayAreaRatio,
    overlapsHeroCenter,
    telemetryTextMatches: [...telemetryTextMatches],
    cleanGalleryPassed:
      !overlapsHeroCenter && telemetryTextMatches.size === 0 && overlayAreaRatio <= 0.22,
  };
})(${JSON.stringify(expectedMode)})`;
}

function buildInspectShowcaseVideosExpr(waitMs: number): string {
  return `(async () => {
  const deadline = performance.now() + ${JSON.stringify(waitMs)};
  while (true) {
    const videos = Array.from(document.querySelectorAll("video"), (video, index) => ({
      index,
      readyState: video.readyState,
      networkState: video.networkState,
      errorCode: video.error?.code ?? null,
      videoWidth: video.videoWidth,
      videoHeight: video.videoHeight,
      duration: Number.isFinite(video.duration) ? video.duration : null,
      hasSrc: Boolean(
        video.currentSrc || video.srcObject || video.getAttribute("src")?.trim() ||
        Array.from(video.querySelectorAll(":scope > source[src]")).some(
          (source) => source.getAttribute("src")?.trim(),
        ),
      ),
    }));
    const remainingMs = deadline - performance.now();
    if (
      remainingMs <= 0 ||
      !videos.some((video) => video.hasSrc && video.readyState === 0 && video.errorCode === null)
    ) {
      return videos;
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(50, remainingMs)));
  }
})()`;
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
      offlineClean: false,
      externalUrls: [],
      motionVerified: false,
      warnings: [],
      blockingIssues: [`HTML showcase file not found: ${absHtml}`],
    };
  }

  const audit = auditHtmlOfflineBundle(fs.readFileSync(absHtml, "utf8"));
  const blockingIssues: string[] = [];
  if (options.requireOffline !== false && !audit.offlineClean) {
    blockingIssues.push(offlineAuditMessage(audit.externalUrls));
  }

  const chromiumDisabled = isToolDisabled("chromium");
  const browserExecutable = chromiumDisabled ? undefined : resolveChromiumExecutable();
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
      ...audit,
      motionVerified: false,
      warnings: [],
      blockingIssues: [
        ...blockingIssues,
        chromiumDisabled
          ? "Chromium is disabled in the resource registry (enabled: false)."
          : "Chromium browser executable not found for WebGL HTML verification.",
      ],
    };
  }

  const serveRoot = path.dirname(absHtml);
  const outDir = path.resolve(options.outputDir);
  fs.mkdirSync(outDir, { recursive: true });
  const width = Math.max(320, Math.min(3840, Math.round(options.width ?? 1280)));
  const height = Math.max(240, Math.min(2160, Math.round(options.height ?? 720)));
  const delays = options.sampleDelaysMs?.length ? options.sampleDelaysMs : [800, 2600];
  const timeoutMs = Math.max(5_000, options.timeoutMs ?? 45_000);
  const comparePairs = [
    ...(options.cyclesComparePairs ?? []),
    ...(options.cyclesComparisonPairs ?? []),
  ];
  const presetIds = new Set([
    ...(options.presetIds ?? []),
    ...(options.expectedPresets ?? []),
    ...comparePairs.map(({ presetId }) => presetId),
  ]);
  const parityStrict =
    options.requireParityStrict ??
    Boolean(comparePairs.length > 0 || (options.expectedPresets?.length ?? 0) > 0);
  const expectedHudMode: ModelingHtmlHudMode | undefined = options.expectedHudMode;
  const presetScreenshots = new Map<string, string>();
  type ShowcaseWindow = Window & {
    __SHOWCASE__?: {
      ready?: boolean;
      setPreset?: (id: string) => unknown;
      getStats?: () => { webgl2?: boolean; hudMode?: ModelingHtmlHudMode } | undefined;
    };
  };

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
  const canvasScreenshotPaths: string[] = [];
  const warnings: string[] = [];
  let canvasScreenshotDir: string | undefined;
  let webglAvailable = false;
  let canvasWidth = 0;
  let canvasHeight = 0;
  let overlayHidden: boolean;
  let overlayWaitMs = 0;
  let motionDelta: number | undefined;
  let motionSource: VerifyHtmlWebglResult["motionSource"];
  let motionVerified = false;
  let hudAudit: HtmlShowcaseHudAudit | undefined;
  let videoAudit: HtmlShowcaseVideoAudit | undefined;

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
        ...getChromiumLaunchFlags({ softwareWebgl: true }),
        "--enable-webgl",
        "--ignore-gpu-blocklist",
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
    const hasShowcaseHook = await page.evaluate(() =>
      Boolean((window as ShowcaseWindow).__SHOWCASE__),
    );
    if (hasShowcaseHook) {
      const readyTimeoutMs =
        timeoutMs > 45_000
          ? Math.min(60_000, Math.round(timeoutMs / 2))
          : Math.min(10_000, timeoutMs / 2);
      try {
        await page.waitForFunction(
          () => (window as ShowcaseWindow).__SHOWCASE__?.ready === true,
          undefined,
          { timeout: readyTimeoutMs },
        );
      } catch (error) {
        if (!(error instanceof errors.TimeoutError)) throw error;
        const msg = "Timed out waiting for the showcase to report readiness.";
        if (parityStrict) blockingIssues.push(msg);
        else warnings.push(msg);
      }
    } else if (parityStrict) {
      blockingIssues.push("Strict parity verification requires window.__SHOWCASE__ QA hooks.");
    }

    overlayHidden = await page.evaluate<boolean>(ARE_SHOWCASE_LOADING_OVERLAYS_HIDDEN_EXPR);
    if (!overlayHidden) {
      const waitStarted = performance.now();
      const overlayTimeoutMs =
        timeoutMs > 45_000
          ? Math.min(15_000, Math.round(timeoutMs / 4))
          : Math.min(3_000, timeoutMs);
      try {
        await page.waitForFunction(ARE_SHOWCASE_LOADING_OVERLAYS_HIDDEN_EXPR, undefined, {
          timeout: overlayTimeoutMs,
        });
        overlayHidden = true;
      } catch (error) {
        if (!(error instanceof errors.TimeoutError)) throw error;
        warnings.push("Timed out waiting for showcase loading overlays to hide.");
      }
      overlayWaitMs = Math.round(performance.now() - waitStarted);
    }

    const showcaseStats = hasShowcaseHook
      ? await page.evaluate(() => (window as ShowcaseWindow).__SHOWCASE__?.getStats?.() ?? null)
      : null;
    const effectiveHudMode: ModelingHtmlHudMode =
      expectedHudMode ?? showcaseStats?.hudMode ?? "clean_gallery";
    if (expectedHudMode || hasShowcaseHook) {
      hudAudit = await page.evaluate<HtmlShowcaseHudAudit>(
        buildInspectShowcaseHudExpr(effectiveHudMode),
      );
      if (expectedHudMode === "clean_gallery" && !hudAudit.cleanGalleryPassed) {
        const reasons: string[] = [];
        if (hudAudit.overlapsHeroCenter) reasons.push("overlay overlaps hero center");
        if (hudAudit.telemetryTextMatches.length > 0) {
          reasons.push(`telemetry text visible (${hudAudit.telemetryTextMatches.join(", ")})`);
        }
        if (hudAudit.overlayAreaRatio > 0.22) {
          reasons.push(
            `overlay area ratio ${(hudAudit.overlayAreaRatio * 100).toFixed(1)}% exceeds 22%`,
          );
        }
        blockingIssues.push(`CLEAN_GALLERY_HUD_VIOLATION: ${reasons.join("; ")}.`);
      }
    }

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
      try {
        const canvasSelector = await page.evaluate(() => {
          const canvas = document.querySelector("canvas");
          if (!canvas?.width || !canvas.height) return null;
          if (
            canvas.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) === false
          ) {
            return null;
          }
          const rect = canvas.getBoundingClientRect();
          if (rect.width === 0 || rect.height === 0) return null;

          let selector = "";
          for (
            let element: Element = canvas;
            element.parentElement;
            element = element.parentElement
          ) {
            const index = Array.from(element.parentElement.children).indexOf(element);
            selector = ` > :nth-child(${index + 1})${selector}`;
          }
          return `:root${selector}`;
        });
        if (!canvasSelector) continue;

        // Locator screenshots still include anything painted over the element.
        const pixels = await page
          .locator("canvas")
          .first()
          .screenshot({
            type: "png",
            timeout: Math.min(3_000, timeoutMs),
            omitBackground: true,
            style: `*, *::before, *::after { visibility: hidden !important; transition: none !important; }
            :root, body, ${canvasSelector} { background: none !important; }
            ${canvasSelector} { visibility: visible !important; }`,
          });
        canvasScreenshotDir ??= fs.mkdtempSync(path.join(os.tmpdir(), "webgl-motion-"));
        const canvasShotPath = path.join(canvasScreenshotDir, `${idx}.png`);
        fs.writeFileSync(canvasShotPath, pixels);
        canvasScreenshotPaths.push(canvasShotPath);
      } catch {
        // Compare the page screenshots if a canvas sample could not be captured.
      }
    }

    const usedPresetNames = new Set<string>();
    for (const presetId of presetIds) {
      const presetOutcome = await page.evaluate((id) => {
        const showcase = (window as ShowcaseWindow).__SHOWCASE__;
        if (typeof showcase?.setPreset !== "function") return { supported: false, applied: false };
        try {
          const res = showcase.setPreset(id);
          return { supported: true, applied: res !== false };
        } catch (err) {
          return { supported: true, applied: false, error: String(err) };
        }
      }, presetId);
      if (!presetOutcome.supported) {
        if (parityStrict) {
          blockingIssues.push(
            `Showcase does not expose window.__SHOWCASE__.setPreset for '${presetId}'.`,
          );
        }
        break;
      }
      if (!presetOutcome.applied) {
        const msg = `Showcase failed to select preset '${presetId}'${presetOutcome.error ? `: ${presetOutcome.error}` : ""}.`;
        if (parityStrict) blockingIssues.push(msg);
        else warnings.push(msg);
        continue;
      }
      await page.waitForTimeout(350);
      const safeId = presetId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 180) || "unnamed";
      let filename = `preset-${safeId}.png`;
      for (let suffix = 2; usedPresetNames.has(filename.toLowerCase()); suffix++) {
        filename = `preset-${safeId}-${suffix}.png`;
      }
      usedPresetNames.add(filename.toLowerCase());
      const shotPath = resolveContainedPlatformPath(outDir, filename);
      await page.screenshot({ path: shotPath, type: "png" });
      presetScreenshots.set(presetId, shotPath);
    }

    const canvasInfo = await page.evaluate((strict) => {
      const canvas = document.querySelector("canvas");
      if (!canvas) return { found: false, width: 0, height: 0, webgl: false, webgl2: false };
      const rect = canvas.getBoundingClientRect();
      const statsWebgl2 = (window as ShowcaseWindow).__SHOWCASE__?.getStats?.()?.webgl2;
      let hasWebgl2 = statsWebgl2 === true;
      let hasContext = hasWebgl2;
      if (!hasContext) {
        try {
          // Avoid altering an existing context; probe a fresh offscreen canvas for WebGL availability.
          const probe = document.createElement("canvas");
          const gl2 = Boolean(probe.getContext("webgl2"));
          hasWebgl2 = statsWebgl2 === undefined ? gl2 : statsWebgl2 === true;
          hasContext = strict ? hasWebgl2 : gl2 || Boolean(probe.getContext("webgl"));
        } catch {
          hasContext = false;
        }
      }
      return {
        found: true,
        width: Math.round(rect.width || canvas.width || 0),
        height: Math.round(rect.height || canvas.height || 0),
        webgl: hasContext && canvas.width > 0 && canvas.height > 0,
        webgl2: hasWebgl2 && canvas.width > 0 && canvas.height > 0,
      };
    }, parityStrict);

    canvasWidth = canvasInfo.width;
    canvasHeight = canvasInfo.height;
    webglAvailable = parityStrict ? canvasInfo.webgl2 : canvasInfo.webgl;

    const videos = await page.evaluate<HtmlShowcaseVideoAudit["videos"]>(
      buildInspectShowcaseVideosExpr(Math.min(3_000, timeoutMs)),
    );
    if (videos.length > 0) {
      const allHealthy = videos.every(
        (video) =>
          video.errorCode === null &&
          (!video.hasSrc ||
            (video.readyState >= 1 && video.videoWidth > 0 && video.videoHeight > 0)),
      );
      videoAudit = { videoCount: videos.length, videos, allHealthy };
      if (!allHealthy) {
        for (const video of videos) {
          if (video.errorCode !== null) {
            blockingIssues.push(
              `Showcase video at index ${video.index} reported media error code ${video.errorCode}.`,
            );
          } else if (video.hasSrc && video.readyState === 0) {
            warnings.push(
              `Showcase video at index ${video.index} did not load metadata within the wait period.`,
            );
          } else if (video.hasSrc && (video.videoWidth <= 0 || video.videoHeight <= 0)) {
            warnings.push(
              `Showcase video at index ${video.index} has no positive video dimensions.`,
            );
          }
        }
      }
    }

    if (!canvasInfo.found || canvasWidth <= 0 || canvasHeight <= 0) {
      blockingIssues.push("No active non-zero <canvas> rendered in HTML showcase.");
    } else if (parityStrict && !canvasInfo.webgl2) {
      blockingIssues.push("Active WebGL2 renderer unavailable in strict parity verification.");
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
      motionSource = canvasScreenshotPaths.length === screenshotPaths.length ? "canvas" : "page";
      const motionPaths = motionSource === "canvas" ? canvasScreenshotPaths : screenshotPaths;
      motionDelta = computeFrameMeanDiff(motionPaths[0]!, motionPaths.at(-1)!);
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
    if (canvasScreenshotDir) {
      const tempDir = resolveContainedPlatformPath(os.tmpdir(), path.basename(canvasScreenshotDir));
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }

  let paritySheetPath: string | undefined;
  if (comparePairs.length) {
    try {
      const missingPairs: string[] = [];
      const imagePaths = comparePairs.flatMap(({ cyclesImagePath, presetId }) => {
        const cyclesPath = path.resolve(cyclesImagePath);
        const screenshot = presetScreenshots.get(presetId);
        const hasCycles = fs.statSync(cyclesPath, { throwIfNoEntry: false })?.isFile();
        const hasShot = screenshot && fs.statSync(screenshot, { throwIfNoEntry: false })?.isFile();
        if (!hasCycles || !hasShot) {
          missingPairs.push(`${presetId}(cycles=${Boolean(hasCycles)},webgl=${Boolean(hasShot)})`);
          return [];
        }
        return [cyclesPath, screenshot];
      });
      if (missingPairs.length > 0) {
        const msg = `Incomplete Cycles/WebGL parity pairs: ${missingPairs.join(", ")}.`;
        if (parityStrict) blockingIssues.push(msg);
        else warnings.push(msg);
      }
      if (imagePaths.length) {
        const outputPath = path.resolve(
          options.paritySheetPath ?? path.join(outDir, "cycles-vs-webgl-parity.png"),
        );
        composeParitySheet(imagePaths, outputPath);
        paritySheetPath = outputPath;
      }
    } catch (error) {
      const msg = `Could not compose Cycles/WebGL parity sheet: ${String(error)}`;
      if (parityStrict) blockingIssues.push(msg);
      else warnings.push(msg);
    }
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
    ...audit,
    ...(presetScreenshots.size ? { presetScreenshots: Object.fromEntries(presetScreenshots) } : {}),
    ...(paritySheetPath ? { paritySheetPath } : {}),
    ...(hudAudit ? { hudAudit } : {}),
    ...(videoAudit ? { videoAudit } : {}),
    overlayHidden,
    overlayWaitMs,
    ...(motionDelta !== undefined ? { motionDelta } : {}),
    ...(motionSource ? { motionSource } : {}),
    motionVerified,
    warnings,
    blockingIssues,
  };
}
