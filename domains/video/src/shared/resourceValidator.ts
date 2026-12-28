import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  loadRootPluginRegistry,
  resolveLocalOverridePath,
} from "../../../../platform/config/index.js";
import type { AssetPackPlugin } from "./contracts/plugins.js";
import {
  LibraryCraftMetadataSchema,
  LibraryDomainCategorySchema,
  PresetCraftMetadataSchema,
  type ResourceValidationIssue,
  type ResourceValidationReport,
} from "./contracts/resourceCatalog.js";
import { PathSecurityError, resolveContainedPath } from "./paths.js";
import {
  buildDefaultAssetPacks,
  getActiveAssetPacks,
  validatePluginRegistryConfig,
} from "./pluginRegistry.js";
import {
  commercialLicenses,
  type PresetSource,
  presetSources,
  resolveEffectiveAssetPacks,
  resolvePackRoot,
} from "./presetCatalog.js";

type JsonObject = Record<string, unknown>;
type Source = PresetSource | "library";
type IssueDetails = Pick<
  ResourceValidationIssue,
  "gate" | "severity" | "message" | "itemId" | "path"
>;
type ReportIssue = (issue: IssueDetails) => void;

const copyleftLicense = /\b(?:A?GPL)(?:[-_\s]?(?:v?[123]|only|or-later))?\b/i;
const secretPattern =
  /sk-[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]{20,}|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/;
const forbiddenNames = new Set([".git", "node_modules", "__pycache__", ".ds_store"]);
const metadataFile = /\.(json|jsonc|md|txt|ya?ml|toml|ini|env|pem|key)$|^\.env\./i;
const oversizedMedia = /\.(mp4|gif|blend)$/i;
const resourceId = /^[a-z0-9][a-z0-9_-]*$/;

function object(value: unknown): JsonObject | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonObject)
    : undefined;
}

function readJson(filename: string): unknown {
  return JSON.parse(fs.readFileSync(filename, "utf8").replace(/^\uFEFF/, ""));
}

function stat(filename: string) {
  return fs.lstatSync(filename, { throwIfNoEntry: false });
}

function configuredAssetPacks(repoRoot: string): AssetPackPlugin[] {
  const configPath = resolveContainedPath(repoRoot, "resources/registry/agentforge.resources.json");
  resolveContainedPath(repoRoot, path.relative(repoRoot, resolveLocalOverridePath(configPath)));
  return loadRootPluginRegistry(repoRoot, {
    configPath,
    defaultConfig: () => validatePluginRegistryConfig({}),
    defaultAssetPacks: buildDefaultAssetPacks,
    hydrateContext: false,
  }).config.assetPacks;
}

function hasHardcodedSecret(filename: string): boolean {
  const fd = fs.openSync(filename, "r");
  try {
    const chunk = Buffer.alloc(64 * 1024);
    let tail = "";
    let length = fs.readSync(fd, chunk);
    while (length > 0) {
      const text = tail + chunk.toString("latin1", 0, length);
      if (secretPattern.test(text)) return true;
      tail = text.slice(-64);
      length = fs.readSync(fd, chunk);
    }
    return false;
  } finally {
    fs.closeSync(fd);
  }
}

function* walkPack(
  directory: string,
  excludedAtRoot?: ReadonlySet<string>,
): Generator<{
  filename: string;
  entry: fs.Dirent;
}> {
  for (const entry of fs
    .readdirSync(directory, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))) {
    if (excludedAtRoot?.has(entry.name)) continue;
    const filename = path.join(directory, entry.name);
    yield { filename, entry };
    if (entry.isDirectory() && !forbiddenNames.has(entry.name.toLowerCase()))
      yield* walkPack(filename);
  }
}

function reportJson(filename: string, report: ReportIssue, itemId?: string) {
  try {
    const parsed = stat(filename)?.isFile() ? object(readJson(filename)) : undefined;
    if (parsed) return parsed;
  } catch {
    // A JSON parse error can include the original content, including a secret.
  }
  report({
    gate: "syntax_media",
    severity: "error",
    itemId,
    path: filename,
    message: `${path.basename(filename)} must exist and contain a valid JSON object`,
  });
  return undefined;
}

function resolveReference(
  root: string,
  value: unknown,
  field: string,
  report: ReportIssue,
  itemId?: string,
  kind: "file" | "directory" = "file",
  locate?: (relative: string) => string[],
) {
  try {
    if (typeof value !== "string") throw new PathSecurityError("Expected a relative path");
    const relative = value.replaceAll("\\", "/");
    if (/[. ](?:\/|$)|[<>"|?*\x00-\x1f]/.test(relative))
      throw new PathSecurityError("Invalid file path");
    for (const candidate of locate?.(relative) ?? [relative]) {
      const filename = resolveContainedPath(root, candidate);
      const entry = stat(filename);
      if (kind === "file" ? entry?.isFile() : entry?.isDirectory()) return filename;
    }
  } catch (error) {
    if (
      !(error instanceof PathSecurityError) &&
      (error as NodeJS.ErrnoException).code !== "ENOTDIR"
    )
      throw error;
  }
  report({
    gate: "path_integrity",
    severity: "error",
    itemId,
    path: root,
    message: `${field} must reference an existing ${kind} inside the pack`,
  });
  return undefined;
}

function checkLicense(
  item: JsonObject,
  fallback: unknown,
  strict: boolean,
  report: ReportIssue,
  itemId?: string,
) {
  const value =
    item.license ?? (typeof fallback === "string" ? fallback.split(" / ")[0] : undefined);
  const license = typeof value === "string" ? value.trim() : "";
  if (!license || copyleftLicense.test(license)) {
    report({
      gate: "license_commercial",
      severity: "error",
      itemId,
      message: license
        ? "GPL/AGPL static vendoring is forbidden"
        : "A non-empty license is required",
    });
  } else if (!commercialLicenses.has(license) && item.commercialSafe !== false) {
    report({
      gate: "license_commercial",
      severity: strict ? "error" : "warning",
      itemId,
      message: "Licenses outside the commercial allowlist require commercialSafe: false",
    });
  }
}

export function validateResourceLibrary(
  repoRoot: string,
  options?: { assetPacks?: readonly AssetPackPlugin[]; strict?: boolean; packId?: string },
): ResourceValidationReport {
  const strict = options?.strict !== false;
  const issues: ResourceValidationIssue[] = [];
  let libraryProjectsChecked = 0;
  let presetsChecked = 0;
  let explicitPacks = options?.assetPacks ?? getActiveAssetPacks(repoRoot);
  if (!explicitPacks) {
    try {
      explicitPacks = configuredAssetPacks(repoRoot);
    } catch {
      issues.push({
        gate: "syntax_media",
        severity: "error",
        packId: "registry",
        source: "registry",
        message: "The asset pack registry could not be read or validated",
      });
      explicitPacks = buildDefaultAssetPacks();
    }
  }
  const packs = resolveEffectiveAssetPacks(repoRoot, explicitPacks).filter(
    (pack) => options?.packId === undefined || pack.id === options.packId,
  );

  for (const pack of packs) {
    const root = resolvePackRoot(repoRoot, pack);
    const runtimeFiles = new Set<string>();
    const packReport: ReportIssue = (issue) =>
      issues.push({ ...issue, packId: pack.id, source: pack.source });
    if (!stat(root)?.isDirectory()) {
      if (pack.source === "external_pack" || stat(root)) {
        packReport({
          gate: "path_integrity",
          severity: "error",
          path: root,
          message: "Pack root must be an existing directory",
        });
      }
      continue;
    }
    const allows = (source: Source) =>
      pack.categories.includes("*") || pack.categories.includes(source);
    const reportCraft = (
      fields: string[],
      report: ReportIssue,
      itemId?: string,
      filename?: string,
    ) => {
      if (fields.length)
        report({
          gate: "craft_metadata",
          severity: strict ? "error" : "warning",
          itemId,
          path: filename,
          message: `Missing or invalid craft metadata: ${[...new Set(fields)].join(", ")}`,
        });
    };

    function checkCatalog(catalog: JsonObject, catalogDir: string, source: Source) {
      const report: ReportIssue = (issue) =>
        packReport({ path: path.join(catalogDir, "catalog.json"), ...issue });
      const entries = source === "library" ? catalog.projects : catalog.assets;
      if (!Array.isArray(entries)) {
        report({
          gate: "syntax_media",
          severity: "error",
          message: `Expected a ${source === "library" ? "projects" : "assets"} array`,
        });
        return;
      }
      const ids = new Set<string>();
      for (const raw of entries) {
        const item = object(raw);
        if (!item) {
          report({
            gate: "syntax_media",
            severity: "error",
            message: "Catalog entries must be JSON objects",
          });
          continue;
        }
        const id = typeof item.id === "string" ? item.id.trim().toLowerCase() : "";
        const itemId = id || undefined;
        if (!id)
          report({
            gate: "syntax_media",
            severity: "error",
            message: "Catalog entries require an ID",
          });
        if (id && ids.has(id))
          report({
            gate: "dedupe_sync",
            severity: "error",
            itemId,
            message: "Duplicate catalog ID",
          });
        ids.add(id);
        checkLicense(
          item,
          source === "library" ? undefined : catalog.license,
          strict,
          report,
          itemId,
        );
        if (source === "library") {
          libraryProjectsChecked++;
          checkProject(item, catalogDir, report, itemId);
        } else {
          presetsChecked++;
          checkPreset(item, catalogDir, source, report, itemId);
        }
      }
    }

    function checkPreset(
      item: JsonObject,
      catalogDir: string,
      source: PresetSource,
      report: ReportIssue,
      itemId?: string,
    ) {
      const prefix = `presets/${source}/`;
      const locate = (relative: string) => {
        if (
          pack.source === "builtin_presets" &&
          source === "workflows" &&
          relative.startsWith("presets/library/image-gen-templates/")
        )
          return [relative.slice("presets/".length)];
        const local = relative.startsWith(prefix) ? relative.slice(prefix.length) : relative;
        return catalogDir === root ? [local] : [`${source}/${local}`];
      };
      const checkFile = (value: unknown, field: string, runtime: boolean) => {
        const filename = resolveReference(root, value, field, report, itemId, "file", locate);
        if (filename && runtime) runtimeFiles.add(filename);
      };
      checkFile(item.relativePath, "relativePath", true);
      if (item.previewImage !== undefined) checkFile(item.previewImage, "previewImage", false);
      if (item.maps !== undefined) {
        const maps = object(item.maps);
        if (!maps)
          report({
            gate: "path_integrity",
            severity: "error",
            itemId,
            message: "maps must be an object of file paths",
          });
        for (const [name, value] of Object.entries(maps ?? {}))
          checkFile(value, `maps.${name}`, true);
      }
      const result = PresetCraftMetadataSchema.safeParse(item);
      const fields = result.success ? [] : result.error.issues.map(({ path }) => path.join("."));
      if (source === "audio" && item.category !== "sfx") {
        if (item.bpm === undefined) fields.push("bpm");
        if (!Array.isArray(item.mood) || !item.mood.length) fields.push("mood");
        if (item.energyCurve === undefined) fields.push("energyCurve");
      }
      reportCraft(fields, report, itemId);
    }

    function checkProject(
      item: JsonObject,
      catalogDir: string,
      report: ReportIssue,
      itemId?: string,
    ) {
      const stripPrefix = (relative: string) => relative.replace(/^presets\/library\//i, "");
      const directory = resolveReference(
        catalogDir,
        item.relativeDir,
        "relativeDir",
        report,
        itemId,
        "directory",
        (relative) => [stripPrefix(relative)],
      );
      const projectRel =
        directory && path.relative(catalogDir, directory).split(path.sep).join("/");
      const locate = (relative: string) => {
        const local = stripPrefix(relative);
        return projectRel && local === relative && !local.startsWith(`${projectRel}/`)
          ? [`${projectRel}/${local}`, local]
          : [local];
      };
      const checkFile = (value: unknown, field: string, runtime: boolean) => {
        const filename = resolveReference(catalogDir, value, field, report, itemId, "file", locate);
        if (filename && runtime) runtimeFiles.add(filename);
      };
      const checkCraft = (metadata: JsonObject, filename?: string) => {
        const craft = LibraryCraftMetadataSchema.safeParse(metadata);
        reportCraft(
          craft.success ? [] : craft.error.issues.map(({ path }) => path.join(".")),
          report,
          itemId,
          filename,
        );
        const modules = Array.isArray(metadata.moduleMap) ? metadata.moduleMap : [];
        for (const [index, module] of modules.entries()) {
          const files = object(module)?.files;
          if (!Array.isArray(files)) continue;
          for (const file of files) {
            if (typeof file === "string" && /[\\/]|^\.|\.[a-z\d_-]+$/i.test(file)) {
              checkFile(file, `moduleMap[${index}].files`, true);
            }
          }
        }
      };
      checkFile(item.entryPoint, "entryPoint", true);
      if (item.previewImage !== undefined && item.previewImage !== "")
        checkFile(item.previewImage, "previewImage", false);
      checkCraft(item);
      if (!directory) return;
      const metaFile = path.join(directory, "meta.json");
      const meta = reportJson(metaFile, report, itemId);
      if (meta) {
        for (const field of ["id", "category", "license", "whyItShines"]) {
          if (!isDeepStrictEqual(item[field], meta[field])) {
            report({
              gate: "dedupe_sync",
              severity: "error",
              itemId,
              path: metaFile,
              message: `meta.json ${field} differs from catalog.json`,
            });
          }
        }
        checkCraft(meta, metaFile);
      }
      const readme = path.join(directory, "README.md");
      if (!stat(readme)?.isFile() || [...fs.readFileSync(readme, "utf8").trim()].length < 200) {
        report({
          gate: "syntax_media",
          severity: "error",
          itemId,
          path: readme,
          message: "README.md must contain at least 200 characters",
        });
      }
      const sourceDir = path.join(directory, "source");
      if (
        !stat(sourceDir)?.isDirectory() ||
        !Array.from(walkPack(sourceDir)).some(
          ({ entry }) => entry.isFile() && !forbiddenNames.has(entry.name.toLowerCase()),
        )
      ) {
        report({
          gate: "syntax_media",
          severity: "error",
          itemId,
          path: sourceDir,
          message: "source/ must contain at least one source file",
        });
      }
    }

    const rootCatalogFile = path.join(root, "catalog.json");
    const rootCatalog = stat(rootCatalogFile) ? reportJson(rootCatalogFile, packReport) : undefined;
    if (pack.source === "builtin_library") {
      if (allows("library")) {
        const catalog =
          rootCatalog ??
          (!stat(rootCatalogFile) ? reportJson(rootCatalogFile, packReport) : undefined);
        if (catalog) checkCatalog(catalog, root, "library");
      }
    } else {
      for (const source of presetSources) {
        if (!allows(source)) continue;
        const nested = path.join(root, source);
        if (stat(nested)?.isDirectory()) {
          const catalogFile = path.join(nested, "catalog.json");
          if (stat(catalogFile) || pack.source === "builtin_presets") {
            const catalog = reportJson(catalogFile, packReport);
            if (catalog) checkCatalog(catalog, nested, source);
            continue;
          }
        } else if (stat(nested)?.isSymbolicLink()) {
          packReport({
            gate: "path_integrity",
            severity: "error",
            path: nested,
            message: "Catalog directory must stay inside the pack",
          });
          continue;
        }
        if (
          pack.source === "external_pack" &&
          rootCatalog &&
          (rootCatalog.category === source ||
            (pack.categories.length === 1 && pack.categories[0] === source))
        ) {
          checkCatalog(rootCatalog, root, source);
        }
      }
      if (pack.source === "external_pack" && allows("library")) {
        const libraryRoot = path.join(root, "library");
        if (Array.isArray(rootCatalog?.projects)) checkCatalog(rootCatalog!, root, "library");
        else if (stat(libraryRoot)?.isDirectory()) {
          const catalog = reportJson(path.join(libraryRoot, "catalog.json"), packReport);
          if (catalog) checkCatalog(catalog, libraryRoot, "library");
        } else if (stat(libraryRoot)?.isSymbolicLink()) {
          packReport({
            gate: "path_integrity",
            severity: "error",
            path: libraryRoot,
            message: "Catalog directory must stay inside the pack",
          });
        }
      }
    }
    const excluded =
      pack.source === "builtin_presets" ? new Set(["library", "skills", "roles"]) : undefined;
    for (const { filename, entry } of walkPack(root, excluded)) {
      if (forbiddenNames.has(entry.name.toLowerCase())) {
        packReport({
          gate: "hygiene_security",
          severity: "error",
          path: filename,
          message: `Forbidden pack entry ${entry.name}`,
        });
      } else if (entry.isFile() && metadataFile.test(entry.name) && hasHardcodedSecret(filename)) {
        packReport({
          gate: "hygiene_security",
          severity: "error",
          path: filename,
          message: "Hardcoded credential pattern in text metadata",
        });
      } else if (
        entry.isFile() &&
        oversizedMedia.test(entry.name) &&
        !runtimeFiles.has(filename) &&
        (stat(filename)?.size ?? 0) > 25 * 1024 * 1024
      ) {
        packReport({
          gate: "hygiene_security",
          severity: "warning",
          path: filename,
          message: "Non-runtime media exceeds 25 MiB",
        });
      }
    }
  }
  const errorCount = issues.filter(({ severity }) => severity === "error").length;
  return {
    ok: errorCount === 0,
    strict,
    checkedAt: new Date().toISOString(),
    packsChecked: packs.length,
    libraryProjectsChecked,
    presetsChecked,
    errorCount,
    warningCount: issues.length - errorCount,
    issues,
  };
}

const presetExtensions: Record<PresetSource, string> = {
  hdri: "hdr",
  audio: "wav",
  materials: "png",
  models: "glb",
  fonts: "woff2",
  vectors: "svg",
  "style-anchors": "png",
  "blender-rigs": "py",
  shots: "tsx",
  luts: "cube",
  shaders: "glsl",
  "image-templates": "html",
  manim: "py",
  workflows: "json",
};

export function scaffoldResourceEntry(
  repoRoot: string,
  options: {
    tier: "library" | "preset";
    category: string;
    id: string;
    title: string;
    license?: string;
    creator?: string;
    dryRun?: boolean;
  },
): { ok: boolean; targetDir: string; createdFiles: string[]; notes: string[] } {
  const {
    tier,
    category,
    id,
    title,
    license = "MIT",
    creator = "TODO: upstream creator",
  } = options;
  const presetsRoot = path.resolve(repoRoot, "domains", "video", "presets");
  const invalid = (note: string, targetDir = presetsRoot) => ({
    ok: false,
    targetDir,
    createdFiles: [],
    notes: [note],
  });
  if (!resourceId.test(id))
    return invalid(
      "ID must start with a lowercase letter or digit and use only lowercase letters, digits, hyphens, or underscores.",
    );
  if (!title.trim() || !license.trim()) return invalid("Title and license must be non-empty.");
  const commercialSafe = commercialLicenses.has(license);
  if (tier === "preset") {
    const source = presetSources.find((source) => source === category);
    if (!source) return invalid("Unknown production preset category.");
    const targetDir = resolveContainedPath(
      repoRoot,
      ["models", "materials", "hdri", "blender-rigs"].includes(source)
        ? `domains/modeling/presets/${source}`
        : `domains/video/presets/${source}`,
    );
    const audio = source === "audio";
    const relativePath = `${audio ? "bgm/" : ""}${id}.${presetExtensions[source]}`;
    const entry = {
      id,
      name: title,
      creator,
      license,
      commercialSafe,
      relativePath,
      useCases: [],
      summary: "TODO: Describe the asset and its intended use.",
      whyGood: "TODO: Explain the production advantage and when it applies.",
      tagsZh: ["待填写"],
      domains: ["video"],
      ...(audio && {
        category: "bgm",
        bpm: 120,
        mood: ["TODO: describe mood"],
        energyCurve: "steady",
      }),
      ...(source === "materials" && { maps: { baseColor: relativePath } }),
    };
    return {
      ok: true,
      targetDir,
      createdFiles: [],
      notes: [
        `Asset path: ${path.join(targetDir, relativePath)}`,
        `Add the entry below to the assets array in ${path.join(targetDir, "catalog.json")}. Replace the example values with measured or verified metadata.`,
        JSON.stringify(entry, null, 2),
      ],
    };
  }
  if (!LibraryDomainCategorySchema.safeParse(category).success)
    return invalid("Unknown library domain category.");
  let targetDir: string;
  try {
    targetDir = resolveContainedPath(repoRoot, `domains/video/presets/library/${category}/${id}`);
  } catch (error) {
    if (!(error instanceof PathSecurityError)) throw error;
    return invalid("The requested library directory is not a safe repository path.");
  }
  if (stat(targetDir)) return invalid("The library project directory already exists.", targetDir);
  const notes = [
    "Populate source/ and preview/ and replace the placeholder craft notes. Update entryPoint and moduleMap for the real source, then sync meta.json to domains/video/presets/library/catalog.json.",
  ];
  const filenames = [path.join(targetDir, "meta.json"), path.join(targetDir, "README.md")];
  if (options.dryRun)
    return {
      ok: true,
      targetDir,
      createdFiles: [],
      notes: [
        ...notes,
        `Planned paths: ${[...filenames, path.join(targetDir, "preview"), path.join(targetDir, "source")].join(", ")}`,
      ],
    };
  const relativeDir = `${category}/${id}`;
  const domain =
    category === "3d-modeling"
      ? "modeling"
      : category === "image-gen-templates"
        ? "image"
        : category === "web-games-interactive"
          ? "game"
          : "video";
  const meta = {
    id,
    category,
    title,
    creator,
    license,
    commercialSafe,
    relativeDir,
    entryPoint: `${relativeDir}/source/index.html`,
    previewImage: `${relativeDir}/preview/preview.png`,
    modelOrigin: "TODO: identify the source or model",
    priorityScore: { total: 0 },
    videoCreatorIntegration: { recommendedUse: "TODO: describe the intended integration" },
    whyItShines: [
      "TODO: Identify a specific visual or interaction technique.",
      "TODO: Describe the technical decision that makes it effective.",
    ],
    moduleMap: [
      {
        module: "Entry point",
        role: "TODO: Document the main source module and its responsibilities.",
        files: ["source/index.html"],
      },
    ],
    extractablePatterns: [
      "TODO: Describe a reusable rendering or layout pattern.",
      "TODO: Document a reusable parameter or timing formula.",
    ],
    reuseModes: ["inspect_pattern"],
    searchKeywordsZh: ["待填场景", "待填技法", "待填风格"],
    domains: [domain],
  };
  const readme = `# ${title}

## 核心亮点与适用场景 / Why It Shines

说明值得复用的具体视觉或交互手法，以及适合的使用场景。
Describe the visual or interaction techniques and where they work best.

## 目录与模块架构拆解 / Module Architecture

列出核心模块、职责、源码路径和输入输出。
Identify the main modules, source files, responsibilities, inputs, and outputs.

## 关键参数与动效配方 / Key Parameters & Formulas

记录着色器参数、节奏公式、单位和可调整范围。
Document shader parameters, timing formulas, units, and useful tuning ranges.

## 复用指南与运行边界 / Reuse & Runtime Notes

给出运行命令，说明是否可静态录屏、是否需要构建，以及已精简的内容。
Provide run commands, build or static recording requirements, and any removed components.

## 来源与许可声明 / Provenance & License

作者 / Creator: ${creator}
许可 / License: ${license}
补充上游来源、所用版本、改动与第三方素材许可。
Add the upstream source, version, modifications, and third-party asset license details.
`;
  fs.mkdirSync(path.dirname(targetDir), { recursive: true });
  fs.mkdirSync(targetDir);
  fs.mkdirSync(path.join(targetDir, "preview"));
  fs.mkdirSync(path.join(targetDir, "source"));
  fs.writeFileSync(path.join(targetDir, "meta.json"), `${JSON.stringify(meta, null, 2)}\n`, {
    flag: "wx",
  });
  fs.writeFileSync(path.join(targetDir, "README.md"), readme, { flag: "wx" });
  return { ok: true, targetDir, createdFiles: filenames, notes };
}
