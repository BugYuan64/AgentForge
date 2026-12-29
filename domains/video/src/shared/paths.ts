import { resolvePlatformDataRoot } from "../../../../platform/config/dataRoot.js";
import {
  normalizePlatformRelativePath,
  PlatformPathError,
  resolveContainedPlatformPath,
} from "../../../../platform/core/paths.js";

export class PathSecurityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PathSecurityError";
  }
}

function wrapPathError<T>(fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    if (error instanceof PlatformPathError) {
      throw new PathSecurityError(error.message);
    }
    throw error;
  }
}

export function normalizeSafeRelativePath(relativePath: string): string {
  return wrapPathError(() => normalizePlatformRelativePath(relativePath));
}

export function resolveContainedPath(rootDir: string, relativePath: string): string {
  return wrapPathError(() => resolveContainedPlatformPath(rootDir, relativePath));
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
