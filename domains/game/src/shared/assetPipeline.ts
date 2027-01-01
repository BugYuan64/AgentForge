import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { HandoffAssetKind } from "../../../../platform/contracts/handoff.js";
import { importHandoffBundle } from "../../../../platform/core/handoff.js";
import { sha256Buffer, sha256FileStream } from "../../../../platform/core/hash.js";
import { isFile, resolveGamePath } from "../gameWorkspace.js";

export const GameAssetCategorySchema = z.enum([
  "model_3d",
  "image",
  "audio",
  "font",
  "shader",
  "resource",
  "hdri",
  "other",
]);
export type GameAssetCategory = z.infer<typeof GameAssetCategorySchema>;

export const GameAssetImportSettingsSchema = z.object({
  sceneName: z.string().min(1).optional(),
  targetSubDir: z.string().min(1).optional(),
  generateWrapperScene: z.boolean().default(true),
  wrapNodeName: z.string().min(1).optional(),
  requirePassedChecks: z.boolean().default(true),
});
export type GameAssetImportSettings = z.infer<typeof GameAssetImportSettingsSchema>;

export const GAME_ASSET_DIRS: Record<GameAssetCategory, string> = {
  model_3d: "assets/models",
  image: "assets/textures",
  audio: "assets/audio",
  font: "assets/fonts",
  shader: "assets/shaders",
  resource: "assets/resources",
  hdri: "assets/hdri",
  other: "assets/other",
};

export interface GameImportedAssetRecord {
  artifactId?: string;
  bundleId?: string;
  sourcePath: string;
  sourceSha256: string;
  relativePath: string;
  kind: GameAssetCategory;
  bytes: number;
  reused: boolean;
  wrapperScenePath?: string;
  importSettings?: Record<string, unknown>;
  license?: string;
  provenance?: string;
}

export interface PrepareGameAssetImportsResult {
  assets: GameImportedAssetRecord[];
  writeFiles: Array<{ relativePath: string; content: string; encoding: "base64" | "utf8" }>;
  registerAssets: Array<{
    artifactId?: string;
    relativePath: string;
    kind: string;
    sha256?: string;
    bundleId?: string;
    importSettings?: Record<string, unknown>;
    license?: string;
    provenance?: Record<string, unknown>;
  }>;
  registerScenes: string[];
}

export function classifyGameAssetKind(filename: string, explicitKind?: string): GameAssetCategory {
  if (explicitKind) {
    if (explicitKind === "model_3d") return "model_3d";
    if (explicitKind === "image") return "image";
    if (explicitKind === "audio") return "audio";
    if (explicitKind === "shader") return "shader";
    if (explicitKind === "font") return "font";
    if (explicitKind === "hdri") return "hdri";
    if (explicitKind === "resource") return "resource";
  }
  const ext = path.extname(filename).toLowerCase();
  if (ext === ".glb" || ext === ".gltf") return "model_3d";
  if ([".png", ".jpg", ".jpeg", ".webp", ".svg"].includes(ext)) return "image";
  if ([".wav", ".ogg", ".mp3"].includes(ext)) return "audio";
  if ([".ttf", ".otf", ".woff2"].includes(ext)) return "font";
  if (ext === ".gdshader") return "shader";
  if (ext === ".tres" || ext === ".res") return "resource";
  if (ext === ".hdr" || ext === ".exr") return "hdri";
  return "other";
}

export function validateGameAssetMagic(
  bytes: Buffer,
  filename: string,
  kind: GameAssetCategory,
): void {
  const ext = path.extname(filename).toLowerCase();
  if (bytes.length === 0) {
    throw new Error(`Game asset '${filename}' is empty.`);
  }
  if (ext === ".glb" || (kind === "model_3d" && ext !== ".gltf")) {
    if (bytes.length < 12 || bytes.toString("ascii", 0, 4) !== "glTF") {
      throw new Error(`Expected a valid GLB 2.0 binary at '${filename}'.`);
    }
    return;
  }
  if (ext === ".png") {
    if (
      bytes.length < 24 ||
      bytes.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a" ||
      bytes.toString("ascii", 12, 16) !== "IHDR"
    ) {
      throw new Error(`Invalid PNG signature at '${filename}'.`);
    }
    return;
  }
  if (ext === ".jpg" || ext === ".jpeg") {
    if (bytes.length < 3 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) {
      throw new Error(`Invalid JPEG signature at '${filename}'.`);
    }
    return;
  }
  if (ext === ".webp") {
    if (
      bytes.length < 12 ||
      bytes.toString("ascii", 0, 4) !== "RIFF" ||
      bytes.toString("ascii", 8, 12) !== "WEBP"
    ) {
      throw new Error(`Invalid WebP signature at '${filename}'.`);
    }
    return;
  }
  if (ext === ".wav") {
    if (
      bytes.length < 12 ||
      bytes.toString("ascii", 0, 4) !== "RIFF" ||
      bytes.toString("ascii", 8, 12) !== "WAVE"
    ) {
      throw new Error(`Invalid WAV signature at '${filename}'.`);
    }
    return;
  }
  if (ext === ".ogg") {
    if (bytes.length < 4 || bytes.toString("ascii", 0, 4) !== "OggS") {
      throw new Error(`Invalid Ogg signature at '${filename}'.`);
    }
    return;
  }
  if (ext === ".gdshader") {
    const text = bytes.toString("utf8");
    if (!/\bshader_type\s+(?:canvas_item|spatial|particles|sky|fog)\s*;/.test(text)) {
      throw new Error(`Invalid Godot shader '${filename}': missing shader_type declaration.`);
    }
    return;
  }
  if (ext === ".tres") {
    const text = bytes
      .toString("utf8")
      .replace(/^\uFEFF/, "")
      .trimStart();
    if (!text.startsWith("[gd_resource")) {
      throw new Error(`Invalid Godot resource '${filename}': missing '[gd_resource' header.`);
    }
    return;
  }
  if (ext === ".json") {
    const text = bytes.toString("utf8").replace(/^\uFEFF/, "");
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      throw new Error(
        `Invalid JSON asset '${filename}': ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (!parsed || typeof parsed !== "object") {
      throw new Error(`Invalid JSON asset '${filename}': root value must be an object or array.`);
    }
  }
}

function safeFilename(raw: string): string {
  const base = path.basename(raw.replaceAll("\\", "/")).trim();
  const sanitized = base.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[^A-Za-z0-9]+/, "");
  if (!sanitized || sanitized.length > 160) {
    throw new Error(`Invalid game asset filename '${raw}'.`);
  }
  return sanitized;
}

function isTextAsset(filename: string): boolean {
  return /\.(?:gdshader|tres|svg|gltf|gd|tscn|json)$/i.test(filename);
}

export function prepareGameAssetImports(input: {
  projectRoot: string;
  existingAssets?: ReadonlyArray<{
    relativePath: string;
    kind: string;
    sha256?: string;
    artifactId?: string;
  }>;
  filePath?: string;
  filePaths?: string[];
  handoffBundlePath?: string;
  expectedKinds?: HandoffAssetKind[];
  settings?: z.input<typeof GameAssetImportSettingsSchema>;
}): PrepareGameAssetImportsResult {
  const settings = GameAssetImportSettingsSchema.parse(input.settings ?? {});
  const sources: Array<{
    sourcePath: string;
    artifactId?: string;
    bundleId?: string;
    explicitKind?: string;
    expectedSha256?: string;
    license?: string;
    provenance?: string;
    filename?: string;
    metadata?: Record<string, unknown>;
  }> = [];

  if (input.handoffBundlePath) {
    const bundle = importHandoffBundle(input.handoffBundlePath, {
      ...(input.expectedKinds?.length ? { expectedKinds: input.expectedKinds } : {}),
      requirePassedChecks: settings.requirePassedChecks,
    });
    for (const asset of bundle.assets) {
      sources.push({
        sourcePath: asset.absolutePath,
        artifactId: asset.entry.id,
        bundleId: bundle.manifest.bundleId,
        explicitKind: asset.entry.kind,
        expectedSha256: asset.entry.sha256,
        license: asset.entry.license,
        provenance: asset.entry.provenance,
        filename: asset.entry.filename,
        metadata: asset.entry.metadata,
      });
    }
  }
  if (input.filePath) {
    sources.push({ sourcePath: path.resolve(input.filePath) });
  }
  if (input.filePaths?.length) {
    for (const filePath of input.filePaths) {
      sources.push({ sourcePath: path.resolve(filePath) });
    }
  }
  if (sources.length === 0) {
    throw new Error("prepareGameAssetImports requires filePath, filePaths, or handoffBundlePath.");
  }

  const existingByPath = new Map(
    (input.existingAssets ?? []).map((entry) => [entry.relativePath.toLowerCase(), entry]),
  );
  const assets: GameImportedAssetRecord[] = [];
  const writeFiles: PrepareGameAssetImportsResult["writeFiles"] = [];
  const registerAssets: PrepareGameAssetImportsResult["registerAssets"] = [];
  const registerScenes: string[] = [];

  for (let i = 0; i < sources.length; i++) {
    const source = sources[i]!;
    if (!isFile(source.sourcePath)) {
      throw new Error(`Game asset source file does not exist: '${source.sourcePath}'.`);
    }
    const filename = safeFilename(source.filename ?? path.basename(source.sourcePath));
    const kind = classifyGameAssetKind(filename, source.explicitKind);
    const bytes = fs.readFileSync(source.sourcePath);
    const sourceSha256 = sha256Buffer(bytes);
    if (
      source.expectedSha256 &&
      sourceSha256.toLowerCase() !== source.expectedSha256.toLowerCase()
    ) {
      throw new Error(
        `SHA-256 mismatch for imported asset '${filename}' (expected ${source.expectedSha256}, got ${sourceSha256}).`,
      );
    }
    validateGameAssetMagic(bytes, filename, kind);

    const targetDir = settings.targetSubDir
      ? settings.targetSubDir.replaceAll("\\", "/").replace(/^\/+|\/+$/g, "")
      : GAME_ASSET_DIRS[kind];
    const relativePath = `${targetDir}/${filename}`;
    const absTarget = resolveGamePath(input.projectRoot, relativePath);

    let reused = false;
    const existingEntry = existingByPath.get(relativePath.toLowerCase());
    if (isFile(absTarget)) {
      const existingDigest = existingEntry?.sha256 ?? sha256FileStream(absTarget).sha256;
      if (existingDigest.toLowerCase() === sourceSha256.toLowerCase()) {
        reused = true;
      } else {
        throw new Error(
          `Asset collision at '${relativePath}': existing file SHA-256 (${existingDigest.slice(0, 12)}) differs from incoming (${sourceSha256.slice(0, 12)}). Specify a different filename or targetSubDir.`,
        );
      }
    }

    if (!reused) {
      if (isTextAsset(filename)) {
        writeFiles.push({ relativePath, content: bytes.toString("utf8"), encoding: "utf8" });
      } else {
        writeFiles.push({ relativePath, content: bytes.toString("base64"), encoding: "base64" });
      }
    }

    let wrapperScenePath: string | undefined;
    if (kind === "model_3d" && settings.generateWrapperScene && /\.glb$/i.test(filename)) {
      const stem = path
        .basename(filename, path.extname(filename))
        .replace(/[^A-Za-z0-9._-]+/g, "-")
        .toLowerCase();
      const rawScene =
        settings.sceneName && sources.length === 1 ? settings.sceneName : `scenes/${stem}.tscn`;
      const sceneRel = rawScene.endsWith(".tscn") ? rawScene : `${rawScene}.tscn`;
      resolveGamePath(input.projectRoot, sceneRel);
      wrapperScenePath = sceneRel;
      const nodeName = (settings.wrapNodeName ?? stem).replace(/[^\w -]/g, "_") || "Model";
      const sceneContent = `[gd_scene load_steps=2 format=3]\n\n[ext_resource type="PackedScene" path="res://${relativePath}" id="1"]\n\n[node name="${nodeName}" instance=ExtResource("1")]\n`;
      if (!reused || !isFile(resolveGamePath(input.projectRoot, sceneRel))) {
        writeFiles.push({ relativePath: sceneRel, content: sceneContent, encoding: "utf8" });
      }
      registerScenes.push(sceneRel);
    }

    const importSettingsMeta: Record<string, unknown> = {
      generateWrapperScene: settings.generateWrapperScene,
      ...(settings.targetSubDir ? { targetSubDir: settings.targetSubDir } : {}),
      ...(wrapperScenePath ? { wrapperScenePath } : {}),
      ...(source.metadata && Object.keys(source.metadata).length > 0
        ? { handoffMetadata: source.metadata }
        : {}),
    };

    assets.push({
      ...(source.artifactId ? { artifactId: source.artifactId } : {}),
      ...(source.bundleId ? { bundleId: source.bundleId } : {}),
      sourcePath: source.sourcePath,
      sourceSha256,
      relativePath,
      kind,
      bytes: bytes.length,
      reused,
      ...(wrapperScenePath ? { wrapperScenePath } : {}),
      importSettings: importSettingsMeta,
      ...(source.license ? { license: source.license } : {}),
      ...(source.provenance ? { provenance: source.provenance } : {}),
    });

    registerAssets.push({
      ...(source.artifactId ? { artifactId: source.artifactId } : {}),
      relativePath,
      kind,
      sha256: sourceSha256,
      ...(source.bundleId ? { bundleId: source.bundleId } : {}),
      importSettings: importSettingsMeta,
      ...(source.license ? { license: source.license } : {}),
      ...(source.provenance
        ? { provenance: { source: source.provenance, sourceSha256 } }
        : { provenance: { sourceSha256 } }),
    });
  }

  return { assets, writeFiles, registerAssets, registerScenes };
}
