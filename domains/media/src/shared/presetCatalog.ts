import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { AssetPackPlugin } from "./contracts/plugins.js";
import { AssetRecordSchema } from "./contracts/project.js";
import type { AudioEnergyCurve, ResourceDomain } from "./contracts/resourceCatalog.js";
import { PathSecurityError, resolveContainedPath } from "./paths.js";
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
  hdri: "asset_manage(import_library) → hdriAssetId",
  audio: "asset_manage(import_library) → backgroundAudioAssetId / musicTracks / sfxCues",
  materials: "asset_manage(import_library, source=models, materialId=id) or select a single map",
  models:
    "asset_manage(import_library) → modelAssetId, or modeling MCP render_studio_still → transparent PNG",
  fonts: "asset_manage(import_library) → storyboard.fontAssetId / monoFontAssetId",
  vectors: "asset_manage(import_library) → blueprintAssetId or use pathData with SvgPathDraw",
  "style-anchors": "reference_manage(import, styleAnchorId=id) or asset_manage(import_library)",
  "blender-rigs":
    "modeling MCP render_studio_still for a product still, or read the bpy module with includeSource",
  shots: "shot_code(apply_preset)",
  luts: "render_media(final | preview) with lutId (H.264)",
  shaders: "media_produce(shader) → image or video_clip",
  "image-templates": "media_produce(image_template) → image",
  manim: "media_produce(manim) → video_clip",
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
  summary?: string;
  whyGood?: string;
  tags?: string[];
  tagsZh?: string[];
  domains?: ResourceDomain[];
  previewImage?: string;
  bpm?: number;
  mood?: string[];
  energyCurve?: AudioEnergyCurve;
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

const modelingPresetCategories = new Set<string>(["models", "materials", "hdri", "blender-rigs"]);

function categoryRelativePath(source: PresetSource | "library", normalizedFile: string): string {
  for (const prefix of [
    `domains/modeling/presets/${source}/`,
    `domains/media/presets/${source}/`,
    `presets/${source}/`,
  ]) {
    if (normalizedFile.startsWith(prefix)) return normalizedFile.slice(prefix.length);
  }
  return normalizedFile;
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
  const baseDir = modelingPresetCategories.has(source)
    ? `domains/modeling/presets/${source}`
    : `domains/media/presets/${source}`;
  const root = resolveContainedPath(repoRoot, baseDir);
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

// Keep CJK phrases together while splitting words at punctuation and script boundaries.
const cjkRun = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;
const searchWords = /[\p{L}\p{N}\p{M}]+/gu;
const normalizeSearchText = (text: string) => text.normalize("NFKC").trim().toLowerCase();

function tokenizeSearch(text: string): string[] {
  return text.replace(cjkRun, " $& ").match(searchWords) ?? [];
}

function cjkBigrams(text: string): string[] {
  return [...text.matchAll(cjkRun)].flatMap(([run]) => {
    const characters = [...run];
    return characters.slice(1).map((character, index) => characters[index] + character);
  });
}

export function createResourceQuery(query?: string, splitOnPunctuation = true) {
  const phrase = normalizeSearchText(query ?? "");
  const words = splitOnPunctuation ? tokenizeSearch(phrase) : phrase.split(/\s+/).filter(Boolean);
  const terms = [...new Set(words)].map((text) => ({ text, bigrams: cjkBigrams(text) }));
  if (!terms.length) return undefined;

  return (fields: ReadonlyArray<readonly [number, ...(string | undefined)[]]>) => {
    const scores = terms.map(() => 0);
    const secondary = terms.map(() => 0);
    let phraseScore = 0;
    for (const [weight, ...values] of fields) {
      const tierBest = terms.map(() => 0);
      for (const value of values) {
        if (typeof value !== "string") continue;
        const text = normalizeSearchText(value);
        const fieldWords = tokenizeSearch(text);
        const bigrams = cjkBigrams(text);
        if (terms.length > 1 && text === phrase) phraseScore = Math.max(phraseScore, weight * 4);
        for (const [index, term] of terms.entries()) {
          let score = 0;
          if (text === term.text) score = weight * 4;
          else if (fieldWords.includes(term.text)) score = weight * 3;
          else if (text.includes(term.text)) score = weight * 2;
          else if (
            term.bigrams.length > 0 &&
            term.bigrams.every((bigram) => bigrams.includes(bigram))
          )
            score = weight;
          if (score > 0) {
            if (score > (scores[index] ?? 0)) {
              if ((scores[index] ?? 0) > 0) {
                secondary[index] = Math.min(
                  weight,
                  (secondary[index] ?? 0) + Math.max(1, Math.floor((scores[index] ?? 0) * 0.1)),
                );
              }
              scores[index] = score;
            } else if (score > (tierBest[index] ?? 0) || (tierBest[index] ?? 0) > 0) {
              secondary[index] = Math.min(
                12,
                (secondary[index] ?? 0) + Math.max(1, Math.floor(score * 0.08)),
              );
            }
            tierBest[index] = Math.max(tierBest[index] ?? 0, score);
          }
        }
      }
    }
    return scores.every((score) => score > 0)
      ? scores.reduce((sum, score, index) => sum + score + (secondary[index] ?? 0), phraseScore)
      : undefined;
  };
}

function resolvePresetSearchPreview(
  repoRoot: string,
  source: PresetSource,
  item: ProductionPreset,
) {
  const image = item.previewImage?.replaceAll("\\", "/");
  if (!image || /[. ](?:\/|$)|[<>"|?*\x00-\x1f]/.test(image)) return undefined;
  try {
    const filename = resolvePresetFile(repoRoot, source, item, image);
    return fs.statSync(filename, { throwIfNoEntry: false })?.isFile() ? filename : undefined;
  } catch (error) {
    if (
      !(error instanceof PathSecurityError) &&
      (error as NodeJS.ErrnoException).code !== "ENOTDIR"
    )
      throw error;
    return undefined;
  }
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
    includePreview?: boolean;
    domain?: ResourceDomain;
    mood?: string;
  },
) {
  const { source, itemId, limit = 12, offset = 0 } = options;
  const scoreQuery = createResourceQuery(options.query);
  const mood = normalizeSearchText(options.mood ?? "");
  const sources = source === "all" ? presetSources : [source];
  const matches: { category: PresetSource; item: ProductionPreset; score: number }[] = [];
  for (const category of sources) {
    for (const item of loadPresets(repoRoot, category, options)) {
      if (options.packId && item.packId !== options.packId) continue;
      if (itemId && item.id !== itemId) continue;
      if (options.commercialSafeOnly && !item.commercialSafe) continue;
      if (options.hasGlb !== undefined && options.hasGlb !== item.relativePath.endsWith(".glb"))
        continue;
      if (options.license && item.license.toLowerCase() !== options.license.toLowerCase()) continue;
      if (options.category && ![category, item.category, item.kind].includes(options.category))
        continue;
      if (options.domain && !item.domains?.includes(options.domain)) continue;
      if (mood && !item.mood?.some((value) => normalizeSearchText(value).includes(mood))) continue;
      const standard = [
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
          ...(plugin.nodeTypes ?? []),
        ]),
      ];
      if (options.recommendedUse) {
        const text = [category, item.id, item.name, ...standard, ...item.useCases].join(" ");
        if (!text.toLowerCase().includes(options.recommendedUse.toLowerCase())) continue;
      }
      const score = scoreQuery?.([
        [12, item.id, ...(item.tags ?? []), ...(item.tagsZh ?? [])],
        [6, item.name, item.summary, item.whyGood, ...item.useCases, ...(item.mood ?? [])],
        [3, category, ...standard],
      ]);
      if (scoreQuery && score === undefined) continue;
      matches.push({ category, item, score: score ?? 0 });
    }
  }
  if (scoreQuery) {
    matches.sort(
      (a, b) =>
        b.score - a.score ||
        a.category.localeCompare(b.category) ||
        a.item.id.localeCompare(b.item.id),
    );
  }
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
      summary: item.summary,
      whyGood: item.whyGood,
      tagsZh: item.tagsZh,
      domains: item.domains,
      bpm: item.bpm,
      mood: item.mood,
      energyCurve: item.energyCurve,
      previewImage: item.previewImage,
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
    const previewAbsolutePath = options.includePreview
      ? resolvePresetSearchPreview(repoRoot, category, item)
      : undefined;
    return { ...item, ...summary, code, ...(previewAbsolutePath && { previewAbsolutePath }) };
  });
  return {
    matchedCount: matches.length,
    offset,
    items,
    nextOffset: offset + items.length < matches.length ? offset + items.length : undefined,
  };
}
