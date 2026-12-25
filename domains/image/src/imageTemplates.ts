import fs from "node:fs";
import path from "node:path";
import { chromium } from "playwright-core";
import { z } from "zod";
import {
  getActiveAssetPacks,
  isToolDisabled,
  ResourceDisabledError,
} from "../../../platform/config/runtimeContext.js";
import { EntityIdSchema } from "../../../platform/contracts/ids.js";
import { resolveContainedPlatformPath } from "../../../platform/core/paths.js";
import {
  getChromiumLaunchFlags,
  resolveChromiumExecutable,
} from "../../../platform/drivers/chromiumDriver.js";
import type { ImageAssetRecord, ImageWorkspace } from "./imageWorkspace.js";

export interface ImageTemplateEntry {
  id: string;
  name: string;
  kind?: string;
  width: number;
  height: number;
  relativePath: string;
  absolutePath: string;
  packId: string;
  defaultImageId?: string;
  defaultFontId?: string;
  defaultProps: Record<string, string>;
  useCases: string[];
  summary?: string;
  tagsZh: string[];
}

export interface ImageStyleAnchorEntry {
  id: string;
  name: string;
  category?: string;
  width?: number;
  height?: number;
  relativePath: string;
  absolutePath: string;
  packId: string;
  palette: string[];
  tokens?: Record<string, string>;
  layout?: string;
  prompt?: string;
  negativePrompt?: string;
  useCases: string[];
  summary?: string;
  tagsZh: string[];
}

export interface ImageFontEntry {
  id: string;
  name: string;
  family: string;
  weight?: string;
  style?: string;
  relativePath: string;
  absolutePath: string;
  packId: string;
  useCases: string[];
  summary?: string;
  tagsZh: string[];
}

export interface TemplateSafeZoneBox {
  templateId: string;
  width: number;
  height: number;
  fields: string[];
  htmlPath: string;
}

export const ImageRenderTemplateOptionsSchema = z.object({
  presetId: z.string().min(1).max(120),
  props: z.record(z.string(), z.string()).optional(),
  imageAssetId: EntityIdSchema.optional(),
  fontId: z.string().min(1).max(120).optional(),
  width: z.number().int().positive().max(16384).optional(),
  height: z.number().int().positive().max(16384).optional(),
  deviceScaleFactor: z.number().min(1).max(3).default(1),
  omitBackground: z.boolean().default(false),
  assetId: EntityIdSchema.optional(),
  filename: z
    .string()
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,62}\.png$/i)
    .optional(),
  seriesPage: z.number().int().positive().max(64).optional(),
});
export type ImageRenderTemplateOptions = z.infer<typeof ImageRenderTemplateOptionsSchema>;

interface ResolvedPackRoot {
  packId: string;
  rootPath: string;
  priority: number;
  categories: string[];
}

function activeCatalogRoots(repoRoot: string): ResolvedPackRoot[] {
  const roots: ResolvedPackRoot[] = [];
  const seenPaths = new Set<string>();

  const ownPresets = path.resolve(repoRoot, "domains/image/presets");
  if (fs.lstatSync(ownPresets, { throwIfNoEntry: false })?.isDirectory()) {
    seenPaths.add(ownPresets.toLowerCase());
    roots.push({
      packId: "image-domain-presets",
      rootPath: ownPresets,
      priority: 1000,
      categories: ["*"],
    });
  }

  const packs = getActiveAssetPacks(repoRoot) ?? [];
  const sortedPacks = [...packs]
    .filter((pack) => pack.enabled)
    .sort((a, b) => (b.priority ?? 100) - (a.priority ?? 100));

  for (const pack of sortedPacks) {
    const resolvedRoot = path.isAbsolute(pack.rootPath)
      ? path.resolve(pack.rootPath)
      : path.resolve(repoRoot, pack.rootPath);
    const key = resolvedRoot.toLowerCase();
    if (seenPaths.has(key)) continue;
    if (!fs.lstatSync(resolvedRoot, { throwIfNoEntry: false })?.isDirectory()) continue;
    seenPaths.add(key);
    roots.push({
      packId: pack.id,
      rootPath: resolvedRoot,
      priority: pack.priority ?? 100,
      categories: pack.categories ?? ["*"],
    });
  }

  return roots;
}

function packAllowsCategory(pack: ResolvedPackRoot, category: string): boolean {
  return pack.categories.includes("*") || pack.categories.includes(category);
}

function resolveCatalogAssetFile(
  packRoot: string,
  category: string,
  relativePath: string,
): string | undefined {
  const normalized = relativePath.replaceAll("\\", "/").replace(/^\/+/, "");
  const candidates: Array<{ root: string; rel: string }> = [];

  if (normalized.startsWith("presets/") && path.basename(packRoot).toLowerCase() === "presets") {
    candidates.push({ root: packRoot, rel: normalized.slice("presets/".length) });
    candidates.push({ root: path.dirname(packRoot), rel: normalized });
  }
  candidates.push({ root: packRoot, rel: normalized });
  candidates.push({
    root: path.join(packRoot, category),
    rel: path.posix.basename(normalized),
  });

  for (const candidate of candidates) {
    try {
      const resolved = resolveContainedPlatformPath(candidate.root, candidate.rel);
      if (fs.lstatSync(resolved, { throwIfNoEntry: false })?.isFile()) {
        return resolved;
      }
    } catch {
      // Try next containment root candidate.
    }
  }
  return undefined;
}

function readCatalogEntries(
  repoRoot: string,
  category: "image-templates" | "style-anchors" | "fonts",
): Array<{ packId: string; packRoot: string; raw: Record<string, unknown> }> {
  const results: Array<{ packId: string; packRoot: string; raw: Record<string, unknown> }> = [];
  for (const pack of activeCatalogRoots(repoRoot)) {
    if (!packAllowsCategory(pack, category)) continue;
    const catalogPath = path.join(pack.rootPath, category, "catalog.json");
    if (!fs.lstatSync(catalogPath, { throwIfNoEntry: false })?.isFile()) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(catalogPath, "utf8")) as {
        assets?: unknown[];
      };
      if (!Array.isArray(parsed.assets)) continue;
      for (const item of parsed.assets) {
        if (item && typeof item === "object" && !Array.isArray(item)) {
          results.push({
            packId: pack.packId,
            packRoot: pack.rootPath,
            raw: item as Record<string, unknown>,
          });
        }
      }
    } catch {
      // Skip malformed external pack catalog rather than crashing discovery.
    }
  }
  return results;
}

function matchesQuery(fields: readonly (string | undefined)[], query?: string): boolean {
  const needle = query?.trim().toLowerCase();
  if (!needle) return true;
  return fields.some((field) => field?.toLowerCase().includes(needle));
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

function stringMap(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

export function listImageTemplates(repoRoot: string, query?: string): ImageTemplateEntry[] {
  const byId = new Map<string, ImageTemplateEntry>();
  for (const { packId, packRoot, raw } of readCatalogEntries(repoRoot, "image-templates")) {
    const id = typeof raw.id === "string" ? raw.id : "";
    const relativePath = typeof raw.relativePath === "string" ? raw.relativePath : "";
    if (!id || !relativePath || byId.has(id)) continue;
    const absolutePath = resolveCatalogAssetFile(packRoot, "image-templates", relativePath);
    if (!absolutePath) continue;
    const entry: ImageTemplateEntry = {
      id,
      name: typeof raw.name === "string" ? raw.name : id,
      ...(typeof raw.kind === "string" ? { kind: raw.kind } : {}),
      width: typeof raw.width === "number" && raw.width > 0 ? raw.width : 1080,
      height: typeof raw.height === "number" && raw.height > 0 ? raw.height : 1080,
      relativePath,
      absolutePath,
      packId,
      ...(typeof raw.defaultImageId === "string" ? { defaultImageId: raw.defaultImageId } : {}),
      ...(typeof raw.defaultFontId === "string" ? { defaultFontId: raw.defaultFontId } : {}),
      defaultProps: stringMap(raw.defaultProps),
      useCases: stringArray(raw.useCases),
      ...(typeof raw.summary === "string" ? { summary: raw.summary } : {}),
      tagsZh: stringArray(raw.tagsZh),
    };
    if (
      matchesQuery(
        [entry.id, entry.name, entry.kind, entry.summary, ...entry.useCases, ...entry.tagsZh],
        query,
      )
    ) {
      byId.set(id, entry);
    }
  }
  return [...byId.values()];
}

export function listStyleAnchors(repoRoot: string, query?: string): ImageStyleAnchorEntry[] {
  const byId = new Map<string, ImageStyleAnchorEntry>();
  for (const { packId, packRoot, raw } of readCatalogEntries(repoRoot, "style-anchors")) {
    const id = typeof raw.id === "string" ? raw.id : "";
    const relativePath = typeof raw.relativePath === "string" ? raw.relativePath : "";
    if (!id || !relativePath || byId.has(id)) continue;
    const absolutePath = resolveCatalogAssetFile(packRoot, "style-anchors", relativePath);
    if (!absolutePath) continue;
    const entry: ImageStyleAnchorEntry = {
      id,
      name: typeof raw.name === "string" ? raw.name : id,
      ...(typeof raw.category === "string" ? { category: raw.category } : {}),
      ...(typeof raw.width === "number" ? { width: raw.width } : {}),
      ...(typeof raw.height === "number" ? { height: raw.height } : {}),
      relativePath,
      absolutePath,
      packId,
      palette: stringArray(raw.palette),
      ...(raw.tokens && typeof raw.tokens === "object" ? { tokens: stringMap(raw.tokens) } : {}),
      ...(typeof raw.layout === "string" ? { layout: raw.layout } : {}),
      ...(typeof raw.prompt === "string" ? { prompt: raw.prompt } : {}),
      ...(typeof raw.negativePrompt === "string" ? { negativePrompt: raw.negativePrompt } : {}),
      useCases: stringArray(raw.useCases),
      ...(typeof raw.summary === "string" ? { summary: raw.summary } : {}),
      tagsZh: stringArray(raw.tagsZh),
    };
    if (
      matchesQuery(
        [
          entry.id,
          entry.name,
          entry.category,
          entry.summary,
          entry.layout,
          ...entry.useCases,
          ...entry.tagsZh,
        ],
        query,
      )
    ) {
      byId.set(id, entry);
    }
  }
  return [...byId.values()];
}

export function listImageFonts(repoRoot: string, query?: string): ImageFontEntry[] {
  const byId = new Map<string, ImageFontEntry>();
  for (const { packId, packRoot, raw } of readCatalogEntries(repoRoot, "fonts")) {
    const id = typeof raw.id === "string" ? raw.id : "";
    const relativePath = typeof raw.relativePath === "string" ? raw.relativePath : "";
    if (!id || !relativePath || byId.has(id)) continue;
    const absolutePath = resolveCatalogAssetFile(packRoot, "fonts", relativePath);
    if (!absolutePath) continue;
    const entry: ImageFontEntry = {
      id,
      name: typeof raw.name === "string" ? raw.name : id,
      family: typeof raw.family === "string" ? raw.family : id,
      ...(typeof raw.weight === "string" ? { weight: raw.weight } : {}),
      ...(typeof raw.style === "string" ? { style: raw.style } : {}),
      relativePath,
      absolutePath,
      packId,
      useCases: stringArray(raw.useCases),
      ...(typeof raw.summary === "string" ? { summary: raw.summary } : {}),
      tagsZh: stringArray(raw.tagsZh),
    };
    if (
      matchesQuery(
        [entry.id, entry.name, entry.family, entry.summary, ...entry.useCases, ...entry.tagsZh],
        query,
      )
    ) {
      byId.set(id, entry);
    }
  }
  return [...byId.values()];
}

export function extractTemplateSafeZones(repoRoot: string, presetId: string): TemplateSafeZoneBox {
  const template = listImageTemplates(repoRoot).find((item) => item.id === presetId);
  if (!template) {
    throw new Error(`Unknown image template preset '${presetId}'.`);
  }
  const html = fs.readFileSync(template.absolutePath, "utf8");
  const fields: string[] = [];
  const seen = new Set<string>();
  for (const match of html.matchAll(/data-fit\s*=\s*["']([^"']+)["']/gi)) {
    const name = match[1]?.trim();
    if (name && !seen.has(name)) {
      seen.add(name);
      fields.push(name);
    }
  }
  return {
    templateId: template.id,
    width: template.width,
    height: template.height,
    fields,
    htmlPath: template.absolutePath,
  };
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function fileToDataUri(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  const mime =
    ext === ".jpg" || ext === ".jpeg"
      ? "image/jpeg"
      : ext === ".webp"
        ? "image/webp"
        : ext === ".svg"
          ? "image/svg+xml"
          : "image/png";
  return `data:${mime};base64,${fs.readFileSync(filePath).toString("base64")}`;
}

function buildFontFaceCss(font: ImageFontEntry): string {
  const ext = path.extname(font.absolutePath).toLowerCase();
  const mime =
    ext === ".woff2"
      ? "font/woff2"
      : ext === ".woff"
        ? "font/woff"
        : ext === ".ttf"
          ? "font/ttf"
          : "font/otf";
  const format =
    ext === ".woff2"
      ? "woff2"
      : ext === ".woff"
        ? "woff"
        : ext === ".ttf"
          ? "truetype"
          : "opentype";
  const data = fs.readFileSync(font.absolutePath).toString("base64");
  return `@font-face { font-family: "PresetFont"; src: url("data:${mime};base64,${data}") format("${format}"); font-weight: 100 900; font-style: ${font.style ?? "normal"}; }`;
}

export async function renderImageTemplateAsset(
  workspace: ImageWorkspace,
  repoRoot: string,
  projectId: string,
  rawOptions: z.input<typeof ImageRenderTemplateOptionsSchema>,
  signal?: AbortSignal,
): Promise<{
  asset: ImageAssetRecord;
  template: ImageTemplateEntry;
  usedFontId?: string;
  usedImageSource: string;
}> {
  if (isToolDisabled("chromium")) {
    throw new ResourceDisabledError("browserCapture", "chromium");
  }
  const options = ImageRenderTemplateOptionsSchema.parse(rawOptions);
  const templates = listImageTemplates(repoRoot);
  const template = templates.find((item) => item.id === options.presetId);
  if (!template) {
    throw new Error(
      `Unknown image template '${options.presetId}'. Available: ${templates.map((t) => t.id).join(", ") || "(none — check enabled assetPacks)"}`,
    );
  }

  const allowedKeys = new Set(Object.keys(template.defaultProps));
  if (options.props) {
    const unknownKeys = Object.keys(options.props).filter((key) => !allowedKeys.has(key));
    if (unknownKeys.length > 0) {
      throw new Error(
        `Unknown template prop(s) for '${template.id}': ${unknownKeys.join(", ")}. Allowed: ${[...allowedKeys].join(", ")}`,
      );
    }
  }
  const mergedProps: Record<string, string> = {
    ...template.defaultProps,
    ...(options.props ?? {}),
  };

  let imageDataUri = "";
  let usedImageSource = "none";
  if (options.imageAssetId) {
    const assetPath = workspace.resolveAssetPath(projectId, options.imageAssetId);
    imageDataUri = fileToDataUri(assetPath);
    usedImageSource = `asset:${options.imageAssetId}`;
  } else if (template.defaultImageId) {
    const anchor = listStyleAnchors(repoRoot).find((a) => a.id === template.defaultImageId);
    if (anchor) {
      imageDataUri = fileToDataUri(anchor.absolutePath);
      usedImageSource = `style_anchor:${anchor.id}`;
    }
  }

  let fontFaceCss = "";
  let usedFontId: string | undefined;
  const requestedFontId = options.fontId ?? template.defaultFontId;
  if (requestedFontId) {
    const font = listImageFonts(repoRoot).find((f) => f.id === requestedFontId);
    if (!font && options.fontId) {
      throw new Error(`Unknown font '${options.fontId}'.`);
    }
    if (font) {
      fontFaceCss = buildFontFaceCss(font);
      usedFontId = font.id;
    }
  }

  let html = fs.readFileSync(template.absolutePath, "utf8");
  html = html.replaceAll("{{fontFace}}", fontFaceCss);
  html = html.replaceAll("{{image}}", imageDataUri);
  for (const [key, value] of Object.entries(mergedProps)) {
    html = html.replaceAll(`{{${key}}}`, escapeHtml(value));
  }

  const executablePath = resolveChromiumExecutable();
  if (!executablePath) {
    throw new Error("Chromium executable is unavailable for render_template.");
  }

  const { derivedDir } = workspace.getProjectPaths(projectId);
  fs.mkdirSync(derivedDir, { recursive: true });
  const temp = fs.mkdtempSync(path.join(derivedDir, ".image-"));
  try {
    signal?.throwIfAborted();
    const browser = await chromium.launch({
      executablePath,
      args: getChromiumLaunchFlags(),
      headless: true,
    });
    const abort = () => {
      void browser.close().catch(() => {});
    };
    signal?.addEventListener("abort", abort, { once: true });
    try {
      signal?.throwIfAborted();
      const page = await browser.newPage({
        viewport: {
          width: options.width ?? template.width,
          height: options.height ?? template.height,
        },
        deviceScaleFactor: options.deviceScaleFactor,
      });
      await page.setContent(html, { waitUntil: "load" });
      const overflows = await page.evaluate(async () => {
        if (document.fonts?.ready) {
          await document.fonts.ready;
        }
        const failed: string[] = [];
        const nodes = Array.from(document.querySelectorAll<HTMLElement>("[data-fit]"));
        for (const el of nodes) {
          let size = Number.parseFloat(window.getComputedStyle(el).fontSize) || 24;
          while (
            size > 12 &&
            (el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1)
          ) {
            size = size > 18 ? Math.max(12, Math.floor(size * 0.92)) : size - 1;
            el.style.fontSize = `${size}px`;
          }
          if (el.scrollWidth > el.clientWidth + 2 || el.scrollHeight > el.clientHeight + 2) {
            failed.push(el.getAttribute("data-fit") || "unnamed");
          }
        }
        return failed;
      });
      if (overflows.length > 0) {
        throw new Error(
          `Template '${template.id}' text overflowed [data-fit] safe zone(s) even at 12px: ${overflows.join(", ")}. Shorten copy or choose another template.`,
        );
      }
      const sourcePath = path.join(temp, options.filename ?? `${template.id}.png`);
      await page.screenshot({
        path: sourcePath,
        type: "png",
        omitBackground: options.omitBackground,
        animations: "disabled",
      });
      signal?.throwIfAborted();
      const asset = workspace.importDerivedImageAsset(projectId, {
        sourcePath,
        assetId:
          options.assetId ??
          (options.filename ? path.basename(options.filename, ".png") : undefined),
        role: "template_render",
        derivedFromAssetId: options.imageAssetId,
        editOperation: "render_template",
        editParams: {
          presetId: template.id,
          fontId: usedFontId,
          deviceScaleFactor: options.deviceScaleFactor,
          omitBackground: options.omitBackground,
        },
        transparentAlpha: options.omitBackground ? true : undefined,
        seriesPage: options.seriesPage,
        notes: `Rendered from image template '${template.id}'`,
      });
      return { asset, template, usedFontId, usedImageSource };
    } finally {
      signal?.removeEventListener("abort", abort);
      await browser.close();
    }
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}
