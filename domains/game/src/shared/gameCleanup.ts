import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { GameJobLedger } from "./gameJobLedger.js";

export const CleanupGameOptionsSchema = z.object({
  tempCaptures: z.boolean().default(true),
  godotCache: z.boolean().default(false),
  failedExports: z.boolean().default(false),
  supersededExports: z.boolean().default(false),
  orphanExports: z.boolean().default(false),
  unusedAssets: z.boolean().default(false),
  dryRun: z.boolean().default(true),
});
export type CleanupGameOptions = z.infer<typeof CleanupGameOptionsSchema>;

export interface GameCleanupReport {
  projectId: string;
  dryRun: boolean;
  freedBytes: number;
  removedFiles: number;
  removedDirs: number;
  removedPaths: string[];
  preservedPaths: string[];
  skipped: Array<{ path: string; reason: string }>;
}

function isContained(root: string, target: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(target));
  return !rel.startsWith("..") && !path.isAbsolute(rel);
}

function measureEntry(target: string): { bytes: number; files: number; dirs: number } {
  const stat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (!stat || stat.isSymbolicLink()) return { bytes: 0, files: 0, dirs: 0 };
  if (stat.isFile()) return { bytes: stat.size, files: 1, dirs: 0 };
  if (!stat.isDirectory()) return { bytes: 0, files: 0, dirs: 0 };
  let bytes = 0;
  let files = 0;
  let dirs = 1;
  for (const entry of fs.readdirSync(target, { withFileTypes: true })) {
    const child = measureEntry(path.join(target, entry.name));
    bytes += child.bytes;
    files += child.files;
    dirs += child.dirs;
  }
  return { bytes, files, dirs };
}

function collectReferencedResPaths(projectRoot: string, extraRefs: readonly string[]): Set<string> {
  const refs = new Set(
    extraRefs.map((r) =>
      r
        .replace(/^res:\/\//, "")
        .replaceAll("\\", "/")
        .toLowerCase(),
    ),
  );
  const scanFiles = ["project.godot", "workspace.json"];
  for (const name of scanFiles) {
    const filePath = path.join(projectRoot, name);
    if (fs.statSync(filePath, { throwIfNoEntry: false })?.isFile()) {
      const text = fs.readFileSync(filePath, "utf8");
      for (const match of text.matchAll(/res:\/\/([^"'\s)]+)/g)) {
        refs.add(match[1]!.toLowerCase());
      }
      if (name === "workspace.json") {
        try {
          const ws = JSON.parse(text) as { assets?: Array<{ relativePath?: string }> };
          for (const asset of ws.assets ?? []) {
            if (asset.relativePath) refs.add(asset.relativePath.toLowerCase());
          }
        } catch {
          // Ignore malformed workspace.json during reference scan.
        }
      }
    }
  }
  for (const dirName of ["scenes", "scripts"]) {
    const dir = path.join(projectRoot, dirName);
    if (!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) continue;
    for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !/\.(?:tscn|tres|gd|gdshader)$/i.test(entry.name)) continue;
      const fullPath = path.join(entry.parentPath, entry.name);
      const text = fs.readFileSync(fullPath, "utf8");
      for (const match of text.matchAll(/res:\/\/([^"'\s)]+)/g)) {
        refs.add(match[1]!.toLowerCase());
      }
    }
  }
  return refs;
}

export function cleanupGameProject(input: {
  projectId: string;
  projectRoot: string;
  stateDir?: string;
  options?: z.input<typeof CleanupGameOptionsSchema>;
  referencedAssetPaths?: readonly string[];
  activeJobCount?: number;
}): GameCleanupReport {
  if ((input.activeJobCount ?? 0) > 0) {
    throw new Error(
      `Cleanup refused for project '${input.projectId}': ${input.activeJobCount} active job(s) are still running.`,
    );
  }
  const opts = CleanupGameOptionsSchema.parse(input.options ?? {});
  const projectRoot = path.resolve(input.projectRoot);
  const stateDir = path.resolve(input.stateDir ?? path.join(projectRoot, ".vc-game"));
  const ledger = new GameJobLedger(stateDir);
  const receipt = ledger.readSliceReceipt();
  const protectedAbs = new Set<string>();
  const preservedPaths: string[] = [];
  const skipped: Array<{ path: string; reason: string }> = [];
  const removedPaths: string[] = [];
  let freedBytes = 0;
  let removedFiles = 0;
  let removedDirs = 0;

  const markProtected = (p: string) => {
    protectedAbs.add(path.resolve(p).toLowerCase());
    if (fs.existsSync(p)) preservedPaths.push(p);
  };

  for (const name of [
    "project.godot",
    "workspace.json",
    "export_presets.cfg",
    "scenes",
    "scripts",
    "prompts",
  ]) {
    markProtected(path.join(projectRoot, name));
  }
  for (const p of [
    ledger.ledgerPath,
    ledger.lockPath,
    path.join(stateDir, "receipts"),
    path.join(stateDir, "reports"),
  ]) {
    markProtected(p);
  }
  if (receipt) {
    for (const p of receipt.capturePaths) markProtected(p);
    if (receipt.contactSheetPath) markProtected(receipt.contactSheetPath);
  }

  const jobs = ledger.list();
  const completedExports = jobs.filter(
    (j) => j.status === "completed" && (j.kind === "export_release" || j.kind === "export_debug"),
  );
  const latestCompletedExport = completedExports[0];
  if (latestCompletedExport?.targetPath) {
    markProtected(latestCompletedExport.targetPath);
  }

  const tryRemove = (target: string, containmentRoot: string, reason: string) => {
    const resolved = path.resolve(target);
    if (!isContained(containmentRoot, resolved)) {
      skipped.push({ path: resolved, reason: "outside_project_root" });
      return;
    }
    const stat = fs.lstatSync(resolved, { throwIfNoEntry: false });
    if (!stat) return;
    if (stat.isSymbolicLink()) {
      skipped.push({ path: resolved, reason: "symlink_refused" });
      return;
    }
    if (protectedAbs.has(resolved.toLowerCase())) {
      skipped.push({ path: resolved, reason: `protected:${reason}` });
      return;
    }
    const measured = measureEntry(resolved);
    if (!opts.dryRun) {
      fs.rmSync(resolved, { recursive: true, force: true });
    }
    removedPaths.push(resolved);
    freedBytes += measured.bytes;
    removedFiles += measured.files;
    removedDirs += measured.dirs;
  };

  if (opts.tempCaptures) {
    const capturesDir = path.join(stateDir, "captures");
    if (fs.statSync(capturesDir, { throwIfNoEntry: false })?.isDirectory()) {
      for (const entry of fs.readdirSync(capturesDir, { withFileTypes: true })) {
        const jobDir = path.join(capturesDir, entry.name);
        if (receipt?.jobId && entry.name === receipt.jobId) {
          skipped.push({ path: jobDir, reason: "referenced_by_latest_slice_receipt" });
          continue;
        }
        tryRemove(jobDir, stateDir, "temp_capture");
      }
    }
  }

  if (opts.godotCache) {
    const godotCacheDir = path.join(projectRoot, ".godot");
    if (fs.existsSync(godotCacheDir)) {
      tryRemove(godotCacheDir, projectRoot, "godot_cache");
    }
  }

  if (opts.failedExports || opts.supersededExports || opts.orphanExports) {
    const exportsDir = path.join(projectRoot, "exports");
    if (fs.statSync(exportsDir, { throwIfNoEntry: false })?.isDirectory()) {
      const knownPaths = new Set(
        jobs.filter((j) => j.targetPath).map((j) => path.resolve(j.targetPath!).toLowerCase()),
      );
      const failedPaths = new Set(
        jobs
          .filter((j) => j.status === "failed" && j.targetPath)
          .map((j) => path.resolve(j.targetPath!).toLowerCase()),
      );
      const supersededPaths = new Set(
        completedExports
          .slice(1)
          .filter((j) => j.targetPath)
          .map((j) => path.resolve(j.targetPath!).toLowerCase()),
      );
      for (const entry of fs.readdirSync(exportsDir, { recursive: true, withFileTypes: true })) {
        if (!entry.isFile()) continue;
        const full = path.join(entry.parentPath, entry.name);
        const key = path.resolve(full).toLowerCase();
        if (protectedAbs.has(key)) continue;
        if (opts.failedExports && failedPaths.has(key)) {
          tryRemove(full, projectRoot, "failed_export");
        } else if (opts.supersededExports && supersededPaths.has(key)) {
          tryRemove(full, projectRoot, "superseded_export");
        } else if (opts.orphanExports && !knownPaths.has(key)) {
          tryRemove(full, projectRoot, "orphan_export");
        }
      }
    }
  }

  if (opts.unusedAssets) {
    const assetsDir = path.join(projectRoot, "assets");
    if (fs.statSync(assetsDir, { throwIfNoEntry: false })?.isDirectory()) {
      const refs = collectReferencedResPaths(projectRoot, input.referencedAssetPaths ?? []);
      for (const entry of fs.readdirSync(assetsDir, { recursive: true, withFileTypes: true })) {
        if (!entry.isFile()) continue;
        const full = path.join(entry.parentPath, entry.name);
        const rel = path.relative(projectRoot, full).split(path.sep).join("/").toLowerCase();
        if (refs.has(rel)) {
          preservedPaths.push(full);
          continue;
        }
        tryRemove(full, projectRoot, "unused_asset");
      }
    }
  } else {
    markProtected(path.join(projectRoot, "assets"));
  }

  return {
    projectId: input.projectId,
    dryRun: opts.dryRun,
    freedBytes,
    removedFiles,
    removedDirs,
    removedPaths,
    preservedPaths: [...new Set(preservedPaths)],
    skipped,
  };
}
