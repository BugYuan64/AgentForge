import fs from "node:fs";
import path from "node:path";
import { sha256Buffer, sha256FileStream } from "../../../../platform/core/hash.js";
import {
  atomicWritePlatformFile,
  resolveContainedPlatformPath,
} from "../../../../platform/core/paths.js";

export type ModelingDerivedOperation =
  | "apply_material"
  | "convert"
  | "center"
  | "draco"
  | "decimate_lod"
  | "screen_bake";

export interface DerivedAssetLineageRecord {
  schemaVersion: 1;
  derivedAssetId: string;
  derivedFromPath?: string;
  derivedFromSha256?: string;
  operation: ModelingDerivedOperation;
  params: Record<string, unknown>;
  outputPath: string;
  outputRelativePath: string;
  outputSha256: string;
  bytes: number;
  createdAt: string;
}

/**
 * Persists a non-destructive derived asset under `<projectDir>/assets/derived/<hash16>/<filename>`
 * alongside a `.lineage.json` record so user source assets stay strictly read-only.
 */
export function writeDerivedModelingAsset(options: {
  projectDir: string;
  filename: string;
  bytes: Buffer;
  operation: ModelingDerivedOperation;
  params: Record<string, unknown>;
  sourcePath?: string;
  derivedFromAssetId?: string;
}): DerivedAssetLineageRecord {
  const safeBase = path
    .basename(options.filename.replaceAll("\\", "/"))
    .replace(/[^A-Za-z0-9._-]+/g, "-");
  if (!safeBase || safeBase.startsWith(".")) {
    throw new Error(`Invalid derived asset filename '${options.filename}'`);
  }
  const outputSha256 = sha256Buffer(options.bytes);
  const hashDir = outputSha256.slice(0, 16);
  const relPath = `assets/derived/${hashDir}/${safeBase}`;
  const absOut = resolveContainedPlatformPath(options.projectDir, relPath);
  atomicWritePlatformFile(options.projectDir, absOut, options.bytes);

  const sourceSha256 =
    options.sourcePath && fs.statSync(options.sourcePath, { throwIfNoEntry: false })?.isFile()
      ? sha256FileStream(options.sourcePath).sha256
      : undefined;

  const record: DerivedAssetLineageRecord = {
    schemaVersion: 1,
    derivedAssetId: options.derivedFromAssetId
      ? `${options.derivedFromAssetId}:${options.operation}:${hashDir}`
      : `derived-${options.operation}-${hashDir}`,
    derivedFromPath: options.sourcePath ? path.resolve(options.sourcePath) : undefined,
    derivedFromSha256: sourceSha256,
    operation: options.operation,
    params: options.params,
    outputPath: absOut,
    outputRelativePath: relPath,
    outputSha256,
    bytes: options.bytes.length,
    createdAt: new Date().toISOString(),
  };

  const lineagePath = resolveContainedPlatformPath(options.projectDir, `${relPath}.lineage.json`);
  atomicWritePlatformFile(options.projectDir, lineagePath, `${JSON.stringify(record, null, 2)}\n`);
  return record;
}
