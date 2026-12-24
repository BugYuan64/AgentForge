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
import {
  defaultToolDriverRegistry,
  type ToolDriverPlugin,
  type ToolProbeReport,
} from "../../../../platform/plugins/toolDriver.js";
import { buildSafeSpawnInvocation } from "../../../../platform/workers/processUtils.js";

const execFileAsync = promisify(execFile);

export interface ImageMagickCompatProfile {
  version?: string;
  isMagick7: boolean;
}

function resolveMagickBinary(preferred?: string): string | undefined {
  const configured = preferred?.trim() || resolveRuntimeToolCommand("imagemagick", "");
  const candidates = [configured, "magick", ...(process.platform !== "win32" ? ["convert"] : [])];
  for (const candidate of candidates) {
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

export const imagemagickToolDriver: ToolDriverPlugin<ImageMagickCompatProfile> = {
  id: "imagemagick",
  pool: "mediaTools",
  licenseBoundary: "standard",

  probe(slot, ctx): ToolProbeReport<ImageMagickCompatProfile> {
    if (slot?.enabled === false || isToolDisabled("imagemagick")) {
      return {
        toolId: "imagemagick",
        available: false,
        status: "disabled",
        detail: "Tool 'imagemagick' is disabled in plugin registry (enabled: false).",
      };
    }
    const binary = resolveMagickBinary(slot?.command);
    if (!binary) {
      return {
        toolId: "imagemagick",
        available: false,
        status: "blocked",
        detail: "ImageMagick binary ('magick') not found on PATH.",
        fallbackHint: "Install ImageMagick 7+ or use FFmpeg image cropping fallback.",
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
        toolId: "imagemagick",
        available: false,
        status: "blocked",
        resolvedPath: binary,
        detail: `ImageMagick probe failed: ${(res.stderr || res.stdout || res.error?.message || "").slice(0, 200)}`,
      };
    }
    const firstLine = (res.stdout || res.stderr).trim().split(/\r?\n/, 1)[0] ?? "";
    const version = /ImageMagick\s+([^\s]+)/i.exec(firstLine)?.[1] ?? firstLine.slice(0, 60);
    return {
      toolId: "imagemagick",
      available: true,
      status: "ready",
      resolvedPath: binary,
      version,
      compat: { version, isMagick7: /^7\./.test(version) || /magick(?:\.exe)?$/i.test(binary) },
      detail: `ImageMagick ${version} ready at ${binary}`,
    };
  },

  async invoke(slot, req) {
    if (slot?.enabled === false || isToolDisabled("imagemagick")) {
      throw new ResourceDisabledError("mediaTools", "imagemagick");
    }
    const binary = resolveMagickBinary(slot?.command);
    if (!binary) {
      throw new Error("ImageMagick binary ('magick') not found on PATH.");
    }
    let cliArgs: string[];
    const outputPaths: string[] = [];
    if (req.action === "crop_resize") {
      const inputPath =
        typeof req.args?.inputPath === "string" ? path.resolve(req.args.inputPath) : "";
      const outputPath =
        typeof req.args?.outputPath === "string" ? path.resolve(req.args.outputPath) : "";
      if (!inputPath || !outputPath) {
        throw new Error("imagemagick crop_resize requires inputPath and outputPath.");
      }
      cliArgs = [inputPath];
      if (typeof req.args?.cropGeometry === "string" && req.args.cropGeometry.trim()) {
        cliArgs.push("-crop", req.args.cropGeometry.trim(), "+repage");
      }
      const targetW = typeof req.args?.width === "number" ? Math.round(req.args.width) : undefined;
      const targetH =
        typeof req.args?.height === "number" ? Math.round(req.args.height) : undefined;
      if (targetW && targetH) {
        cliArgs.push("-resize", `${targetW}x${targetH}!`);
      } else if (targetW || targetH) {
        cliArgs.push("-resize", `${targetW ?? ""}x${targetH ?? ""}`);
      }
      cliArgs.push(outputPath);
      outputPaths.push(outputPath);
    } else if (req.action === "cli") {
      cliArgs = Array.isArray(req.args?.cliArgs)
        ? req.args.cliArgs.filter((item): item is string => typeof item === "string")
        : [];
    } else {
      throw new Error(`Unsupported imagemagick driver action '${req.action}'.`);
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
        verifierEngine: "imagemagick",
        blockingIssues: ["Missing image filePath for imagemagick verification."],
        warnings: [],
      };
    }
    const stat = fs.statSync(targetPath, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size <= 0) {
      return {
        ok: false,
        verifierEngine: "imagemagick",
        blockingIssues: [`ImageMagick output missing or empty at '${targetPath}'.`],
        warnings: [],
      };
    }
    const ext = path.extname(targetPath).toLowerCase();
    const fd = fs.openSync(targetPath, "r");
    try {
      const header = Buffer.alloc(12);
      const bytesRead = fs.readSync(fd, header, 0, 12, 0);
      if (ext === ".png") {
        const pngSig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
        if (bytesRead < 8 || !header.subarray(0, 8).equals(pngSig)) {
          return {
            ok: false,
            verifierEngine: "imagemagick",
            blockingIssues: [`Invalid PNG signature in '${targetPath}'.`],
            warnings: [],
          };
        }
      } else if (ext === ".jpg" || ext === ".jpeg") {
        if (bytesRead < 3 || header[0] !== 0xff || header[1] !== 0xd8 || header[2] !== 0xff) {
          return {
            ok: false,
            verifierEngine: "imagemagick",
            blockingIssues: [`Invalid JPEG signature in '${targetPath}'.`],
            warnings: [],
          };
        }
      }
    } finally {
      fs.closeSync(fd);
    }
    return {
      ok: true,
      verifierEngine: "imagemagick",
      blockingIssues: [],
      warnings: [],
      metrics: { sizeBytes: stat.size, ext },
    };
  },
};

if (!defaultToolDriverRegistry.has(imagemagickToolDriver.id)) {
  defaultToolDriverRegistry.register(imagemagickToolDriver);
}
