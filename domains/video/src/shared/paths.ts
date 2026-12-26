import fs from "node:fs";
import path from "node:path";
import { resolvePlatformDataRoot } from "../../../../platform/config/dataRoot.js";

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;

export class PathSecurityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PathSecurityError";
  }
}

export function normalizeSafeRelativePath(relativePath: string): string {
  if (!relativePath || relativePath.trim().length === 0) {
    throw new PathSecurityError("Path must be non-empty");
  }
  if (relativePath.includes("\0") || relativePath.includes(":")) {
    throw new PathSecurityError(`Disallowed characters in relative path: ${relativePath}`);
  }
  const normalized = relativePath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (relativePath.startsWith("/") || relativePath.startsWith("\\")) {
    throw new PathSecurityError(`Absolute path is not allowed: ${relativePath}`);
  }
  const segments = normalized.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") {
      throw new PathSecurityError(`Invalid path segment '${seg}' in ${relativePath}`);
    }
    if (WINDOWS_RESERVED.test(seg)) {
      throw new PathSecurityError(`Reserved filename '${seg}' in ${relativePath}`);
    }
  }
  return segments.join("/");
}

export function resolveContainedPath(rootDir: string, relativePath: string): string {
  const safeRel = normalizeSafeRelativePath(relativePath);
  const resolvedRoot = path.resolve(rootDir);
  const target = path.resolve(resolvedRoot, safeRel);
  const rel = path.relative(resolvedRoot, target);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new PathSecurityError(`Path escapes workspace root: ${relativePath}`);
  }
  // Ensure no existing ancestor inside root is a symlink (including dangling symlinks)
  let cursor = resolvedRoot;
  for (const seg of safeRel.split("/")) {
    cursor = path.join(cursor, seg);
    const stat = fs.lstatSync(cursor, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink()) {
      throw new PathSecurityError(`Symlink traversal rejected: ${relativePath}`);
    }
  }
  return target;
}

export function assertShotCodePath(shotId: string, relativePath: string): string {
  const safeRel = normalizeSafeRelativePath(relativePath);
  const expected = `shots/${shotId}.tsx`;
  if (safeRel !== expected) {
    throw new PathSecurityError(
      `WritePolicy violation: shot_coder for '${shotId}' may only write '${expected}', got '${safeRel}'`,
    );
  }
  return safeRel;
}

export function assertSharedShotCodePath(
  moduleName: string,
  options?: { preferTsx?: boolean },
): string {
  const trimmed = moduleName
    .trim()
    .replace(/^shots\/_shared\//, "")
    .replace(/^\.\/_shared\//, "");
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}(?:\.(?:ts|tsx))?$/.test(trimmed)) {
    throw new PathSecurityError(
      `Invalid shared shot module name '${moduleName}'. Use an alphanumeric name under shots/_shared/ (e.g. 'camera.ts' or 'scene3d.tsx').`,
    );
  }
  const defaultExtension = options?.preferTsx === true ? ".tsx" : ".ts";
  const filename = /\.(?:ts|tsx)$/.test(trimmed) ? trimmed : trimmed + defaultExtension;
  return normalizeSafeRelativePath(`shots/_shared/${filename}`);
}

export function defaultDataRoot(repoRoot: string): string {
  return resolvePlatformDataRoot({ repoRoot, domain: "video" });
}
