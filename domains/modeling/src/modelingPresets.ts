import fs from "node:fs";
import { resolveContainedPlatformPath } from "../../../platform/core/paths.js";

export type ModelingPresetSource = "models" | "materials" | "hdri" | "blender-rigs";

export interface ModelingPresetItem {
  id: string;
  name?: string;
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
  return normalized;
}

export function resolveModelingPresetFile(
  repoRoot: string,
  source: ModelingPresetSource,
  item: Pick<ModelingPresetItem, "relativePath">,
  file = item.relativePath,
): string {
  const root = resolveContainedPlatformPath(repoRoot, `${MODELING_PRESETS_ROOT}/${source}`);
  return resolveContainedPlatformPath(root, stripCategoryPrefix(source, file));
}

export function findModelingPreset(
  repoRoot: string,
  source: ModelingPresetSource,
  itemId: string,
): ModelingPresetItem {
  const catalogPath = resolveContainedPlatformPath(
    repoRoot,
    `${MODELING_PRESETS_ROOT}/${source}/catalog.json`,
  );
  if (!fs.existsSync(catalogPath)) {
    throw new Error(`Missing modeling catalog '${MODELING_PRESETS_ROOT}/${source}/catalog.json'`);
  }
  const parsed = JSON.parse(
    fs.readFileSync(catalogPath, "utf8").replace(/^\uFEFF/, ""),
  ) as ModelingPresetCatalog;
  const item = parsed.assets?.find((entry) => entry.id === itemId);
  if (!item) throw new Error(`Unknown ${source} preset '${itemId}'`);
  return item;
}
