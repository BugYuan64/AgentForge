import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  getActiveAssetPacks,
  type RuntimeAssetPackRef,
} from "../../../platform/config/runtimeContext.js";
import { PlatformPathError, resolveContainedPlatformPath } from "../../../platform/core/paths.js";

export type GamePresetCategory = "rigs" | "systems" | "ui" | "shaders" | "test-harnesses";

export const GAME_PRESETS_ROOT = "domains/game/presets" as const;
const GAME_PRESET_CATEGORIES: readonly GamePresetCategory[] = [
  "rigs",
  "systems",
  "ui",
  "shaders",
  "test-harnesses",
];
const BUILTIN_PACK_ID = "builtin-game-presets";

export const GamePresetItemSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1).optional(),
    relativePath: z.string().min(1),
    license: z.string().min(1).optional(),
    dimension: z.enum(["2d", "3d", "shared"]).optional(),
    engineId: z.enum(["godot4", "web_h5", "shared"]).optional(),
    sha256: z
      .string()
      .regex(/^[a-f0-9]{64}$/i)
      .optional(),
    summary: z.string().optional(),
    useCases: z.array(z.string()).optional(),
    tagsZh: z.array(z.string()).optional(),
    installTarget: z.string().min(1).optional(),
    packId: z.string().optional(),
    packRoot: z.string().optional(),
  })
  .passthrough();

export const GamePresetCatalogSchema = z
  .object({ assets: z.array(GamePresetItemSchema).default([]) })
  .passthrough();

export type GamePresetItem = z.infer<typeof GamePresetItemSchema>;
export type ListedGamePreset = GamePresetItem & { category: GamePresetCategory };

interface GamePresetPackOptions {
  assetPacks?: readonly RuntimeAssetPackRef[];
  engineId?: "godot4" | "web_h5" | "all";
}

interface GamePresetReadinessOptions {
  verifyChecksum?: boolean;
}

const OTHER_DOMAIN_ROOT_RE = /(?:^|\/)domains\/(?:video|modeling|image)(?:\/|$)/i;
const GODOT_INCOMPATIBLE_EXTS = new Set([".glsl", ".wgsl", ".js", ".mjs", ".ts", ".tsx", ".html"]);
const WEB_H5_INCOMPATIBLE_EXTS = new Set([".gd", ".tscn", ".tres", ".gdshader"]);

function isGameCompatiblePack(
  pack: RuntimeAssetPackRef,
  builtinRoot: string,
  repoRoot: string,
): boolean {
  if (pack.id === BUILTIN_PACK_ID) return true;
  if (path.relative(builtinRoot, path.resolve(repoRoot, pack.rootPath)) === "") return true;
  const tags = pack.tags ?? [];
  const domainTags = tags.filter((tag) => tag.startsWith("domain:"));
  if (domainTags.length > 0) {
    return domainTags.includes("domain:game") || domainTags.includes("domain:shared");
  }
  const normalizedRoot = pack.rootPath.replaceAll("\\", "/");
  return !OTHER_DOMAIN_ROOT_RE.test(normalizedRoot);
}

function isPresetCompatibleWithEngine(
  item: GamePresetItem,
  engineId: "godot4" | "web_h5" | "all" | undefined,
): boolean {
  const effectiveEngine = engineId ?? "all";
  if (effectiveEngine === "all") return true;
  if (item.engineId && item.engineId !== "shared" && item.engineId !== effectiveEngine) {
    return false;
  }
  const ext = path.extname(item.relativePath).toLowerCase();
  if (effectiveEngine === "godot4" && GODOT_INCOMPATIBLE_EXTS.has(ext)) return false;
  if (effectiveEngine === "web_h5" && WEB_H5_INCOMPATIBLE_EXTS.has(ext)) return false;
  return true;
}

export function resolveGamePackRoots(
  repoRoot: string,
  category: GamePresetCategory,
  overridePacks?: readonly RuntimeAssetPackRef[],
): Array<{ id: string; rootDir: string }> {
  const packs = overridePacks ?? getActiveAssetPacks(repoRoot) ?? [];
  const builtinRoot = resolveContainedPlatformPath(repoRoot, GAME_PRESETS_ROOT);
  const isBuiltinPack = (pack: RuntimeAssetPackRef) =>
    pack.id === BUILTIN_PACK_ID ||
    path.relative(builtinRoot, path.resolve(repoRoot, pack.rootPath)) === "";
  const builtinDisabled = packs.some((pack) => !pack.enabled && isBuiltinPack(pack));
  const enabledPacks = packs
    .filter(
      (pack) =>
        pack.enabled &&
        isGameCompatiblePack(pack, builtinRoot, repoRoot) &&
        (pack.categories.includes("*") || pack.categories.includes(category)),
    )
    .sort((a, b) => b.priority - a.priority);

  const roots: Array<{ id: string; rootDir: string }> = [];
  for (const pack of enabledPacks) {
    if (builtinDisabled && isBuiltinPack(pack)) continue;
    const rootDir = path.isAbsolute(pack.rootPath)
      ? path.resolve(pack.rootPath)
      : resolveContainedPlatformPath(repoRoot, pack.rootPath);
    const catalog = resolveContainedPlatformPath(rootDir, `${category}/catalog.json`);
    if (fs.statSync(catalog, { throwIfNoEntry: false })?.isFile()) {
      roots.push({ id: pack.id, rootDir });
    }
  }
  if (!packs.some(isBuiltinPack)) {
    roots.push({ id: BUILTIN_PACK_ID, rootDir: builtinRoot });
  }
  return roots;
}

function* readGamePresets(
  repoRoot: string,
  category: GamePresetCategory,
  options?: GamePresetPackOptions,
): Generator<ListedGamePreset> {
  const seen = new Set<string>();
  for (const { id: packId, rootDir } of resolveGamePackRoots(
    repoRoot,
    category,
    options?.assetPacks,
  )) {
    const catalogPath = resolveContainedPlatformPath(rootDir, `${category}/catalog.json`);
    if (!fs.statSync(catalogPath, { throwIfNoEntry: false })?.isFile()) continue;
    const raw: unknown = JSON.parse(fs.readFileSync(catalogPath, "utf8").replace(/^\uFEFF/, ""));
    const parsed = GamePresetCatalogSchema.safeParse(raw);
    if (!parsed.success) {
      throw new Error(`Invalid game preset catalog '${catalogPath}': ${parsed.error.message}`);
    }
    for (const item of parsed.data.assets) {
      if (!isPresetCompatibleWithEngine(item, options?.engineId)) continue;
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      yield { ...item, category, packId, packRoot: rootDir };
    }
  }
}

export function listGamePresets(
  repoRoot: string,
  category?: GamePresetCategory,
  options?: GamePresetPackOptions,
): ListedGamePreset[] {
  const categories = category === undefined ? GAME_PRESET_CATEGORIES : [category];
  return categories.flatMap((entry) => [...readGamePresets(repoRoot, entry, options)]);
}

export function findGamePreset(
  repoRoot: string,
  category: GamePresetCategory,
  id: string,
  options?: GamePresetPackOptions,
): ListedGamePreset {
  for (const item of readGamePresets(repoRoot, category, options)) {
    if (item.id === id) return item;
  }
  throw new Error(`Unknown ${category} game preset '${id}'`);
}

export interface GamePresetReadiness {
  id: string;
  category: GamePresetCategory;
  packId?: string;
  license?: string;
  primaryPath?: string;
  ready: boolean;
  missingFiles: string[];
  checksumVerified?: boolean;
  reason?: string;
}

export function inspectGamePresetReadiness(
  repoRoot: string,
  category: GamePresetCategory,
  item: GamePresetItem,
  options?: GamePresetReadinessOptions,
): GamePresetReadiness {
  let primaryPath: string | undefined;
  try {
    const baseRoot = item.packRoot
      ? resolveContainedPlatformPath(item.packRoot, category)
      : resolveContainedPlatformPath(repoRoot, `${GAME_PRESETS_ROOT}/${category}`);
    const relativePath = item.relativePath.replaceAll("\\", "/");
    const prefixes = [`${GAME_PRESETS_ROOT}/${category}/`, `presets/${category}/`, `${category}/`];
    const prefix = prefixes.find((entry) => relativePath.startsWith(entry));
    primaryPath = resolveContainedPlatformPath(baseRoot, relativePath.slice(prefix?.length ?? 0));
  } catch (error) {
    if (!(error instanceof PlatformPathError)) throw error;
  }

  const stats = primaryPath ? fs.statSync(primaryPath, { throwIfNoEntry: false }) : undefined;
  const result: GamePresetReadiness = {
    id: item.id,
    category,
    packId: item.packId,
    license: item.license,
    primaryPath,
    ready: false,
    missingFiles: [],
  };
  if (!primaryPath || !stats?.isFile() || stats.size === 0) {
    result.missingFiles.push(item.relativePath);
    result.reason = `Primary file is missing, empty, or invalid: ${item.relativePath}`;
  } else if (options?.verifyChecksum && item.sha256) {
    const checksum = createHash("sha256").update(fs.readFileSync(primaryPath)).digest("hex");
    result.checksumVerified = checksum === item.sha256.toLowerCase();
    if (!result.checksumVerified)
      result.reason = `SHA-256 checksum mismatch for ${item.relativePath}`;
  }
  result.ready = result.reason === undefined;
  return result;
}

export function matchesGamePresetQuery(item: GamePresetItem, query: string): boolean {
  const text = [
    item.id,
    item.name,
    item.relativePath,
    item.dimension,
    item.summary,
    ...(item.useCases ?? []),
    ...(item.tagsZh ?? []),
  ]
    .join(" ")
    .toLowerCase();
  return text.includes(query.trim().toLowerCase());
}

export type GameCatalogInventoryEntry = ListedGamePreset & GamePresetReadiness;

export interface GameCatalogInventory {
  generatedAt: string;
  categories: readonly GamePresetCategory[];
  rigs: GameCatalogInventoryEntry[];
  systems: GameCatalogInventoryEntry[];
  ui: GameCatalogInventoryEntry[];
  shaders: GameCatalogInventoryEntry[];
  testHarnesses: GameCatalogInventoryEntry[];
  summary: { totalReady: number };
}

export function buildGameCatalogInventory(
  repoRoot: string,
  options?: GamePresetPackOptions &
    GamePresetReadinessOptions & {
      query?: string;
      includeUnready?: boolean;
      maxPerCategory?: number;
    },
): GameCatalogInventory {
  const maxPerCategory = Math.max(0, options?.maxPerCategory ?? 40);
  const query = options?.query ?? "";
  const listEntries = (category: GamePresetCategory): GameCatalogInventoryEntry[] =>
    listGamePresets(repoRoot, category, options)
      .filter((item) => matchesGamePresetQuery(item, query))
      .map((item) => ({
        ...item,
        ...inspectGamePresetReadiness(repoRoot, category, item, options),
      }))
      .filter((entry) => options?.includeUnready || entry.ready)
      .slice(0, maxPerCategory);

  const rigs = listEntries("rigs");
  const systems = listEntries("systems");
  const ui = listEntries("ui");
  const shaders = listEntries("shaders");
  const testHarnesses = listEntries("test-harnesses");
  return {
    generatedAt: new Date().toISOString(),
    categories: [...GAME_PRESET_CATEGORIES],
    rigs,
    systems,
    ui,
    shaders,
    testHarnesses,
    summary: {
      totalReady: [...rigs, ...systems, ...ui, ...shaders, ...testHarnesses].filter(
        (entry) => entry.ready,
      ).length,
    },
  };
}
