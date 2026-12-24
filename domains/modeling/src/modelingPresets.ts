import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  getActiveAssetPacks,
  type RuntimeAssetPackRef,
} from "../../../platform/config/runtimeContext.js";
import { resolveContainedPlatformPath } from "../../../platform/core/paths.js";

export type ModelingPresetSource = "models" | "materials" | "hdri" | "blender-rigs";

export const ModelingPresetItemSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().optional(),
    packId: z.string().optional(),
    packRoot: z.string().optional(),
    relativePath: z.string().min(1),
    bodyMaterialName: z.string().optional(),
    screenMeshName: z.string().optional(),
    screenAspectRatio: z.number().positive().optional(),
    screenCapture: z
      .object({
        width: z.number().int().positive(),
        height: z.number().int().positive(),
      })
      .optional(),
    scultaPath: z.string().optional(),
    sourcePath: z.string().optional(),
    origin: z.string().optional(),
    license: z.string().optional(),
    creator: z.string().optional(),
    dimensionsMm: z
      .union([
        z.tuple([z.number().finite(), z.number().finite(), z.number().finite()]),
        z.tuple([z.number().finite(), z.number().finite()]),
      ])
      .optional(),
    meshCount: z.number().int().nonnegative().optional(),
    triangles: z.number().int().nonnegative().optional(),
    sha256: z.string().optional(),
    summary: z.string().optional(),
    whyGood: z.string().optional(),
    useCases: z.array(z.string()).optional(),
    tagsZh: z.array(z.string()).optional(),
    domains: z.array(z.string()).optional(),
    maps: z.record(z.string(), z.string().optional()).optional(),
    parameters: z
      .object({
        transmission: z.number().optional(),
        ior: z.number().optional(),
        thickness: z.number().optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

export type ModelingPresetItem = z.infer<typeof ModelingPresetItemSchema>;

const ModelingPresetCatalogSchema = z
  .object({
    assets: z.array(ModelingPresetItemSchema).default([]),
  })
  .passthrough();

export const MODELING_PRESETS_ROOT = "domains/modeling/presets" as const;

function stripCategoryPrefix(source: ModelingPresetSource, file: string): string {
  const normalized = file.replace(/\\/g, "/");
  const domainPrefix = `${MODELING_PRESETS_ROOT}/${source}/`;
  if (normalized.startsWith(domainPrefix)) return normalized.slice(domainPrefix.length);
  const legacyPrefix = `presets/${source}/`;
  if (normalized.startsWith(legacyPrefix)) return normalized.slice(legacyPrefix.length);
  const sourcePrefix = `${source}/`;
  if (normalized.startsWith(sourcePrefix)) return normalized.slice(sourcePrefix.length);
  return normalized;
}

export function resolveModelingPackRoots(
  repoRoot: string,
  source: ModelingPresetSource,
  overridePacks?: readonly RuntimeAssetPackRef[],
): Array<{ id: string; rootDir: string }> {
  const activePacks = overridePacks ?? getActiveAssetPacks(repoRoot);
  const roots: Array<{ id: string; rootDir: string }> = [];
  if (activePacks?.length) {
    const sorted = [...activePacks]
      .filter(
        (pack) =>
          pack.enabled && (pack.categories.includes("*") || pack.categories.includes(source)),
      )
      .sort((a, b) => b.priority - a.priority);
    for (const pack of sorted) {
      const rootDir = path.isAbsolute(pack.rootPath)
        ? path.resolve(pack.rootPath)
        : resolveContainedPlatformPath(repoRoot, pack.rootPath);
      if (
        fs.statSync(path.join(rootDir, source, "catalog.json"), { throwIfNoEntry: false })?.isFile()
      ) {
        roots.push({ id: pack.id, rootDir });
      }
    }
  }
  const builtinRoot = resolveContainedPlatformPath(repoRoot, MODELING_PRESETS_ROOT);
  if (!roots.some((entry) => path.resolve(entry.rootDir) === path.resolve(builtinRoot))) {
    const builtinExplicitlyDisabled = activePacks?.some(
      (pack) =>
        !pack.enabled &&
        path.resolve(
          path.isAbsolute(pack.rootPath)
            ? pack.rootPath
            : resolveContainedPlatformPath(repoRoot, pack.rootPath),
        ) === path.resolve(builtinRoot),
    );
    if (!builtinExplicitlyDisabled) {
      roots.push({ id: "builtin-modeling-presets", rootDir: builtinRoot });
    }
  }
  return roots;
}

export function resolveActiveBlenderRigsDir(
  repoRoot: string,
  overridePacks?: readonly RuntimeAssetPackRef[],
): string {
  const roots = resolveModelingPackRoots(repoRoot, "blender-rigs", overridePacks);
  if (roots[0]) {
    const dir = path.join(roots[0].rootDir, "blender-rigs");
    if (fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) return dir;
  }
  return resolveContainedPlatformPath(repoRoot, `${MODELING_PRESETS_ROOT}/blender-rigs`);
}

function readValidatedCatalog(catalogPath: string): ModelingPresetItem[] {
  const raw = JSON.parse(fs.readFileSync(catalogPath, "utf8").replace(/^\uFEFF/, "")) as unknown;
  const parsed = ModelingPresetCatalogSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`Invalid modeling preset catalog '${catalogPath}': ${parsed.error.message}`);
  }
  return parsed.data.assets;
}

export function listModelingPresets(
  repoRoot: string,
  source: ModelingPresetSource,
  options?: { assetPacks?: readonly RuntimeAssetPackRef[] },
): ModelingPresetItem[] {
  const roots = resolveModelingPackRoots(repoRoot, source, options?.assetPacks);
  const seen = new Set<string>();
  const items: ModelingPresetItem[] = [];
  for (const { id: packId, rootDir } of roots) {
    const catalogPath = resolveContainedPlatformPath(rootDir, `${source}/catalog.json`);
    if (!fs.existsSync(catalogPath)) continue;
    for (const entry of readValidatedCatalog(catalogPath)) {
      if (seen.has(entry.id)) continue;
      seen.add(entry.id);
      items.push({ ...entry, packId, packRoot: rootDir });
    }
  }
  return items;
}

export function matchesModelingPresetQuery(item: ModelingPresetItem, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const haystack = [
    item.id,
    item.name ?? "",
    item.relativePath,
    item.origin ?? "",
    item.summary ?? "",
    ...(item.useCases ?? []),
    ...(item.tagsZh ?? []),
    ...(item.domains ?? []),
  ]
    .join(" ")
    .toLowerCase();
  return haystack.includes(q);
}

export function resolveModelingPresetFile(
  repoRoot: string,
  source: ModelingPresetSource,
  item: Pick<ModelingPresetItem, "relativePath" | "packRoot">,
  file = item.relativePath,
): string {
  const baseRoot = item.packRoot
    ? resolveContainedPlatformPath(item.packRoot, source)
    : resolveContainedPlatformPath(repoRoot, `${MODELING_PRESETS_ROOT}/${source}`);
  return resolveContainedPlatformPath(baseRoot, stripCategoryPrefix(source, file));
}

export function findModelingPreset(
  repoRoot: string,
  source: ModelingPresetSource,
  itemId: string,
  options?: { assetPacks?: readonly RuntimeAssetPackRef[] },
): ModelingPresetItem {
  const roots = resolveModelingPackRoots(repoRoot, source, options?.assetPacks);
  let sawAnyCatalog = false;
  for (const { id: packId, rootDir } of roots) {
    const catalogPath = resolveContainedPlatformPath(rootDir, `${source}/catalog.json`);
    if (!fs.existsSync(catalogPath)) continue;
    sawAnyCatalog = true;
    const item = readValidatedCatalog(catalogPath).find((entry) => entry.id === itemId);
    if (item) return { ...item, packId, packRoot: rootDir };
  }
  if (!sawAnyCatalog) {
    throw new Error(`Missing modeling catalog '${MODELING_PRESETS_ROOT}/${source}/catalog.json'`);
  }
  throw new Error(`Unknown ${source} preset '${itemId}'`);
}
