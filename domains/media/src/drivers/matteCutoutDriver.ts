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
import {
  defaultToolDriverRegistry,
  type ToolDriverPlugin,
  type ToolProbeReport,
} from "../../../../platform/plugins/toolDriver.js";
import { buildSafeSpawnInvocation } from "../../../../platform/workers/processUtils.js";

const execFileAsync = promisify(execFile);

export interface MatteCutoutCompatProfile {
  pythonPath?: string;
  scriptPath?: string;
  backend?: string;
  version?: string;
}

function resolvePythonBin(preferred?: string): string | undefined {
  let runtimeConfigured: string | undefined;
  try {
    runtimeConfigured = resolveRuntimeToolCommand("matte-cutout", "").trim() || undefined;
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

export function resolveMatteCutoutScriptPath(repoRoot?: string): string | undefined {
  const candidates = [
    ...(repoRoot
      ? [resolveContainedPlatformPath(repoRoot, "domains/media/tools/matte_cutout.py")]
      : []),
    fileURLToPath(new URL("../../tools/matte_cutout.py", import.meta.url)),
  ];
  return candidates.find((p) => fs.statSync(p, { throwIfNoEntry: false })?.isFile());
}

export const matteCutoutToolDriver: ToolDriverPlugin<MatteCutoutCompatProfile> = {
  id: "matte-cutout",
  pool: "mediaTools",
  licenseBoundary: "standard",
  workerSkillRefs: [{ skillId: "custom-shot-authoring" }, { skillId: "music-beat-mv" }],

  probe(slot, ctx): ToolProbeReport<MatteCutoutCompatProfile> {
    if (slot?.enabled === false || isToolDisabled("matte-cutout")) {
      return {
        toolId: "matte-cutout",
        available: false,
        status: "disabled",
        detail: "Tool 'matte-cutout' is disabled in plugin registry (enabled: false).",
      };
    }
    const scriptPath = resolveMatteCutoutScriptPath(ctx.repoRoot);
    if (!scriptPath) {
      return {
        toolId: "matte-cutout",
        available: false,
        status: "blocked",
        detail: "Local matte cutout script 'domains/media/tools/matte_cutout.py' not found.",
      };
    }
    const pythonPath = resolvePythonBin(slot?.command);
    if (!pythonPath) {
      return {
        toolId: "matte-cutout",
        available: false,
        status: "blocked",
        detail: "Python 3 executable not found on PATH for matte-cutout.",
        fallbackHint: "Install Python 3 with Pillow, NumPy, and SciPy (optional rembg).",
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
        toolId: "matte-cutout",
        available: false,
        status: "blocked",
        resolvedPath: pythonPath,
        compat: { pythonPath, scriptPath },
        detail: `matte-cutout unavailable: ${errText.slice(0, 240)}`,
        fallbackHint: "Install Pillow, NumPy, and SciPy (pip install pillow numpy scipy).",
      };
    }
    const version = (res.stdout || res.stderr).trim().split(/\r?\n/, 1)[0] ?? "";
    const backendMatch = /backend=([a-z0-9_-]+)/i.exec(version);
    const backend = backendMatch?.[1] ?? "scipy-saliency";
    return {
      toolId: "matte-cutout",
      available: true,
      status: "ready",
      resolvedPath: pythonPath,
      version,
      compat: { pythonPath, scriptPath, backend, version },
      detail: `${version || "matte-cutout"} ready via ${pythonPath}`,
    };
  },

  async invoke(slot, req) {
    if (slot?.enabled === false || isToolDisabled("matte-cutout")) {
      throw new ResourceDisabledError("mediaTools", "matte-cutout");
    }
    if (req.action !== "extract_layers") {
      throw new Error(`Unsupported matte-cutout action '${req.action}'.`);
    }
    const inputPath =
      typeof req.args?.inputPath === "string" ? path.resolve(req.args.inputPath) : "";
    if (!inputPath || !fs.statSync(inputPath, { throwIfNoEntry: false })?.isFile()) {
      throw new Error(
        `matte-cutout extract_layers requires an existing inputPath (got '${inputPath}').`,
      );
    }
    const outputDir =
      typeof req.args?.outputDir === "string" && req.args.outputDir.trim()
        ? path.resolve(req.args.outputDir)
        : "";
    if (!outputDir) {
      throw new Error("matte-cutout extract_layers requires outputDir.");
    }
    const scriptPath = resolveMatteCutoutScriptPath(req.repoRoot);
    if (!scriptPath) {
      throw new Error("Local matte cutout script 'domains/media/tools/matte_cutout.py' not found.");
    }
    const pythonPath = resolvePythonBin(slot?.command);
    if (!pythonPath) {
      throw new Error("Python 3 executable not found on PATH for matte-cutout.");
    }
    const cliArgs = [scriptPath, "--input", inputPath, "--output-dir", outputDir];
    if (typeof req.args?.featherPx === "number" && Number.isFinite(req.args.featherPx)) {
      cliArgs.push("--feather-px", String(Math.max(0, Math.min(40, req.args.featherPx))));
    }
    const inv = buildSafeSpawnInvocation(pythonPath, cliArgs);
    const res = await execFileAsync(inv.command, inv.args, {
      cwd: req.cwd ?? req.repoRoot,
      env: { ...(req.env ?? process.env), PYTHONUTF8: "1", PYTHONDONTWRITEBYTECODE: "1" },
      windowsHide: true,
      windowsVerbatimArguments: inv.windowsVerbatimArguments,
      timeout: req.timeoutMs ?? 120_000,
      maxBuffer: 8 * 1024 * 1024,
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
    const outputPaths = [data?.fgPath, data?.mgPath, data?.bgPath].filter(
      (p): p is string => typeof p === "string" && p.length > 0,
    );
    return {
      ok: true,
      data,
      stdout,
      stderr: String(res.stderr ?? ""),
      exitCode: 0,
      outputPaths: outputPaths.length > 0 ? outputPaths : undefined,
    };
  },

  verifyArtifact(input) {
    const targets = input.artifactPaths?.length
      ? input.artifactPaths
      : input.filePath
        ? [input.filePath]
        : [];
    if (targets.length === 0) {
      return {
        ok: false,
        verifierEngine: "matte-cutout",
        blockingIssues: ["Missing PNG layer filePath(s) for matte-cutout verification."],
        warnings: [],
      };
    }
    const pngSig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    const blockingIssues: string[] = [];
    let totalBytes = 0;
    for (const targetPath of targets) {
      const stat = fs.statSync(targetPath, { throwIfNoEntry: false });
      if (!stat?.isFile() || stat.size <= 0) {
        blockingIssues.push(`Matte cutout layer missing or empty at '${targetPath}'.`);
        continue;
      }
      totalBytes += stat.size;
      const fd = fs.openSync(targetPath, "r");
      try {
        const header = Buffer.alloc(8);
        const bytesRead = fs.readSync(fd, header, 0, 8, 0);
        if (bytesRead < 8 || !header.equals(pngSig)) {
          blockingIssues.push(`Invalid PNG signature in matte layer '${targetPath}'.`);
        }
      } finally {
        fs.closeSync(fd);
      }
    }
    return {
      ok: blockingIssues.length === 0,
      verifierEngine: "matte-cutout",
      blockingIssues,
      warnings: [],
      metrics: { fileCount: targets.length, totalBytes },
    };
  },
};

if (!defaultToolDriverRegistry.has(matteCutoutToolDriver.id)) {
  defaultToolDriverRegistry.register(matteCutoutToolDriver);
}
