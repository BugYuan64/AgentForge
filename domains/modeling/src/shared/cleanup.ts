import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { resolveContainedPlatformPath } from "../../../../platform/core/paths.js";

export const CleanupModelingOptionsSchema = z.object({
  blendBackups: z.boolean().default(true),
  tempFiles: z.boolean().default(true),
  smokeRenders: z.boolean().default(true),
  rejectedDrafts: z.boolean().default(false),
  failedJobsArtifacts: z.boolean().default(false),
  orphanDerivedAssets: z.boolean().default(false),
  dryRun: z.boolean().default(true),
});
export type CleanupModelingOptionsInput = z.input<typeof CleanupModelingOptionsSchema>;

export const ClearModelingCacheOptionsSchema = z.object({
  workerRuns: z.boolean().default(false),
  tempRenders: z.boolean().default(true),
  dryRun: z.boolean().default(true),
});
export type ClearModelingCacheOptionsInput = z.input<typeof ClearModelingCacheOptionsSchema>;

export interface ModelingCleanupReport {
  ok: true;
  scope: "project_build" | "cache";
  dryRun: boolean;
  freedBytes: number;
  removedFiles: number;
  removedDirs: number;
  removedPaths: string[];
  preservedPaths: string[];
  skipped: Array<{ target: string; reason: string }>;
}

interface JobEntryLite {
  stage?: string;
  status?: string;
  draftVerdict?: string;
  outputPaths?: string[];
}

function normRel(rootDir: string, targetPath: string): string | undefined {
  const abs = path.isAbsolute(targetPath)
    ? path.resolve(targetPath)
    : path.resolve(rootDir, targetPath);
  const rel = path.relative(path.resolve(rootDir), abs).replaceAll("\\", "/");
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return undefined;
  return rel;
}

function dirSize(dirPath: string): { bytes: number; files: number; dirs: number } {
  let bytes = 0;
  let files = 0;
  let dirs = 0;
  const stack = [dirPath];
  while (stack.length > 0) {
    const current = stack.pop()!;
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink()) continue;
    if (stat.isFile()) {
      bytes += stat.size;
      files++;
    } else if (stat.isDirectory()) {
      dirs++;
      for (const entry of fs.readdirSync(current)) {
        stack.push(path.join(current, entry));
      }
    }
  }
  return { bytes, files, dirs };
}

function collectReferencedPaths(projectDir: string): {
  protectedRels: Set<string>;
  rejectedDraftRels: Set<string>;
  failedJobRels: Set<string>;
} {
  const protectedRels = new Set<string>([
    "modeling/jobs.json",
    "modeling/state.json",
    "scene.json",
  ]);
  const rejectedDraftRels = new Set<string>();
  const failedJobRels = new Set<string>();

  const jobsPath = path.join(projectDir, "modeling/jobs.json");
  if (fs.statSync(jobsPath, { throwIfNoEntry: false })?.isFile()) {
    try {
      const parsed = JSON.parse(fs.readFileSync(jobsPath, "utf8")) as { jobs?: JobEntryLite[] };
      for (const job of parsed.jobs ?? []) {
        for (const out of job.outputPaths ?? []) {
          const rel = normRel(projectDir, out);
          if (!rel) continue;
          if (
            (job.status === "completed" && job.stage === "final") ||
            job.draftVerdict === "approved"
          ) {
            protectedRels.add(rel);
          } else if (job.draftVerdict === "rejected") {
            rejectedDraftRels.add(rel);
          } else if (job.status === "failed" || job.status === "cancelled") {
            failedJobRels.add(rel);
          }
        }
      }
    } catch {
      // Leave ledger untouched and fall back to strict protection.
    }
  }

  const scenePath = path.join(projectDir, "scene.json");
  if (fs.statSync(scenePath, { throwIfNoEntry: false })?.isFile()) {
    try {
      const scene = JSON.parse(fs.readFileSync(scenePath, "utf8")) as {
        models?: Record<string, { relativePath?: string }>;
        derivedAssets?: Record<string, { relativePath?: string }>;
        renders?: Record<string, string>;
      };
      for (const m of Object.values(scene.models ?? {})) {
        if (m.relativePath) protectedRels.add(m.relativePath.replaceAll("\\", "/"));
      }
      for (const d of Object.values(scene.derivedAssets ?? {})) {
        if (d.relativePath) protectedRels.add(d.relativePath.replaceAll("\\", "/"));
      }
      for (const r of Object.values(scene.renders ?? {})) {
        const rel = normRel(projectDir, r);
        if (rel) protectedRels.add(rel);
      }
    } catch {
      // Preserve safely.
    }
  }

  const reportsDir = path.join(projectDir, "reports");
  if (fs.statSync(reportsDir, { throwIfNoEntry: false })?.isDirectory()) {
    for (const entry of fs.readdirSync(reportsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const rptPath = path.join(reportsDir, entry.name, "report.json");
      if (!fs.statSync(rptPath, { throwIfNoEntry: false })?.isFile()) continue;
      try {
        const rpt = JSON.parse(fs.readFileSync(rptPath, "utf8")) as {
          artifacts?: Array<{ relativePath?: string }>;
        };
        for (const art of rpt.artifacts ?? []) {
          if (art.relativePath) protectedRels.add(art.relativePath.replaceAll("\\", "/"));
        }
      } catch {
        // Preserve safely.
      }
    }
  }

  return { protectedRels, rejectedDraftRels, failedJobRels };
}

function isProtectedPath(rel: string, protectedRels: ReadonlySet<string>): boolean {
  const clean = rel.replaceAll("\\", "/");
  if (
    clean === "modeling/jobs.json" ||
    clean === "modeling/state.json" ||
    clean === "scene.json" ||
    clean === "reports" ||
    clean.startsWith("reports/") ||
    clean === "prompts" ||
    clean.startsWith("prompts/")
  ) {
    return true;
  }
  return protectedRels.has(clean);
}

export function cleanupModelingProjectBuild(
  projectDir: string,
  options: CleanupModelingOptionsInput = {},
): ModelingCleanupReport {
  const root = path.resolve(projectDir);
  const opts = CleanupModelingOptionsSchema.parse(options);
  const { protectedRels, rejectedDraftRels, failedJobRels } = collectReferencedPaths(root);
  const report: ModelingCleanupReport = {
    ok: true,
    scope: "project_build",
    dryRun: opts.dryRun,
    freedBytes: 0,
    removedFiles: 0,
    removedDirs: 0,
    removedPaths: [],
    preservedPaths: [...protectedRels].sort(),
    skipped: [],
  };

  if (!fs.statSync(root, { throwIfNoEntry: false })?.isDirectory()) return report;

  const tryRemove = (rel: string) => {
    const cleanRel = rel.replaceAll("\\", "/");
    if (isProtectedPath(cleanRel, protectedRels)) {
      report.skipped.push({ target: cleanRel, reason: "protected_or_referenced" });
      return;
    }
    let abs: string;
    try {
      abs = resolveContainedPlatformPath(root, cleanRel);
    } catch {
      report.skipped.push({ target: cleanRel, reason: "unsafe_or_symlink" });
      return;
    }
    const stat = fs.lstatSync(abs, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink()) return;
    if (stat.isDirectory()) {
      const sz = dirSize(abs);
      report.freedBytes += sz.bytes;
      report.removedFiles += sz.files;
      report.removedDirs += sz.dirs;
      report.removedPaths.push(cleanRel);
      if (!opts.dryRun) fs.rmSync(abs, { recursive: true, force: true });
    } else if (stat.isFile()) {
      report.freedBytes += stat.size;
      report.removedFiles += 1;
      report.removedPaths.push(cleanRel);
      if (!opts.dryRun) fs.rmSync(abs, { force: true });
    }
  };

  const walkFiles = (dir: string, visitor: (rel: string, name: string) => void) => {
    if (!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      const rel = path.relative(root, full).replaceAll("\\", "/");
      if (rel === "reports" || rel === "prompts") continue;
      if (entry.isDirectory()) {
        if (
          opts.smokeRenders &&
          (rel === "renders/smoke" ||
            /^renders\/smoke_[a-z0-9_-]+$/i.test(rel) ||
            /^renders\/.*-smoke-/i.test(rel))
        ) {
          tryRemove(rel);
          continue;
        }
        if (opts.tempFiles && rel === "modeling/tmp") {
          tryRemove(rel);
          continue;
        }
        walkFiles(full, visitor);
      } else if (entry.isFile()) {
        visitor(rel, entry.name);
      }
    }
  };

  walkFiles(root, (rel, name) => {
    if (opts.blendBackups && /\.blend\d+$/i.test(name)) {
      tryRemove(rel);
      return;
    }
    if (opts.tempFiles && /\.tmp$/i.test(name)) {
      tryRemove(rel);
      return;
    }
    if (opts.rejectedDrafts && rejectedDraftRels.has(rel)) {
      tryRemove(rel);
      return;
    }
    if (opts.failedJobsArtifacts && failedJobRels.has(rel)) {
      tryRemove(rel);
      return;
    }
    if (
      opts.orphanDerivedAssets &&
      rel.startsWith("assets/derived/") &&
      !rel.endsWith(".lineage.json") &&
      !protectedRels.has(rel)
    ) {
      tryRemove(rel);
      if (
        fs.statSync(path.join(root, `${rel}.lineage.json`), { throwIfNoEntry: false })?.isFile()
      ) {
        tryRemove(`${rel}.lineage.json`);
      }
    }
  });

  return report;
}

export function clearModelingCache(
  dataRoot: string,
  options: ClearModelingCacheOptionsInput = {},
): ModelingCleanupReport {
  const root = path.resolve(dataRoot);
  const opts = ClearModelingCacheOptionsSchema.parse(options);
  const report: ModelingCleanupReport = {
    ok: true,
    scope: "cache",
    dryRun: opts.dryRun,
    freedBytes: 0,
    removedFiles: 0,
    removedDirs: 0,
    removedPaths: [],
    preservedPaths: [],
    skipped: [],
  };

  const targets: string[] = [];
  if (opts.workerRuns) targets.push("modeling-runs");
  if (opts.tempRenders) targets.push("cache/renders", "tmp");

  for (const rel of targets) {
    let abs: string;
    try {
      abs = resolveContainedPlatformPath(root, rel);
    } catch {
      report.skipped.push({ target: rel, reason: "unsafe_or_symlink" });
      continue;
    }
    const stat = fs.lstatSync(abs, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink()) continue;
    const sz = dirSize(abs);
    report.freedBytes += sz.bytes;
    report.removedFiles += sz.files;
    report.removedDirs += sz.dirs;
    report.removedPaths.push(rel);
    if (!opts.dryRun) fs.rmSync(abs, { recursive: true, force: true });
  }

  return report;
}
