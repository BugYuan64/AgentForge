import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { ProjectState } from "../shared/contracts/index.js";
import { sha256File } from "../shared/hash.js";
import type { IVideoWorkspace } from "../shared/interfaces.js";
import {
  normalizeSafeRelativePath,
  PathSecurityError,
  resolveContainedPath,
} from "../shared/paths.js";

export const ClearCacheOptionsSchema = z.object({
  webpackCache: z.boolean().default(true),
  vitestCache: z.boolean().default(false),
  remotionBundles: z.boolean().default(true),
  workerRuns: z.boolean().default(false),
  dryRun: z.boolean().default(false),
});
export type ClearCacheOptions = z.input<typeof ClearCacheOptionsSchema>;

export const CleanupProjectBuildOptionsSchema = z.object({
  tempFiles: z.boolean().default(true),
  shotPreviews: z.boolean().default(true),
  shotStills: z.boolean().default(true),
  supersededFinalRenders: z.boolean().default(true),
  comparisons: z.boolean().default(false),
  rejectedDraftClips: z.boolean().default(false),
  deduplicatedDiffusionClips: z.boolean().default(true),
  orphanCustomShots: z.boolean().default(false),
  diffusionVerifyStrips: z.boolean().default(false),
  failedDiffusionClips: z.boolean().default(false),
  orphanDiffusionClips: z.boolean().default(false),
  unusedAssets: z.boolean().default(false),
  remotionBundles: z.boolean().default(true),
  webpackCache: z.boolean().default(true),
  dryRun: z.boolean().default(false),
});
export type CleanupProjectBuildOptions = z.input<typeof CleanupProjectBuildOptionsSchema>;

export interface CleanupSkippedItem {
  target: string;
  reason: string;
}

export interface CleanupReport {
  ok: true;
  scope: "cache" | "project_build";
  dryRun: boolean;
  projectId?: string;
  freedBytes: number;
  removedFiles: number;
  removedDirs: number;
  removedPaths: string[];
  preservedPaths: string[];
  skipped: CleanupSkippedItem[];
  clearedMemoryBundleEntries: number;
  removedAssetIds?: string[];
  orphanCustomShots?: string[];
  alreadyHardlinkedDiffusionClips?: number;
  notes?: string[];
  stateUpdated?: boolean;
}

export interface CleanableRenderer {
  hasActiveRenderJobs(projectId?: string): boolean;
  clearBundleCache(): { clearedMemoryEntries: number };
}

const MAX_REMOVED_PATHS = 200;
const reportPointerSchema = z.object({ reportId: z.string().regex(/^[\w-]+$/) });
const reportArtifactsSchema = z.object({ artifacts: z.array(z.unknown()) });
const artifactPathSchema = z.object({ relativePath: z.string() });
const verifiedPreviewReceiptSchema = z.object({ sheetRelativePath: z.string() });

type Selection = (relativePath: string, stat: fs.Stats) => "remove" | "search" | "skip";
const removeTree: Selection = () => "remove";
const emptyPaths: ReadonlySet<string> = new Set();

function createReport(scope: CleanupReport["scope"], dryRun: boolean): CleanupReport {
  return {
    ok: true,
    scope,
    dryRun,
    freedBytes: 0,
    removedFiles: 0,
    removedDirs: 0,
    removedPaths: [],
    preservedPaths: [],
    skipped: [],
    clearedMemoryBundleEntries: 0,
  };
}

function recordRemovedPath(report: CleanupReport, relativePath: string): void {
  const paths = report.removedPaths;
  if (paths.length === MAX_REMOVED_PATHS && relativePath >= paths[MAX_REMOVED_PATHS - 1]!) {
    return;
  }
  if (paths.includes(relativePath)) return;
  paths.push(relativePath);
  paths.sort();
  if (paths.length > MAX_REMOVED_PATHS) paths.pop();
}

function pathKey(relativePath: string): string {
  return process.platform === "win32" || process.platform === "darwin"
    ? relativePath.toLowerCase()
    : relativePath;
}

function isProtected(protectedPaths: ReadonlySet<string>, relativePath: string): boolean {
  let key = pathKey(relativePath);
  while (key !== ".") {
    if (protectedPaths.has(key)) return true;
    const parent = path.posix.dirname(key);
    if (parent === key) break;
    key = parent;
  }
  return false;
}

function inspectEntry(root: string, relativePath: string, report: CleanupReport) {
  try {
    if (
      relativePath.includes("\\") ||
      (process.platform === "win32" &&
        relativePath.split("/").some((part) => /[<>"|?*\x00-\x1f]|[. ]$/.test(part)))
    ) {
      throw new PathSecurityError(`Unsafe filename: ${relativePath}`);
    }
    const filename = resolveContainedPath(root, relativePath);
    const stat = fs.lstatSync(filename, { throwIfNoEntry: false });
    // resolveContainedPath uses existsSync, which misses dangling symbolic links.
    if (stat?.isSymbolicLink()) {
      throw new PathSecurityError(`Symlink traversal rejected: ${relativePath}`);
    }
    return stat ? { filename, stat } : undefined;
  } catch (error) {
    if (!(error instanceof PathSecurityError)) throw error;
    report.skipped.push({ target: relativePath, reason: error.message });
    return null;
  }
}

// A false return keeps the parent directory when an entry survives cleanup.
function cleanEntry(
  root: string,
  relativePath: string,
  report: CleanupReport,
  select: Selection = removeTree,
  protectedPaths = emptyPaths,
): boolean {
  if (isProtected(protectedPaths, relativePath)) return false;
  const entry = inspectEntry(root, relativePath, report);
  if (!entry) return false;
  const { filename, stat } = entry;
  const selection = select(relativePath, stat);
  if (selection === "skip") return false;

  const isDirectory = stat.isDirectory();
  let remove = selection === "remove";
  if (isDirectory) {
    const selectChild = selection === "remove" ? removeTree : select;
    for (const name of fs.readdirSync(filename).sort()) {
      const removed = cleanEntry(
        root,
        `${relativePath}/${name}`,
        report,
        selectChild,
        protectedPaths,
      );
      if (!removed) remove = false;
    }
  }
  if (!remove) return false;

  if (!report.dryRun) {
    const target = resolveContainedPath(root, relativePath);
    if (isDirectory) fs.rmdirSync(target);
    else fs.unlinkSync(target);
  }
  if (isDirectory) report.removedDirs += 1;
  else {
    report.removedFiles += 1;
    report.freedBytes += stat.size;
  }
  recordRemovedPath(report, relativePath);
  return true;
}

export function clearCache(
  context: { repoRoot: string; dataRoot: string; renderer?: CleanableRenderer },
  rawOptions?: ClearCacheOptions,
): CleanupReport {
  const { repoRoot, dataRoot, renderer } = context;
  const options = ClearCacheOptionsSchema.parse(rawOptions ?? {});
  const report = createReport("cache", options.dryRun);

  if (options.webpackCache) cleanEntry(repoRoot, "node_modules/.cache/webpack", report);
  if (options.vitestCache) {
    cleanEntry(repoRoot, "node_modules/.cache/.vitest-cache", report);
    cleanEntry(repoRoot, "node_modules/.vite", report);
  }
  if (options.remotionBundles) {
    if (renderer?.hasActiveRenderJobs()) {
      report.skipped.push({
        target: ".bundles",
        reason: "Active render jobs are currently queued or running",
      });
    } else if (canClearDataCache(repoRoot, dataRoot, ".bundles", report)) {
      if (!report.dryRun && renderer) {
        report.clearedMemoryBundleEntries = renderer.clearBundleCache().clearedMemoryEntries;
      }
      cleanEntry(dataRoot, ".bundles", report);
    }
  }
  if (options.workerRuns && canClearDataCache(repoRoot, dataRoot, "runs", report)) {
    cleanEntry(dataRoot, "runs", report);
  }
  return report;
}

function canClearDataCache(
  repoRoot: string,
  dataRoot: string,
  target: string,
  report: CleanupReport,
): boolean {
  const resolveRoot = (root: string) =>
    fs.existsSync(root) ? fs.realpathSync(root) : path.resolve(root);
  const protectedRoots = new Set([
    ".local/media-tools",
    ".local/交付",
    ".local/vite-scenes",
    "presets",
    "projects",
  ]);
  const relativeRoots = [
    path.relative(repoRoot, dataRoot),
    path.relative(resolveRoot(repoRoot), resolveRoot(dataRoot)),
  ];
  if (
    relativeRoots.some(
      (relativeRoot) =>
        !path.isAbsolute(relativeRoot) &&
        isProtected(protectedRoots, relativeRoot.split(path.sep).join("/") || "."),
    )
  ) {
    report.skipped.push({
      target,
      reason: "The data root is inside a protected repository directory",
    });
    return false;
  }
  return true;
}

function readJson(root: string, relativePath: string, report: CleanupReport): unknown {
  const entry = inspectEntry(root, relativePath, report);
  if (!entry?.stat.isFile()) return undefined;
  try {
    return JSON.parse(fs.readFileSync(entry.filename, "utf8"));
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

function latestReportPaths(projectDir: string, report: CleanupReport): string[] {
  const pointer = reportPointerSchema.safeParse(
    readJson(projectDir, "reports/latest.json", report),
  );
  if (!pointer.success) return [];
  const filename = `reports/${pointer.data.reportId}/report.json`;
  const evidence = reportArtifactsSchema.safeParse(readJson(projectDir, filename, report));
  if (!evidence.success) return [];
  const paths: string[] = [];
  for (const rawArtifact of evidence.data.artifacts) {
    const artifact = artifactPathSchema.safeParse(rawArtifact);
    if (!artifact.success) continue;
    try {
      paths.push(normalizeSafeRelativePath(artifact.data.relativePath));
    } catch (error) {
      if (!(error instanceof PathSecurityError)) throw error;
      report.skipped.push({ target: filename, reason: error.message });
    }
  }
  return paths;
}

function latestVerifiedPreviewPaths(projectDir: string, report: CleanupReport): string[] {
  const filename = "renders/stills/latest-verified-preview.json";
  const receipt = verifiedPreviewReceiptSchema.safeParse(readJson(projectDir, filename, report));
  if (!receipt.success) return [];
  try {
    return [filename, normalizeSafeRelativePath(receipt.data.sheetRelativePath)];
  } catch (error) {
    if (!(error instanceof PathSecurityError)) throw error;
    report.skipped.push({ target: filename, reason: error.message });
    return [filename];
  }
}

function cleanUnusedAssets(
  workspace: IVideoWorkspace,
  project: ProjectState,
  projectDir: string,
  protectedPaths: ReadonlySet<string>,
  report: CleanupReport,
): void {
  const referenced = workspace.listReferencedAssetIds(project.id);
  const referencedPaths = new Set(
    project.assets
      .filter((asset) => referenced.has(asset.id))
      .map((asset) => pathKey(normalizeSafeRelativePath(asset.relativePath))),
  );
  const unused = project.assets
    .filter((asset) => !referenced.has(asset.id))
    .map((asset) => ({
      id: asset.id,
      relativePath: normalizeSafeRelativePath(asset.relativePath),
    }));
  report.removedAssetIds = [];

  // The workspace prunes every unreferenced asset in one operation.
  const protectedAsset = unused.find(
    ({ relativePath }) =>
      isProtected(protectedPaths, relativePath) || isProtected(referencedPaths, relativePath),
  );
  if (protectedAsset) {
    report.skipped.push({
      target: protectedAsset.relativePath,
      reason: "Pruning unused assets would remove a protected file",
    });
    return;
  }
  const files = new Map<string, { relativePath: string; size: number }>();
  for (const { id, relativePath } of unused) {
    const entry = inspectEntry(projectDir, relativePath, report);
    if (entry === null) return;
    if (!entry) continue;
    if (!entry.stat.isFile()) {
      report.skipped.push({ target: relativePath, reason: "Asset path must be a regular file" });
      return;
    }
    files.set(id, { relativePath, size: entry.stat.size });
  }

  if (report.dryRun) {
    report.removedAssetIds = unused.map(({ id }) => id);
    for (const file of files.values()) report.freedBytes += file.size;
  } else {
    const pruned = workspace.pruneUnusedAssets(project.id, project.revision);
    report.removedAssetIds = pruned.removedAssetIds;
    report.freedBytes += pruned.freedBytes;
    report.stateUpdated ||= pruned.removedAssetIds.length > 0;
  }
  for (const id of report.removedAssetIds) {
    const file = files.get(id);
    if (!file) continue;
    report.removedFiles += 1;
    recordRemovedPath(report, file.relativePath);
  }
}

export function cleanupProjectBuild(
  context: { workspace: IVideoWorkspace; repoRoot: string; renderer?: CleanableRenderer },
  projectId: string,
  rawOptions?: CleanupProjectBuildOptions,
): CleanupReport {
  const { workspace, repoRoot, renderer } = context;
  const options = CleanupProjectBuildOptionsSchema.parse(rawOptions ?? {});
  const project = workspace.loadProject(projectId);
  if (renderer?.hasActiveRenderJobs(projectId)) {
    throw new Error(
      `Cannot clean build artifacts for project '${projectId}' while a render job is queued or running`,
    );
  }

  const { projectDir } = workspace.getProjectPaths(projectId);
  const report = createReport("project_build", options.dryRun);
  report.projectId = projectId;
  report.stateUpdated = false;

  const preservedPaths = new Set([
    "storyboard.json",
    "state.json",
    "shots",
    "qc",
    "reports",
    "reviews",
    "references",
    ...latestReportPaths(projectDir, report),
    ...latestVerifiedPreviewPaths(projectDir, report),
  ]);
  if (project.latestFinalRender) {
    preservedPaths.add(normalizeSafeRelativePath(project.latestFinalRender.relativePath));
  }
  const protectedPaths = new Set([...preservedPaths].map(pathKey));
  const assetPaths = project.assets.map((asset) => ({
    id: asset.id,
    relativePath: normalizeSafeRelativePath(asset.relativePath),
  }));
  const buildProtectedPaths = new Set([
    ...protectedPaths,
    "assets",
    ...assetPaths.map(({ relativePath }) => pathKey(relativePath)),
  ]);

  const tempEntry = options.tempFiles ? inspectEntry(projectDir, ".tmp", report) : null;
  if (options.tempFiles) cleanEntry(projectDir, ".cache", report, removeTree, buildProtectedPaths);
  if (
    options.tempFiles ||
    options.shotPreviews ||
    options.shotStills ||
    options.supersededFinalRenders
  ) {
    const selectRender: Selection = (relativePath, stat) => {
      const key = pathKey(relativePath);
      if (key === "renders") return "search";
      if (key === "renders/shots")
        return options.shotPreviews || options.tempFiles ? "search" : "skip";
      if (key === "renders/stills")
        return options.shotStills || options.tempFiles ? "search" : "skip";
      if (
        (options.shotPreviews && key.startsWith("renders/shots/")) ||
        (options.shotStills && key.startsWith("renders/stills/"))
      )
        return "remove";
      const name = path.posix.basename(key);
      if (
        options.tempFiles &&
        (name === ".tmp" ||
          name === ".cache" ||
          (!stat.isDirectory() && /^.*\.video-only\..+$/.test(name)))
      ) {
        return "remove";
      }
      if (
        options.supersededFinalRenders &&
        !stat.isDirectory() &&
        path.posix.dirname(key) === "renders"
      ) {
        return "remove";
      }
      return options.tempFiles ? "search" : "skip";
    };
    cleanEntry(projectDir, "renders", report, selectRender, buildProtectedPaths);
  }
  if (options.comparisons) {
    cleanEntry(
      projectDir,
      "comparisons",
      report,
      (relativePath) => (relativePath === "comparisons" ? "search" : "remove"),
      buildProtectedPaths,
    );
  }
  if (
    options.rejectedDraftClips ||
    options.deduplicatedDiffusionClips ||
    options.diffusionVerifyStrips ||
    options.failedDiffusionClips ||
    options.orphanDiffusionClips
  ) {
    const ledgerRaw = readJson(projectDir, "diffusion/jobs.json", report) as
      | {
          jobs?: Array<{
            stage?: string;
            status?: string;
            draftVerdict?: string;
            outputPath?: string;
          }>;
        }
      | undefined;
    const rejectedFiles = new Set<string>();
    const failedFiles = new Set<string>();
    const activeJobBasenames = new Set<string>();
    const knownJobBasenames = new Set<string>();
    const protectedBasenames = new Set<string>(
      assetPaths.map(({ relativePath }) => path.posix.basename(relativePath).toLowerCase()),
    );
    const assetStatsBySha = new Map<string, fs.Stats[]>();
    if (options.deduplicatedDiffusionClips) {
      for (const asset of project.assets) {
        if (asset.kind !== "video") continue;
        const abs = resolveContainedPath(projectDir, normalizeSafeRelativePath(asset.relativePath));
        const st = fs.statSync(abs, { throwIfNoEntry: false });
        if (!st?.isFile()) continue;
        const list = assetStatsBySha.get(asset.sha256) ?? [];
        list.push(st);
        assetStatsBySha.set(asset.sha256, list);
      }
    }
    for (const job of ledgerRaw?.jobs ?? []) {
      if (!job.outputPath) continue;
      const base = path.basename(job.outputPath).toLowerCase();
      knownJobBasenames.add(base);
      if (job.status === "queued" || job.status === "running") {
        activeJobBasenames.add(base);
        protectedBasenames.add(base);
      } else if (
        (job.stage === "final" && job.status === "completed") ||
        job.draftVerdict === "approved"
      ) {
        protectedBasenames.add(base);
      } else if (job.stage === "draft" && job.draftVerdict === "rejected") {
        rejectedFiles.add(base);
      } else if (job.status === "failed" || job.status === "cancelled") {
        failedFiles.add(base);
      }
    }
    const shouldInspectDiffusion =
      options.diffusionVerifyStrips ||
      (options.deduplicatedDiffusionClips && assetStatsBySha.size > 0) ||
      (options.rejectedDraftClips && rejectedFiles.size > 0) ||
      (options.failedDiffusionClips && failedFiles.size > 0) ||
      options.orphanDiffusionClips;
    let alreadyHardlinkedDiffusionClips = 0;
    if (shouldInspectDiffusion) {
      cleanEntry(
        projectDir,
        "diffusion",
        report,
        (relativePath, stat) => {
          const key = pathKey(relativePath);
          if (key === "diffusion") return "search";
          if (key === "diffusion/verify-strips") {
            return options.diffusionVerifyStrips ? "search" : "skip";
          }
          if (key.startsWith("diffusion/verify-strips/")) {
            return options.diffusionVerifyStrips ? "remove" : "skip";
          }
          if (stat.isDirectory()) return "skip";
          const name = path.posix.basename(key);
          if (name === "jobs.json" || name === ".jobs.lock" || activeJobBasenames.has(name)) {
            return "skip";
          }
          if (
            options.deduplicatedDiffusionClips &&
            path.posix.dirname(key) === "diffusion" &&
            name.endsWith(".mp4") &&
            assetStatsBySha.size > 0
          ) {
            const absDiff = resolveContainedPath(projectDir, relativePath);
            const diffSha = sha256File(absDiff).sha256;
            const matchingAssets = assetStatsBySha.get(diffSha);
            const hasSeparateCopy = matchingAssets?.some(
              (aStat) => stat.ino === 0 || aStat.dev !== stat.dev || aStat.ino !== stat.ino,
            );
            if (hasSeparateCopy) return "remove";
            const sharesHardlink = matchingAssets?.some(
              (aStat) => stat.ino !== 0 && aStat.dev === stat.dev && aStat.ino === stat.ino,
            );
            if (sharesHardlink) {
              alreadyHardlinkedDiffusionClips += 1;
              return "skip";
            }
          }
          if (protectedBasenames.has(name)) {
            return "skip";
          }
          if (options.rejectedDraftClips && rejectedFiles.has(name)) return "remove";
          if (options.failedDiffusionClips && failedFiles.has(name)) return "remove";
          if (
            options.orphanDiffusionClips &&
            path.posix.dirname(key) === "diffusion" &&
            name.endsWith(".mp4") &&
            !knownJobBasenames.has(name)
          ) {
            return "remove";
          }
          return "skip";
        },
        buildProtectedPaths,
      );
      if (alreadyHardlinkedDiffusionClips > 0) {
        report.alreadyHardlinkedDiffusionClips = alreadyHardlinkedDiffusionClips;
        report.notes = [
          ...(report.notes ?? []),
          `${alreadyHardlinkedDiffusionClips} diffusion clip(s) already share zero-byte hardlinks with assets/ (no duplicate bytes on disk).`,
        ];
      }
    }
  }
  const shotsDir = path.join(projectDir, "shots");
  if (fs.statSync(shotsDir, { throwIfNoEntry: false })?.isDirectory()) {
    const referencedCustom = new Set(
      project.storyboard.shots
        .filter((shot): shot is Extract<typeof shot, { kind: "custom" }> => shot.kind === "custom")
        .map((shot) => pathKey(normalizeSafeRelativePath(shot.customFile))),
    );
    const orphans = fs
      .readdirSync(shotsDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".tsx"))
      .map((entry) => `shots/${entry.name}`)
      .filter((rel) => !referencedCustom.has(pathKey(rel)))
      .sort();
    if (orphans.length > 0) {
      report.orphanCustomShots = orphans;
      if (options.orphanCustomShots) {
        const orphanKeys = new Set(orphans.map(pathKey));
        for (const rel of orphans) {
          if (orphanKeys.has(pathKey(rel))) {
            cleanEntry(projectDir, rel, report, removeTree, emptyPaths);
          }
        }
      }
    }
  }

  if (!report.dryRun && (options.shotPreviews || options.shotStills || options.comparisons)) {
    report.stateUpdated =
      (options.shotPreviews && Object.keys(project.shotRenders).length > 0) ||
      (options.shotStills && Object.keys(project.shotStills).length > 0) ||
      (options.comparisons && project.comparisons.length > 0);
    workspace.clearProjectBuildMetadata(projectId, {
      clearShotRenders: options.shotPreviews,
      clearShotStills: options.shotStills,
      clearComparisons: options.comparisons,
    });
  }
  if (options.unusedAssets)
    cleanUnusedAssets(workspace, project, projectDir, protectedPaths, report);
  // Workspace state writes stage files in .tmp, so clean existing temp entries last.
  if (tempEntry) {
    cleanEntry(projectDir, ".tmp", report, removeTree, buildProtectedPaths);
  } else if (
    tempEntry === undefined &&
    report.stateUpdated &&
    !isProtected(buildProtectedPaths, ".tmp")
  ) {
    // An empty directory created by this invocation adds nothing to the cleanup totals.
    const staging = inspectEntry(projectDir, ".tmp", report);
    if (staging?.stat.isDirectory() && fs.readdirSync(staging.filename).length === 0) {
      fs.rmdirSync(resolveContainedPath(projectDir, ".tmp"));
    }
  }
  const removedAssetIds = new Set(report.removedAssetIds);
  preservedPaths.add("assets");
  for (const { id, relativePath } of assetPaths) {
    if (!removedAssetIds.has(id)) preservedPaths.add(relativePath);
  }
  report.preservedPaths = [...preservedPaths].sort();

  const cache = clearCache(
    { repoRoot, dataRoot: workspace.dataRoot, renderer },
    {
      remotionBundles: options.remotionBundles,
      webpackCache: options.webpackCache,
      vitestCache: false,
      workerRuns: false,
      dryRun: report.dryRun,
    },
  );
  report.freedBytes += cache.freedBytes;
  report.removedFiles += cache.removedFiles;
  report.removedDirs += cache.removedDirs;
  for (const removed of cache.removedPaths) recordRemovedPath(report, removed);
  report.skipped.push(...cache.skipped);
  report.clearedMemoryBundleEntries = cache.clearedMemoryBundleEntries;
  return report;
}
