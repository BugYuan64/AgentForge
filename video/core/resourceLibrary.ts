import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { AssetPackPlugin } from "../contracts/plugins.js";
import type { AssetRecord, ProjectState } from "../contracts/project.js";
import { probeAudioDurationSec } from "./audio.js";
import type { IVideoWorkspace } from "./interfaces.js";
import { embedMaterial } from "./modelMaterial.js";
import { normalizeSafeRelativePath, PathSecurityError, resolveContainedPath } from "./paths.js";
import {
  findPreset,
  isCommercialSafe,
  type LibraryImportOptions,
  loadPresets,
  type PresetSource,
  presetInventory,
  resolveEffectiveAssetPacks,
  resolvePackRoot,
  resolvePresetFile,
} from "./presetCatalog.js";

interface LibraryOptions {
  assetPacks?: readonly AssetPackPlugin[];
}

export interface ResourceLibrarySearchOptions extends LibraryOptions {
  category?: string;
  query?: string;
  recommendedUse?: string;
  license?: string;
  commercialSafeOnly?: boolean;
  hasGlb?: boolean;
  limit?: number;
  offset?: number;
  itemId?: string;
}

export interface ResourceLibrarySummaryItem {
  rank: number;
  id: string;
  category: string;
  title: string;
  creator: string;
  modelOrigin: string;
  license: string;
  commercialSafe: boolean;
  priorityScore: number;
  recommendedUse: string;
  entryPoint: string;
  previewImage?: string;
  relativeDir: string;
  packId?: string;
  packName?: string;
  installed?: boolean;
  recording?: {
    libraryItemId: string;
    clean?: boolean;
    frameMode?: "renderAt" | "realtime";
    built?: boolean;
    waitForSelector?: string;
  };
  glbFiles: string[];
  svgFiles: string[];
  browserQa?: { mode?: string; passed?: boolean | null };
  notes?: string;
}

type ImportableFiles = Pick<ResourceLibrarySummaryItem, "glbFiles" | "svgFiles">;
type LibraryProject = Omit<
  ResourceLibrarySummaryItem,
  | keyof ImportableFiles
  | "commercialSafe"
  | "priorityScore"
  | "recommendedUse"
  | "notes"
  | "packId"
  | "packName"
  | "installed"
> & {
  commercialSafe?: boolean;
  priorityScore: { total: number };
  videoCreatorIntegration: { recommendedUse: string; notes?: string };
  tags?: string[];
  techStack?: string[];
};
type PackedLibraryProject = LibraryProject &
  Required<Pick<ResourceLibrarySummaryItem, "packId" | "packName">>;

interface LibraryCatalog {
  projects: LibraryProject[];
  totalProjects?: number;
}

const libraryLocations = new WeakMap<
  PackedLibraryProject,
  { root: string; source: AssetPackPlugin["source"] }
>();
const libraryCache = new Map<string, { mtimeMs: number; catalog: LibraryCatalog | undefined }>();
const rasterPreview = /\.(png|jpe?g|webp)$/i;

function readCatalog<T>(filename: string): T {
  return JSON.parse(fs.readFileSync(filename, "utf8").replace(/^\uFEFF/, "")) as T;
}

function readLibraryCatalog(root: string): LibraryCatalog | undefined {
  const filename = resolveContainedPath(root, "catalog.json");
  const stat = fileStat(filename);
  if (!stat?.isFile()) {
    libraryCache.delete(filename);
    return undefined;
  }
  const cached = libraryCache.get(filename);
  if (cached?.mtimeMs === stat.mtimeMs) return cached.catalog;
  const parsed = readCatalog<LibraryCatalog | null>(filename);
  const catalog = Array.isArray(parsed?.projects) ? parsed : undefined;
  libraryCache.set(filename, { mtimeMs: stat.mtimeMs, catalog });
  return catalog;
}

function loadLibrary(repoRoot: string, options?: LibraryOptions) {
  const projects = new Map<string, PackedLibraryProject>();
  const catalogs: LibraryCatalog[] = [];
  for (const pack of resolveEffectiveAssetPacks(repoRoot, options?.assetPacks)) {
    if (!pack.categories.includes("*") && !pack.categories.includes("library")) continue;
    // The built-in production pack's wildcard overlaps the dedicated showcase registration.
    if (pack.source === "builtin_presets" && pack.id === "builtin-production-presets") continue;
    let root = resolvePackRoot(repoRoot, pack);
    if (!fileStat(root)?.isDirectory()) continue;
    let catalog = readLibraryCatalog(root);
    if (!catalog) {
      root = resolveContainedPath(root, "library");
      catalog = readLibraryCatalog(root);
    }
    if (!catalog) continue;
    catalogs.push(catalog);
    for (const entry of catalog.projects) {
      if (typeof entry?.id !== "string") continue;
      const key = entry.id.toLowerCase();
      if (projects.has(key)) continue;
      const project = { ...entry, packId: pack.id, packName: pack.name };
      libraryLocations.set(project, { root, source: pack.source });
      projects.set(key, project);
    }
  }
  const soleCatalog = catalogs.length === 1 ? catalogs[0] : undefined;
  return {
    projects: [...projects.values()],
    totalProjects:
      soleCatalog?.projects.length === projects.size
        ? (soleCatalog.totalProjects ?? projects.size)
        : projects.size,
  };
}

function selectLibraryProject(projects: PackedLibraryProject[], itemId: string) {
  const key = itemId.trim().toLowerCase();
  const item =
    projects.find(({ id }) => id.toLowerCase() === key) ??
    projects.find(
      ({ rank, id }) =>
        (/^\d+$/.test(key) && Number(key) === rank) ||
        id.toLowerCase().replace(/^\d+-/, "") === key,
    );
  if (!item) throw new Error(`Unknown library item '${itemId}'`);
  return item;
}

export function findLibraryProject(repoRoot: string, itemId: string, options?: LibraryOptions) {
  return selectLibraryProject(loadLibrary(repoRoot, options).projects, itemId);
}

export function resolveLibraryEntryFile(repoRoot: string, item: { entryPoint: string }): string {
  const location = libraryLocations.get(item as PackedLibraryProject);
  if (location) {
    return resolveContainedPath(location.root, libraryRelativePath(item.entryPoint));
  }
  return resolveContainedPath(
    resolveContainedPath(repoRoot, "presets/library"),
    libraryRelativePath(item.entryPoint),
  );
}

// Standalone Three.js tours have a single presentation canvas surrounded by a web UI.
export const cleanSceneCanvases: Record<string, string> = {
  "02-methalox-engine-tour": "canvas#model",
  "03-kunlun-cloud-palace": "canvas#world",
  "36-jelly-pufferfish-astra": "canvas#studio",
};

const recordingOptions = z.object({
  clean: z.boolean(),
  frameMode: z.enum(["renderAt", "realtime"]),
  waitForSelector: z.string().min(1).max(120).optional(),
});

export function builtScene(repoRoot: string, id: string) {
  const root = resolveContainedPath(repoRoot, `.local/vite-scenes/${id}`);
  const entry = resolveContainedPath(root, "dist/index.html");
  if (!fs.statSync(entry, { throwIfNoEntry: false })?.isFile()) return;
  const config = resolveContainedPath(root, "recording.json");
  const options = fs.existsSync(config)
    ? recordingOptions.parse(readCatalog(config))
    : { clean: false, frameMode: "realtime" as const };
  return { entry, options };
}

function discoverFiles(directory: string): ImportableFiles {
  const glbFiles: string[] = [];
  const svgFiles: string[] = [];
  function walk(relativeDir: string): void {
    const target = resolveContainedPath(directory, relativeDir);
    if (!fileStat(target)?.isDirectory()) return;
    for (const entry of fs.readdirSync(target, { withFileTypes: true })) {
      const relativeFile = `${relativeDir}/${entry.name}`;
      if (entry.isDirectory()) {
        walk(relativeFile);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (ext === ".glb" || ext === ".gltf") glbFiles.push(relativeFile);
        if (ext === ".svg") svgFiles.push(relativeFile);
      }
    }
  }
  walk("source");
  return { glbFiles: glbFiles.sort(), svgFiles: svgFiles.sort() };
}

function safeFilePath(relativePath: string): string {
  const normalized = normalizeSafeRelativePath(relativePath);
  if (normalized.split("/").some((segment) => /[. ]$|[<>"|?*\x00-\x1f]/.test(segment))) {
    throw new PathSecurityError("Invalid file path");
  }
  return normalized;
}

function libraryRelativePath(relativePath: string): string {
  return safeFilePath(relativePath.replaceAll("\\", "/").replace(/^presets\/library\//i, ""));
}

function libraryProjectDir(project: PackedLibraryProject): string {
  return resolveContainedPath(
    libraryLocations.get(project)!.root,
    libraryRelativePath(project.relativeDir),
  );
}

function installedLibraryProjectDir(project: PackedLibraryProject): string | undefined {
  if (!project.relativeDir) return undefined;
  try {
    const directory = libraryProjectDir(project);
    return fileStat(directory)?.isDirectory() ? directory : undefined;
  } catch (error) {
    if (!(error instanceof PathSecurityError)) throw error;
    return undefined;
  }
}

function fileStat(filename: string) {
  try {
    return fs.statSync(filename, { throwIfNoEntry: false });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOTDIR") throw error;
    return undefined;
  }
}

export function searchResourceLibrary(
  repoRoot: string,
  options: ResourceLibrarySearchOptions = {},
) {
  const { projects, totalProjects } = loadLibrary(repoRoot, options);
  const query = options.query?.trim().toLowerCase();
  const category = options.category?.trim().toLowerCase();
  const license = options.license?.trim().toLowerCase();
  const use = options.recommendedUse?.trim().toLowerCase();
  const requestedLimit = options.limit ?? 12;
  const limit = Number.isNaN(requestedLimit)
    ? 12
    : Math.max(0, Math.min(40, Math.trunc(requestedLimit)));
  let matchedCount = 0;
  const items: ResourceLibrarySummaryItem[] = [];
  const offset = options.offset ?? 0;
  const selected =
    options.itemId && projects.length ? selectLibraryProject(projects, options.itemId) : undefined;
  for (const project of projects) {
    if (selected && project !== selected) continue;
    const { recommendedUse = "", notes } = project.videoCreatorIntegration ?? {};
    const commercialSafe = isCommercialSafe(project);
    if (category && category !== project.category?.toLowerCase()) continue;
    if (license && license !== project.license?.toLowerCase()) continue;
    if (use && use !== recommendedUse.toLowerCase()) continue;
    if (options.commercialSafeOnly && !commercialSafe) continue;
    if (
      query &&
      ![
        project.id,
        project.title,
        project.creator,
        project.category,
        project.modelOrigin,
        recommendedUse,
        notes,
        ...(project.tags ?? []),
        ...(project.techStack ?? []),
      ].some((field) => field?.toLowerCase().includes(query))
    )
      continue;
    const withinPage = matchedCount >= offset && items.length < limit;
    const shouldDiscover = options.hasGlb !== undefined || withinPage;
    const directory = shouldDiscover ? installedLibraryProjectDir(project) : undefined;
    const importable = directory ? discoverFiles(directory) : { glbFiles: [], svgFiles: [] };
    if (options.hasGlb !== undefined && Boolean(importable.glbFiles.length) !== options.hasGlb)
      continue;
    matchedCount++;
    if (!withinPage) continue;
    const {
      rank,
      id,
      title,
      creator,
      modelOrigin,
      entryPoint,
      previewImage,
      relativeDir,
      packId,
      packName,
      browserQa,
    } = project;
    const builtin = libraryLocations.get(project)?.source === "builtin_library";
    const built = builtin ? builtScene(repoRoot, id) : undefined;
    items.push({
      rank,
      id,
      category: project.category,
      title,
      creator,
      modelOrigin,
      license: project.license,
      commercialSafe,
      priorityScore: project.priorityScore?.total ?? 0,
      recommendedUse,
      entryPoint,
      previewImage,
      relativeDir,
      packId,
      packName,
      installed: directory !== undefined,
      recording:
        builtin && Object.hasOwn(cleanSceneCanvases, id)
          ? { libraryItemId: id, clean: true, frameMode: "renderAt" }
          : built
            ? { libraryItemId: id, built: true, ...built.options }
            : undefined,
      glbFiles: importable.glbFiles,
      svgFiles: importable.svgFiles,
      browserQa: browserQa && { mode: browserQa.mode, passed: browserQa.passed },
      notes,
    });
  }
  return {
    totalProjects,
    matchedCount,
    items,
    nextOffset: offset + items.length < matchedCount ? offset + items.length : undefined,
  };
}

export function listPresetCatalogs(repoRoot: string, assetPacks?: readonly AssetPackPlugin[]) {
  const options = { assetPacks };
  return {
    hdri: loadPresets(repoRoot, "hdri", options),
    audio: loadPresets(repoRoot, "audio", options),
    inventory: presetInventory(repoRoot, options),
  };
}

export function readResourceLibraryCatalog(
  repoRoot: string,
  assetPacks?: readonly AssetPackPlugin[],
) {
  const { projects, totalProjects } = loadLibrary(repoRoot, { assetPacks });
  return {
    schemaVersion: 1,
    totalProjects,
    projects,
  };
}

export function resolveLibraryPreviewFile(
  repoRoot: string,
  relativePreviewPath: string,
  assetPacks?: readonly AssetPackPlugin[],
): string | undefined {
  try {
    const relativePath = libraryRelativePath(relativePreviewPath);
    if (!rasterPreview.test(relativePath)) return undefined;
    for (const project of loadLibrary(repoRoot, { assetPacks }).projects) {
      if (!project.previewImage) continue;
      let previewPath: string;
      try {
        previewPath = libraryRelativePath(project.previewImage);
      } catch (error) {
        if (!(error instanceof PathSecurityError)) throw error;
        continue;
      }
      if (previewPath !== relativePath) continue;
      const filename = resolveContainedPath(libraryLocations.get(project)!.root, previewPath);
      return fileStat(filename)?.isFile() ? filename : undefined;
    }
  } catch (error) {
    if (!(error instanceof PathSecurityError)) throw error;
  }
  return undefined;
}

export function resolvePresetPreviewFile(
  repoRoot: string,
  source: PresetSource,
  itemId: string,
  assetPacks?: readonly AssetPackPlugin[],
): string | undefined {
  const item = loadPresets(repoRoot, source, { assetPacks }).find((preset) => preset.id === itemId);
  if (!item) return undefined;
  const relativeFile =
    source === "materials" ? (item.maps?.baseColor ?? item.relativePath) : item.relativePath;
  if (!relativeFile || !rasterPreview.test(relativeFile)) return undefined;
  try {
    const filename = resolvePresetFile(repoRoot, source, item, safeFilePath(relativeFile));
    return fileStat(filename)?.isFile() ? filename : undefined;
  } catch (error) {
    if (!(error instanceof PathSecurityError)) throw error;
    return undefined;
  }
}

const ASSET_KIND_BY_EXTENSION: Record<string, AssetRecord["kind"]> = {
  ".glb": "model_3d",
  ".gltf": "model_3d",
  ".svg": "svg_blueprint",
  ".hdr": "env_hdr",
  ".exr": "env_hdr",
  ".mp4": "video",
  ".webm": "video",
  ".mov": "video",
  ".wav": "audio",
  ".mp3": "audio",
  ".ttf": "font",
  ".otf": "font",
  ".woff2": "font",
};

export function importLibraryAsset(
  workspace: IVideoWorkspace,
  repoRoot: string,
  projectId: string,
  options: LibraryImportOptions,
): {
  project: ProjectState;
  asset: AssetRecord;
  sourcePath: string;
  commercialSafe: boolean;
  license: string;
} {
  const { source, itemId } = options;
  let filename = options.filename;
  let sourcePath: string;
  let license: string;
  let commercialSafe: boolean;
  let sourceUrl: string | undefined;
  let durationSec: number | undefined;
  if (options.map && source !== "materials") throw new Error("map is only supported for materials");
  if (options.materialId && source !== "models")
    throw new Error("materialId is only supported for models");
  if (source === "library") {
    const item = findLibraryProject(repoRoot, itemId, options);
    const directory = libraryProjectDir(item);
    const relativeFile =
      options.relativeFile ??
      discoverFiles(directory).glbFiles.find((file) => /\.glb$/i.test(file)) ??
      "preview/preview.png";
    sourcePath = resolveContainedPath(directory, safeFilePath(relativeFile));
    // Many independent projects use the same preview/preview.png filename.
    filename ??= `library/${item.id}/${relativeFile}`;
    license = item.license;
    commercialSafe = isCommercialSafe(item);
  } else {
    const item = findPreset(repoRoot, source, itemId, options);
    const file = options.map ? item.maps?.[options.map] : item.relativePath;
    if (!file) throw new Error(`No ${options.map} map in '${itemId}'`);
    sourcePath = resolvePresetFile(repoRoot, source, item, file);
    license = item.license;
    commercialSafe = item.commercialSafe === true;
    sourceUrl = item.sourceUrl;
    durationSec = item.durationSec;
    if (options.materialId) {
      const material = findPreset(repoRoot, "materials", options.materialId, options);
      const result = workspace.writeAssetBuffer(
        projectId,
        embedMaterial(repoRoot, item, material),
        {
          id: options.assetId,
          kind: "model_3d",
          filename: options.filename ?? `${item.id}-${material.id}.glb`,
          sourceUrl: material.sourceUrl,
        },
      );
      return {
        ...result,
        sourcePath,
        license: [...new Set([item.license, material.license])].join(" AND "),
        commercialSafe: commercialSafe && !!material.commercialSafe,
      };
    }
  }
  if (!fileStat(sourcePath)?.isFile()) {
    throw new Error(`Preset asset file does not exist: ${sourcePath}`);
  }
  if (source === "audio") {
    try {
      durationSec = probeAudioDurationSec(sourcePath);
    } catch (error) {
      if (durationSec === undefined) throw error;
    }
  }
  const result = workspace.registerAssetFromFile(projectId, sourcePath, {
    id: options.assetId,
    kind:
      options.kind ?? ASSET_KIND_BY_EXTENSION[path.extname(sourcePath).toLowerCase()] ?? "image",
    filename,
    durationSec,
    sourceUrl,
  });
  return { ...result, sourcePath, license, commercialSafe };
}
