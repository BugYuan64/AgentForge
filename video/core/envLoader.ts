import fs from "node:fs";
import path from "node:path";

const loadedPaths = new Set<string>();

/**
 * Loads `<repoRoot>/.env` into `process.env` once without overwriting already-set variables.
 */
export function loadProjectEnv(repoRoot: string): boolean {
  const envPath = path.resolve(repoRoot, ".env");
  if (loadedPaths.has(envPath)) return true;
  if (!fs.existsSync(envPath)) return false;

  if (typeof process.loadEnvFile === "function") {
    process.loadEnvFile(envPath);
  } else {
    const content = fs.readFileSync(envPath, "utf8");
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const eq = line.indexOf("=");
      if (eq <= 0) continue;
      const key = line.slice(0, eq).trim();
      const val = line
        .slice(eq + 1)
        .trim()
        .replace(/^["']|["']$/g, "");
      if (key && process.env[key] === undefined) {
        process.env[key] = val;
      }
    }
  }
  loadedPaths.add(envPath);
  return true;
}

export function normalizeApiBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return trimmed;
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  return /\/v\d+$/i.test(withScheme) ? withScheme : `${withScheme}/v1`;
}
