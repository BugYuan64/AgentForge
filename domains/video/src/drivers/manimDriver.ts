import { type ExecFileException, execFile, spawnSync } from "node:child_process";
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
  type ToolDriverSlotConfig,
  type ToolInvokeRequest,
  type ToolProbeContext,
  type ToolProbeReport,
  type ToolVerifyInput,
} from "../../../../platform/plugins/toolDriver.js";

const execFileAsync = promisify(execFile);
const artifactExtensions = [".mp4", ".mov", ".webm", ".png"];

export type MediaToolProbeContext = Partial<ToolProbeContext> & {
  commandOverride?: string;
  ignoreDisabled?: boolean;
};

export function resolveMediaToolProbe(
  slotOrContext?: ToolDriverSlotConfig | MediaToolProbeContext,
  context?: MediaToolProbeContext,
) {
  if (slotOrContext && "id" in slotOrContext) return { slot: slotOrContext, context };
  return { slot: undefined, context: context ?? slotOrContext };
}

function resolveManimBinary(command: string): string | undefined {
  if (path.isAbsolute(command)) return fs.existsSync(command) ? command : undefined;
  return resolveCommandOnPath(command);
}

export function isMediaArtifact(
  filePath: string,
  extensions: readonly string[],
  modifiedSince = -Infinity,
): boolean {
  if (!extensions.includes(path.extname(filePath).toLowerCase())) return false;
  try {
    const stat = fs.statSync(filePath, { throwIfNoEntry: false });
    return Boolean(stat?.isFile() && stat.size > 0 && stat.mtimeMs >= modifiedSince);
  } catch {
    return false;
  }
}

export function verifyMediaArtifacts(
  input: ToolVerifyInput | string,
  extensions: readonly string[],
) {
  const { filePath, artifactPaths, repoRoot } =
    typeof input === "string" ? { filePath: input } : input;
  const paths = new Set(artifactPaths);
  if (filePath) paths.add(filePath);
  const blockingIssues: string[] = [];
  if (!paths.size) blockingIssues.push("No artifact paths supplied.");
  for (const file of paths) {
    if (!isMediaArtifact(path.resolve(repoRoot ?? process.cwd(), file), extensions)) {
      blockingIssues.push(`Expected a non-empty ${extensions.join("/")} file at '${file}'.`);
    }
  }
  return { ok: blockingIssues.length === 0, blockingIssues, warnings: [] };
}

function findManimArtifacts(outputName: string, mediaDir: string, startedAt: number): string[] {
  if (path.isAbsolute(outputName)) {
    return [outputName, ...artifactExtensions.map((ext) => outputName + ext)].filter((file) =>
      isMediaArtifact(file, artifactExtensions, startedAt),
    );
  }
  // Manim puts finished files in resolution-specific directories under mediaDir.
  const basename = path.basename(outputName);
  try {
    return fs
      .readdirSync(mediaDir, { recursive: true, encoding: "utf8" })
      .filter((file) => {
        if (file.split(path.sep).includes("partial_movie_files")) return false;
        const parsed = path.parse(file);
        return parsed.base === basename || parsed.name === basename;
      })
      .map((file) => path.join(mediaDir, file))
      .filter((file) => isMediaArtifact(file, artifactExtensions, startedAt));
  } catch {
    return [];
  }
}

export const manimToolDriver = {
  id: "manim",
  pool: "mediaTools",
  category: "animation_cli",
  licenseBoundary: "standard",
  workerSkillRefs: [{ skillId: "custom-shot-authoring" }],

  getCompatProfile(probe) {
    return {
      transport: "local_binary" as const,
      version: probe.version,
      capabilities: probe.available ? ["render_scene"] : [],
    };
  },

  probe(
    slotOrContext?: ToolDriverSlotConfig | MediaToolProbeContext,
    ctx?: MediaToolProbeContext,
  ): ToolProbeReport {
    const { slot, context } = resolveMediaToolProbe(slotOrContext, ctx);
    const disabled = isToolDisabled("manim");
    if (!context?.ignoreDisabled && (disabled || slot?.enabled === false)) {
      return {
        toolId: "manim",
        available: false,
        status: "disabled",
        detail: "Tool 'manim' is disabled in the plugin registry (enabled: false).",
      };
    }
    const command =
      context?.commandOverride ??
      slot?.command ??
      (disabled ? "manim" : resolveRuntimeToolCommand("manim", "manim"));
    const binary = resolveManimBinary(command);
    if (!binary) {
      return {
        toolId: "manim",
        available: false,
        status: "blocked",
        detail: "Manim executable not found.",
      };
    }
    const res = spawnSync(binary, ["--version"], {
      encoding: "utf8",
      env: context?.env ?? process.env,
      windowsHide: true,
      timeout: context?.timeoutMs ?? 15_000,
    });
    const available = !res.error && res.status === 0;
    return {
      toolId: "manim",
      available,
      status: available ? "ready" : "blocked",
      resolvedPath: binary,
      version: available ? (res.stdout || res.stderr).trim().split(/\r?\n/, 1)[0] : undefined,
      detail: available ? "Manim is ready." : "Manim --version failed.",
    };
  },

  async invoke(slot: ToolDriverSlotConfig | undefined, req: ToolInvokeRequest) {
    if (slot?.enabled === false || isToolDisabled("manim")) {
      throw new ResourceDisabledError("mediaTools", "manim");
    }
    if (req.action !== "render_scene") {
      throw new Error(`Unsupported Manim action '${req.action}'.`);
    }
    const args = req.args;
    if (
      typeof args?.scriptPath !== "string" ||
      !args.scriptPath.trim() ||
      typeof args.sceneName !== "string" ||
      !args.sceneName.trim()
    ) {
      throw new Error("Manim render_scene requires scriptPath and sceneName.");
    }
    const binary = resolveManimBinary(slot?.command ?? resolveRuntimeToolCommand("manim", "manim"));
    if (!binary) throw new Error("Manim executable not found.");

    const cwd = path.resolve(req.cwd ?? req.repoRoot ?? process.cwd());
    const quality = typeof args.qualityFlag === "string" ? args.qualityFlag : "-qm";
    const mediaDir = typeof args.mediaDir === "string" ? args.mediaDir : undefined;
    const outputFile = typeof args.outputFile === "string" ? args.outputFile : undefined;
    const cliArgs = ["render", quality];
    if (mediaDir) cliArgs.push("--media_dir", path.resolve(cwd, mediaDir));
    if (outputFile) cliArgs.push("-o", outputFile);
    if (Array.isArray(args.extraArgs)) {
      cliArgs.push(...args.extraArgs.filter((arg): arg is string => typeof arg === "string"));
    }
    cliArgs.push(path.resolve(cwd, args.scriptPath), args.sceneName);

    const startedAt = Date.now();
    const result = await execFileAsync(binary, cliArgs, {
      cwd,
      env: { ...(req.env ?? process.env), PYTHONUTF8: "1", PYTHONDONTWRITEBYTECODE: "1" },
      windowsHide: true,
      timeout: req.timeoutMs ?? (typeof args.timeoutMs === "number" ? args.timeoutMs : 300_000),
      maxBuffer: 8 * 1024 * 1024,
      encoding: "utf8",
      signal: req.signal,
    }).then(
      ({ stdout, stderr }) => ({
        ok: true,
        exitCode: 0 as number | null,
        stdout,
        stderr,
        error: undefined as string | undefined,
      }),
      (error: ExecFileException & { stdout?: string; stderr?: string }) => ({
        ok: false,
        exitCode: typeof error.code === "number" ? error.code : null,
        stdout: error.stdout ?? "",
        stderr: error.stderr ?? "",
        error: `Manim process failed${error.code ? ` (${error.code})` : ""}.` as string | undefined,
      }),
    );
    const artifacts = result.ok
      ? findManimArtifacts(
          outputFile || args.sceneName,
          path.resolve(cwd, mediaDir || "media"),
          startedAt,
        )
      : [];
    return {
      ...result,
      ok: result.ok && artifacts.length > 0,
      error:
        result.ok && !artifacts.length ? "Manim produced no supported artifact." : result.error,
      artifacts,
      outputPaths: artifacts,
      durationMs: Date.now() - startedAt,
    };
  },

  verifyArtifact(input: ToolVerifyInput | string) {
    return verifyMediaArtifacts(input, artifactExtensions);
  },
} satisfies ToolDriverPlugin & { readonly category: "animation_cli" };

defaultToolDriverRegistry.register(manimToolDriver, { replace: true });
