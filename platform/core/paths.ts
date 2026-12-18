import fs from "node:fs";
import path from "node:path";

export class PlatformPathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PlatformPathError";
  }
}

const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;

export function normalizePlatformRelativePath(raw: string): string {
  const cleaned = raw.trim().replaceAll("\\", "/");
  if (!cleaned) throw new PlatformPathError("Relative path must not be empty");
  if (cleaned.includes("\0") || cleaned.includes(":")) {
    throw new PlatformPathError(`Disallowed characters in relative path: ${raw}`);
  }
  if (cleaned.startsWith("/") || /^[A-Za-z]:/.test(cleaned)) {
    throw new PlatformPathError(`Absolute path rejected: ${raw}`);
  }
  const normalized = path.posix.normalize(cleaned);
  if (normalized === "." || normalized === ".." || normalized.startsWith("../")) {
    throw new PlatformPathError(`Path traversal rejected: ${raw}`);
  }
  for (const segment of normalized.split("/")) {
    if (!segment || segment === ".." || segment === ".") {
      throw new PlatformPathError(`Path traversal rejected: ${raw}`);
    }
    if (WINDOWS_RESERVED_NAME.test(segment) || /[. ]$/.test(segment)) {
      throw new PlatformPathError(`Invalid path segment '${segment}': ${raw}`);
    }
  }
  return normalized;
}

export function resolveContainedPlatformPath(rootDir: string, relativePath: string): string {
  const safeRel = normalizePlatformRelativePath(relativePath);
  const resolvedRoot = fs.existsSync(rootDir) ? fs.realpathSync(rootDir) : path.resolve(rootDir);
  const candidate = path.resolve(resolvedRoot, safeRel);
  const relCheck = path.relative(resolvedRoot, candidate);
  if (relCheck.startsWith("..") || path.isAbsolute(relCheck)) {
    throw new PlatformPathError(`Path escapes root '${rootDir}': ${relativePath}`);
  }
  // Reject symlinks on existing segments (including dangling symlinks)
  let current = resolvedRoot;
  for (const segment of safeRel.split("/")) {
    current = path.join(current, segment);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink()) {
      throw new PlatformPathError(`Symlink traversal rejected: ${relativePath}`);
    }
  }
  return candidate;
}

/**
 * Copies an immutable file safely using copy-on-write (COPYFILE_FICLONE) when the
 * underlying filesystem supports it, falling back to a full copy.
 * NEVER creates hardlinks into worker-writable directories so immutable CAS data
 * cannot be mutated through a shared inode.
 */
export function copyFileSafeCow(sourcePath: string, destinationPath: string): void {
  fs.mkdirSync(path.dirname(destinationPath), { recursive: true });
  try {
    fs.copyFileSync(sourcePath, destinationPath, fs.constants.COPYFILE_FICLONE);
  } catch {
    fs.copyFileSync(sourcePath, destinationPath);
  }
}

export function atomicWritePlatformFile(
  rootDir: string,
  targetPath: string,
  content: string | Buffer,
): void {
  const rel = path.relative(path.resolve(rootDir), path.resolve(targetPath));
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new PlatformPathError(`Atomic write target escapes root: ${targetPath}`);
  }
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const temp = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(temp, content);
  try {
    fs.renameSync(temp, targetPath);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}
