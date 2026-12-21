import fs from "node:fs";
import path from "node:path";
import { atomicWritePlatformFile, PlatformPathError } from "./paths.js";

function normalizeForComparison(target: string): string {
  const resolved = path.resolve(target);
  return process.platform === "win32" || process.platform === "darwin"
    ? resolved.toLowerCase()
    : resolved;
}

function canonicalizePath(target: string): string {
  const resolved = path.resolve(target);
  if (fs.existsSync(resolved)) {
    return fs.realpathSync(resolved);
  }
  const parent = path.dirname(resolved);
  if (parent !== resolved && fs.existsSync(parent)) {
    return path.join(fs.realpathSync(parent), path.basename(resolved));
  }
  return resolved;
}

/**
 * Returns true when `candidate` equals `parent` or resides inside `parent`.
 */
export function isPathInsideDir(candidate: string, parent: string): boolean {
  const normCandidate = normalizeForComparison(canonicalizePath(candidate));
  const normParent = normalizeForComparison(canonicalizePath(parent));
  const rel = path.relative(normParent, normCandidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export interface ResolveUserProjectDirOptions {
  /** Platform repository root directory. When `forbidRepoRoot` is true (default), paths inside it are rejected. */
  repoRoot?: string;
  forbidRepoRoot?: boolean;
  label?: string;
}

/**
 * Validates and normalizes an explicit user project working directory.
 * Requires an absolute path, rejects symlinks at the target, and (when `repoRoot`
 * is provided) refuses paths inside the platform repository so build/output artifacts
 * never pollute the platform directory.
 */
export function resolveUserProjectDir(
  rawProjectDir: string,
  options: ResolveUserProjectDirOptions = {},
): string {
  const label = options.label ?? "projectDir";
  const trimmed = rawProjectDir.trim();
  if (!trimmed) {
    throw new PlatformPathError(`'${label}' must be a non-empty absolute directory path`);
  }
  if (!path.isAbsolute(trimmed)) {
    throw new PlatformPathError(
      `'${label}' must be an absolute path to the user's project working directory, got '${rawProjectDir}'`,
    );
  }
  const resolved = path.resolve(trimmed);
  const existingStat = fs.lstatSync(resolved, { throwIfNoEntry: false });
  if (existingStat?.isSymbolicLink()) {
    throw new PlatformPathError(`Symlink '${label}' is rejected: ${resolved}`);
  }
  if (existingStat && !existingStat.isDirectory()) {
    throw new PlatformPathError(`'${label}' must be a directory, not a file: ${resolved}`);
  }
  const canonical = canonicalizePath(resolved);
  if (options.repoRoot && options.forbidRepoRoot !== false) {
    if (isPathInsideDir(canonical, options.repoRoot)) {
      throw new PlatformPathError(
        `'${label}' (${canonical}) must be outside the platform repository directory (${path.resolve(options.repoRoot)}). Pass the user's own project working directory instead.`,
      );
    }
  }
  return canonical;
}

/**
 * Lightweight persisted registry mapping project IDs to external user working directories.
 * Stored as a tiny JSON index under the domain/platform dataRoot while all build caches
 * and final deliverables live strictly inside each user's `projectDir`.
 */
export class ProjectRootRegistry {
  private readonly filePath: string;

  constructor(private readonly dataRoot: string) {
    this.filePath = path.join(path.resolve(dataRoot), "project-roots.json");
  }

  private readAll(): Record<string, string> {
    if (!fs.existsSync(this.filePath)) return {};
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
      const entries: Record<string, string> = {};
      for (const [key, value] of Object.entries(parsed)) {
        if (typeof value === "string" && value.trim()) {
          entries[key] = value;
        }
      }
      return entries;
    } catch {
      return {};
    }
  }

  get(projectId: string): string | undefined {
    const value = this.readAll()[projectId];
    return value ? path.resolve(value) : undefined;
  }

  set(projectId: string, projectDir: string): void {
    const next = this.readAll();
    next[projectId] = path.resolve(projectDir);
    fs.mkdirSync(this.dataRoot, { recursive: true });
    atomicWritePlatformFile(this.dataRoot, this.filePath, `${JSON.stringify(next, null, 2)}\n`);
  }

  delete(projectId: string): void {
    const next = this.readAll();
    if (!(projectId in next)) return;
    delete next[projectId];
    if (fs.existsSync(this.filePath)) {
      atomicWritePlatformFile(this.dataRoot, this.filePath, `${JSON.stringify(next, null, 2)}\n`);
    }
  }

  list(): Array<{ projectId: string; projectDir: string }> {
    return Object.entries(this.readAll()).map(([projectId, projectDir]) => ({
      projectId,
      projectDir: path.resolve(projectDir),
    }));
  }
}

export interface ResolveDomainOutputRootOptions {
  dataRoot: string;
  repoRoot: string;
  toolName: string;
  projectDir?: string;
  outputDir?: string;
  registeredProjectDir?: string;
  subDir?: string;
}

/**
 * Resolves the build/output root for a domain tool call:
 * 1. Explicit `outputDir` (validated absolute & outside platform repo)
 * 2. Explicit `projectDir` (+ optional `subDir`, validated absolute & outside platform repo)
 * 3. Previously registered `projectDir` (+ optional `subDir`)
 * 4. Explicit external `dataRoot` (outside platform repo, e.g. unit test temp dir or `--data-root`)
 * 5. Otherwise refuses to write inside the platform repository and asks for `projectDir`.
 */
export function resolveDomainOutputRoot(options: ResolveDomainOutputRootOptions): {
  rootDir: string;
  projectDir?: string;
} {
  const { dataRoot, repoRoot, toolName, projectDir, outputDir, registeredProjectDir, subDir } =
    options;
  if (typeof outputDir === "string" && outputDir.trim()) {
    const resolvedOutput = resolveUserProjectDir(outputDir, {
      repoRoot,
      label: "outputDir",
    });
    return {
      rootDir: resolvedOutput,
      ...(typeof projectDir === "string" && projectDir.trim()
        ? { projectDir: resolveUserProjectDir(projectDir, { repoRoot }) }
        : registeredProjectDir
          ? { projectDir: path.resolve(registeredProjectDir) }
          : {}),
    };
  }
  if (typeof projectDir === "string" && projectDir.trim()) {
    const resolvedProject = resolveUserProjectDir(projectDir, { repoRoot });
    return {
      projectDir: resolvedProject,
      rootDir: subDir ? path.join(resolvedProject, subDir) : resolvedProject,
    };
  }
  if (registeredProjectDir?.trim()) {
    const resolvedProject = path.resolve(registeredProjectDir);
    return {
      projectDir: resolvedProject,
      rootDir: subDir ? path.join(resolvedProject, subDir) : resolvedProject,
    };
  }
  if (!isPathInsideDir(dataRoot, repoRoot)) {
    const fallbackBase = path.resolve(dataRoot);
    return {
      rootDir: subDir ? path.join(fallbackBase, subDir) : fallbackBase,
    };
  }
  throw new PlatformPathError(
    `[${toolName}] Missing required 'projectDir': pass the user's absolute project working directory (outside '${path.resolve(repoRoot)}') so build artifacts and final outputs are written to the user's directory instead of the platform repo.`,
  );
}
