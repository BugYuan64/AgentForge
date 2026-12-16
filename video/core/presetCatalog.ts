import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { AssetPackPlugin } from "../contracts/plugins.js";
import { AssetRecordSchema } from "../contracts/project.js";
import { resolveContainedPath } from "./paths.js";
import { buildDefaultAssetPacks, getActiveAssetPacks } from "./pluginRegistry.js";

// Binary media becomes a project asset. Recipes are read or rendered by their dedicated tools.
export const importSources = [
  "library",
  "hdri",
  "audio",
  "materials",
  "models",
  "fonts",
  "vectors",
  "style-anchors",
] as const;
export const presetSources = [
  "hdri",
  "audio",
  "materials",
  "models",
  "fonts",
  "vectors",
  "style-anchors",
  "blender-rigs",
  "shots",
  "luts",
  "shaders",
  "image-templates",
  "manim",
  "workflows",
] as const;
export type PresetSource = (typeof presetSources)[number];
export const mapNames = [
  "baseColor",
  "normal",
  "roughness",
  "metalness",
  "ao",
  "height",
  "orm",
] as const;
export const libraryImportOptions = {
  source: z.enum(importSources),
  itemId: z.string().trim().min(1).max(120),
  relativeFile: z.string().min(1).optional(),
  assetId: z.string().min(1).max(64).optional(),
  filename: z.string().min(1).optional(),
  kind: AssetRecordSchema.shape.kind.optional(),
  map: z.enum(mapNames).optional(),
  materialId: z.string().min(1).max(120).optional(),
};
interface AssetPackOptions {
  assetPacks?: readonly AssetPackPlugin[];
}

export type LibraryImportOptions = z.infer<z.ZodObject<typeof libraryImportOptions>> &
  AssetPackOptions;

const actions: Record<PresetSource, string> = {
  hdri: "import_library_asset → hdriAssetId",
  audio: "import_library_asset → backgroundAudioAssetId / sfxCues",
  materials: "import_library_asset(source=models, materialId=id) or select a single map",
  models: "import_library_asset → modelAssetId, or render_blender_preset → transparent PNG",
  fonts: "import_library_asset → storyboard.fontAssetId / monoFontAssetId",
  vectors: "import_library_asset → blueprintAssetId or use pathData with SvgPathDraw",
  "style-anchors": "import_reference(styleAnchorId=id) or import_library_asset",
  "blender-rigs":
    "render_blender_preset for a product still, or read the bpy module with includeSource",
  shots: "apply_shot_preset",
  luts: "render_final / render_shot_preview with lutId (H.264)",
  shaders: "render_shader → image or video_clip",
  "image-templates": "render_image_template → image",
  manim: "render_manim_scene → video_clip",
  workflows: "Inspect dependencies before using optional external ComfyUI",
};

export interface ProductionPreset {
  id: string;
  name?: string;
  packId?: string;
  packName?: string;
  relativePath: string;
  license: string;
  creator?: string;
  sourceUrl?: string;
  useCases: string[];
  category?: string;
  origin?: string;
  provider?: string;
  kind?: string;
  durationSec?: number;
  loopable?: boolean;
  maps?: Partial<Record<(typeof mapNames)[number], string>>;
  parameters?: { transmission?: number; ior?: number; thickness?: number };
  bodyMaterialName?: string;
  screenMeshName?: string;
  scultaPath?: string;
  defaultProps?: Record<string, unknown>;
  defaultImageId?: string;
  defaultFontId?: string;
  width?: number;
  height?: number;
  family?: string;
  prompt?: string;
  sceneName?: string;
  transition?: string;
  models?: { name: string }[];
  undeclaredModels?: { name: string }[];
  plugins?: { cnr_id?: string; aux_id?: string; nodeTypes: string[] }[];
  sha256?: string;
  commercialSafe?: boolean;
}

export const commercialLicenses = new Set(["MIT", "Apache-2.0", "CC0-1.0", "OFL-1.1"]);

// Code licenses can cover only part of a project, e.g. a workflow with separately licensed weights.
export function isCommercialSafe(item: { license: string; commercialSafe?: boolean }) {
  return commercialLicenses.has(item.license) && item.commercialSafe !== false;
}

const builtinWorkflowPrefix = "presets/library/image-gen-templates/";
const presetLocations = new WeakMap<
  ProductionPreset,
  { packRoot: string; categoryDir?: PresetSource; builtinWorkflow: boolean }
>();

function categoryRelativePath(source: PresetSource | "library", normalizedFile: string): string {
  const prefix = `presets/${source}/`;
  return normalizedFile.startsWith(prefix) ? normalizedFile.slice(prefix.length) : normalizedFile;
}

// A catalog may use a repo-relative or category-relative path. Never accept a caller-supplied filename here.
export function presetPath(
  repoRoot: string,
  source: PresetSource | "library",
  file: string,
): string {
  const normalized = file.replaceAll("\\", "/");
  if (source === "workflows" && normalized.startsWith(builtinWorkflowPrefix)) {
    return presetPath(repoRoot, "library", normalized);
  }
  const root = resolveContainedPath(repoRoot, `presets/${source}`);
  return resolveContainedPath(root, categoryRelativePath(source, normalized));
}

export function resolveEffectiveAssetPacks(
  repoRoot: string,
  explicitPacks?: readonly AssetPackPlugin[],
): AssetPackPlugin[] {
  return (explicitPacks ?? getActiveAssetPacks(repoRoot) ?? buildDefaultAssetPacks())
    .filter((pack) => pack.enabled === true)
    .sort((a, b) => b.priority - a.priority);
}

export function resolvePackRoot(repoRoot: string, pack: AssetPackPlugin): string {
  return path.isAbsolute(pack.rootPath)
    ? path.resolve(pack.rootPath)
    : path.resolve(repoRoot, pack.rootPath);
}

export function resolvePresetFile(
  repoRoot: string,
  source: PresetSource | "library",
  preset: ProductionPreset,
  relativeFile?: string,
): string {
  const file = relativeFile ?? preset.relativePath;
  const location = presetLocations.get(preset);
  if (!location) return presetPath(repoRoot, source, file);

  const normalized = file.replaceAll("\\", "/");
  if (
    source === "workflows" &&
    location.builtinWorkflow &&
    normalized.startsWith(builtinWorkflowPrefix)
  ) {
    return resolveContainedPath(location.packRoot, normalized.slice("presets/".length));
  }
  const baseRoot = location.categoryDir
    ? resolveContainedPath(location.packRoot, location.categoryDir)
    : location.packRoot;
  return resolveContainedPath(baseRoot, categoryRelativePath(source, normalized));
}

interface PresetCatalog {
  category?: string;
  assets?: ProductionPreset[];
  license?: string;
}

function readPresetCatalog(filename: string): PresetCatalog | undefined {
  if (!fs.statSync(filename, { throwIfNoEntry: false })?.isFile()) return;
  return JSON.parse(fs.readFileSync(filename, "utf8").replace(/^\uFEFF/, "")) as PresetCatalog;
}

export function loadPresets(
  repoRoot: string,
  source: PresetSource,
  options?: AssetPackOptions,
): ProductionPreset[] {
  const items = new Map<string, ProductionPreset>();
  for (const pack of resolveEffectiveAssetPacks(repoRoot, options?.assetPacks)) {
    if (!pack.categories.includes("*") && !pack.categories.includes(source)) continue;
    const packRoot = resolvePackRoot(repoRoot, pack);
    let categoryDir: PresetSource | undefined = source;
    let catalog = readPresetCatalog(resolveContainedPath(packRoot, `${source}/catalog.json`));
    if (!catalog && pack.source === "external_pack") {
      catalog = readPresetCatalog(resolveContainedPath(packRoot, "catalog.json"));
      if (
        catalog?.category !== source &&
        !(pack.categories.length === 1 && pack.categories[0] === source)
      )
        continue;
      categoryDir = undefined;
    }
    if (!Array.isArray(catalog?.assets)) continue;
    for (const item of catalog.assets) {
      if (items.has(item.id)) continue;
      const license = item.license ?? catalog.license?.split(" / ")[0]?.trim() ?? "Unknown";
      const preset: ProductionPreset = {
        ...item,
        useCases: item.useCases ?? [],
        license,
        commercialSafe: isCommercialSafe({ license, commercialSafe: item.commercialSafe }),
        packId: pack.id,
        packName: pack.name,
      };
      presetLocations.set(preset, {
        packRoot,
        categoryDir,
        builtinWorkflow: pack.source === "builtin_presets",
      });
      items.set(preset.id, preset);
    }
  }
  return [...items.values()];
}

export function findPreset(
  repoRoot: string,
  source: PresetSource,
  itemId: string,
  options?: AssetPackOptions,
) {
  const item = loadPresets(repoRoot, source, options).find((entry) => entry.id === itemId);
  if (!item) throw new Error(`Unknown ${source} preset '${itemId}'`);
  return item;
}

export function presetInventory(repoRoot: string, options?: AssetPackOptions) {
  return presetSources.map((source) => ({
    source,
    count: loadPresets(repoRoot, source, options).length,
    action: actions[source],
  }));
}

export function searchPresets(
  repoRoot: string,
  options: AssetPackOptions & {
    source: PresetSource | "all";
    packId?: string;
    query?: string;
    itemId?: string;
    limit?: number;
    offset?: number;
    commercialSafeOnly?: boolean;
    license?: string;
    category?: string;
    hasGlb?: boolean;
    recommendedUse?: string;
    includeSource?: boolean;
  },
) {
  const { source, itemId, limit = 12, offset = 0 } = options;
  const terms = options.query?.toLowerCase().trim().split(/\s+/) ?? [];
  const sources = source === "all" ? presetSources : [source];
  const matches = sources.flatMap((category) =>
    loadPresets(repoRoot, category, options)
      .filter((item) => {
        if (options.packId && item.packId !== options.packId) return false;
        if (itemId && item.id !== itemId) return false;
        if (options.commercialSafeOnly && !item.commercialSafe) return false;
        if (options.hasGlb !== undefined && options.hasGlb !== item.relativePath.endsWith(".glb"))
          return false;
        if (options.license && item.license.toLowerCase() !== options.license.toLowerCase())
          return false;
        if (options.category && ![category, item.category, item.kind].includes(options.category))
          return false;
        const text = [
          category,
          item.id,
          item.name,
          item.creator,
          item.provider,
          item.family,
          item.category,
          item.kind,
          item.origin,
          ...(item.models ?? []).map((model) => model.name),
          ...(item.undeclaredModels ?? []).map((model) => model.name),
          ...(item.plugins ?? []).flatMap((plugin) => [
            plugin.cnr_id,
            plugin.aux_id,
            ...plugin.nodeTypes,
          ]),
          ...item.useCases,
        ]
          .join(" ")
          .toLowerCase();
        return (
          terms.every((term) => text.includes(term)) &&
          (!options.recommendedUse || text.includes(options.recommendedUse.toLowerCase()))
        );
      })
      .map((item) => ({ category, item })),
  );
  const items = matches.slice(offset, offset + limit).map(({ category, item }) => {
    const summary = {
      source: category,
      id: item.id,
      name: item.name,
      packId: item.packId,
      packName: item.packName,
      category: item.category,
      kind: item.kind,
      origin: item.origin,
      width: item.width,
      height: item.height,
      durationSec: item.durationSec,
      loopable: item.loopable,
      license: item.license,
      commercialSafe: item.commercialSafe,
      useCases: item.useCases,
      action: actions[category],
    };
    if (!itemId) return summary;
    const recipe = item.scultaPath ?? item.relativePath;
    const code =
      options.includeSource &&
      (/\.(tsx|glsl|py|html|sculta|svg)$/i.test(path.extname(recipe)) ||
        (category === "workflows" && path.extname(recipe) === ".json"))
        ? fs.readFileSync(resolvePresetFile(repoRoot, category, item, recipe), "utf8")
        : undefined;
    return { ...item, ...summary, code };
  });
  return {
    matchedCount: matches.length,
    offset,
    items,
    nextOffset: offset + items.length < matches.length ? offset + items.length : undefined,
  };
}
