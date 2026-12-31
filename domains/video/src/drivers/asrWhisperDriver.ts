import { execFile, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { resolveCommandOnPath } from "../../../../platform/config/envCheck.js";
import {
  isToolDisabled,
  ResourceDisabledError,
  resolveRuntimeToolCommand,
} from "../../../../platform/config/runtimeContext.js";
import { resolveContainedPlatformPath } from "../../../../platform/core/paths.js";
import { buildSafeSpawnInvocation } from "../../../../platform/core/processUtils.js";
import {
  defaultToolDriverRegistry,
  type ToolDriverPlugin,
  type ToolProbeReport,
} from "../../../../platform/plugins/toolDriver.js";

const execFileAsync = promisify(execFile);

export interface AsrWhisperCompatProfile {
  transport: "local_binary";
  version?: string;
  capabilities: string[];
  pythonPath?: string;
  scriptPath?: string;
  whisperVersion?: string;
}

function buildAsrWhisperCompatProfile(
  probe: Pick<ToolProbeReport, "available" | "version">,
  paths?: Pick<AsrWhisperCompatProfile, "pythonPath" | "scriptPath">,
): AsrWhisperCompatProfile {
  return {
    ...paths,
    transport: "local_binary",
    version: probe.version,
    capabilities: probe.available ? ["transcribe"] : [],
    whisperVersion: probe.version,
  };
}

function resolvePythonBin(preferred?: string): string | undefined {
  let runtimeConfigured: string | undefined;
  try {
    runtimeConfigured = resolveRuntimeToolCommand("asr-whisper", "").trim() || undefined;
  } catch {
    runtimeConfigured = undefined;
  }
  for (const candidate of [preferred?.trim(), runtimeConfigured, "python", "python3"]) {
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

export function resolveAsrScriptPath(repoRoot?: string): string | undefined {
  const candidates = [
    ...(repoRoot
      ? [resolveContainedPlatformPath(repoRoot, "domains/video/tools/asr_transcribe.py")]
      : []),
    fileURLToPath(new URL("../../tools/asr_transcribe.py", import.meta.url)),
  ];
  return candidates.find((p) => fs.statSync(p, { throwIfNoEntry: false })?.isFile());
}

export const asrWhisperToolDriver: ToolDriverPlugin<AsrWhisperCompatProfile> = {
  id: "asr-whisper",
  pool: "audioTools",
  licenseBoundary: "standard",
  workerSkillRefs: [{ skillId: "audio-tts-captions" }],

  getCompatProfile(probe) {
    return buildAsrWhisperCompatProfile(probe, probe.compat);
  },

  probe(slot, ctx): ToolProbeReport<AsrWhisperCompatProfile> {
    if (slot?.enabled === false || isToolDisabled("asr-whisper")) {
      return {
        toolId: "asr-whisper",
        available: false,
        status: "disabled",
        detail: "Tool 'asr-whisper' is disabled in plugin registry (enabled: false).",
      };
    }
    const scriptPath = resolveAsrScriptPath(ctx.repoRoot);
    if (!scriptPath) {
      return {
        toolId: "asr-whisper",
        available: false,
        status: "blocked",
        detail: "Local ASR script 'domains/video/tools/asr_transcribe.py' not found.",
      };
    }
    const pythonPath = resolvePythonBin(slot?.command);
    if (!pythonPath) {
      return {
        toolId: "asr-whisper",
        available: false,
        status: "blocked",
        detail: "Python 3 executable not found on PATH for asr-whisper.",
        fallbackHint: "Install Python 3 + faster-whisper, or use edge-tts / kokoro-local captions.",
      };
    }
    const inv = buildSafeSpawnInvocation(pythonPath, [scriptPath, "--version"]);
    const res = spawnSync(inv.command, inv.args, {
      encoding: "utf8",
      windowsHide: true,
      windowsVerbatimArguments: inv.windowsVerbatimArguments,
      timeout: ctx.timeoutMs ?? 8_000,
      env: ctx.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (res.error || res.status !== 0) {
      const errText = (res.stderr || res.stdout || res.error?.message || "probe failed").trim();
      return {
        toolId: "asr-whisper",
        available: false,
        status: "blocked",
        resolvedPath: pythonPath,
        compat: buildAsrWhisperCompatProfile({ available: false }, { pythonPath, scriptPath }),
        detail: `asr-whisper unavailable: ${errText.slice(0, 240)}`,
        fallbackHint:
          "Install faster-whisper (pip install faster-whisper) or use TTS sidecar captions.",
      };
    }
    const version = (res.stdout || res.stderr).trim().split(/\r?\n/, 1)[0];
    return {
      toolId: "asr-whisper",
      available: true,
      status: "ready",
      resolvedPath: pythonPath,
      version,
      compat: buildAsrWhisperCompatProfile(
        { available: true, version },
        { pythonPath, scriptPath },
      ),
      detail: `${version || "faster-whisper"} ready via ${pythonPath}`,
    };
  },

  async invoke(slot, req) {
    if (slot?.enabled === false || isToolDisabled("asr-whisper")) {
      throw new ResourceDisabledError("audioTools", "asr-whisper");
    }
    if (req.action !== "transcribe") {
      throw new Error(`Unsupported asr-whisper action '${req.action}'.`);
    }
    const inputPath =
      typeof req.args?.inputPath === "string" ? path.resolve(req.args.inputPath) : "";
    if (!inputPath || !fs.statSync(inputPath, { throwIfNoEntry: false })?.isFile()) {
      throw new Error(
        `asr-whisper transcribe requires an existing inputPath (got '${inputPath}').`,
      );
    }
    const scriptPath = resolveAsrScriptPath(req.repoRoot);
    if (!scriptPath) {
      throw new Error("Local ASR script 'domains/video/tools/asr_transcribe.py' not found.");
    }
    const pythonPath = resolvePythonBin(slot?.command);
    if (!pythonPath) {
      throw new Error("Python 3 executable not found on PATH for asr-whisper.");
    }
    const cliArgs = [scriptPath, "--input", inputPath];
    if (typeof req.args?.outputPath === "string" && req.args.outputPath.trim()) {
      cliArgs.push("--output", path.resolve(req.args.outputPath));
    }
    if (typeof req.args?.model === "string" && req.args.model.trim()) {
      cliArgs.push("--model", req.args.model.trim());
    }
    if (typeof req.args?.language === "string" && req.args.language.trim()) {
      cliArgs.push("--language", req.args.language.trim());
    }
    if (typeof req.args?.device === "string" && req.args.device.trim()) {
      cliArgs.push("--device", req.args.device.trim());
    }
    if (typeof req.args?.computeType === "string" && req.args.computeType.trim()) {
      cliArgs.push("--compute-type", req.args.computeType.trim());
    }
    if (req.args?.separateVocals === true) {
      cliArgs.push("--separate-vocals");
    }
    if (req.args?.musicMode === true) {
      cliArgs.push("--music-mode");
    }
    const inv = buildSafeSpawnInvocation(pythonPath, cliArgs);
    const res = await execFileAsync(inv.command, inv.args, {
      cwd: req.cwd ?? req.repoRoot,
      env: { ...(req.env ?? process.env), PYTHONUTF8: "1", PYTHONDONTWRITEBYTECODE: "1" },
      windowsHide: true,
      windowsVerbatimArguments: inv.windowsVerbatimArguments,
      timeout: req.timeoutMs ?? 300_000,
      maxBuffer: 16 * 1024 * 1024,
      encoding: "utf8",
      signal: req.signal,
    });
    const stdout = String(res.stdout ?? "").trim();
    let data: Record<string, unknown> | undefined;
    try {
      data = JSON.parse(stdout) as Record<string, unknown>;
    } catch {
      data = { raw: stdout };
    }
    return {
      ok: true,
      data,
      stdout,
      stderr: String(res.stderr ?? ""),
      exitCode: 0,
      outputPaths:
        typeof req.args?.outputPath === "string" ? [path.resolve(req.args.outputPath)] : undefined,
    };
  },

  verifyArtifact(input) {
    const targetPath = input.filePath ?? input.artifactPaths?.[0];
    if (!targetPath) {
      return {
        ok: false,
        verifierEngine: "asr-whisper",
        blockingIssues: ["Missing transcript filePath for asr-whisper verification."],
        warnings: [],
      };
    }
    const stat = fs.statSync(targetPath, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size <= 0) {
      return {
        ok: false,
        verifierEngine: "asr-whisper",
        blockingIssues: [`ASR transcript artifact missing or empty at '${targetPath}'.`],
        warnings: [],
      };
    }
    const ext = path.extname(targetPath).toLowerCase();
    const warnings: string[] = [];
    let segmentCount: number | undefined;
    if (ext === ".json") {
      try {
        const parsed = JSON.parse(fs.readFileSync(targetPath, "utf8")) as {
          segments?: unknown[];
          text?: string;
        };
        if (Array.isArray(parsed.segments)) {
          segmentCount = parsed.segments.length;
          if (segmentCount === 0) warnings.push("ASR transcript JSON contains 0 segments.");
        }
      } catch (error) {
        return {
          ok: false,
          verifierEngine: "asr-whisper",
          blockingIssues: [
            `Invalid ASR JSON '${targetPath}': ${error instanceof Error ? error.message : String(error)}`,
          ],
          warnings,
        };
      }
    }
    return {
      ok: true,
      verifierEngine: "asr-whisper",
      blockingIssues: [],
      warnings,
      metrics: { sizeBytes: stat.size, ...(segmentCount !== undefined ? { segmentCount } : {}) },
    };
  },
};

if (!defaultToolDriverRegistry.has(asrWhisperToolDriver.id)) {
  defaultToolDriverRegistry.register(asrWhisperToolDriver);
}
