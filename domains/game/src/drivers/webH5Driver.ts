import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import * as esbuild from "esbuild";
import { z } from "zod";
import {
  isToolDisabled,
  ResourceDisabledError,
} from "../../../../platform/config/runtimeContext.js";
import {
  atomicWritePlatformFile,
  resolveContainedPlatformPath,
} from "../../../../platform/core/paths.js";
import { resolveChromiumExecutable } from "../../../../platform/drivers/chromiumDriver.js";
import {
  defaultToolDriverRegistry,
  type ToolDriverPlugin,
} from "../../../../platform/plugins/toolDriver.js";

const toolId = "web-h5-runtime";
const pngSignature = Buffer.from("89504e470d0a1a0a", "hex");

export interface WebH5NodeTestOptions {
  cwd: string;
  testFiles: readonly string[];
  timeoutMs?: number;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
}

function runTestFile(options: WebH5NodeTestOptions, filename: string, timeoutMs: number) {
  return new Promise<{ stdout: string; stderr: string; exitCode: number | null }>((resolve) => {
    const child = spawn(process.execPath, ["--test", "--test-isolation=none", filename], {
      cwd: options.cwd,
      env: options.env,
      signal: options.signal,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      stderr += "Node test timed out.\n";
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      stderr += error.message + "\n";
    });
    child.once("close", (exitCode) => {
      clearTimeout(timer);
      resolve({ stdout, stderr, exitCode });
    });
  });
}

export async function runWebH5NodeTests(options: WebH5NodeTestOptions) {
  if (isToolDisabled(toolId)) throw new ResourceDisabledError("gameTools", toolId);
  const start = performance.now();
  const timeoutMs = options.timeoutMs ?? 30_000;
  const passedFiles: string[] = [];
  const failedFiles: string[] = [];
  let stdout = "";
  let stderr = "";
  let exitCode: number | null = 0;
  // Separate TAP runs attribute failures to files, including import errors before test registration.
  for (const file of new Set(options.testFiles)) {
    const remaining = Math.ceil(timeoutMs - (performance.now() - start));
    if (remaining <= 0 || options.signal?.aborted) {
      failedFiles.push(file);
      stderr += "Skipped '" + file + "' after the test run was cancelled or timed out.\n";
      exitCode = null;
      continue;
    }
    const filename = resolveContainedPlatformPath(options.cwd, file);
    const result = await runTestFile(options, filename, remaining);
    stdout += result.stdout;
    stderr += result.stderr;
    if (result.exitCode === 0 && !options.signal?.aborted) passedFiles.push(file);
    else {
      failedFiles.push(file);
      if (exitCode === 0) exitCode = result.exitCode === 0 ? null : result.exitCode;
    }
  }
  if (passedFiles.length === 0 && failedFiles.length === 0) {
    stderr = "No Node test files supplied.";
    exitCode = 1;
  }
  return {
    ok: exitCode === 0,
    stdout,
    stderr,
    exitCode,
    data: { passedFiles, failedFiles, durationMs: Math.round(performance.now() - start) },
  };
}

export const webH5ToolDriver = {
  id: toolId,
  pool: "gameTools",
  licenseBoundary: "standard",
  workerSkillRefs: [{ skillId: "game-web-h5" }],

  probe(slot) {
    if (slot?.enabled === false || isToolDisabled(toolId)) {
      return {
        toolId,
        available: false,
        status: "disabled",
        detail: "Web/H5 runtime is disabled.",
      };
    }
    let chromiumPath: string | undefined;
    try {
      chromiumPath = resolveChromiumExecutable();
    } catch {
      // Browser discovery is optional for Node tests and bundling.
    }
    return {
      toolId,
      available: true,
      status: "ready",
      resolvedPath: process.execPath,
      version: process.version,
      compat: { chromiumPath, esbuildVersion: esbuild.version },
      detail: chromiumPath
        ? "Node, esbuild and Chromium are available."
        : "Node and esbuild are available. Chromium capture is unavailable.",
    };
  },

  getCompatProfile(probe) {
    return probe.compat ?? { esbuildVersion: esbuild.version };
  },

  async invoke(slot, request) {
    if (slot?.enabled === false || isToolDisabled(toolId))
      throw new ResourceDisabledError("gameTools", toolId);
    const cwd = fs.realpathSync(request.cwd ?? request.repoRoot ?? process.cwd());
    if (request.action === "run_node_tests") {
      return runWebH5NodeTests({
        cwd,
        testFiles: z.array(z.string()).parse(request.args?.testFiles),
        timeoutMs: request.timeoutMs ?? (slot?.timeoutSec ? slot.timeoutSec * 1000 : undefined),
        signal: request.signal,
        env: request.env,
      });
    }
    if (request.action !== "bundle")
      return { ok: false, error: "Unsupported Web/H5 runtime action." };
    const { entryScript, entryPoint, outfile } = z
      .object({
        entryScript: z.string().optional(),
        entryPoint: z.string().optional(),
        outfile: z.string().optional(),
      })
      .parse(request.args ?? {});
    const entry = z.string().parse(entryScript ?? entryPoint);
    const target = outfile && resolveContainedPlatformPath(cwd, outfile);
    request.signal?.throwIfAborted();
    try {
      const result = await esbuild.build({
        absWorkingDir: cwd,
        entryPoints: [resolveContainedPlatformPath(cwd, entry)],
        bundle: true,
        write: false,
        format: "iife",
        platform: "browser",
        nodePaths: request.repoRoot ? [path.resolve(request.repoRoot, "node_modules")] : [],
        logLevel: "silent",
      });
      request.signal?.throwIfAborted();
      const bundled = result.outputFiles[0];
      if (!bundled) return { ok: false, error: "esbuild produced no JavaScript output." };
      if (target) atomicWritePlatformFile(cwd, target, Buffer.from(bundled.contents));
      return {
        ok: true,
        data: {
          bytes: bundled.contents.length,
          warnings: result.warnings,
          errors: [],
          code: bundled.text,
        },
        outputPaths: target ? [target] : [],
      };
    } catch (error) {
      request.signal?.throwIfAborted();
      const failure = error as Partial<esbuild.BuildFailure>;
      return {
        ok: false,
        error: String(error),
        data: {
          bytes: 0,
          warnings: failure.warnings ?? [],
          errors: failure.errors ?? [String(error)],
        },
        outputPaths: [],
      };
    }
  },

  verifyArtifact(input) {
    const files = new Set([
      ...(input.artifactPaths ?? []),
      ...(input.filePath ? [input.filePath] : []),
    ]);
    const blockingIssues: string[] = [];
    if (files.size === 0) blockingIssues.push("No Web/H5 artifacts supplied.");
    for (const name of files) {
      try {
        const filename = path.resolve(input.repoRoot ?? process.cwd(), name);
        if (!fs.statSync(filename).isFile()) throw new Error("Expected a regular file.");
        const bytes = fs.readFileSync(filename);
        if (bytes.length === 0) throw new Error("Artifact is empty.");
        const extension = path.extname(name).toLowerCase();
        const valid =
          extension === ".js" ||
          (extension === ".html" &&
            /<!doctype\s+html\b|<html(?:\s|>)/i.test(bytes.toString("utf8"))) ||
          (extension === ".zip" && bytes.subarray(0, 2).toString("ascii") === "PK") ||
          (extension === ".png" && bytes.subarray(0, 8).equals(pngSignature));
        if (!valid) throw new Error("Unrecognized artifact extension or signature.");
      } catch (error) {
        blockingIssues.push("Invalid Web/H5 artifact '" + name + "': " + String(error));
      }
    }
    return { ok: blockingIssues.length === 0, blockingIssues, warnings: [] };
  },
} satisfies ToolDriverPlugin;

if (!defaultToolDriverRegistry.has(webH5ToolDriver.id)) {
  defaultToolDriverRegistry.register(webH5ToolDriver);
}
