import { execFile, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { resolveCommandOnPath } from "../config/envCheck.js";
import {
  isToolDisabled,
  ResourceDisabledError,
  resolveRuntimeToolCommand,
} from "../config/runtimeContext.js";
import { buildSafeSpawnInvocation } from "../executors/processUtils.js";
import {
  defaultToolDriverRegistry,
  type ToolDriverPlugin,
  type ToolDriverSlotConfig,
  type ToolProbeContext,
  type ToolProbeReport,
  type ToolVerifyInput,
} from "../plugins/toolDriver.js";

const execFileAsync = promisify(execFile);

export type FilterComplexFileFlag = "-/filter_complex" | "-filter_complex_script";

export interface FfmpegCompatProfile {
  transport: "local_binary";
  version?: string;
  capabilities: string[];
  major?: number;
  minor?: number;
  filterComplexFileFlag: FilterComplexFileFlag;
}

export interface FfprobeCompatProfile {
  transport: "local_binary";
  version?: string;
  capabilities: string[];
  major?: number;
  minor?: number;
}

const filterComplexFlagCache = new Map<string, FilterComplexFileFlag>();

export function parseFfmpegVersion(output: string): {
  version?: string;
  major?: number;
  minor?: number;
} {
  const firstLine = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  if (!firstLine) return {};
  const match = /\bversion\s+(?:n)?(\d+)\.(\d+)(?:\.(\d+))?/i.exec(firstLine);
  if (match) {
    const major = Number.parseInt(match[1]!, 10);
    const minor = Number.parseInt(match[2]!, 10);
    const patch = match[3] ? `.${match[3]}` : "";
    return { version: `${major}.${minor}${patch}`, major, minor };
  }
  const token = /\bversion\s+([^\s]+)/i.exec(firstLine)?.[1];
  return token ? { version: token } : { version: firstLine.slice(0, 80) };
}

function resolveBinaryFile(command: string): string | undefined {
  const trimmed = command.trim();
  if (!trimmed) return undefined;
  if (path.isAbsolute(trimmed)) {
    return fs.statSync(trimmed, { throwIfNoEntry: false })?.isFile() ? trimmed : undefined;
  }
  return resolveCommandOnPath(trimmed);
}

/**
 * Resolves the active FFmpeg binary strictly through `PlatformConfigContext`,
 * throwing `ResourceDisabledError` when `ffmpeg` is disabled (`enabled: false`).
 */
export function resolveFfmpegBinary(overrideCommand?: string): string {
  if (isToolDisabled("ffmpeg")) {
    throw new ResourceDisabledError("mediaTools", "ffmpeg");
  }
  const configured = overrideCommand?.trim() || resolveRuntimeToolCommand("ffmpeg", "ffmpeg");
  return resolveBinaryFile(configured) ?? configured;
}

/**
 * Resolves the active FFprobe binary strictly through `PlatformConfigContext`,
 * throwing `ResourceDisabledError` when `ffprobe` is disabled (`enabled: false`).
 */
export function resolveFfprobeBinary(overrideCommand?: string): string {
  if (isToolDisabled("ffprobe")) {
    throw new ResourceDisabledError("mediaTools", "ffprobe");
  }
  const configured = overrideCommand?.trim() || resolveRuntimeToolCommand("ffprobe", "ffprobe");
  return resolveBinaryFile(configured) ?? configured;
}

/**
 * Centralized FFmpeg 8.x compatibility shim:
 * FFmpeg 8.x removed `-filter_complex_script` in favor of universal `-/filter_complex <file>`.
 */
export function resolveFilterComplexFileFlag(ffmpegPath?: string): FilterComplexFileFlag {
  const binary = ffmpegPath?.trim() || resolveFfmpegBinary();
  const cached = filterComplexFlagCache.get(binary);
  if (cached) return cached;
  const inv = buildSafeSpawnInvocation(binary, ["-hide_banner", "-h", "long"]);
  const probe = spawnSync(inv.command, inv.args, {
    encoding: "utf8",
    windowsHide: true,
    windowsVerbatimArguments: inv.windowsVerbatimArguments,
    timeout: 5_000,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const helpText = `${probe.stdout ?? ""}\n${probe.stderr ?? ""}`;
  const flag: FilterComplexFileFlag = /\bfilter_complex_script\b/.test(helpText)
    ? "-filter_complex_script"
    : "-/filter_complex";
  filterComplexFlagCache.set(binary, flag);
  return flag;
}

export function runFfmpegSync(
  args: string[],
  options: {
    binary?: string;
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
    maxBuffer?: number;
    encoding?: BufferEncoding;
  } = {},
) {
  const binary = resolveFfmpegBinary(options.binary);
  const inv = buildSafeSpawnInvocation(binary, args);
  return spawnSync(inv.command, inv.args, {
    cwd: options.cwd,
    env: options.env ?? process.env,
    windowsHide: true,
    windowsVerbatimArguments: inv.windowsVerbatimArguments,
    timeout: options.timeoutMs ?? 120_000,
    maxBuffer: options.maxBuffer ?? 16 * 1024 * 1024,
    encoding: options.encoding,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

export async function runFfmpeg(
  args: string[],
  options: {
    binary?: string;
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
    maxBuffer?: number;
    signal?: AbortSignal;
  } = {},
): Promise<{ stdout: string; stderr: string }> {
  const binary = resolveFfmpegBinary(options.binary);
  const inv = buildSafeSpawnInvocation(binary, args);
  const res = await execFileAsync(inv.command, inv.args, {
    cwd: options.cwd,
    env: options.env ?? process.env,
    windowsHide: true,
    windowsVerbatimArguments: inv.windowsVerbatimArguments,
    timeout: options.timeoutMs ?? 300_000,
    maxBuffer: options.maxBuffer ?? 16 * 1024 * 1024,
    encoding: "utf8",
    signal: options.signal,
  });
  return { stdout: String(res.stdout ?? ""), stderr: String(res.stderr ?? "") };
}

export function runFfprobeSync(
  args: string[],
  options: {
    binary?: string;
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
    maxBuffer?: number;
  } = {},
) {
  const binary = resolveFfprobeBinary(options.binary);
  const inv = buildSafeSpawnInvocation(binary, args);
  return spawnSync(inv.command, inv.args, {
    cwd: options.cwd,
    env: options.env ?? process.env,
    windowsHide: true,
    windowsVerbatimArguments: inv.windowsVerbatimArguments,
    timeout: options.timeoutMs ?? 30_000,
    maxBuffer: options.maxBuffer ?? 8 * 1024 * 1024,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

export async function runFfprobe(
  args: string[],
  options: {
    binary?: string;
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
    maxBuffer?: number;
    signal?: AbortSignal;
  } = {},
): Promise<{ stdout: string; stderr: string }> {
  const binary = resolveFfprobeBinary(options.binary);
  const inv = buildSafeSpawnInvocation(binary, args);
  const res = await execFileAsync(inv.command, inv.args, {
    cwd: options.cwd,
    env: options.env ?? process.env,
    windowsHide: true,
    windowsVerbatimArguments: inv.windowsVerbatimArguments,
    timeout: options.timeoutMs ?? 30_000,
    maxBuffer: options.maxBuffer ?? 8 * 1024 * 1024,
    encoding: "utf8",
    signal: options.signal,
  });
  return { stdout: String(res.stdout ?? ""), stderr: String(res.stderr ?? "") };
}

function probeBinary(
  toolId: "ffmpeg" | "ffprobe",
  slot: ToolDriverSlotConfig | undefined,
  ctx: ToolProbeContext,
): {
  disabled: boolean;
  resolvedPath?: string;
  ok: boolean;
  stdout: string;
  stderr: string;
} {
  if (slot?.enabled === false || isToolDisabled(toolId)) {
    return { disabled: true, ok: false, stdout: "", stderr: "" };
  }
  const configured = slot?.command?.trim() || toolId;
  const resolvedPath = resolveBinaryFile(configured);
  if (!resolvedPath) {
    return { disabled: false, ok: false, stdout: "", stderr: "" };
  }
  const inv = buildSafeSpawnInvocation(resolvedPath, slot?.probeArgs ?? ["-version"]);
  const res = spawnSync(inv.command, inv.args, {
    encoding: "utf8",
    windowsHide: true,
    windowsVerbatimArguments: inv.windowsVerbatimArguments,
    timeout: ctx.timeoutMs ?? 5_000,
    env: ctx.env ?? process.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return {
    disabled: false,
    resolvedPath,
    ok: !res.error && res.status === 0,
    stdout: String(res.stdout ?? ""),
    stderr: String(res.stderr ?? ""),
  };
}

export const ffmpegToolDriver: ToolDriverPlugin<FfmpegCompatProfile> = {
  id: "ffmpeg",
  pool: "mediaTools",
  licenseBoundary: "standard",
  workerSkillRefs: [
    { skillId: "image-domain-orchestration" },
    { skillId: "video-domain-orchestration" },
  ],

  getCompatProfile(probe): FfmpegCompatProfile {
    if (probe.compat) return probe.compat;
    const filterComplexFileFlag = probe.resolvedPath
      ? resolveFilterComplexFileFlag(probe.resolvedPath)
      : "-/filter_complex";
    return {
      transport: "local_binary",
      ...(probe.version ? { version: probe.version } : {}),
      capabilities: ["transcode", "filter_complex", "mux", "encode"],
      filterComplexFileFlag,
    };
  },

  probe(slot, ctx): ToolProbeReport<FfmpegCompatProfile> {
    const check = probeBinary("ffmpeg", slot, ctx);
    if (check.disabled) {
      return {
        toolId: "ffmpeg",
        available: false,
        status: "disabled",
        detail: "Tool 'ffmpeg' is disabled in plugin registry (enabled: false).",
      };
    }
    if (!check.resolvedPath || !check.ok) {
      return {
        toolId: "ffmpeg",
        available: false,
        status: "blocked",
        resolvedPath: check.resolvedPath,
        detail: check.resolvedPath
          ? `ffmpeg probe failed: ${(check.stderr || check.stdout).slice(0, 200)}`
          : `FFmpeg binary '${slot?.command?.trim() || "ffmpeg"}' not found on PATH.`,
        fallbackHint: "Install FFmpeg or set mediaTools.ffmpeg.command in local plugin config.",
      };
    }
    const parsed = parseFfmpegVersion(check.stdout || check.stderr);
    const filterComplexFileFlag = resolveFilterComplexFileFlag(check.resolvedPath);
    return {
      toolId: "ffmpeg",
      available: true,
      status: "ready",
      resolvedPath: check.resolvedPath,
      version: parsed.version,
      compat: {
        transport: "local_binary",
        ...parsed,
        capabilities: ["transcode", "filter_complex", "mux", "encode"],
        filterComplexFileFlag,
      },
      detail: `FFmpeg ${parsed.version ?? "ready"} (filter flag: ${filterComplexFileFlag})`,
    };
  },

  async invoke(slot, req) {
    if (slot?.enabled === false || isToolDisabled("ffmpeg")) {
      throw new ResourceDisabledError("mediaTools", "ffmpeg");
    }
    const cliArgs = Array.isArray(req.args?.cliArgs)
      ? req.args.cliArgs.filter((v): v is string => typeof v === "string")
      : [];
    const res = await runFfmpeg(cliArgs, {
      binary: slot?.command,
      cwd: req.cwd,
      env: req.env,
      timeoutMs: req.timeoutMs,
      signal: req.signal,
    });
    return { ok: true, stdout: res.stdout, stderr: res.stderr, exitCode: 0 };
  },

  verifyArtifact(input: ToolVerifyInput | string) {
    const paths =
      typeof input === "string"
        ? [input]
        : [...(input.filePath ? [input.filePath] : []), ...(input.artifactPaths ?? [])];
    const blockingIssues: string[] = [];
    if (!paths.length) blockingIssues.push("No media artifact path supplied.");
    for (const file of paths) {
      const stat = fs.statSync(file, { throwIfNoEntry: false });
      if (!stat?.isFile() || stat.size <= 0) {
        blockingIssues.push(`Expected non-empty media artifact at '${file}'.`);
      }
    }
    return { ok: blockingIssues.length === 0, blockingIssues, warnings: [] };
  },
};

function buildFfprobeCompatProfile(
  probe: Pick<ToolProbeReport, "available" | "version">,
  versionParts?: Pick<FfprobeCompatProfile, "major" | "minor">,
): FfprobeCompatProfile {
  return {
    major: versionParts?.major,
    minor: versionParts?.minor,
    transport: "local_binary",
    version: probe.version,
    capabilities: probe.available ? ["cli", "media_metadata"] : [],
  };
}

export const ffprobeToolDriver: ToolDriverPlugin<FfprobeCompatProfile> = {
  id: "ffprobe",
  pool: "mediaTools",
  licenseBoundary: "standard",
  workerSkillRefs: [{ skillId: "video-domain-orchestration" }],

  getCompatProfile(probe) {
    return buildFfprobeCompatProfile(probe, probe.compat);
  },

  probe(slot, ctx): ToolProbeReport<FfprobeCompatProfile> {
    const check = probeBinary("ffprobe", slot, ctx);
    if (check.disabled) {
      return {
        toolId: "ffprobe",
        available: false,
        status: "disabled",
        detail: "Tool 'ffprobe' is disabled in plugin registry (enabled: false).",
      };
    }
    if (!check.resolvedPath || !check.ok) {
      return {
        toolId: "ffprobe",
        available: false,
        status: "blocked",
        resolvedPath: check.resolvedPath,
        detail: check.resolvedPath
          ? `ffprobe probe failed: ${(check.stderr || check.stdout).slice(0, 200)}`
          : `FFprobe binary '${slot?.command?.trim() || "ffprobe"}' not found on PATH.`,
      };
    }
    const parsed = parseFfmpegVersion(check.stdout || check.stderr);
    return {
      toolId: "ffprobe",
      available: true,
      status: "ready",
      resolvedPath: check.resolvedPath,
      version: parsed.version,
      compat: buildFfprobeCompatProfile({ available: true, version: parsed.version }, parsed),
      detail: `FFprobe ${parsed.version ?? "ready"}`,
    };
  },

  async invoke(slot, req) {
    if (slot?.enabled === false || isToolDisabled("ffprobe")) {
      throw new ResourceDisabledError("mediaTools", "ffprobe");
    }
    const cliArgs = Array.isArray(req.args?.cliArgs)
      ? req.args.cliArgs.filter((v): v is string => typeof v === "string")
      : [];
    const res = await runFfprobe(cliArgs, {
      binary: slot?.command,
      cwd: req.cwd,
      env: req.env,
      timeoutMs: req.timeoutMs,
      signal: req.signal,
    });
    return { ok: true, stdout: res.stdout, stderr: res.stderr, exitCode: 0 };
  },

  verifyArtifact(input: ToolVerifyInput | string) {
    const paths =
      typeof input === "string"
        ? [input]
        : [...(input.filePath ? [input.filePath] : []), ...(input.artifactPaths ?? [])];
    const blockingIssues: string[] = [];
    if (!paths.length) blockingIssues.push("No media artifact path supplied.");
    for (const file of paths) {
      const stat = fs.statSync(file, { throwIfNoEntry: false });
      if (!stat?.isFile() || stat.size <= 0) {
        blockingIssues.push(`Expected non-empty media artifact at '${file}'.`);
      }
    }
    return { ok: blockingIssues.length === 0, blockingIssues, warnings: [] };
  },
};

if (!defaultToolDriverRegistry.has(ffmpegToolDriver.id)) {
  defaultToolDriverRegistry.register(ffmpegToolDriver);
}
if (!defaultToolDriverRegistry.has(ffprobeToolDriver.id)) {
  defaultToolDriverRegistry.register(ffprobeToolDriver);
}
