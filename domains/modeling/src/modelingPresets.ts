import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  getActiveAssetPacks,
  type RuntimeAssetPackRef,
} from "../../../platform/config/runtimeContext.js";
import { PlatformPathError, resolveContainedPlatformPath } from "../../../platform/core/paths.js";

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
    resolution: z.string().optional(),
    defaultUvScaleMeters: z.number().positive().optional(),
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
  if (!roots.some(({ rootDir }) => path.relative(rootDir, builtinRoot) === "")) {
    const builtinExplicitlyDisabled = activePacks?.some(
      (pack) =>
        !pack.enabled &&
        path.relative(
          path.isAbsolute(pack.rootPath)
            ? pack.rootPath
            : resolveContainedPlatformPath(repoRoot, pack.rootPath),
          builtinRoot,
        ) === "",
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
  return resolveActiveBlenderRigsDirOrNull(repoRoot, overridePacks) ?? "";
}

export function resolveActiveBlenderRigsDirOrNull(
  repoRoot: string,
  overridePacks?: readonly RuntimeAssetPackRef[],
): string | undefined {
  const roots = resolveModelingPackRoots(repoRoot, "blender-rigs", overridePacks);
  for (const { rootDir } of roots) {
    const dir = path.join(rootDir, "blender-rigs");
    if (fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) return dir;
  }
  const builtinRoot = resolveContainedPlatformPath(repoRoot, MODELING_PRESETS_ROOT);
  if (roots.some(({ rootDir }) => path.relative(rootDir, builtinRoot) === "")) {
    return resolveContainedPlatformPath(builtinRoot, "blender-rigs");
  }
  return undefined;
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

export interface ModelingPresetReadiness {
  id: string;
  source: ModelingPresetSource;
  ready: boolean;
  packId?: string;
  origin?: string;
  license?: string;
  resolution?: string;
  primaryPath?: string;
  availableChannels: string[];
  missingFiles: string[];
  checksumVerified?: boolean;
  reason?: string;
}

function resolvePresetPathForInspection(
  repoRoot: string,
  source: ModelingPresetSource,
  item: ModelingPresetItem,
  file: string,
): string | undefined {
  try {
    return resolveModelingPresetFile(repoRoot, source, item, file);
  } catch (error) {
    if (error instanceof PlatformPathError) return undefined;
    throw error;
  }
}

function isNonEmptyFile(file: string | undefined): boolean {
  if (!file) return false;
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  return !!stat?.isFile() && stat.size > 0;
}

export function inspectModelingPresetReadiness(
  repoRoot: string,
  source: ModelingPresetSource,
  item: ModelingPresetItem,
  options?: { verifyChecksum?: boolean },
): ModelingPresetReadiness {
  const primaryPath = resolvePresetPathForInspection(repoRoot, source, item, item.relativePath);
  const missingFiles = new Set<string>();
  const availableChannels: string[] = [];
  let reason: string | undefined;
  let checksumVerified: boolean | undefined;
  if (!primaryPath || !isNonEmptyFile(primaryPath)) {
    missingFiles.add(item.relativePath);
    reason = `Primary file is missing, empty, or invalid: ${item.relativePath}`;
  } else if (options?.verifyChecksum && item.sha256) {
    const checksum = createHash("sha256").update(fs.readFileSync(primaryPath)).digest("hex");
    checksumVerified = checksum === item.sha256.toLowerCase();
    if (!checksumVerified) reason = `SHA-256 checksum mismatch for ${item.relativePath}`;
  }

  for (const [channel, file] of Object.entries(item.maps ?? {})) {
    if (file === undefined) continue;
    const mapPath = resolvePresetPathForInspection(repoRoot, source, item, file);
    if (isNonEmptyFile(mapPath)) {
      availableChannels.push(channel);
    } else {
      missingFiles.add(file || channel);
      reason ??= `Declared texture map is missing, empty, or invalid: ${channel}`;
    }
  }

  return {
    id: item.id,
    source,
    ready: reason === undefined,
    packId: item.packId,
    origin: item.origin,
    license: item.license,
    resolution: item.resolution,
    primaryPath,
    availableChannels,
    missingFiles: [...missingFiles],
    checksumVerified,
    reason,
  };
}

export interface ModelingCatalogInventoryEntry {
  id: string;
  name?: string;
  source: ModelingPresetSource;
  origin?: string;
  license?: string;
  resolution?: string;
  packId?: string;
  ready: boolean;
  availableChannels: string[];
  primaryPath?: string;
  defaultUvScaleMeters?: number;
  useCases?: string[];
  summary?: string;
}

export interface ModelingCatalogInventory {
  generatedAt: string;
  sources: ModelingPresetSource[];
  hdri: ModelingCatalogInventoryEntry[];
  materials: ModelingCatalogInventoryEntry[];
  models: ModelingCatalogInventoryEntry[];
  blenderRigs: ModelingCatalogInventoryEntry[];
  summary: {
    totalReady: number;
    photographicHdriCount: number;
    scannedMaterialCount: number;
  };
}

function presetOriginPriority(origin: string | undefined): number {
  return origin === "photographic" || origin === "download" ? 1 : 0;
}

export function buildModelingCatalogInventory(
  repoRoot: string,
  options?: {
    assetPacks?: readonly RuntimeAssetPackRef[];
    query?: string;
    includeUnready?: boolean;
    maxPerCategory?: number;
  },
): ModelingCatalogInventory {
  const query = options?.query ?? "";
  const maxPerCategory = Math.max(0, options?.maxPerCategory ?? 40);
  const listEntries = (source: ModelingPresetSource): ModelingCatalogInventoryEntry[] => {
    const items = listModelingPresets(repoRoot, source, options)
      .filter((item) => matchesModelingPresetQuery(item, query))
      .sort((a, b) => presetOriginPriority(b.origin) - presetOriginPriority(a.origin));
    const entries = items.map((item) => {
      const { ready, primaryPath, availableChannels } = inspectModelingPresetReadiness(
        repoRoot,
        source,
        item,
      );
      return {
        id: item.id,
        name: item.name,
        source,
        origin: item.origin,
        license: item.license,
        resolution: item.resolution,
        packId: item.packId,
        ready,
        availableChannels,
        primaryPath,
        defaultUvScaleMeters: item.defaultUvScaleMeters,
        useCases: item.useCases,
        summary: item.summary,
      };
    });
    return entries
      .filter((entry) => options?.includeUnready || entry.ready)
      .slice(0, maxPerCategory);
  };

  const hdri = listEntries("hdri");
  const materials = listEntries("materials");
  const models = listEntries("models");
  const blenderRigs = listEntries("blender-rigs");
  return {
    generatedAt: new Date().toISOString(),
    sources: ["hdri", "materials", "models", "blender-rigs"],
    hdri,
    materials,
    models,
    blenderRigs,
    summary: {
      totalReady: [...hdri, ...materials, ...models, ...blenderRigs].filter((entry) => entry.ready)
        .length,
      photographicHdriCount: hdri.filter((entry) => entry.ready && entry.origin === "photographic")
        .length,
      scannedMaterialCount: materials.filter((entry) => entry.ready && entry.origin === "download")
        .length,
    },
  };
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
