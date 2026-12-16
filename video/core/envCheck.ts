import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export interface ToolCheckResult {
  name: string;
  required: boolean;
  ok: boolean;
  version?: string;
  resolvedPath?: string;
  detail: string;
}

export interface EnvDoctorReport {
  ok: boolean;
  checkedAt: string;
  nodeVersion: string;
  platform: string;
  checks: ToolCheckResult[];
}

export function findBrowserExecutable(): string | undefined {
  const candidates: string[] = [];
  const browserOverride =
    process.env.VIDEOCREATOR_BROWSER_PATH || process.env.AGENTFORGE_BROWSER_PATH;
  if (browserOverride) {
    candidates.push(browserOverride);
  }
  if (process.platform === "win32") {
    candidates.push(
      "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
      "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
      "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
      "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    );
    const localAppData = process.env.LOCALAPPDATA;
    if (localAppData) {
      const pwRoot = path.join(localAppData, "ms-playwright");
      if (fs.existsSync(pwRoot)) {
        for (const entry of fs.readdirSync(pwRoot)) {
          if (entry.startsWith("chromium")) {
            candidates.push(path.join(pwRoot, entry, "chrome-win", "chrome.exe"));
            candidates.push(path.join(pwRoot, entry, "chrome-win64", "chrome.exe"));
          }
        }
      }
    }
  } else if (process.platform === "darwin") {
    candidates.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    );
  } else {
    candidates.push("/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser");
  }

  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

export function resolveCommandOnPath(command: string): string | undefined {
  try {
    const tool = process.platform === "win32" ? "where.exe" : "which";
    const out = execFileSync(tool, [command], {
      encoding: "utf8",
      // The MCP SDK forwards PATH without PATHEXT on Windows. `where` needs both.
      env:
        process.platform === "win32" && !process.env.PATHEXT
          ? { ...process.env, PATHEXT: ".COM;.EXE;.BAT;.CMD" }
          : process.env,
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5000,
    }).trim();
    const lines = out
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    if (lines.length === 0) return undefined;
    if (process.platform === "win32") {
      const preferred =
        lines.find((line) => /\.(exe|com)$/i.test(line)) ??
        lines.find((line) => /\.(cmd|bat)$/i.test(line)) ??
        lines[0];
      return preferred;
    }
    return lines[0];
  } catch {
    return undefined;
  }
}

function probeBinary(
  name: string,
  command: string,
  args: string[],
  required: boolean,
): ToolCheckResult {
  const resolvedPath = resolveCommandOnPath(command);
  if (!resolvedPath) {
    return {
      name,
      required,
      ok: false,
      detail: `${command} not found on PATH`,
    };
  }
  try {
    const out = execFileSync(resolvedPath, args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 8000,
      shell:
        resolvedPath.toLowerCase().endsWith(".cmd") || resolvedPath.toLowerCase().endsWith(".ps1"),
    }).trim();
    const firstLine = out.split(/\r?\n/)[0]?.trim() ?? "available";
    return {
      name,
      required,
      ok: true,
      version: firstLine,
      resolvedPath,
      detail: "available",
    };
  } catch (err) {
    return {
      name,
      required,
      ok: false,
      resolvedPath,
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

export function runEnvDoctor(): EnvDoctorReport {
  const checks: ToolCheckResult[] = [];

  const major = Number.parseInt(process.versions.node.split(".")[0] ?? "0", 10);
  checks.push({
    name: "node",
    required: true,
    ok: major >= 22,
    version: process.version,
    resolvedPath: process.execPath,
    detail:
      major >= 22 ? "Node.js >= 22 satisfied" : `Requires Node.js >= 22, got ${process.version}`,
  });

  checks.push(probeBinary("ffmpeg", "ffmpeg", ["-version"], true));
  checks.push(probeBinary("ffprobe", "ffprobe", ["-version"], true));

  const browserPath = findBrowserExecutable();
  checks.push({
    name: "browser",
    required: true,
    ok: Boolean(browserPath),
    resolvedPath: browserPath,
    detail: browserPath
      ? "Chromium-compatible browser found for Remotion & Playwright"
      : "No local Chrome/Edge/Playwright Chromium found; set VIDEOCREATOR_BROWSER_PATH",
  });

  checks.push({
    name: "node:sqlite",
    required: true,
    ok: major >= 22,
    version: process.version,
    detail:
      major >= 22 ? "Built-in node:sqlite available" : "Requires Node.js >= 22 for node:sqlite",
  });

  checks.push(probeBinary("git", "git", ["--version"], false));
  checks.push(probeBinary("codex", "codex", ["--version"], false));
  checks.push(probeBinary("claude", "claude", ["--version"], false));

  const ok = checks.filter((c) => c.required).every((c) => c.ok);
  return {
    ok,
    checkedAt: new Date().toISOString(),
    nodeVersion: process.version,
    platform: `${process.platform}-${process.arch}`,
    checks,
  };
}
