#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, "..");
const OUTPUT_DIR = path.join(
  REPO_ROOT,
  "presets",
  "prompt-packs",
  "static-visual",
  "galleries",
);
const SHEET_WIDTH = 2400;
const SHEET_HEIGHT = 1600;

const STYLE_SUMMARIES = new Map([
  ["ceramic-orbit", "左侧留白，陶瓷产品偏右"],
  ["clay-garden", "竖幅顶端留白，彩泥主形偏下"],
  ["pearl-fold", "暗蓝左留白，珠光主体偏右"],
  ["resin-sun", "斜向光影铺陈，主体居中偏下"],
  ["mint-jelly", "方图中心堆叠，柔光通透凝胶"],
  ["travertine-court", "中轴回廊，上方预留封面题栏"],
  ["violet-core", "右侧芯片微距，左侧暗部留白"],
  ["ink-ridge", "左上朱日，右上空纸下方墨山"],
  ["kinetic-red", "红黑几何下沉，顶部粗题留白"],
  ["riviera-sun", "左侧海天留白，右侧落日建筑"],
  ["cyan-blueprint", "右侧轴测分解，左侧说明留白"],
  ["amber-scope", "右侧琥珀轨迹，左侧深色信息区"],
  ["silk-waveform", "方形对称声波，上下暗边留白"],
  ["layer-stack", "左侧四层板件，右侧引线留白"],
  ["cyanotype-fern", "蓝晒蕨影，中上部浅色留白"],
  ["island-trail", "等高线居中，上下暗带承载数据"],
  ["bauhaus-columns", "左40%几何构成，右侧60%空"],
  ["vector-desk", "3:2扁平界面，面板与侧栏对齐"],
]);

const TEMPLATE_SUMMARIES = new Map([
  ["launch-orbit", "左对齐发布标题，右侧陶瓷主视觉"],
  ["clay-market", "顶部题签与活动信息，中景市集"],
  ["creative-summit", "左栏峰会信息，右侧珠光主视觉"],
  ["amber-fragrance", "竖版香氛海报，上下信息留白"],
  ["jelly-class", "左侧大标题，右侧凝胶教程标签"],
  ["courtyard-journal", "刊头与底部标题，建筑中景"],
  ["silicon-compare", "左侧标题，右侧双列参数表"],
  ["ink-folio", "水墨竖排题栏，右侧留白画境"],
  ["swiss-press", "瑞士网格标题，底部展期地点"],
  ["coastal-issue", "刊头与底部标题，海岸图文"],
  ["blueprint-cut", "左侧分层标题，右侧建筑轴测图"],
  ["telemetry-report", "左侧数据读数，右侧卫星轨迹"],
  ["frequency-record", "方形封面，顶部标题与底部标签"],
  ["platform-layers", "左侧标题，右侧四层系统架构"],
  ["fern-notes", "蓝晒植物底图，上方标题与正文"],
  ["trail-guide", "顶部标题，中部路线，底部三组数据"],
  ["type-workshop", "左侧包豪斯标题，右侧几何构成"],
  ["desk-preview", "左侧标题步骤，右侧仪表盘截图"],
]);

function parseArgs(argv) {
  const result = { browserPath: undefined, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") {
      result.help = true;
    } else if (arg === "--browser") {
      const value = argv[index + 1];
      if (!value) throw new Error("Missing value after --browser");
      result.browserPath = value;
      index += 1;
    } else if (arg.startsWith("--browser=")) {
      const value = arg.slice("--browser=".length);
      if (!value) throw new Error("Missing value in --browser=<path>");
      result.browserPath = value;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return result;
}

function usage() {
  return [
    "Usage: node scripts/build-preset-galleries.mjs [--browser <chromium-path>]",
    "",
    "Renders the four 3x3 static-visual preset contact sheets and gallery-index.md.",
    "Browser lookup order: --browser, VIDEOCREATOR_BROWSER_PATH, AGENTFORGE_BROWSER_PATH,",
    "then local Chrome, Edge, and Playwright Chromium installation paths.",
  ].join("\n");
}

function resolveInsideRepo(relativePath) {
  if (typeof relativePath !== "string" || relativePath.length === 0) {
    throw new Error("Catalog record is missing relativePath");
  }
  const resolved = path.resolve(REPO_ROOT, relativePath);
  const relative = path.relative(REPO_ROOT, resolved);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(`Path escapes repository root: ${relativePath}`);
  }
  return resolved;
}

function readJson(relativePath) {
  const filename = resolveInsideRepo(relativePath);
  return JSON.parse(fs.readFileSync(filename, "utf8").replace(/^\uFEFF/, ""));
}

function readDataUrl(filename, mimeType) {
  return `data:${mimeType};base64,${fs.readFileSync(filename, "base64")}`;
}

function mimeTypeForFile(filename) {
  const extension = path.extname(filename).toLowerCase();
  if (extension === ".png") return "image/png";
  if (extension === ".jpg" || extension === ".jpeg") return "image/jpeg";
  if (extension === ".webp") return "image/webp";
  if (extension === ".svg") return "image/svg+xml";
  if (extension === ".otf") return "font/otf";
  if (extension === ".ttf") return "font/ttf";
  if (extension === ".woff") return "font/woff";
  if (extension === ".woff2") return "font/woff2";
  return "application/octet-stream";
}

function escapeHtml(text) {
  return String(text ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function gcd(a, b) {
  let x = Math.abs(Math.round(a));
  let y = Math.abs(Math.round(b));
  while (y !== 0) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x || 1;
}

function formatAspect(width, height) {
  if (!width || !height) return "";
  const d = gcd(width, height);
  return `${width / d}:${height / d}`;
}

function gridCoord(indexInSheet) {
  const row = Math.floor(indexInSheet / 3) + 1;
  const col = (indexInSheet % 3) + 1;
  return `row${row}_col${col}`;
}

function isRegularFile(candidate) {
  if (!candidate || typeof candidate !== "string") return false;
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function readConfiguredBrowserFromRegistry() {
  for (const rel of ["videocreator.plugins.local.json", "videocreator.plugins.json"]) {
    const abs = path.join(REPO_ROOT, rel);
    if (!isRegularFile(abs)) continue;
    try {
      const cfg = JSON.parse(fs.readFileSync(abs, "utf8").replace(/^\uFEFF/, ""));
      const tools = Array.isArray(cfg?.tools) ? cfg.tools : [];
      const chromiumTool = tools.find((tool) => tool?.id === "chromium" && tool?.command);
      if (chromiumTool?.command && isRegularFile(chromiumTool.command)) {
        return chromiumTool.command;
      }
    } catch {
      // Ignore malformed optional local config.
    }
  }
  return undefined;
}

function findBrowserExecutable(explicitPath) {
  const envCandidates = [
    explicitPath,
    process.env.VIDEOCREATOR_BROWSER_PATH,
    process.env.AGENTFORGE_BROWSER_PATH,
    process.env.CHROME_PATH,
    readConfiguredBrowserFromRegistry(),
  ].filter(Boolean);

  for (const candidate of envCandidates) {
    if (isRegularFile(candidate)) return candidate;
  }

  const platformCandidates = [];
  if (process.platform === "win32") {
    const programFiles = process.env.ProgramFiles || "C:\\Program Files";
    const programFilesX86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    platformCandidates.push(
      path.join(programFiles, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(programFilesX86, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(localAppData, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(programFiles, "Microsoft", "Edge", "Application", "msedge.exe"),
      path.join(programFilesX86, "Microsoft", "Edge", "Application", "msedge.exe"),
      path.join(localAppData, "Microsoft", "Edge", "Application", "msedge.exe"),
    );
  } else if (process.platform === "darwin") {
    platformCandidates.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
    );
  } else {
    platformCandidates.push(
      "/usr/bin/google-chrome",
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      "/snap/bin/chromium",
    );
  }

  for (const candidate of platformCandidates) {
    if (isRegularFile(candidate)) return candidate;
  }

  try {
    const bundled = chromium.executablePath();
    if (isRegularFile(bundled)) return bundled;
  } catch {
    // Fallback failed.
  }

  throw new Error(
    "No Chromium/Chrome/Edge executable found. Pass --browser <path> or set VIDEOCREATOR_BROWSER_PATH.",
  );
}

function buildFontFaceCss(fontFamily, relativePath) {
  const filename = resolveInsideRepo(relativePath);
  const ext = path.extname(filename).slice(1).toLowerCase();
  return `@font-face{font-family:"${fontFamily}";src:url(data:font/${ext};base64,${fs.readFileSync(filename, "base64")});font-display:block;}`;
}

async function renderImageTemplatePreview(page, templateRecord, styleAnchorsById, fontsById) {
  const templateHtmlPath = resolveInsideRepo(templateRecord.relativePath);
  const rawHtml = fs.readFileSync(templateHtmlPath, "utf8");
  const defaultProps = templateRecord.defaultProps ?? {};
  const filledHtml = rawHtml.replace(/\{\{(\w+)\}\}/g, (_, key) => {
    if (key === "image") {
      const anchor = styleAnchorsById.get(templateRecord.defaultImageId);
      if (!anchor) {
        throw new Error(
          `Image template '${templateRecord.id}' references unknown defaultImageId '${templateRecord.defaultImageId}'`,
        );
      }
      const imageFile = resolveInsideRepo(anchor.relativePath);
      return readDataUrl(imageFile, mimeTypeForFile(imageFile));
    }
    if (key === "fontFace") {
      const font = fontsById.get(templateRecord.defaultFontId);
      if (!font) {
        throw new Error(
          `Image template '${templateRecord.id}' references unknown defaultFontId '${templateRecord.defaultFontId}'`,
        );
      }
      const fontFile = resolveInsideRepo(font.relativePath);
      const ext = path.extname(fontFile).slice(1).toLowerCase();
      return `@font-face{font-family:PresetFont;src:url(data:font/${ext};base64,${fs.readFileSync(fontFile, "base64")});}`;
    }
    if (!Object.hasOwn(defaultProps, key)) {
      throw new Error(`Image template '${templateRecord.id}' has unbound field '${key}'`);
    }
    return escapeHtml(defaultProps[key]);
  });

  await page.setViewportSize({
    width: templateRecord.width,
    height: templateRecord.height,
  });
  await page.setContent(filledHtml, { waitUntil: "load" });
  await page.evaluate(async () => {
    await Promise.all(
      Array.from(document.images, (img) => img.decode().catch(() => undefined)),
    );
    await document.fonts.ready;
    for (const field of document.querySelectorAll("[data-fit]")) {
      const el = /** @type {HTMLElement} */ (field);
      let size = parseFloat(getComputedStyle(el).fontSize);
      while (
        (el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1) &&
        size > 12
      ) {
        size -= 1;
        el.style.fontSize = `${size}px`;
      }
    }
  });

  const png = await page.screenshot({ type: "png" });
  return `data:image/png;base64,${png.toString("base64")}`;
}

function buildSheetHtml({ title, subtitle, sheetCode, items, sansFontCss, monoFontCss }) {
  const cardsHtml = items
    .map((item) => {
      const swatches = (item.palette ?? [])
        .slice(0, 5)
        .map(
          (hex) =>
            `<span class="swatch" style="background:${escapeHtml(hex)};" title="${escapeHtml(hex)}"></span>`,
        )
        .join("");

      return `
        <article class="card">
          <div class="card-bar">
            <div class="card-bar-left">
              <span class="badge-num">${escapeHtml(item.numLabel)}</span>
              <span class="badge-grid">${escapeHtml(item.gridCell)}</span>
            </div>
            <span class="badge-aspect">${escapeHtml(item.aspect)}</span>
          </div>
          <div class="media-box">
            <img src="${item.previewDataUrl}" alt="${escapeHtml(item.id)}" />
          </div>
          <div class="meta">
            <div class="meta-top">
              <span class="preset-id">${escapeHtml(item.id)}</span>
              <span class="kind-pill">${escapeHtml(item.category)}</span>
            </div>
            <div class="preset-name">${escapeHtml(item.name)}</div>
            <div class="meta-bottom">
              <span class="summary">${escapeHtml(item.summary)}</span>
              ${swatches ? `<span class="swatches">${swatches}</span>` : ""}
            </div>
          </div>
        </article>`;
    })
    .join("\n");

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <style>
    ${sansFontCss}
    ${monoFontCss}
    * { box-sizing: border-box; margin: 0; padding: 0; }
    html, body {
      width: ${SHEET_WIDTH}px;
      height: ${SHEET_HEIGHT}px;
      overflow: hidden;
      background: #0d1117;
      color: #f3f6fb;
      font-family: "GallerySans", "Microsoft YaHei", "Noto Sans SC", sans-serif;
    }
    .sheet {
      width: 100%;
      height: 100%;
      padding: 28px 36px 32px;
      display: flex;
      flex-direction: column;
      gap: 20px;
      background:
        radial-gradient(circle at 12% 0%, rgba(56, 114, 209, 0.16), transparent 44%),
        radial-gradient(circle at 88% 100%, rgba(235, 134, 72, 0.12), transparent 46%),
        #0d1117;
    }
    .header {
      display: flex;
      align-items: baseline;
      justify-content: space-between;
      border-bottom: 1px solid rgba(255, 255, 255, 0.12);
      padding-bottom: 14px;
    }
    .header-left {
      display: flex;
      align-items: baseline;
      gap: 18px;
    }
    .header h1 {
      font-size: 32px;
      font-weight: 700;
      letter-spacing: 0.02em;
      color: #ffffff;
    }
    .header .subtitle {
      font-size: 18px;
      color: #9aa7ba;
    }
    .header .code {
      font-family: "GalleryMono", monospace;
      font-size: 16px;
      color: #84c5fe;
      padding: 6px 14px;
      border-radius: 999px;
      background: rgba(132, 197, 254, 0.12);
      border: 1px solid rgba(132, 197, 254, 0.3);
    }
    .grid {
      flex: 1;
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      grid-template-rows: repeat(3, minmax(0, 1fr));
      gap: 20px 22px;
      min-height: 0;
    }
    .card {
      display: flex;
      flex-direction: column;
      background: #161c26;
      border: 1px solid rgba(255, 255, 255, 0.11);
      border-radius: 14px;
      overflow: hidden;
      min-height: 0;
    }
    .card-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 7px 12px;
      background: #121721;
      border-bottom: 1px solid rgba(255, 255, 255, 0.08);
      flex-shrink: 0;
    }
    .card-bar-left {
      display: inline-flex;
      align-items: center;
      gap: 8px;
    }
    .media-box {
      position: relative;
      flex: 1;
      min-height: 0;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 10px 12px;
      background:
        repeating-conic-gradient(#121720 0% 25%, #171d28 0% 50%) 50% / 20px 20px;
      overflow: hidden;
    }
    .media-box img {
      max-width: 100%;
      max-height: 100%;
      width: auto;
      height: auto;
      object-fit: contain;
      border-radius: 5px;
      box-shadow: 0 6px 20px rgba(0, 0, 0, 0.45);
    }
    .badge-num {
      font-family: "GalleryMono", monospace;
      font-size: 16px;
      font-weight: 700;
      color: #0d1117;
      background: #f8fafc;
      padding: 2px 9px;
      border-radius: 6px;
    }
    .badge-grid {
      font-family: "GalleryMono", monospace;
      font-size: 13px;
      color: #d6e2f0;
      background: rgba(255, 255, 255, 0.08);
      border: 1px solid rgba(255, 255, 255, 0.14);
      padding: 2px 8px;
      border-radius: 6px;
    }
    .badge-aspect {
      font-family: "GalleryMono", monospace;
      font-size: 13px;
      color: #e2e8f0;
      background: rgba(255, 255, 255, 0.07);
      border: 1px solid rgba(255, 255, 255, 0.14);
      padding: 2px 8px;
      border-radius: 6px;
    }
    .meta {
      padding: 11px 14px 12px;
      display: flex;
      flex-direction: column;
      gap: 4px;
      background: #161c26;
      border-top: 1px solid rgba(255, 255, 255, 0.08);
    }
    .meta-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
    }
    .preset-id {
      font-family: "GalleryMono", monospace;
      font-size: 15px;
      font-weight: 700;
      color: #84c5fe;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .kind-pill {
      font-family: "GalleryMono", monospace;
      font-size: 12px;
      color: #cbd5e1;
      background: rgba(255, 255, 255, 0.08);
      padding: 2px 8px;
      border-radius: 999px;
      flex-shrink: 0;
    }
    .preset-name {
      font-size: 16px;
      font-weight: 600;
      color: #f8fafc;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .meta-bottom {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      margin-top: 2px;
    }
    .summary {
      font-size: 13px;
      color: #9aa7ba;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .swatches {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      flex-shrink: 0;
    }
    .swatch {
      width: 13px;
      height: 13px;
      border-radius: 3px;
      border: 1px solid rgba(255, 255, 255, 0.25);
    }
  </style>
</head>
<body>
  <main class="sheet">
    <header class="header">
      <div class="header-left">
        <h1>${escapeHtml(title)}</h1>
        <span class="subtitle">${escapeHtml(subtitle)}</span>
      </div>
      <div class="code">${escapeHtml(sheetCode)}</div>
    </header>
    <section class="grid">
      ${cardsHtml}
    </section>
  </main>
</body>
</html>`;
}

async function renderSheetPng(page, html, outputPath) {
  await page.setViewportSize({ width: SHEET_WIDTH, height: SHEET_HEIGHT });
  await page.setContent(html, { waitUntil: "load" });
  await page.evaluate(async () => {
    await Promise.all(
      Array.from(document.images, (img) => img.decode().catch(() => undefined)),
    );
    await document.fonts.ready;
  });
  await page.screenshot({ path: outputPath, type: "png" });
}

function buildGalleryIndexMarkdown(styleItems, templateItems) {
  const formatStyleRows = (slice) =>
    slice
      .map(
        (item) =>
          `| ${item.numLabel} | \`${item.gridCell}\` | \`${item.id}\` | ${item.name} | ${item.category} | ${item.aspect} (${item.width}×${item.height}) | ${item.summary} |`,
      )
      .join("\n");

  const formatTemplateRows = (slice) =>
    slice
      .map(
        (item) =>
          `| ${item.numLabel} | \`${item.gridCell}\` | \`${item.id}\` | ${item.name} | ${item.category} | ${item.aspect} (${item.width}×${item.height}) | \`${item.defaultImageId}\` / \`${item.defaultFontId}\` | ${item.summary} |`,
      )
      .join("\n");

  return `# Static Visual Preset Galleries Index

> 由 \`node scripts/build-preset-galleries.mjs\` 自动生成，用于用户与视觉 Agent 快速预览并按编号/坐标选中平台内置的 18 张风格锚点图与 18 套离线 HTML 排版模板。引用单格时在 \`compile_prompt_blueprint\` 的 \`referenceImages[].gridCell\` 中填写对应 \`rowX_colY\`。

## 1. 风格锚点图（Style Anchors）

### Sheet A: \`style-anchors-01-09.png\`

| 编号 | Grid Cell | ID | 名称 | 分类 | 画幅 | 构图与视觉摘要 |
| --- | --- | --- | --- | --- | --- | --- |
${formatStyleRows(styleItems.slice(0, 9))}

### Sheet B: \`style-anchors-10-18.png\`

| 编号 | Grid Cell | ID | 名称 | 分类 | 画幅 | 构图与视觉摘要 |
| --- | --- | --- | --- | --- | --- | --- |
${formatStyleRows(styleItems.slice(9, 18))}

## 2. 离线 HTML 排版模板（Image Templates）

### Sheet C: \`image-templates-01-09.png\`

| 编号 | Grid Cell | ID | 名称 | 类型 | 画幅 | 默认底图 / 字体 | 版式摘要 |
| --- | --- | --- | --- | --- | --- | --- | --- |
${formatTemplateRows(templateItems.slice(0, 9))}

### Sheet D: \`image-templates-10-18.png\`

| 编号 | Grid Cell | ID | 名称 | 类型 | 画幅 | 默认底图 / 字体 | 版式摘要 |
| --- | --- | --- | --- | --- | --- | --- | --- |
${formatTemplateRows(templateItems.slice(9, 18))}
`;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(usage());
    return;
  }

  const browserPath = findBrowserExecutable(args.browserPath);
  const styleCatalog = readJson("presets/style-anchors/catalog.json");
  const templateCatalog = readJson("presets/image-templates/catalog.json");
  const fontCatalog = readJson("presets/fonts/catalog.json");

  const styleAssets = styleCatalog.assets ?? [];
  const templateAssets = templateCatalog.assets ?? [];
  const fontAssets = fontCatalog.assets ?? [];

  if (styleAssets.length !== 18) {
    throw new Error(`Expected 18 style anchors, found ${styleAssets.length}`);
  }
  if (templateAssets.length !== 18) {
    throw new Error(`Expected 18 image templates, found ${templateAssets.length}`);
  }

  const styleAnchorsById = new Map(styleAssets.map((item) => [item.id, item]));
  const fontsById = new Map(fontAssets.map((item) => [item.id, item]));
  const sansFontCss = buildFontFaceCss("GallerySans", "presets/fonts/source-han-sans-sc.otf");
  const monoFontCss = buildFontFaceCss("GalleryMono", "presets/fonts/jetbrains-mono.ttf");

  fs.mkdirSync(OUTPUT_DIR, { recursive: true });

  const browser = await chromium.launch({
    executablePath: browserPath,
    headless: true,
  });

  try {
    const page = await browser.newPage({ deviceScaleFactor: 1 });

    const styleItems = styleAssets.map((asset, index) => {
      const filePath = resolveInsideRepo(asset.relativePath);
      const sheetIndex = index % 9;
      return {
        id: asset.id,
        name: asset.name,
        category: asset.category ?? "style",
        width: asset.width,
        height: asset.height,
        aspect: formatAspect(asset.width, asset.height),
        palette: asset.palette ?? [],
        summary: STYLE_SUMMARIES.get(asset.id) ?? asset.layout ?? "",
        numLabel: String(index + 1).padStart(2, "0"),
        gridCell: gridCoord(sheetIndex),
        previewDataUrl: readDataUrl(filePath, mimeTypeForFile(filePath)),
      };
    });

    const templateItems = [];
    for (let index = 0; index < templateAssets.length; index += 1) {
      const asset = templateAssets[index];
      const sheetIndex = index % 9;
      const previewDataUrl = await renderImageTemplatePreview(
        page,
        asset,
        styleAnchorsById,
        fontsById,
      );
      templateItems.push({
        id: asset.id,
        name: asset.name,
        category: asset.kind ?? "template",
        width: asset.width,
        height: asset.height,
        aspect: formatAspect(asset.width, asset.height),
        defaultImageId: asset.defaultImageId ?? "",
        defaultFontId: asset.defaultFontId ?? "",
        palette: styleAnchorsById.get(asset.defaultImageId)?.palette ?? [],
        summary: TEMPLATE_SUMMARIES.get(asset.id) ?? "",
        numLabel: String(index + 1).padStart(2, "0"),
        gridCell: gridCoord(sheetIndex),
        previewDataUrl,
      });
    }

    const sheets = [
      {
        filename: "style-anchors-01-09.png",
        title: "Style Anchors · 风格锚点图 (01–09)",
        subtitle: "仅提取视觉皮肤/材质/光影，引用单格时请标注 gridCell 并启用防泄漏条款",
        sheetCode: "STYLE ANCHORS 01–09",
        items: styleItems.slice(0, 9),
      },
      {
        filename: "style-anchors-10-18.png",
        title: "Style Anchors · 风格锚点图 (10–18)",
        subtitle: "仅提取视觉皮肤/材质/光影，引用单格时请标注 gridCell 并启用防泄漏条款",
        sheetCode: "STYLE ANCHORS 10–18",
        items: styleItems.slice(9, 18),
      },
      {
        filename: "image-templates-01-09.png",
        title: "Image Templates · 离线排版模板 (01–09)",
        subtitle: "HTML/CSS 确定性排版层，配合 no_text_in_image 与 [data-fit] 安全区使用",
        sheetCode: "IMAGE TEMPLATES 01–09",
        items: templateItems.slice(0, 9),
      },
      {
        filename: "image-templates-10-18.png",
        title: "Image Templates · 离线排版模板 (10–18)",
        subtitle: "HTML/CSS 确定性排版层，配合 no_text_in_image 与 [data-fit] 安全区使用",
        sheetCode: "IMAGE TEMPLATES 10–18",
        items: templateItems.slice(9, 18),
      },
    ];

    for (const sheet of sheets) {
      const html = buildSheetHtml({
        title: sheet.title,
        subtitle: sheet.subtitle,
        sheetCode: sheet.sheetCode,
        items: sheet.items,
        sansFontCss,
        monoFontCss,
      });
      const outPath = path.join(OUTPUT_DIR, sheet.filename);
      await renderSheetPng(page, html, outPath);
      const bytes = fs.statSync(outPath).size;
      console.log(`WROTE ${path.relative(REPO_ROOT, outPath)} (${bytes} bytes)`);
    }

    const indexPath = path.join(OUTPUT_DIR, "gallery-index.md");
    fs.writeFileSync(indexPath, buildGalleryIndexMarkdown(styleItems, templateItems), "utf8");
    console.log(`WROTE ${path.relative(REPO_ROOT, indexPath)}`);
  } finally {
    await browser.close();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack || error.message : String(error));
  process.exitCode = 1;
});
