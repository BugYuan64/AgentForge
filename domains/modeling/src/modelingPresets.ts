import fs from "node:fs";
import path from "node:path";
import {
  getActiveAssetPacks,
  type RuntimeAssetPackRef,
} from "../../../platform/config/runtimeContext.js";
import { resolveContainedPlatformPath } from "../../../platform/core/paths.js";

export type ModelingPresetSource = "models" | "materials" | "hdri" | "blender-rigs";

export interface ModelingPresetItem {
  id: string;
  name?: string;
  packId?: string;
  packRoot?: string;
  relativePath: string;
  bodyMaterialName?: string;
  maps?: Record<string, string | undefined>;
  parameters?: {
    transmission?: number;
    ior?: number;
    thickness?: number;
  };
}

interface ModelingPresetCatalog {
  assets?: ModelingPresetItem[];
}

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

function resolveModelingPackRoots(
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
    // Only fall back to built-in presets when no active packs are registered OR when the built-in pack isn't explicitly disabled.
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
    const parsed = JSON.parse(
      fs.readFileSync(catalogPath, "utf8").replace(/^\uFEFF/, ""),
    ) as ModelingPresetCatalog;
    for (const entry of parsed.assets ?? []) {
      if (seen.has(entry.id)) continue;
      seen.add(entry.id);
      items.push({ ...entry, packId, packRoot: rootDir });
    }
  }
  return items;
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
    const parsed = JSON.parse(
      fs.readFileSync(catalogPath, "utf8").replace(/^\uFEFF/, ""),
    ) as ModelingPresetCatalog;
    const item = parsed.assets?.find((entry) => entry.id === itemId);
    if (item) return { ...item, packId, packRoot: rootDir };
  }
  if (!sawAnyCatalog) {
    throw new Error(`Missing modeling catalog '${MODELING_PRESETS_ROOT}/${source}/catalog.json'`);
  }
  throw new Error(`Unknown ${source} preset '${itemId}'`);
}
