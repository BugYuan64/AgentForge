import { execFile, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  isToolDisabled,
  ResourceDisabledError,
} from "../../../../platform/config/runtimeContext.js";
import { resolveContainedPlatformPath } from "../../../../platform/core/paths.js";
import {
  defaultToolDriverRegistry,
  type ToolDriverPlugin,
  type ToolProbeReport,
  type ToolVerifyInput,
  type ToolVerifyResult,
} from "../../../../platform/plugins/toolDriver.js";
import { buildSafeSpawnInvocation } from "../../../../platform/workers/processUtils.js";
import { withRenderLock } from "../../../../platform/workers/renderLock.js";
import { verifyBlenderScript } from "../blenderVerify.js";
import { blenderModelingCommand, findModelingToolCommand } from "../providerRegistry.js";

const execFileAsync = promisify(execFile);

export interface BlenderCompatProfile {
  version?: string;
  major?: number;
  minor?: number;
  isBlender53Plus: boolean;
  useCompositingNodeGroup: boolean;
  eeveeShadowPoolDefault: string;
  gpuAutoDetect: boolean;
}

export function parseBlenderVersion(raw: string): {
  version?: string;
  major?: number;
  minor?: number;
} {
  const firstLine = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  if (!firstLine) return {};
  const match = /\bBlender\s+(\d+)\.(\d+)(?:\.(\d+))?/i.exec(firstLine);
  if (match) {
    const major = Number.parseInt(match[1]!, 10);
    const minor = Number.parseInt(match[2]!, 10);
    const patch = match[3] ? `.${match[3]}` : "";
    return { version: `${major}.${minor}${patch}`, major, minor };
  }
  return { version: firstLine.slice(0, 80) };
}

export function buildBlenderCompatProfile(versionRaw?: string): BlenderCompatProfile {
  const parsed = versionRaw ? parseBlenderVersion(versionRaw) : {};
  const isBlender53Plus =
    parsed.major !== undefined &&
    (parsed.major > 5 || (parsed.major === 5 && (parsed.minor ?? 0) >= 3));
  return {
    ...parsed,
    isBlender53Plus,
    useCompositingNodeGroup: isBlender53Plus,
    eeveeShadowPoolDefault: "512",
    gpuAutoDetect: true,
  };
}

function resolveBlenderHelperPath(repoRoot?: string): string {
  if (repoRoot) {
    const candidate = resolveContainedPlatformPath(
      repoRoot,
      "domains/modeling/tools/blender_helper.py",
    );
    if (fs.statSync(candidate, { throwIfNoEntry: false })?.isFile()) {
      return candidate;
    }
  }
  return fileURLToPath(new URL("../../tools/blender_helper.py", import.meta.url));
}

export const blenderToolDriver: ToolDriverPlugin<BlenderCompatProfile> = {
  id: "blender-3d",
  pool: "modelingTools",
  licenseBoundary: "standard",
  workerSkillRefs: [
    {
      skillId: "3d-blender-modeling",
      referencePath: "references/blender-5.3-eevee-compat.md",
    },
  ],

  probe(slot, ctx): ToolProbeReport<BlenderCompatProfile> {
    if (slot?.enabled === false || isToolDisabled("blender-3d")) {
      return {
        toolId: "blender-3d",
        available: false,
        status: "disabled",
        detail: "Tool 'blender-3d' is disabled in plugin registry (enabled: false).",
      };
    }
    const command = slot?.command?.trim()
      ? findModelingToolCommand(slot.command.trim())
      : blenderModelingCommand();
    const inv = buildSafeSpawnInvocation(command.filename, [
      ...command.args,
      ...(slot?.probeArgs?.length ? slot.probeArgs : ["--version"]),
    ]);
    const res = spawnSync(inv.command, inv.args, {
      encoding: "utf8",
      windowsHide: true,
      windowsVerbatimArguments: inv.windowsVerbatimArguments,
      timeout: ctx.timeoutMs ?? 6_000,
      env: ctx.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (res.error || res.status !== 0) {
      return {
        toolId: "blender-3d",
        available: false,
        status: "blocked",
        detail:
          res.error?.message ||
          res.stderr?.trim() ||
          `Blender binary '${command.resolvedPath}' unavailable (exit ${res.status}).`,
        fallbackHint: "Install Blender 5.3+ and configure modelingTools.blender-3d.command.",
      };
    }
    const rawOut = `${res.stdout ?? ""}\n${res.stderr ?? ""}`;
    const compat = buildBlenderCompatProfile(rawOut);
    return {
      toolId: "blender-3d",
      available: true,
      status: "ready",
      resolvedPath: command.resolvedPath,
      version: compat.version,
      compat,
      detail: `Blender ${compat.version ?? "ready"}${compat.isBlender53Plus ? " (5.3+ compositor/EEVEE shim active)" : ""}`,
    };
  },

  getCompatProfile(probe): BlenderCompatProfile {
    return buildBlenderCompatProfile(probe.version ? `Blender ${probe.version}` : undefined);
  },

  verifyArtifact(input: ToolVerifyInput): ToolVerifyResult {
    const report = verifyBlenderScript({
      scriptPath: input.filePath,
      scriptCode: input.sourceCode,
      framePaths: input.artifactPaths,
      renderLogs: input.logs,
      repoRoot: input.repoRoot,
      forceTsFallback: input.options?.forceTsFallback === true,
    });
    const warnings = [
      ...report.deprecatedApiIssues
        .filter((item) => item.severity === "warning")
        .map((item) => `[${item.code}] line ${item.line}: ${item.message}`),
      ...report.logAlerts
        .filter((item) => item.severity === "warning")
        .map((item) => `[${item.code}] ${item.message}`),
      ...report.frameChecks.flatMap((frame) => frame.warnings),
    ];
    return {
      ok: report.ok,
      verifierEngine: report.verifierEngine,
      blockingIssues: report.blockingIssues,
      warnings,
      raw: report,
    };
  },

  async invoke(slot, req) {
    if (slot?.enabled === false || isToolDisabled("blender-3d")) {
      throw new ResourceDisabledError("modelingTools", "blender-3d");
    }
    if (req.action !== "render_product_studio") {
      throw new Error(`Unsupported blender-3d driver action '${req.action}'.`);
    }
    const params = req.args ?? {};
    const inputGlbPath = typeof params.inputGlbPath === "string" ? params.inputGlbPath : "";
    const outputPngPath = typeof params.outputPngPath === "string" ? params.outputPngPath : "";
    const hdriPath = typeof params.hdriPath === "string" ? params.hdriPath : "";
    if (!inputGlbPath || !outputPngPath || !hdriPath) {
      throw new Error(
        "blender-3d render_product_studio requires inputGlbPath, outputPngPath, and hdriPath.",
      );
    }
    const command = slot?.command?.trim()
      ? findModelingToolCommand(slot.command.trim())
      : blenderModelingCommand();
    const helperPath = resolveBlenderHelperPath(req.repoRoot);
    const engine = params.engine === "EEVEE" ? "EEVEE" : "CYCLES";
    const width = typeof params.width === "number" ? params.width : 1280;
    const height = typeof params.height === "number" ? params.height : 720;
    const samples = typeof params.samples === "number" ? params.samples : 16;
    const azimuth = typeof params.azimuth === "number" ? params.azimuth : 24;
    const elevation = typeof params.elevation === "number" ? params.elevation : 14;
    const placement = typeof params.placement === "string" ? params.placement : "center";
    const screenImagePath =
      typeof params.screenImagePath === "string" ? params.screenImagePath : undefined;

    const blenderArgs = [
      ...command.args,
      "--background",
      "--factory-startup",
      "--disable-autoexec",
      "--python-exit-code",
      "1",
      "--python",
      helperPath,
      "--",
      "render",
      "--product-studio",
      "--engine",
      engine,
      "--transparent",
      "--input",
      inputGlbPath,
      "--output",
      outputPngPath,
      "--hdri",
      hdriPath,
      "--placement",
      placement,
      "--width",
      String(width),
      "--height",
      String(height),
      "--samples",
      String(samples),
      "--azimuth",
      String(azimuth),
      "--elevation",
      String(elevation),
      ...(screenImagePath ? ["--screen", screenImagePath] : []),
    ];

    return withRenderLock(
      {
        lockName: "gpu_render",
        maxConcurrency: 1,
        repoRoot: req.repoRoot,
        label: "blender-product-studio",
        signal: req.signal,
      },
      async () => {
        const inv = buildSafeSpawnInvocation(command.filename, blenderArgs);
        const res = await execFileAsync(inv.command, inv.args, {
          cwd: req.cwd ?? req.repoRoot,
          windowsHide: true,
          windowsVerbatimArguments: inv.windowsVerbatimArguments,
          timeout: req.timeoutMs ?? 600_000,
          env: {
            ...(req.env ?? process.env),
            PYTHONDONTWRITEBYTECODE: "1",
            AGENTFORGE_BLENDER_HELPER_DIR: path.dirname(helperPath),
          },
          signal: req.signal,
        });
        return {
          ok: true,
          outputPaths: [outputPngPath],
          stdout: String(res.stdout ?? ""),
          stderr: String(res.stderr ?? ""),
          exitCode: 0,
        };
      },
    );
  },
};

if (!defaultToolDriverRegistry.has(blenderToolDriver.id)) {
  defaultToolDriverRegistry.register(blenderToolDriver);
}
