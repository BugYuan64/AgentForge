import fs from "node:fs";
import path from "node:path";
import { platformShortId } from "../../../../../../platform/core/hash.js";
import { resolveDomainOutputRoot } from "../../../../../../platform/core/projectRoots.js";
import { resolveContainedPath } from "../../../shared/paths.js";
import type { DiffusionJobRecord } from "../../../video-diffusion/jobLedger.js";

export interface BatchResultItem {
  index: number;
  shotId?: string;
  dependsOnShotId?: string;
  ok: boolean;
  inFlight?: boolean;
  jobId?: string;
  outputPath?: string;
  assetId?: string;
  cacheHit?: boolean;
  keyframeCritic?: DiffusionJobRecord["keyframeCriticSummary"];
  resumedFromManifest?: boolean;
  chainedFromTailFrameAssetId?: string;
  attempts: number;
  error?: string;
}

export function batchItemKey(idx: number, shotId?: string): string {
  return shotId?.trim() || `idx_${idx}`;
}

export function resolveBatchManifestPath(input: {
  args: Record<string, unknown>;
  dataRoot: string;
  repoRoot: string;
  registeredBatchProjectDir?: string;
}): string | undefined {
  const { args, dataRoot, repoRoot, registeredBatchProjectDir } = input;
  const rawManifestPath =
    typeof args.manifestPath === "string" && args.manifestPath.trim()
      ? args.manifestPath.trim()
      : undefined;
  if (rawManifestPath) {
    if (path.isAbsolute(rawManifestPath)) {
      return rawManifestPath;
    }
    const baseRoot =
      registeredBatchProjectDir ??
      resolveDomainOutputRoot({
        dataRoot,
        repoRoot,
        toolName: "media_produce(diffusion_batch)",
        projectDir: typeof args.projectDir === "string" ? args.projectDir : undefined,
        outputDir: typeof args.outputDir === "string" ? args.outputDir : undefined,
        registeredProjectDir: registeredBatchProjectDir,
        subDir: "diffusion",
      }).rootDir;
    return resolveContainedPath(baseRoot, rawManifestPath);
  }
  if (args.resume === true) {
    const batchOutDir = resolveDomainOutputRoot({
      dataRoot,
      repoRoot,
      toolName: "media_produce(diffusion_batch)",
      projectDir: typeof args.projectDir === "string" ? args.projectDir : undefined,
      outputDir: typeof args.outputDir === "string" ? args.outputDir : undefined,
      registeredProjectDir: registeredBatchProjectDir,
      subDir: "diffusion",
    }).rootDir;
    return path.join(batchOutDir, "batch-manifest.json");
  }
  return undefined;
}

export function loadBatchManifest(
  manifestPath: string | undefined,
  resumeEnabled: boolean,
): Record<string, BatchResultItem> {
  const manifestItems: Record<string, BatchResultItem> = {};
  if (
    resumeEnabled &&
    manifestPath &&
    fs.statSync(manifestPath, { throwIfNoEntry: false })?.isFile()
  ) {
    try {
      const parsedManifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
        items?: Record<string, BatchResultItem>;
      };
      if (parsedManifest?.items && typeof parsedManifest.items === "object") {
        Object.assign(manifestItems, parsedManifest.items);
      }
    } catch {
      // Ignore unreadable manifest and regenerate cleanly.
    }
  }
  return manifestItems;
}

export function createBatchManifestPersister(
  manifestPath: string | undefined,
  projectId: string,
  manifestItems: Record<string, BatchResultItem>,
): () => void {
  return () => {
    if (!manifestPath) return;
    fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
    const tmp = `${manifestPath}.${platformShortId("mf")}.tmp`;
    try {
      fs.writeFileSync(
        tmp,
        `${JSON.stringify(
          {
            schemaVersion: 1,
            projectId,
            updatedAt: new Date().toISOString(),
            items: manifestItems,
          },
          null,
          2,
        )}\n`,
        "utf8",
      );
      fs.renameSync(tmp, manifestPath);
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  };
}

export function buildBatchDependencyGraph(shotItems: Array<Record<string, unknown>>): {
  shotIdToIndex: Map<string, number>;
  depByIndex: Map<number, string>;
} {
  const shotIdToIndex = new Map<string, number>();
  const depByIndex = new Map<number, string>();
  for (const [idx, item] of shotItems.entries()) {
    const shotId =
      typeof item.shotId === "string" && item.shotId.trim() ? item.shotId.trim() : undefined;
    if (shotId) shotIdToIndex.set(shotId, idx);
    const dep =
      typeof item.dependsOnShotId === "string" && item.dependsOnShotId.trim()
        ? item.dependsOnShotId.trim()
        : undefined;
    if (dep) depByIndex.set(idx, dep);
  }

  // Detect circular dependsOnShotId graphs up front.
  const visitState = new Map<number, "visiting" | "done">();
  const checkCycle = (idx: number, trail: string[]) => {
    const state = visitState.get(idx);
    if (state === "done") return;
    const shotLabel =
      typeof shotItems[idx]?.shotId === "string" && String(shotItems[idx]!.shotId).trim()
        ? String(shotItems[idx]!.shotId).trim()
        : `#${idx}`;
    if (state === "visiting") {
      throw new Error(
        `Circular dependsOnShotId dependency detected: ${[...trail, shotLabel].join(" -> ")}.`,
      );
    }
    visitState.set(idx, "visiting");
    const depShotId = depByIndex.get(idx);
    if (depShotId !== undefined) {
      const depIdx = shotIdToIndex.get(depShotId);
      if (depIdx !== undefined) checkCycle(depIdx, [...trail, shotLabel]);
    }
    visitState.set(idx, "done");
  };
  for (let i = 0; i < shotItems.length; i++) checkCycle(i, []);

  return { shotIdToIndex, depByIndex };
}
