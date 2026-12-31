import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { findBrowserExecutable, resolveCommandOnPath } from "../config/envCheck.js";
import {
  isToolDisabled,
  ResourceDisabledError,
  resolveRuntimeToolCommand,
} from "../config/runtimeContext.js";
import { buildSafeSpawnInvocation } from "../executors/processUtils.js";
import {
  defaultToolDriverRegistry,
  type ToolDriverPlugin,
  type ToolProbeReport,
} from "../plugins/toolDriver.js";

const execFileAsync = promisify(execFile);
const CHROMIUM_ARTIFACT_EXTENSIONS = new Set([".png", ".jpg", ".webp", ".webm", ".mp4"]);

export interface ChromiumCompatProfile {
  transport: "local_binary";
  capabilities: string[];
  headlessArgs: string[];
  webglArgs: string[];
}

export const REMOTION_CHROMIUM_OPTIONS = { gl: "angle" } as const;

export function getChromiumLaunchFlags(options?: {
  softwareWebgl?: boolean;
  preferAngleGl?: boolean;
}): string[] {
  if (options?.preferAngleGl) {
    return ["--use-gl=angle", "--use-angle=gl"];
  }
  if (options?.softwareWebgl) {
    return [
      "--no-sandbox",
      "--disable-dev-shm-usage",
      "--use-gl=angle",
      "--use-angle=swiftshader",
      "--enable-unsafe-swiftshader",
    ];
  }
  return ["--use-gl=angle"];
}

function buildChromiumCompatProfile(): ChromiumCompatProfile {
  return {
    transport: "local_binary",
    capabilities: ["headless_render", "webgl", "screenshot"],
    headlessArgs: getChromiumLaunchFlags(),
    webglArgs: getChromiumLaunchFlags({ softwareWebgl: true }),
  };
}

export function resolveChromiumExecutable(overrideCommand?: string): string | undefined {
  if (isToolDisabled("chromium")) {
    throw new ResourceDisabledError("browserCapture", "chromium");
  }
  const configured = overrideCommand?.trim() || resolveRuntimeToolCommand("chromium", "");
  if (configured) {
    if (path.isAbsolute(configured)) {
      return fs.statSync(configured, { throwIfNoEntry: false })?.isFile() ? configured : undefined;
    }
    const found = resolveCommandOnPath(configured);
    if (found) return found;
  }
  return findBrowserExecutable();
}

export const chromiumToolDriver: ToolDriverPlugin<ChromiumCompatProfile> = {
  id: "chromium",
  pool: "browserCapture",
  licenseBoundary: "standard",
  workerSkillRefs: [{ skillId: "visual-series-designer" }, { skillId: "ui-demo" }],

  probe(slot): ToolProbeReport<ChromiumCompatProfile> {
    let resolvedPath: string | undefined;
    try {
      if (slot?.enabled === false) {
        throw new ResourceDisabledError("browserCapture", "chromium");
      }
      resolvedPath = resolveChromiumExecutable(slot?.command);
    } catch (error) {
      if (!(error instanceof ResourceDisabledError)) throw error;
      return {
        toolId: "chromium",
        available: false,
        status: "disabled",
        detail: "Tool 'chromium' is disabled in plugin registry (enabled: false).",
      };
    }
    if (!resolvedPath || !fs.statSync(resolvedPath, { throwIfNoEntry: false })?.isFile()) {
      return {
        toolId: "chromium",
        available: false,
        status: "blocked",
        detail: "No Chromium / Chrome / Edge executable found.",
        fallbackHint: "Install Chrome/Edge or configure browserCapture.chromium.command.",
      };
    }
    return {
      toolId: "chromium",
      available: true,
      status: "ready",
      resolvedPath,
      compat: buildChromiumCompatProfile(),
      detail: `Browser executable ready at ${resolvedPath}.`,
    };
  },

  getCompatProfile: buildChromiumCompatProfile,

  async invoke(slot, req) {
    if (slot?.enabled === false || isToolDisabled("chromium")) {
      throw new ResourceDisabledError("browserCapture", "chromium");
    }
    if (req.action !== "version" && req.action !== "launch_config") {
      throw new Error(`Unsupported chromium driver action '${req.action}'.`);
    }
    const binary = resolveChromiumExecutable(slot?.command);
    if (!binary || !fs.statSync(binary, { throwIfNoEntry: false })?.isFile()) {
      return { ok: false, error: "No Chromium / Chrome / Edge executable found." };
    }
    const executablePath = path.resolve(binary);
    if (req.action === "launch_config") {
      return {
        ok: true,
        data: {
          executablePath,
          headless: true,
          args: getChromiumLaunchFlags({
            softwareWebgl: req.args?.softwareWebgl === true,
            preferAngleGl: req.args?.preferAngleGl === true,
          }),
          browserExecutable: executablePath,
          chromiumOptions: REMOTION_CHROMIUM_OPTIONS,
        },
      };
    }

    const invocation = buildSafeSpawnInvocation(executablePath, ["--version"]);
    const { stdout, stderr } = await execFileAsync(invocation.command, invocation.args, {
      cwd: req.cwd ?? req.repoRoot,
      env: req.env,
      encoding: "utf8",
      windowsHide: true,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
      timeout: req.timeoutMs ?? 5_000,
      signal: req.signal,
    });
    const version = (stdout.trim() || stderr.trim()).split(/\r?\n/, 1)[0];
    return {
      ok: Boolean(version),
      data: { resolvedPath: executablePath, version },
      stdout,
      stderr,
      exitCode: 0,
      error: version ? undefined : "Chromium did not report a version.",
    };
  },

  verifyArtifact(input) {
    const artifactPaths = new Set(input.artifactPaths);
    if (input.filePath) artifactPaths.add(input.filePath);
    const blockingIssues: string[] = [];
    if (artifactPaths.size === 0) blockingIssues.push("No Chromium artifacts supplied.");
    for (const artifactPath of artifactPaths) {
      if (!CHROMIUM_ARTIFACT_EXTENSIONS.has(path.extname(artifactPath).toLowerCase())) {
        blockingIssues.push(`Unsupported Chromium artifact format: '${artifactPath}'.`);
        continue;
      }
      try {
        const stat = fs.statSync(path.resolve(input.repoRoot ?? process.cwd(), artifactPath), {
          throwIfNoEntry: false,
        });
        if (!stat?.isFile() || stat.size === 0) {
          blockingIssues.push(`Expected a non-empty Chromium artifact file at '${artifactPath}'.`);
        }
      } catch (error) {
        blockingIssues.push(`Could not inspect Chromium artifact '${artifactPath}': ${error}`);
      }
    }
    return { ok: blockingIssues.length === 0, blockingIssues, warnings: [] };
  },
};

if (!defaultToolDriverRegistry.has(chromiumToolDriver.id)) {
  defaultToolDriverRegistry.register(chromiumToolDriver);
}
