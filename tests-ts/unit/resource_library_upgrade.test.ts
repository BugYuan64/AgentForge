import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AssetPackPlugin } from "../../domains/video/src/shared/contracts/plugins.js";
import {
  LibraryCraftMetadataSchema,
  PresetCraftMetadataSchema,
  ResourceValidationReportSchema,
} from "../../domains/video/src/shared/contracts/resourceCatalog.js";
import { searchPresets } from "../../domains/video/src/shared/presetCatalog.js";
import { searchResourceLibrary } from "../../domains/video/src/shared/resourceLibrary.js";
import {
  scaffoldResourceEntry,
  validateResourceLibrary,
} from "../../domains/video/src/shared/resourceValidator.js";
import { PluginRegistryConfigSchema } from "../../platform/contracts/pluginRegistry.js";
import { pluginRegistryToUnifiedResources } from "../../platform/resources/migration.js";

const tempRoot = fs.realpathSync(os.tmpdir());
const fixtures: string[] = [];

function fixtureRoot() {
  const root = fs.mkdtempSync(path.join(tempRoot, "resource-library-upgrade-"));
  fixtures.push(root);
  return root;
}

function write(root: string, file: string, content: string) {
  const filename = path.join(root, file);
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  fs.writeFileSync(filename, content);
  return filename;
}

function json(root: string, file: string, value: unknown) {
  return write(root, file, JSON.stringify(value));
}

afterEach(() => {
  for (const root of fixtures.splice(0)) {
    if (
      path.dirname(root) !== tempRoot ||
      !path.basename(root).startsWith("resource-library-upgrade-")
    ) {
      throw new Error("Unexpected resource fixture cleanup path");
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

const libraryCraft = LibraryCraftMetadataSchema.parse({
  whyItShines: [
    "Layered ocean shading uses a depth gradient",
    "Wave phase is independent of frame rate",
  ],
  moduleMap: [
    { module: "Mesh renderer", role: "Draws wave surfaces", files: ["source/index.html"] },
  ],
  extractablePatterns: ["Blend three noise octaves", "Use normals to tint foam"],
  reuseModes: ["inspect_pattern", "record_web_scene"],
  searchKeywordsZh: ["爆炸图", "科普场景", "海洋"],
  domains: ["modeling", "video"],
});
const presetCraft = PresetCraftMetadataSchema.parse({
  summary: "Ocean ambience for scientific explainer transitions",
  whyGood: "A gradual pulse gives narration room to breathe",
  tagsZh: ["科普", "海洋"],
  domains: ["video"],
  bpm: 96,
  mood: ["Calm", "Curious"],
  energyCurve: "gradual_build",
  previewImage: "presets/audio/cover.png",
});

function libraryProject(id = "41-ocean", rank = 1) {
  const relativeDir = `3d-modeling/${id}`;
  return {
    id,
    rank,
    title: "Ocean surface study",
    creator: "Fixture Author",
    category: "3d-modeling",
    modelOrigin: "Procedural",
    license: "MIT",
    relativeDir: `presets/library/${relativeDir}`,
    entryPoint: `presets/library/${relativeDir}/source/index.html`,
    previewImage: `presets/library/${relativeDir}/preview/cover.png`,
    priorityScore: { total: 15 },
    videoCreatorIntegration: { recommendedUse: "record", notes: "Web scene" },
    tags: ["3d"],
    techStack: ["Three.js"],
    ...libraryCraft,
  };
}

function writeLibraryProject(libraryRoot: string, item = libraryProject()) {
  const directory = path.join(libraryRoot, item.relativeDir.replace(/^presets\/library\//, ""));
  const readme = `# Ocean craft\n\n${"An analysis of wave motion, color, and composition. ".repeat(5)}`;
  json(directory, "meta.json", item);
  write(directory, "README.md", readme);
  write(directory, "source/index.html", "<main>Ocean</main>");
  write(directory, "source/shaders/waves.glsl", "void main() {}");
  write(directory, "preview/cover.png", "preview fixture");
  return { directory, readme };
}

function external(
  root: string,
  categories: AssetPackPlugin["categories"] = ["*"],
): AssetPackPlugin {
  return {
    id: "fixture-pack",
    name: "Fixture pack",
    source: "external_pack",
    rootPath: root,
    categories,
    priority: 100,
    enabled: true,
    notes: "",
  };
}

describe("resource catalog search", () => {
  it("requires all library query terms, ranks craft matches, and preserves unqueried order", () => {
    const root = fixtureRoot();
    const ocean = libraryProject();
    const entry = (id: string, rank: number, title: string, priority: number, notes: string) => ({
      ...libraryProject(id, rank),
      title,
      priorityScore: { total: priority },
      videoCreatorIntegration: { recommendedUse: "record", notes },
      whyItShines: [],
      searchKeywordsZh: [],
      domains: ["video"],
    });
    const lowerRelevance = entry("42-notes", 2, "Current study", 99, "ocean water");
    const higherPriority = entry("43-higher-priority", 3, "Ocean lighting", 80, "");
    const missingTerm = {
      ...entry("44-ocean-only", 4, "Ocean horizon", 100, ""),
      category: "video-motion",
      tags: [],
      techStack: [],
    };
    const samePriority = entry("45-same-priority", 5, "Ocean lighting", 80, "");
    json(root, "domains/video/presets/library/catalog.json", {
      projects: [lowerRelevance, ocean, higherPriority, missingTerm, samePriority],
    });
    const search = (query?: string) =>
      searchResourceLibrary(root, { query }).items.map(({ id }) => id);
    expect(search()).toEqual([
      lowerRelevance.id,
      ocean.id,
      higherPriority.id,
      missingTerm.id,
      samePriority.id,
    ]);
    expect(search("3d ocean")).toEqual([
      ocean.id,
      higherPriority.id,
      samePriority.id,
      lowerRelevance.id,
    ]);
    expect(search("爆炸图 ocean")).toEqual([ocean.id]);
    expect(search("科普")).toEqual([ocean.id]);
    expect(search("ocean renderer waves.glsl")).toEqual([]);
    expect(search("ocean renderer index.html")).toEqual([
      ocean.id,
      missingTerm.id,
      higherPriority.id,
      samePriority.id,
      lowerRelevance.id,
    ]);
    expect(
      searchResourceLibrary(root, {
        query: "3d ocean",
        domain: "modeling",
        reuseMode: "record_web_scene",
      }).items,
    ).toMatchObject([{ id: ocean.id, ...libraryCraft, tags: ["3d"], techStack: ["Three.js"] }]);
    expect(searchResourceLibrary(root, { query: "3d ocean", offset: 1, limit: 1 })).toMatchObject({
      matchedCount: 4,
      nextOffset: 2,
      items: [{ id: higherPriority.id }],
    });
  });

  it("uses bilingual preset fields and resolves previews only on requested details", () => {
    const root = fixtureRoot();
    const base = { category: "bgm", relativePath: "bgm/tone.wav", useCases: [], ...presetCraft };
    const exact = { ...base, id: "ocean-pulse", tags: ["ocean-pulse"] };
    const descriptive = {
      ...base,
      id: "another",
      tagsZh: ["科学科普动画"],
      previewImage: "../private.png",
    };
    const tagMatch = {
      ...base,
      id: "tag-match",
      tags: ["ocean-pulse"],
      previewImage: "missing.png",
    };
    const wrongDomain = { ...base, id: "wrong-domain", domains: ["game"], mood: ["Eerie"] };
    json(root, "domains/video/presets/audio/catalog.json", {
      license: "CC0-1.0",
      assets: [descriptive, tagMatch, exact, wrongDomain],
    });
    const preview = write(root, "domains/video/presets/audio/cover.png", "cover fixture");
    write(root, "domains/video/presets/private.png", "outside audio category");
    const results = searchPresets(root, {
      source: "audio",
      query: "ocean-pulse，科普 calm",
      domain: "video",
      mood: "CALM",
      includePreview: true,
    });
    expect(results.items.map(({ id }) => id)).toEqual([exact.id, tagMatch.id, descriptive.id]);
    expect(results.items[0]).toMatchObject({ ...presetCraft, id: exact.id });
    expect(results.items[0]).not.toHaveProperty("previewAbsolutePath");
    expect(searchPresets(root, { source: "audio", query: "narration curious" }).matchedCount).toBe(
      3,
    );
    expect(searchPresets(root, { source: "audio", query: "ocean missing" }).matchedCount).toBe(0);
    expect(
      searchPresets(root, { source: "audio", itemId: exact.id, includePreview: true }).items[0],
    ).toMatchObject({ previewAbsolutePath: preview });
    for (const itemId of [tagMatch.id, descriptive.id]) {
      expect(
        searchPresets(root, { source: "audio", itemId, includePreview: true }).items[0],
      ).not.toHaveProperty("previewAbsolutePath");
    }
  });

  it("returns bounded source details on demand and keeps reads inside the project", () => {
    const root = fixtureRoot();
    const libraryRoot = path.join(root, "domains/video/presets/library");
    const project = libraryProject();
    const { directory, readme } = writeLibraryProject(libraryRoot, project);
    json(libraryRoot, "catalog.json", { projects: [project] });
    write(directory, "secret.txt", "outside source");
    const preview = path.join(directory, "preview/cover.png");
    const search = (sourceFile?: string) =>
      searchResourceLibrary(root, {
        itemId: project.id,
        sourceFile,
        includeSource: true,
        includePreview: true,
      }).items[0];
    expect(
      searchResourceLibrary(root, { includeSource: true, includePreview: true }).items[0],
    ).toMatchObject({ previewAbsolutePath: preview });
    expect(searchResourceLibrary(root, { includeSource: true }).items[0]).not.toHaveProperty(
      "sourceFiles",
    );
    expect(searchResourceLibrary(root, { itemId: project.id }).items[0]).toMatchObject({
      previewAbsolutePath: preview,
    });
    expect(search()).toMatchObject({
      readme,
      previewAbsolutePath: preview,
      sourceFiles: ["index.html", "shaders/waves.glsl"],
      selectedSource: { path: "index.html", content: "<main>Ocean</main>", truncated: false },
    });
    expect(search("shaders/waves.glsl")?.selectedSource).toEqual({
      path: "shaders/waves.glsl",
      content: "void main() {}",
      truncated: false,
    });
    for (const invalid of [
      "../secret.txt",
      "..\\secret.txt",
      "shaders/../../secret.txt",
      "/secret.txt",
      "C:\\secret.txt",
    ]) {
      expect(search(invalid)?.selectedSource).toBeUndefined();
    }
    write(directory, "README.md", "海洋".repeat(5000));
    write(directory, "source/index.html", "潮".repeat(6000));
    for (let index = 0; index < 85; index++) {
      write(directory, `source/assets/${String(index).padStart(2, "0")}.json`, "{}");
    }
    expect(search()?.selectedSource).toBeUndefined();
    const truncated = search("index.html");
    expect(truncated?.sourceFiles).toHaveLength(80);
    expect(truncated?.sourceFiles?.at(-1)).toBe("assets/79.json");
    expect(truncated?.readme).toContain("truncated at 24 KiB");
    expect(Buffer.byteLength(truncated?.readme ?? "")).toBeLessThanOrEqual(24 * 1024);
    expect(truncated?.selectedSource?.truncated).toBe(true);
    expect(Buffer.byteLength(truncated?.selectedSource?.content ?? "")).toBeLessThanOrEqual(
      16 * 1024,
    );
    expect(truncated?.selectedSource?.content).not.toContain("\uFFFD");
  });

  it("resolves project-relative files and rejects symlinks to external files", () => {
    const root = fixtureRoot();
    const project = {
      ...libraryProject(),
      entryPoint: "source/index.html",
      previewImage: "preview/cover.png",
    };
    const { directory } = writeLibraryProject(root, project);
    const outside = path.dirname(write(root, "outside/content.txt", "outside project"));
    const linkType = process.platform === "win32" ? "junction" : "dir";
    fs.symlinkSync(outside, path.join(directory, "source/alias"), linkType);
    fs.symlinkSync(outside, path.join(directory, "preview/alias"), linkType);
    json(root, "catalog.json", {
      projects: [
        project,
        { ...project, id: "outside-preview", previewImage: "preview/alias/content.txt" },
      ],
    });
    const options = { assetPacks: [external(root, ["library"])], includeSource: true };
    const detail = searchResourceLibrary(root, { ...options, itemId: project.id }).items[0];
    expect(detail).toMatchObject({
      previewAbsolutePath: path.join(directory, "preview/cover.png"),
      selectedSource: { path: "index.html" },
    });
    expect(detail?.sourceFiles).not.toContain("alias/content.txt");
    expect(
      searchResourceLibrary(root, {
        ...options,
        itemId: "outside-preview",
        sourceFile: "alias/content.txt",
      }).items[0],
    ).not.toHaveProperty("previewAbsolutePath");
    expect(
      searchResourceLibrary(root, {
        ...options,
        itemId: "outside-preview",
        sourceFile: "alias/content.txt",
      }).items[0]?.selectedSource,
    ).toBeUndefined();
  });
});

describe("resource ingestion gates", () => {
  it("passes a valid multi-category external pack and detects configured packs without writes", () => {
    const root = fixtureRoot();
    const packRoot = path.join(root, "external");
    const project = libraryProject();
    writeLibraryProject(path.join(packRoot, "library"), project);
    json(packRoot, "library/catalog.json", { projects: [project] });
    json(packRoot, "audio/catalog.json", {
      assets: [
        {
          id: "pulse",
          category: "bgm",
          relativePath: "pulse.wav",
          license: "CC0-1.0",
          ...presetCraft,
        },
      ],
    });
    write(packRoot, "audio/pulse.wav", "fixture audio");
    write(packRoot, "audio/cover.png", "fixture image");
    const pack = external(packRoot);
    const basePath = json(root, "resources/registry/agentforge.resources.json", {
      schemaVersion: 5,
    });
    const { resources } = pluginRegistryToUnifiedResources(
      PluginRegistryConfigSchema.parse({
        assetPacks: [pack, { ...pack, id: "disabled", rootPath: "missing", enabled: false }],
      }),
    );
    const overridePath = json(root, "resources/registry/agentforge.resources.local.json", {
      schemaVersion: 5,
      resources,
    });
    const baseBefore = fs.readFileSync(basePath, "utf8");
    const overrideBefore = fs.readFileSync(overridePath, "utf8");
    const report = validateResourceLibrary(root, { packId: pack.id });
    expect(ResourceValidationReportSchema.parse(report)).toMatchObject({
      ok: true,
      strict: true,
      packsChecked: 1,
      presetsChecked: 1,
      libraryProjectsChecked: 1,
      errorCount: 0,
      warningCount: 0,
      issues: [],
    });
    expect(fs.readFileSync(basePath, "utf8")).toBe(baseBefore);
    expect(fs.readFileSync(overridePath, "utf8")).toBe(overrideBefore);
  });

  it("reports every gate, redacts matched secrets, and downgrades only configurable issues", () => {
    const root = fixtureRoot();
    const packRoot = path.join(root, "external");
    const libraryRoot = path.join(packRoot, "library");
    const project = libraryProject();
    const { directory } = writeLibraryProject(libraryRoot, project);
    const secret = `ghp_${"F".repeat(25)}`;
    json(libraryRoot, "catalog.json", {
      secretFixture: secret,
      projects: [
        project,
        {
          ...project,
          entryPoint: "../missing.html",
          previewImage: "preview/missing.png",
          moduleMap: [{ module: "Entry", role: "Main module", files: ["source/missing.ts"] }],
        },
      ],
    });
    json(directory, "meta.json", {
      ...project,
      category: "video-motion",
      whyItShines: ["A separate technique", "A second different idea"],
    });
    write(directory, "README.md", "Too short");
    fs.mkdirSync(path.join(directory, ".git"));
    fs.mkdirSync(path.join(packRoot, "node_modules"));
    const oversized = write(packRoot, "large.gif", "");
    fs.truncateSync(oversized, 25 * 1024 * 1024 + 1);
    json(packRoot, "audio/catalog.json", {
      assets: [
        { id: "copyleft", license: "AGPL-3.0-only", relativePath: "missing.wav" },
        {
          id: "restricted",
          license: "Unknown",
          relativePath: "track.wav",
          category: "bgm",
          ...presetCraft,
          bpm: undefined,
          mood: [],
          energyCurve: undefined,
        },
      ],
    });
    write(packRoot, "audio/track.wav", "fixture audio");
    write(packRoot, "audio/cover.png", "fixture image");
    write(packRoot, "models/catalog.json", '{"assets":');
    const assetPacks = [external(packRoot)];
    const strict = validateResourceLibrary(root, { assetPacks });
    expect(strict.ok).toBe(false);
    expect(strict.libraryProjectsChecked).toBe(2);
    expect(strict.presetsChecked).toBe(2);
    expect(strict.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          gate: "license_commercial",
          itemId: "copyleft",
          severity: "error",
        }),
        expect.objectContaining({
          gate: "license_commercial",
          itemId: "restricted",
          severity: "error",
        }),
        expect.objectContaining({
          gate: "hygiene_security",
          severity: "error",
          path: path.join(directory, ".git"),
        }),
        expect.objectContaining({
          gate: "hygiene_security",
          severity: "error",
          path: path.join(packRoot, "node_modules"),
        }),
        expect.objectContaining({
          gate: "hygiene_security",
          severity: "error",
          message: expect.stringContaining("Hardcoded"),
        }),
        expect.objectContaining({ gate: "hygiene_security", severity: "warning", path: oversized }),
        expect.objectContaining({
          gate: "path_integrity",
          severity: "error",
          message: expect.stringContaining("entryPoint"),
        }),
        expect.objectContaining({
          gate: "path_integrity",
          severity: "error",
          message: expect.stringContaining("moduleMap"),
        }),
        expect.objectContaining({
          gate: "syntax_media",
          severity: "error",
          path: path.join(directory, "README.md"),
        }),
        expect.objectContaining({
          gate: "syntax_media",
          severity: "error",
          path: path.join(packRoot, "models/catalog.json"),
        }),
        expect.objectContaining({
          gate: "craft_metadata",
          severity: "error",
          itemId: "restricted",
          message: expect.stringMatching(/bpm.*mood.*energyCurve/),
        }),
        expect.objectContaining({
          gate: "dedupe_sync",
          severity: "error",
          message: "Duplicate catalog ID",
        }),
        expect.objectContaining({
          gate: "dedupe_sync",
          severity: "error",
          message: expect.stringContaining("meta.json category"),
        }),
        expect.objectContaining({
          gate: "dedupe_sync",
          severity: "error",
          message: expect.stringContaining("meta.json whyItShines"),
        }),
      ]),
    );
    expect(JSON.stringify(strict)).not.toContain(secret);
    const relaxed = validateResourceLibrary(root, { assetPacks, strict: false });
    expect(relaxed).toMatchObject({ strict: false, ok: false });
    expect(
      relaxed.issues
        .filter(({ gate }) => gate === "craft_metadata")
        .every(({ severity }) => severity === "warning"),
    ).toBe(true);
    expect(relaxed.issues).toContainEqual(
      expect.objectContaining({
        gate: "license_commercial",
        itemId: "restricted",
        severity: "warning",
      }),
    );
    expect(relaxed.issues).toContainEqual(
      expect.objectContaining({
        gate: "license_commercial",
        itemId: "copyleft",
        severity: "error",
      }),
    );
  });

  it("distinguishes malformed Tier 2 metadata, empty source, and missing material maps", () => {
    const root = fixtureRoot();
    const project = {
      ...libraryProject(),
      relativeDir: "3d-modeling/41-ocean",
      entryPoint: "docs/index.html",
      previewImage: "",
    };
    const projectDir = path.join(root, "library", project.relativeDir);
    json(root, "library/catalog.json", { projects: [project] });
    write(projectDir, "meta.json", "{");
    write(projectDir, "README.md", "Craft notes ".repeat(25));
    write(projectDir, "docs/index.html", "<main></main>");
    fs.mkdirSync(path.join(projectDir, "source"));
    json(root, "materials/catalog.json", {
      assets: [
        {
          id: "material",
          relativePath: "base.png",
          license: "CC0-1.0",
          maps: { normal: "missing.png" },
          ...presetCraft,
          previewImage: undefined,
        },
      ],
    });
    write(root, "materials/base.png", "material fixture");
    const { issues } = validateResourceLibrary(root, { assetPacks: [external(root)] });
    expect(issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ gate: "syntax_media", path: path.join(projectDir, "meta.json") }),
        expect.objectContaining({ gate: "syntax_media", path: path.join(projectDir, "source") }),
        expect.objectContaining({
          gate: "path_integrity",
          message: expect.stringContaining("maps.normal"),
        }),
      ]),
    );
  });
});

describe("resource scaffolding", () => {
  it("plans and creates a five-section library skeleton with valid craft metadata", () => {
    const root = fixtureRoot();
    const options = {
      tier: "library",
      id: "41-ocean",
      category: "3d-modeling",
      title: "Ocean Showcase",
      creator: "Fixture Author",
    } as const;
    const dryRun = scaffoldResourceEntry(root, { ...options, dryRun: true });
    const targetDir = path.join(root, "domains/video/presets/library/3d-modeling/41-ocean");
    expect(dryRun).toMatchObject({ ok: true, targetDir, createdFiles: [] });
    expect(fs.existsSync(path.join(root, "domains"))).toBe(false);
    const result = scaffoldResourceEntry(root, options);
    const metaFile = path.join(targetDir, "meta.json");
    const readmeFile = path.join(targetDir, "README.md");
    expect(result).toMatchObject({ ok: true, targetDir, createdFiles: [metaFile, readmeFile] });
    const meta = JSON.parse(fs.readFileSync(metaFile, "utf8"));
    expect(meta).toMatchObject({
      id: options.id,
      category: options.category,
      title: options.title,
      creator: options.creator,
      license: "MIT",
    });
    expect(LibraryCraftMetadataSchema.safeParse(meta).success).toBe(true);
    const readme = fs.readFileSync(readmeFile, "utf8");
    expect(readme.match(/^## /gm)).toHaveLength(5);
    expect(readme).toContain("核心亮点与适用场景 / Why It Shines");
    expect(readme.length).toBeGreaterThan(200);
    expect(fs.statSync(path.join(targetDir, "preview")).isDirectory()).toBe(true);
    expect(fs.statSync(path.join(targetDir, "source")).isDirectory()).toBe(true);
    expect(scaffoldResourceEntry(root, options).ok).toBe(false);
    expect(scaffoldResourceEntry(root, { ...options, id: "../escape" }).ok).toBe(false);
    expect(scaffoldResourceEntry(root, { ...options, category: "invalid-category" }).ok).toBe(
      false,
    );
  });

  it("returns a reusable preset catalog entry and preserves the existing catalog", () => {
    const root = fixtureRoot();
    const filename = json(root, "domains/video/presets/audio/catalog.json", { assets: [] });
    const result = scaffoldResourceEntry(root, {
      tier: "preset",
      category: "audio",
      id: "ocean",
      title: "Ocean pulse",
    });
    expect(result).toMatchObject({ ok: true, createdFiles: [], targetDir: path.dirname(filename) });
    const entry = JSON.parse(result.notes.at(-1) ?? "{}");
    expect(entry).toMatchObject({ id: "ocean", category: "bgm", relativePath: "bgm/ocean.wav" });
    expect(PresetCraftMetadataSchema.safeParse(entry).success).toBe(true);
    expect(fs.readFileSync(filename, "utf8")).toBe('{"assets":[]}');
    expect(result.notes.join("\n")).toContain(path.join(path.dirname(filename), "bgm/ocean.wav"));
  });
});
