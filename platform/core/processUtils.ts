import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { resolveCommandOnPath } from "../config/envCheck.js";

export const WINDOWS_APPS_PATTERN = /(?:^|[\\/])WindowsApps(?:[\\/]|$)/i;

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    switch ((error as NodeJS.ErrnoException).code) {
      case "ESRCH":
        return false;
      case "EPERM":
        return true;
      default:
        throw error;
    }
  }
}

export function killProcessSignal(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

export function terminateProcessTree(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return;
  if (process.platform === "win32") {
    const result = spawnSync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
      timeout: 5_000,
    });
    if (result.status !== 0 && isProcessAlive(pid)) killProcessSignal(pid, "SIGKILL");
    return;
  }
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    killProcessSignal(pid, "SIGKILL");
  }
}

export interface SafeSpawnInvocation {
  command: string;
  args: string[];
  windowsVerbatimArguments: boolean;
}

/**
 * Wraps Windows `.cmd`/`.bat` invocations safely with `/d /v:off /s /c` and balanced
 * quoting + percent-expansion neutralization so caller-controlled arguments cannot inject
 * shell metacharacters or environment variable expansions.
 */
export function buildSafeSpawnInvocation(binary: string, args: string[]): SafeSpawnInvocation {
  if (process.platform !== "win32" || !/\.(?:cmd|bat)$/i.test(binary)) {
    return { command: binary, args, windowsVerbatimArguments: false };
  }
  const quote = (value: string): string => {
    if (/[\r\n\0]/.test(value)) {
      throw new Error("Windows batch arguments must fit on one line without NUL characters");
    }
    return `"${value
      .replace(/(\\*)"/g, '$1$1""')
      .replace(/(\\*)$/, "$1$1")
      .replace(/%/g, "%%cd:~,%")}"`;
  };
  return {
    command: process.env.ComSpec || "cmd.exe",
    args: ["/d", "/v:off", "/s", "/c", `"${[binary, ...args].map(quote).join(" ")}"`],
    windowsVerbatimArguments: true,
  };
}

const SENSITIVE_ENV_KEY_SUFFIX =
  /(?:^|_)(?:API_KEY|SECRET|SECRET_KEY|ACCESS_KEY|ACCESS_KEY_ID|PRIVATE_KEY|TOKEN|AUTH_TOKEN|BEARER_TOKEN|PASSWORD|PASSWD|CREDENTIAL|CREDENTIALS|COOKIE|SESSION_KEY|SESSION_TOKEN|DSN|CONNECTION_STRING)$/i;

const EXPLICIT_SENSITIVE_ENV_KEYS = new Set([
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "GITLAB_TOKEN",
  "NPM_TOKEN",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "AZURE_OPENAI_API_KEY",
  "CLOUDFLARE_API_TOKEN",
  "HF_TOKEN",
  "HUGGINGFACE_TOKEN",
  "REPLICATE_API_TOKEN",
  "ELEVENLABS_API_KEY",
  "SILICONFLOW_API_KEY",
  "DEEPSEEK_API_KEY",
  "DASHSCOPE_API_KEY",
  "VIDEOCREATOR_API_KEY",
  "VIDEOCREATOR_TTS_API_KEY",
  "AGENTFORGE_API_KEY",
]);

export function isSensitiveEnvKey(key: string): boolean {
  const upper = key.trim().toUpperCase();
  if (!upper) return false;
  return EXPLICIT_SENSITIVE_ENV_KEYS.has(upper) || SENSITIVE_ENV_KEY_SUFFIX.test(upper);
}

export interface SanitizeWorkerEnvOptions {
  /** Explicit host env variable names allowed to pass through secret stripping. */
  passEnv?: readonly string[];
  /** Strip sensitive host credential/token variables by default (true). */
  stripSecrets?: boolean;
  /** Optional base environment map (defaults to process.env). */
  baseEnv?: NodeJS.ProcessEnv;
}

export function sanitizeWorkerEnv(
  extraEnv?: Record<string, string>,
  options?: SanitizeWorkerEnvOptions,
): NodeJS.ProcessEnv {
  const baseEnv = options?.baseEnv ?? process.env;
  const stripSecrets = options?.stripSecrets !== false;
  const allowSet = new Set(
    (options?.passEnv ?? []).map((entry) => entry.trim().toUpperCase()).filter(Boolean),
  );
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (stripSecrets && isSensitiveEnvKey(key) && !allowSet.has(key.toUpperCase())) {
      continue;
    }
    env[key] = value;
  }
  if (extraEnv) {
    for (const [key, value] of Object.entries(extraEnv)) {
      env[key] = value;
    }
  }
  if (process.platform === "win32") {
    // Windows treats environment keys case-insensitively, including Path and PATH.
    const pathKeys = Object.keys(env).filter((key) => key.toUpperCase() === "PATH");
    const overrideKey = Object.keys(extraEnv ?? {}).findLast((key) => key.toUpperCase() === "PATH");
    const pathKey = pathKeys[0] ?? overrideKey ?? "Path";
    const pathValue = env[overrideKey ?? pathKey];
    for (const key of pathKeys) delete env[key];
    if (pathValue !== undefined) {
      env[pathKey] = pathValue
        .split(path.delimiter)
        .filter((entry) => !WINDOWS_APPS_PATTERN.test(entry.replaceAll('"', "").trim()))
        .join(path.delimiter);
    }
  }
  return env;
}

/**
 * Resolves a CLI worker executable while skipping WindowsApps Store aliases
 * that fail under restricted sandboxes (`CreateProcessAsUserW: 5`).
 */
export function resolveWorkerCommand(binary: string): string | undefined {
  if (process.platform !== "win32") {
    return path.isAbsolute(binary)
      ? fs.existsSync(binary)
        ? binary
        : undefined
      : resolveCommandOnPath(binary);
  }
  const launchable = (filename: string) =>
    !WINDOWS_APPS_PATTERN.test(filename) && /\.(exe|com|cmd|bat)$/i.test(filename);
  const resolved = path.isAbsolute(binary) ? binary : resolveCommandOnPath(binary);
  if (
    resolved &&
    launchable(resolved) &&
    fs.statSync(resolved, { throwIfNoEntry: false })?.isFile()
  ) {
    return resolved;
  }
  const directories = path.isAbsolute(binary)
    ? [path.dirname(binary)]
    : (Object.entries(sanitizeWorkerEnv()).find(([key]) => key.toLowerCase() === "path")?.[1] ?? "")
        .split(path.delimiter)
        .filter(Boolean);
  for (const directory of directories) {
    for (const extension of ["", ".exe", ".com", ".cmd", ".bat"]) {
      const candidate = path.resolve(
        directory.replaceAll('"', ""),
        path.basename(binary) + extension,
      );
      if (launchable(candidate) && fs.statSync(candidate, { throwIfNoEntry: false })?.isFile()) {
        return candidate;
      }
    }
  }
  return undefined;
}

/**
 * Resolves a CLI command path relative to `cwd` and `env.PATH` on Windows,
 * rejecting WindowsApps Store aliases when `rejectWindowsApps` is enabled.
 */
export function resolveCliCommandPath(
  command: string,
  options?: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    rejectWindowsApps?: boolean;
  },
): string {
  if (process.platform !== "win32") return command;
  const cwd = options?.cwd ?? process.cwd();
  const env = options?.env ?? process.env;
  const rejectWindowsApps = options?.rejectWindowsApps !== false;
  if (rejectWindowsApps && WINDOWS_APPS_PATTERN.test(path.resolve(cwd, command))) {
    throw new Error("Windows Store aliases cannot be used as CLI worker commands");
  }
  if (path.extname(command)) return command;
  const pathKey = Object.keys(env).find((key) => key.toUpperCase() === "PATH");
  const searchDirs = /[\\/:]/.test(command)
    ? [cwd]
    : [cwd, ...(env[pathKey ?? "Path"] ?? "").split(path.delimiter).filter(Boolean)];
  for (const directory of searchDirs) {
    for (const extension of [".exe", ".com", ".cmd", ".bat"]) {
      const candidate = path.resolve(cwd, directory.replace(/^"|"$/g, ""), command + extension);
      if (rejectWindowsApps && WINDOWS_APPS_PATTERN.test(candidate)) continue;
      if (fs.statSync(candidate, { throwIfNoEntry: false })?.isFile()) return candidate;
    }
  }
  return command;
}
