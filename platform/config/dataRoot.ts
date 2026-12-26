import path from "node:path";

export type PlatformDataRootDomain =
  | "gateway"
  | "control"
  | "worker"
  | "image"
  | "video"
  | "media"
  | "modeling"
  | "game";

export const DEFAULT_PLATFORM_DATA_ROOT_REL = path.join(".local", "agentforge");

const DOMAIN_DATA_ROOT_ENV_KEYS: Record<PlatformDataRootDomain, readonly string[]> = {
  gateway: [],
  control: ["AGENTFORGE_CONTROL_DATA_ROOT"],
  worker: ["AGENTFORGE_WORKER_DATA_ROOT"],
  image: ["AGENTFORGE_IMAGE_DATA_ROOT"],
  video: ["AGENTFORGE_VIDEO_DATA_ROOT", "AGENTFORGE_MEDIA_DATA_ROOT"],
  media: ["AGENTFORGE_VIDEO_DATA_ROOT", "AGENTFORGE_MEDIA_DATA_ROOT"],
  modeling: ["AGENTFORGE_MODELING_DATA_ROOT"],
  game: ["AGENTFORGE_GAME_DATA_ROOT"],
};

function cleanValue(raw: string | undefined): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Resolves the canonical data root across Gateway, Control Plane, Scoped Worker,
 * all 4 standalone Domain MCPs, and all 0-token CLIs.
 *
 * Precedence:
 *   1. Explicit CLI `--data-root` flag (`cliDataRoot`)
 *   2. Domain-specific env var (`AGENTFORGE_<DOMAIN>_DATA_ROOT`; video also honors `AGENTFORGE_MEDIA_DATA_ROOT`)
 *   3. Global `AGENTFORGE_DATA_ROOT`
 *   4. Unified default `<repoRoot>/.local/agentforge`
 */
export function resolvePlatformDataRoot(options: {
  repoRoot: string;
  domain?: PlatformDataRootDomain;
  cliDataRoot?: string;
  env?: NodeJS.ProcessEnv;
}): string {
  const repoRoot = path.resolve(options.repoRoot);
  const env = options.env ?? process.env;

  const explicitCli = cleanValue(options.cliDataRoot);
  if (explicitCli) {
    return path.resolve(explicitCli);
  }

  if (options.domain) {
    for (const key of DOMAIN_DATA_ROOT_ENV_KEYS[options.domain]) {
      const domainVal = cleanValue(env[key]);
      if (domainVal) {
        return path.resolve(domainVal);
      }
    }
  }

  const globalVal = cleanValue(env.AGENTFORGE_DATA_ROOT);
  if (globalVal) {
    return path.resolve(globalVal);
  }

  return path.resolve(repoRoot, DEFAULT_PLATFORM_DATA_ROOT_REL);
}

/**
 * Returns an explicit dataRoot override only when set via CLI flag or env vars,
 * or `undefined` when falling back to defaults.
 */
export function resolveExplicitPlatformDataRoot(options: {
  domain?: PlatformDataRootDomain;
  cliDataRoot?: string;
  env?: NodeJS.ProcessEnv;
}): string | undefined {
  const env = options.env ?? process.env;
  const explicitCli = cleanValue(options.cliDataRoot);
  if (explicitCli) return path.resolve(explicitCli);

  if (options.domain) {
    for (const key of DOMAIN_DATA_ROOT_ENV_KEYS[options.domain]) {
      const domainVal = cleanValue(env[key]);
      if (domainVal) return path.resolve(domainVal);
    }
  }

  const globalVal = cleanValue(env.AGENTFORGE_DATA_ROOT);
  if (globalVal) return path.resolve(globalVal);

  return undefined;
}
