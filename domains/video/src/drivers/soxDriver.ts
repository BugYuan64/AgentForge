import { execFile, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { resolveCommandOnPath } from "../../../../platform/config/envCheck.js";
import {
  isToolDisabled,
  ResourceDisabledError,
  resolveRuntimeToolCommand,
} from "../../../../platform/config/runtimeContext.js";
import { buildSafeSpawnInvocation } from "../../../../platform/core/processUtils.js";
import {
  defaultToolDriverRegistry,
  type ToolDriverPlugin,
  type ToolProbeReport,
} from "../../../../platform/plugins/toolDriver.js";

const execFileAsync = promisify(execFile);

export interface SoxCompatProfile {
  transport: "local_binary";
  version?: string;
  capabilities: string[];
}

function buildSoxCompatProfile(
  probe: Pick<ToolProbeReport, "available" | "version">,
): SoxCompatProfile {
  return {
    transport: "local_binary",
    version: probe.version,
    capabilities: probe.available ? ["slice_audio", "cli"] : [],
  };
}

function resolveSoxBinary(preferred?: string): string | undefined {
  const configured = preferred?.trim() || resolveRuntimeToolCommand("sox", "");
  for (const candidate of [configured, "sox"]) {
    if (!candidate) continue;
    if (path.isAbsolute(candidate)) {
      if (fs.statSync(candidate, { throwIfNoEntry: false })?.isFile()) return candidate;
      continue;
    }
    const found = resolveCommandOnPath(candidate);
    if (found) return found;
  }
  return undefined;
}

export const soxToolDriver: ToolDriverPlugin<SoxCompatProfile> = {
  id: "sox",
  pool: "audioTools",
  licenseBoundary: "standard",
  workerSkillRefs: [{ skillId: "audio-tts-captions" }],

  getCompatProfile: buildSoxCompatProfile,

  probe(slot, ctx): ToolProbeReport<SoxCompatProfile> {
    if (slot?.enabled === false || isToolDisabled("sox")) {
      return {
        toolId: "sox",
        available: false,
        status: "disabled",
        detail: "Tool 'sox' is disabled in plugin registry (enabled: false).",
      };
    }
    const binary = resolveSoxBinary(slot?.command);
    if (!binary) {
      return {
        toolId: "sox",
        available: false,
        status: "blocked",
        detail: "SoX binary ('sox') not found on PATH.",
        fallbackHint: "Install SoX or use FFmpeg audio slicing fallback.",
      };
    }
    const inv = buildSafeSpawnInvocation(binary, ["--version"]);
    const res = spawnSync(inv.command, inv.args, {
      encoding: "utf8",
      windowsHide: true,
      windowsVerbatimArguments: inv.windowsVerbatimArguments,
      timeout: ctx.timeoutMs ?? 5_000,
      env: ctx.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (res.error || res.status !== 0) {
      return {
        toolId: "sox",
        available: false,
        status: "blocked",
        resolvedPath: binary,
        detail: `SoX probe failed: ${(res.stderr || res.stdout || res.error?.message || "").slice(0, 200)}`,
      };
    }
    const firstLine = (res.stdout || res.stderr).trim().split(/\r?\n/, 1)[0] ?? "";
    const version = /v?(\d+\.\d+(?:\.\d+)?)/i.exec(firstLine)?.[1] ?? firstLine.slice(0, 60);
    return {
      toolId: "sox",
      available: true,
      status: "ready",
      resolvedPath: binary,
      version,
      compat: buildSoxCompatProfile({ available: true, version }),
      detail: `SoX ${version} ready at ${binary}`,
    };
  },

  async invoke(slot, req) {
    if (slot?.enabled === false || isToolDisabled("sox")) {
      throw new ResourceDisabledError("audioTools", "sox");
    }
    const binary = resolveSoxBinary(slot?.command);
    if (!binary) {
      throw new Error("SoX binary ('sox') not found on PATH.");
    }
    let cliArgs: string[];
    const outputPaths: string[] = [];
    if (req.action === "slice_audio") {
      const inputPath =
        typeof req.args?.inputPath === "string" ? path.resolve(req.args.inputPath) : "";
      const outputPath =
        typeof req.args?.outputPath === "string" ? path.resolve(req.args.outputPath) : "";
      if (!inputPath || !outputPath) {
        throw new Error("sox slice_audio requires inputPath and outputPath.");
      }
      const startSec = typeof req.args?.startSec === "number" ? Math.max(0, req.args.startSec) : 0;
      const durationSec =
        typeof req.args?.durationSec === "number" && req.args.durationSec > 0
          ? req.args.durationSec
          : undefined;
      cliArgs = [inputPath, outputPath, "trim", String(startSec)];
      if (durationSec !== undefined) cliArgs.push(String(durationSec));
      const fadeInSec =
        typeof req.args?.fadeInSec === "number" ? Math.max(0, req.args.fadeInSec) : 0;
      const fadeOutSec =
        typeof req.args?.fadeOutSec === "number" ? Math.max(0, req.args.fadeOutSec) : 0;
      if (fadeInSec > 0 || fadeOutSec > 0) {
        const stopPos = durationSec !== undefined ? String(durationSec) : "0";
        cliArgs.push("fade", "t", String(fadeInSec), stopPos, String(fadeOutSec));
      }
      if (
        typeof req.args?.gainDb === "number" &&
        Number.isFinite(req.args.gainDb) &&
        req.args.gainDb !== 0
      ) {
        cliArgs.push("gain", String(req.args.gainDb));
      }
      outputPaths.push(outputPath);
    } else if (req.action === "cli") {
      cliArgs = Array.isArray(req.args?.cliArgs)
        ? req.args.cliArgs.filter((item): item is string => typeof item === "string")
        : [];
    } else {
      throw new Error(`Unsupported sox driver action '${req.action}'.`);
    }
    const inv = buildSafeSpawnInvocation(binary, cliArgs);
    const res = await execFileAsync(inv.command, inv.args, {
      cwd: req.cwd ?? req.repoRoot,
      env: req.env ?? process.env,
      windowsHide: true,
      windowsVerbatimArguments: inv.windowsVerbatimArguments,
      timeout: req.timeoutMs ?? 60_000,
      maxBuffer: 8 * 1024 * 1024,
      encoding: "utf8",
      signal: req.signal,
    });
    return {
      ok: true,
      stdout: String(res.stdout ?? ""),
      stderr: String(res.stderr ?? ""),
      exitCode: 0,
      outputPaths: outputPaths.length ? outputPaths : undefined,
    };
  },

  verifyArtifact(input) {
    const targetPath = input.filePath ?? input.artifactPaths?.[0];
    if (!targetPath) {
      return {
        ok: false,
        verifierEngine: "sox",
        blockingIssues: ["Missing audio filePath for sox verification."],
        warnings: [],
      };
    }
    const stat = fs.statSync(targetPath, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size <= 0) {
      return {
        ok: false,
        verifierEngine: "sox",
        blockingIssues: [`SoX audio output missing or empty at '${targetPath}'.`],
        warnings: [],
      };
    }
    const ext = path.extname(targetPath).toLowerCase();
    if (ext === ".wav") {
      const fd = fs.openSync(targetPath, "r");
      try {
        const header = Buffer.alloc(12);
        const bytesRead = fs.readSync(fd, header, 0, 12, 0);
        if (
          bytesRead < 12 ||
          header.subarray(0, 4).toString("ascii") !== "RIFF" ||
          header.subarray(8, 12).toString("ascii") !== "WAVE"
        ) {
          return {
            ok: false,
            verifierEngine: "sox",
            blockingIssues: [`Invalid WAV RIFF/WAVE header in '${targetPath}'.`],
            warnings: [],
          };
        }
      } finally {
        fs.closeSync(fd);
      }
    }
    return {
      ok: true,
      verifierEngine: "sox",
      blockingIssues: [],
      warnings: [],
      metrics: { sizeBytes: stat.size, ext },
    };
  },
};

if (!defaultToolDriverRegistry.has(soxToolDriver.id)) {
  defaultToolDriverRegistry.register(soxToolDriver);
}
