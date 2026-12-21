import fs from "node:fs";
import path from "node:path";
import {
  HANDOFF_SCHEMA_VERSION,
  type HandoffAssetEntry,
  type HandoffAssetKind,
  type HandoffCheckReceipt,
  type HandoffDomain,
  type HandoffManifest,
  HandoffManifestSchema,
} from "../contracts/handoff.js";
import { platformShortId, sha256FileStream } from "./hash.js";
import {
  atomicWritePlatformFile,
  copyFileSafeCow,
  normalizePlatformRelativePath,
  resolveContainedPlatformPath,
} from "./paths.js";

export const HANDOFF_MANIFEST_FILENAME = "handoff.manifest.json" as const;

export interface ExportHandoffAssetInput {
  id?: string;
  sourcePath: string;
  kind: HandoffAssetKind;
  filename?: string;
  mimeType?: string;
  license?: string;
  provenance?: string;
  metadata?: Record<string, unknown>;
}

export interface ExportHandoffBundleInput {
  outputDir: string;
  bundleId?: string;
  title?: string;
  notes?: string;
  producer: {
    domain: HandoffDomain;
    projectId: string;
    toolVersion?: string;
    taskId?: string;
  };
  assets: ExportHandoffAssetInput[];
  checks?: HandoffCheckReceipt[];
}

export interface ExportHandoffBundleResult {
  bundleDir: string;
  manifestPath: string;
  manifest: HandoffManifest;
}

export interface VerifiedHandoffAsset {
  entry: HandoffAssetEntry;
  absolutePath: string;
}

export interface ImportHandoffBundleResult {
  bundleDir: string;
  manifestPath: string;
  manifest: HandoffManifest;
  assets: VerifiedHandoffAsset[];
}

function guessMimeType(filename: string, kind: HandoffAssetKind): string {
  const ext = path.extname(filename).toLowerCase();
  if (ext === ".glb") return "model/gltf-binary";
  if (ext === ".gltf") return "model/gltf+json";
  if (ext === ".png") return "image/png";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".webp") return "image/webp";
  if (ext === ".svg") return "image/svg+xml";
  if (ext === ".mp4") return ["video", "mp4"].join("/");
  if (ext === ".webm") return ["video", "webm"].join("/");
  if (ext === ".wav") return "audio/wav";
  if (ext === ".mp3") return "audio/mpeg";
  if (ext === ".ogg") return "audio/ogg";
  if (ext === ".gd" || ext === ".tscn" || ext === ".tres" || ext === ".gdshader") {
    return "text/plain";
  }
  if (ext === ".json") return "application/json";
  if (kind === "model_3d") return "model/gltf-binary";
  if (kind === "image") return "image/png";
  if (kind === "video") return ["video", "mp4"].join("/");
  if (kind === "audio") return "audio/wav";
  return "application/octet-stream";
}

function sanitizeAssetFilename(raw: string): string {
  const base = path.basename(raw.replaceAll("\\", "/")).trim();
  const safe = base.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[^A-Za-z0-9]+/, "");
  if (!safe || safe.length > 160) {
    throw new Error(`Invalid handoff asset filename '${raw}'`);
  }
  return safe;
}

export function exportHandoffBundle(input: ExportHandoffBundleInput): ExportHandoffBundleResult {
  if (!input.assets.length) {
    throw new Error("Handoff bundle requires at least one asset");
  }
  const bundleId = input.bundleId ?? platformShortId("handoff");
  const rootParent = path.resolve(input.outputDir);
  fs.mkdirSync(rootParent, { recursive: true });
  const bundleDir = resolveContainedPlatformPath(rootParent, bundleId);
  fs.mkdirSync(bundleDir, { recursive: true });

  const usedFilenames = new Set<string>();
  const entries: HandoffAssetEntry[] = [];
  for (let i = 0; i < input.assets.length; i++) {
    const asset = input.assets[i]!;
    const sourcePath = path.resolve(asset.sourcePath);
    const stat = fs.lstatSync(sourcePath, { throwIfNoEntry: false });
    if (!stat?.isFile()) {
      throw new Error(`Handoff asset source is missing or not a file: ${sourcePath}`);
    }
    const baseName = sanitizeAssetFilename(asset.filename ?? path.basename(sourcePath));
    let uniqueName = baseName;
    if (usedFilenames.has(uniqueName.toLowerCase())) {
      const ext = path.extname(baseName);
      const stem = baseName.slice(0, baseName.length - ext.length);
      uniqueName = `${stem}-${i + 1}${ext}`;
    }
    usedFilenames.add(uniqueName.toLowerCase());

    const relativePath = normalizePlatformRelativePath(`assets/${uniqueName}`);
    const destPath = resolveContainedPlatformPath(bundleDir, relativePath);
    copyFileSafeCow(sourcePath, destPath);
    const { sha256, size } = sha256FileStream(destPath);
    entries.push({
      id: asset.id ?? platformShortId("asset"),
      kind: asset.kind,
      filename: uniqueName,
      relativePath,
      mimeType: asset.mimeType ?? guessMimeType(uniqueName, asset.kind),
      bytes: size,
      sha256,
      ...(asset.license ? { license: asset.license } : {}),
      ...(asset.provenance ? { provenance: asset.provenance } : {}),
      metadata: asset.metadata ?? {},
    });
  }

  const manifest = HandoffManifestSchema.parse({
    schemaVersion: HANDOFF_SCHEMA_VERSION,
    bundleId,
    ...(input.title ? { title: input.title } : {}),
    ...(input.notes ? { notes: input.notes } : {}),
    createdAt: new Date().toISOString(),
    producer: {
      domain: input.producer.domain,
      projectId: input.producer.projectId,
      toolVersion: input.producer.toolVersion ?? "0.1.0",
      ...(input.producer.taskId ? { taskId: input.producer.taskId } : {}),
    },
    assets: entries,
    checks: input.checks ?? [],
  });

  const manifestPath = resolveContainedPlatformPath(bundleDir, HANDOFF_MANIFEST_FILENAME);
  atomicWritePlatformFile(bundleDir, manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  return { bundleDir, manifestPath, manifest };
}

export function importHandoffBundle(
  bundlePathOrManifest: string,
  options: { expectedKinds?: HandoffAssetKind[]; requirePassedChecks?: boolean } = {},
): ImportHandoffBundleResult {
  const resolved = path.resolve(bundlePathOrManifest);
  const stat = fs.lstatSync(resolved, { throwIfNoEntry: false });
  if (!stat) {
    throw new Error(`Handoff bundle not found: ${resolved}`);
  }
  const bundleDir = stat.isDirectory() ? resolved : path.dirname(resolved);
  const manifestPath = stat.isDirectory()
    ? resolveContainedPlatformPath(bundleDir, HANDOFF_MANIFEST_FILENAME)
    : resolved;
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`Handoff manifest not found: ${manifestPath}`);
  }
  const manifest = HandoffManifestSchema.parse(JSON.parse(fs.readFileSync(manifestPath, "utf8")));

  if (options.requirePassedChecks && manifest.checks.some((c) => c.verdict === "failed")) {
    const failed = manifest.checks
      .filter((c) => c.verdict === "failed")
      .map((c) => c.checkerId)
      .join(", ");
    throw new Error(`Handoff bundle '${manifest.bundleId}' carries failed checks: ${failed}`);
  }

  const verified: VerifiedHandoffAsset[] = [];
  for (const entry of manifest.assets) {
    const absolutePath = resolveContainedPlatformPath(bundleDir, entry.relativePath);
    const assetStat = fs.lstatSync(absolutePath, { throwIfNoEntry: false });
    if (!assetStat?.isFile()) {
      throw new Error(
        `Handoff bundle '${manifest.bundleId}' missing asset file '${entry.relativePath}'`,
      );
    }
    const { sha256, size } = sha256FileStream(absolutePath);
    if (sha256.toLowerCase() !== entry.sha256.toLowerCase()) {
      throw new Error(
        `Handoff bundle '${manifest.bundleId}' SHA-256 mismatch on '${entry.relativePath}' (expected ${entry.sha256}, got ${sha256})`,
      );
    }
    if (size !== entry.bytes) {
      throw new Error(
        `Handoff bundle '${manifest.bundleId}' size mismatch on '${entry.relativePath}' (expected ${entry.bytes}, got ${size})`,
      );
    }
    if (!options.expectedKinds || options.expectedKinds.includes(entry.kind)) {
      verified.push({ entry, absolutePath });
    }
  }

  if (options.expectedKinds?.length && verified.length === 0) {
    throw new Error(
      `Handoff bundle '${manifest.bundleId}' contains no assets matching kinds [${options.expectedKinds.join(", ")}]`,
    );
  }

  return { bundleDir, manifestPath, manifest, assets: verified };
}
