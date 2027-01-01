import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  isToolDisabled,
  ResourceDisabledError,
  resolveRuntimeToolCommand,
} from "../../../../platform/config/runtimeContext.js";
import { resolveContainedPlatformPath } from "../../../../platform/core/paths.js";
import {
  buildSafeSpawnInvocation,
  resolveCliCommandPath,
  sanitizeWorkerEnv,
  terminateProcessTree,
} from "../../../../platform/core/processUtils.js";
import {
  defaultToolDriverRegistry,
  type ToolDriverPlugin,
  type ToolInvokeResult,
  type ToolVerifyInput,
  type ToolVerifyResult,
} from "../../../../platform/plugins/toolDriver.js";
import { verifyPngFileHeader } from "./godotDriver.js";

export const WET_PIXELS_TOOL_ID = "wet-pixels" as const;

export interface WetPixelsCompatProfile {
  transport: "local_binary";
  version?: string;
  godotReady?: boolean;
  godotVersion?: string;
  godotRequiredVersion: "4.8";
  webExportReady?: boolean;
  capabilities: string[];
  alphaStatus: "0.2.0-alpha.1";
}

export interface WetPixelsDoctorReport {
  ok: boolean;
  version?: string;
  godotReady?: boolean;
  godotVersion?: string;
  webReady?: boolean;
  projectAddonMatches?: boolean;
  rawJson?: Record<string, unknown>;
  stdout: string;
  stderr: string;
}

interface DoctorOptions {
  requireGodot?: boolean;
  requireWeb?: boolean;
  projectDir?: string;
}

interface ProbeOptions extends DoctorOptions {
  configuredCommand?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  bypassDisabledCheck?: boolean;
}

const installHint =
  "Install Wet Pixels in an isolated Python 3.10+ / Pillow 10+ venv and set WET_PIXELS_BIN to its CLI executable.";
const disabledDetail =
  "Wet Pixels is disabled. Enable the wet-pixels resource with Option B approval.";
const missingDetail = `Wet Pixels CLI was not found. ${installHint}`;
const maxLogLength = 256_000;

const pathArg = z
  .string()
  .trim()
  .min(1)
  .refine((value) => !value.includes("\0"));
const optionValue = pathArg.refine((value) => !value.startsWith("-"));
const positiveInt = z.number().int().positive();
const timestamp = z.number().int().nonnegative();
const actionSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("doctor"),
    requireGodot: z.boolean().optional(),
    requireWeb: z.boolean().optional(),
    projectDir: pathArg.optional(),
  }),
  z.object({ action: z.literal("inspect_pack"), packPath: pathArg, outputJsonPath: pathArg }),
  z.object({
    action: z.literal("export_sprite_sheet"),
    inputPath: pathArg,
    outputDir: pathArg,
    clipName: optionValue.optional(),
    drawingDir: pathArg.optional(),
    proofScale: positiveInt.default(4),
    generateProof: z.boolean().default(true),
  }),
  z.object({
    action: z.literal("plan_stage"),
    sourcePath: pathArg,
    outputPlanPath: pathArg,
    cycle: z.boolean().optional(),
    interaction: z.boolean().optional(),
    size: z.tuple([positiveInt, positiveInt]).optional(),
    member: optionValue.optional(),
    cell: z.tuple([timestamp, timestamp]).optional(),
    ms: timestamp.optional(),
  }),
  z.object({
    action: z.literal("render_stage"),
    planPath: pathArg,
    outputPath: pathArg,
    noGodot: z.boolean().optional(),
    durationMs: positiveInt.optional(),
    zoom: z.number().positive().optional(),
    atMs: timestamp.optional(),
    view: z.enum(["lit", "paint", "shadow", "bounce", "reflection", "weather"]).optional(),
  }),
  z.object({
    action: z.literal("sync_godot_stage"),
    stageName: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
    planPath: pathArg,
    projectDir: pathArg,
    dryRun: z.boolean().default(false),
  }),
]);

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function parseJson(content: string): unknown {
  return JSON.parse(content.replace(/^\uFEFF/, ""));
}

function readJson(filename: string): unknown {
  return parseJson(fs.readFileSync(filename, "utf8"));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function doctorArgs(options: DoctorOptions): string[] {
  const args = ["doctor", "--json"];
  if (options.requireGodot) args.push("--require-godot");
  if (options.requireWeb) args.push("--require-web");
  if (options.projectDir) args.push("--project", options.projectDir);
  return args;
}

function doctorReport(
  stdout: string,
  stderr: string,
  processOk: boolean,
  options: DoctorOptions,
): WetPixelsDoctorReport {
  let rawJson: Record<string, unknown> | undefined;
  try {
    rawJson = asRecord(parseJson(stdout));
  } catch {
    // Older CLI output can be plain text even when --json is supplied.
  }
  const version =
    typeof rawJson?.version === "string"
      ? rawJson.version
      : /\bwet[ -]pixels\s+v?(\d+\.\d+\.\d+(?:-[\w.]+|\s+alpha[.\w]*)?)/i.exec(
          `${stdout}\n${stderr}`,
        )?.[1];
  const godotReady = typeof rawJson?.godot_ready === "boolean" ? rawJson.godot_ready : undefined;
  const webReady = typeof rawJson?.web_ready === "boolean" ? rawJson.web_ready : undefined;
  const addonMatches = asRecord(rawJson?.project)?.addon_matches;
  return {
    ok:
      processOk &&
      (rawJson ? rawJson.ok === true : Boolean(version)) &&
      (!options.requireGodot || godotReady === true) &&
      (!options.requireWeb || webReady === true),
    version,
    godotReady,
    godotVersion: typeof rawJson?.godot_version === "string" ? rawJson.godot_version : undefined,
    webReady,
    projectAddonMatches: typeof addonMatches === "boolean" ? addonMatches : undefined,
    rawJson,
    stdout,
    stderr,
  };
}

function* commandCandidates(configuredCommand: string | undefined, env: NodeJS.ProcessEnv) {
  const explicit = new Set([configuredCommand?.trim(), env.WET_PIXELS_BIN?.trim()]);
  for (const command of explicit) {
    if (command) yield command;
  }
  const runtime = isToolDisabled(WET_PIXELS_TOOL_ID)
    ? ""
    : resolveRuntimeToolCommand(WET_PIXELS_TOOL_ID, "");
  for (const command of new Set([runtime, "wet-pixels", "pixel"])) {
    if (command && !explicit.has(command)) yield command;
  }
}

function resolveCommand(command: string, env: NodeJS.ProcessEnv): string | undefined {
  const hostDir = process.cwd();
  const onWindows = process.platform === "win32";
  const pathKey = Object.keys(env).find((key) => key.toUpperCase() === "PATH");
  const pathDirs = (env[pathKey ?? "PATH"] ?? (onWindows ? "" : "/usr/bin:/bin")).split(
    path.delimiter,
  );
  const isPath = /[\\/]/.test(command) || path.isAbsolute(command);
  // Resolve the companion before entering the project directory so pack files cannot shadow it.
  if (onWindows && !path.extname(command)) {
    const resolved = resolveCliCommandPath(isPath ? path.resolve(hostDir, command) : command, {
      cwd: hostDir,
      env,
    });
    return path.isAbsolute(resolved) ? resolved : undefined;
  }
  const dirs = isPath ? [hostDir] : onWindows ? [hostDir, ...pathDirs] : pathDirs;
  for (const dir of dirs) {
    const resolved = path.resolve(hostDir, dir.replace(/^"|"$/g, ""), command);
    try {
      if (!fs.statSync(resolved, { throwIfNoEntry: false })?.isFile()) continue;
      fs.accessSync(resolved, fs.constants.X_OK);
      return resolved;
    } catch (error) {
      if (!["EACCES", "ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) {
        throw error;
      }
    }
  }
  return undefined;
}

function resolvePath(cwd: string, value: string): string {
  if (path.isAbsolute(value)) return path.resolve(value);
  if (value === "." || value === "./" || value === ".\\") return cwd;
  return resolveContainedPlatformPath(cwd, value);
}

export function probeWetPixelsBinary(options: ProbeOptions = {}): {
  available: boolean;
  disabled: boolean;
  resolvedPath?: string;
  version?: string;
  doctor?: WetPixelsDoctorReport;
  detail: string;
} {
  if (!options.bypassDisabledCheck && isToolDisabled(WET_PIXELS_TOOL_ID)) {
    return { available: false, disabled: true, detail: disabledDetail };
  }
  const env = sanitizeWorkerEnv(undefined, { baseEnv: options.env });
  const timeoutMs = options.timeoutMs ?? 10_000;
  const deadline = performance.now() + timeoutMs;
  const cwd = process.cwd();
  try {
    const args = doctorArgs({
      ...options,
      projectDir: options.projectDir ? resolvePath(cwd, options.projectDir) : undefined,
    });
    for (const candidate of commandCandidates(options.configuredCommand, env)) {
      const remaining = Math.ceil(deadline - performance.now());
      if (remaining <= 0) throw new Error(`Wet Pixels doctor timed out after ${timeoutMs}ms.`);
      const resolvedPath = resolveCommand(candidate, env);
      if (!resolvedPath) continue;
      const invocation = buildSafeSpawnInvocation(resolvedPath, args);
      const result = spawnSync(invocation.command, invocation.args, {
        encoding: "utf8",
        env,
        windowsHide: true,
        windowsVerbatimArguments: invocation.windowsVerbatimArguments,
        timeout: remaining,
        maxBuffer: maxLogLength,
        killSignal: "SIGKILL",
        stdio: ["ignore", "pipe", "pipe"],
      });
      if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") continue;
      const doctor = doctorReport(
        result.stdout ?? "",
        result.stderr ?? "",
        !result.error && result.status === 0,
        options,
      );
      const diagnostic = result.error?.message || doctor.stderr.trim() || doctor.stdout.trim();
      const versionLabel = doctor.version ? ` ${doctor.version}` : "";
      return {
        available: doctor.ok,
        disabled: false,
        resolvedPath,
        version: doctor.version,
        doctor,
        detail: doctor.ok
          ? `Wet Pixels${versionLabel} doctor passed.`
          : `Wet Pixels doctor failed. ${diagnostic.slice(0, 500)} ${installHint}`,
      };
    }
    return { available: false, disabled: false, detail: missingDetail };
  } catch (error) {
    return { available: false, disabled: false, detail: `${errorMessage(error)} ${installHint}` };
  }
}

function entryCount(value: unknown): number {
  return Array.isArray(value) ? value.length : Object.keys(asRecord(value) ?? {}).length;
}

export function parseWetPixelsActorJson(filePath: string): {
  ok: boolean;
  data?: Record<string, unknown>;
  frameCount?: number;
  hasPivot?: boolean;
  error?: string;
} {
  try {
    if (!fs.statSync(filePath).isFile()) throw new Error("Expected an actor metadata file.");
    const data = asRecord(readJson(filePath));
    if (!data) throw new Error("Expected a JSON object.");
    const frames = entryCount(data.frames);
    const count = data.frameCount ?? data.frame_count;
    const declaredCount =
      typeof count === "number" && Number.isSafeInteger(count) && count > 0 ? count : undefined;
    const frameEntries: unknown[] = Array.isArray(data.frames)
      ? data.frames
      : Object.values(asRecord(data.frames) ?? {});
    const hasPivot =
      entryCount(data.pivot) > 0 ||
      frameEntries.some((entry) => entryCount(asRecord(entry)?.pivot) > 0);
    const metadata = ["clips", "animations", "timing", "durations", "size", "sockets"];
    const duration = data.duration_ms ?? data.durationMs ?? data.frame_duration_ms;
    const hasDuration = typeof duration === "number" && Number.isFinite(duration) && duration > 0;
    if (
      !frames &&
      !declaredCount &&
      !hasPivot &&
      !hasDuration &&
      !metadata.some((key) => entryCount(data[key]) > 0)
    ) {
      throw new Error("Expected frame, clip, timing, pivot, or size metadata.");
    }
    return { ok: true, data, frameCount: frames || declaredCount, hasPivot };
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
}

function readHeader(filename: string, size: number): Buffer {
  const fd = fs.openSync(filename, "r");
  try {
    const header = Buffer.alloc(size);
    return header.subarray(0, fs.readSync(fd, header, 0, size, 0));
  } finally {
    fs.closeSync(fd);
  }
}

const actorJsonPattern = /actor.*\.json$/i;

function verifyWetPixelsArtifact(input: ToolVerifyInput): ToolVerifyResult {
  const filenames = new Set(input.artifactPaths);
  if (input.filePath) filenames.add(input.filePath);
  const blockingIssues: string[] = [];
  if (!filenames.size) blockingIssues.push("No Wet Pixels artifacts supplied.");
  for (const name of filenames) {
    try {
      const filename = resolvePath(input.repoRoot ?? process.cwd(), name);
      const stat = fs.lstatSync(filename);
      if (
        stat.isDirectory() &&
        path.basename(filename) === "wet_pixels" &&
        path.basename(path.dirname(filename)) === "addons"
      ) {
        continue;
      }
      if (!stat.isFile() || !stat.size) throw new Error("Expected a non-empty regular file.");
      switch (path.extname(filename).toLowerCase()) {
        case ".png": {
          const png = verifyPngFileHeader(filename);
          if (!png.ok) throw new Error(png.error ?? "Invalid PNG header.");
          break;
        }
        case ".json": {
          if (actorJsonPattern.test(path.basename(filename))) {
            const actor = parseWetPixelsActorJson(filename);
            if (!actor.ok) throw new Error(actor.error ?? "Invalid actor metadata.");
          } else {
            readJson(filename);
          }
          break;
        }
        case ".html":
          if (
            !/<!doctype\s+html\b|<html(?:\s|>)/i.test(readHeader(filename, 8192).toString("utf8"))
          ) {
            throw new Error("Invalid HTML header.");
          }
          break;
        case ".webp": {
          const magic = readHeader(filename, 12).toString("latin1");
          if (!magic.startsWith("RIFF") || magic.slice(8) !== "WEBP")
            throw new Error("Invalid WebP header.");
          break;
        }
        case ".gif":
          if (!/^GIF8[79]a$/.test(readHeader(filename, 6).toString("latin1")))
            throw new Error("Invalid GIF header.");
          break;
        default:
          throw new Error("Unsupported Wet Pixels artifact extension.");
      }
    } catch (error) {
      blockingIssues.push(`${name}: ${errorMessage(error)}`);
    }
  }
  return {
    ok: !blockingIssues.length,
    verifierEngine: WET_PIXELS_TOOL_ID,
    blockingIssues,
    warnings: [],
  };
}

interface ProcessResult extends ToolInvokeResult {
  stdout: string;
  stderr: string;
  missing?: boolean;
}

function runProcess(
  command: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
): Promise<ProcessResult> {
  signal.throwIfAborted();
  const invocation = buildSafeSpawnInvocation(command, args);
  return new Promise((resolve) => {
    let spawnError: NodeJS.ErrnoException | undefined;
    let stdout = "";
    let stderr = "";
    const childAbort = new AbortController();
    const child = spawn(invocation.command, invocation.args, {
      cwd,
      env,
      signal: childAbort.signal,
      detached: process.platform !== "win32",
      killSignal: "SIGKILL",
      windowsHide: true,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout = (stdout + chunk).slice(-maxLogLength);
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-maxLogLength);
    });
    child.on("error", (error) => {
      spawnError = error;
    });
    // Stage renderers can spawn children that inherit the CLI's pipes.
    const terminate = () => {
      try {
        if (child.pid) terminateProcessTree(child.pid);
      } catch {
        // The spawn signal below still cancels the CLI if its process tree has changed.
      }
      childAbort.abort(signal.reason);
      child.stdout.destroy();
      child.stderr.destroy();
    };
    signal.addEventListener("abort", terminate, { once: true });
    child.once("close", (exitCode) => {
      signal.removeEventListener("abort", terminate);
      const ok = exitCode === 0 && !spawnError && !signal.aborted;
      const failure = spawnError?.message ?? (stderr.trim() || "Wet Pixels command failed.");
      resolve({
        ok,
        stdout,
        stderr,
        exitCode,
        missing: spawnError?.code === "ENOENT" && !signal.aborted,
        error: ok ? undefined : signal.aborted ? errorMessage(signal.reason) : failure,
      });
    });
  });
}

function fileFingerprint(filename: string): string | undefined {
  const stat = fs.lstatSync(filename, { bigint: true, throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!stat.isFile()) throw new Error(`Expected a regular file at ${filename}`);
  return [stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
}

function spriteOutputs(directory: string): Map<string, string> {
  const files = new Map<string, string>();
  const directories = [directory];
  for (const dir of directories) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const filename = path.join(dir, entry.name);
      if (entry.isSymbolicLink())
        throw new Error(`Symbolic link in sprite output directory: ${filename}`);
      if (entry.isDirectory()) directories.push(filename);
      else if (
        entry.isFile() &&
        (/\.png$/i.test(entry.name) || actorJsonPattern.test(entry.name))
      ) {
        const fingerprint = fileFingerprint(filename);
        if (fingerprint) files.set(filename, fingerprint);
      }
    }
  }
  return files;
}

function compatProfile(
  doctor?: WetPixelsDoctorReport,
  version = doctor?.version,
): WetPixelsCompatProfile {
  return {
    transport: "local_binary",
    version,
    godotReady: doctor?.godotReady,
    godotVersion: doctor?.godotVersion,
    godotRequiredVersion: "4.8",
    webExportReady: doctor?.webReady,
    capabilities: actionSchema.options.map((schema) => schema.shape.action.value),
    alphaStatus: "0.2.0-alpha.1",
  };
}

export const wetPixelsToolDriver = {
  id: WET_PIXELS_TOOL_ID,
  pool: "gameTools",
  licenseBoundary: "standard",
  workerSkillRefs: [{ skillId: "style-lit-25d-pixel-stage" }],

  probe(slot, ctx) {
    if (slot?.enabled === false) {
      return {
        toolId: WET_PIXELS_TOOL_ID,
        available: false,
        status: "disabled",
        detail: disabledDetail,
      };
    }
    const result = probeWetPixelsBinary({
      configuredCommand: slot?.command,
      env: sanitizeWorkerEnv(slot?.env, { baseEnv: ctx.env, passEnv: slot?.passEnv }),
      timeoutMs: ctx.timeoutMs ?? (slot?.timeoutSec ? slot.timeoutSec * 1000 : undefined),
    });
    return {
      toolId: WET_PIXELS_TOOL_ID,
      available: result.available,
      status: result.disabled ? "disabled" : result.available ? "ready" : "blocked",
      resolvedPath: result.resolvedPath,
      version: result.version,
      compat: compatProfile(result.doctor),
      detail: result.detail,
    };
  },

  getCompatProfile(probe) {
    return probe.compat ?? compatProfile(undefined, probe.version);
  },

  async invoke(slot, request) {
    if (slot?.enabled === false || isToolDisabled(WET_PIXELS_TOOL_ID)) {
      throw new ResourceDisabledError("gameTools", WET_PIXELS_TOOL_ID);
    }
    const action = actionSchema.parse({ ...request.args, action: request.action });
    const cwd = fs.realpathSync(request.cwd ?? request.repoRoot ?? process.cwd());
    const env = sanitizeWorkerEnv(slot?.env, { baseEnv: request.env, passEnv: slot?.passEnv });
    const timeoutMs = request.timeoutMs ?? (slot?.timeoutSec ? slot.timeoutSec * 1000 : 120_000);
    const timeout = new AbortController();
    const signal = request.signal
      ? AbortSignal.any([request.signal, timeout.signal])
      : timeout.signal;
    const timer = setTimeout(
      () => timeout.abort(new Error(`Wet Pixels timed out after ${timeoutMs}ms.`)),
      timeoutMs,
    );
    timer.unref();
    let command: string | undefined;
    let stdout = "";
    let stderr = "";
    const run = async (args: string[]): Promise<ToolInvokeResult> => {
      const candidates = command ? [command] : commandCandidates(slot?.command, env);
      for (const candidate of candidates) {
        const resolved = resolveCommand(candidate, env);
        if (!resolved) continue;
        const { missing, ...result } = await runProcess(resolved, args, cwd, env, signal);
        if (missing && !command) continue;
        command = resolved;
        stdout = (stdout + result.stdout).slice(-maxLogLength);
        stderr = (stderr + result.stderr).slice(-maxLogLength);
        return { ...result, stdout, stderr };
      }
      return { ok: false, error: missingDetail, stdout, stderr };
    };
    const verify = (
      result: ToolInvokeResult,
      outputPaths: string[],
      data?: Record<string, unknown>,
    ) => {
      const { ok, blockingIssues } = verifyWetPixelsArtifact({ artifactPaths: outputPaths });
      return {
        ...result,
        ok,
        data,
        outputPaths: ok ? outputPaths : [],
        error: ok ? undefined : blockingIssues.join("\n"),
      };
    };
    const runFile = async (args: string[], filename: string, extensions: string[]) => {
      if (!extensions.includes(path.extname(filename).toLowerCase())) {
        throw new Error(
          `Expected an output path with one of these extensions: ${extensions.join(", ")}`,
        );
      }
      if (args.includes(filename))
        throw new Error("Use a separate output path to preserve the source file.");
      const before = fileFingerprint(filename);
      fs.mkdirSync(path.dirname(filename), { recursive: true });
      const result = await run([...args, "-o", filename]);
      if (!result.ok) return result;
      if (before === fileFingerprint(filename)) {
        return { ...result, ok: false, error: `Wet Pixels did not produce ${filename}` };
      }
      return verify(result, [filename]);
    };
    const resolve = (value: string) => resolvePath(cwd, value);
    try {
      signal.throwIfAborted();
      switch (action.action) {
        case "doctor": {
          const options = {
            ...action,
            projectDir: action.projectDir ? resolve(action.projectDir) : undefined,
          };
          const result = await run(doctorArgs(options));
          const doctor = doctorReport(result.stdout ?? "", result.stderr ?? "", result.ok, options);
          return {
            ...result,
            ok: doctor.ok,
            data: { ...doctor },
            error: doctor.ok
              ? undefined
              : (result.error ?? "Wet Pixels doctor did not confirm readiness."),
          };
        }
        case "inspect_pack":
          // Catalog reads pack metadata without importing or running content from the pack.
          return await runFile(
            ["catalog", resolve(action.packPath)],
            resolve(action.outputJsonPath),
            [".json"],
          );
        case "export_sprite_sheet": {
          const input = resolve(action.inputPath);
          const outputDir = resolve(action.outputDir);
          const inputStat = fs.statSync(input);
          if (!inputStat.isFile() && !inputStat.isDirectory())
            throw new Error("Expected a drawing directory or an input file.");
          const proofBase = outputDir === cwd ? path.join(cwd, "wet-pixels") : outputDir;
          const drawing = inputStat.isDirectory()
            ? input
            : action.drawingDir
              ? resolve(action.drawingDir)
              : `${proofBase}.drawing`;
          if (
            input === outputDir ||
            drawing === outputDir ||
            (!inputStat.isDirectory() && input === drawing)
          ) {
            throw new Error(
              "Keep the input, drawing directory, and sprite export directory separate.",
            );
          }
          if (inputStat.isFile()) {
            const args = ["import", input];
            if (action.clipName) args.push("--clip", action.clipName);
            if (fs.lstatSync(drawing, { throwIfNoEntry: false })?.isSymbolicLink())
              throw new Error("Drawing output cannot be a symbolic link.");
            fs.mkdirSync(path.dirname(drawing), { recursive: true });
            const imported = await run([...args, "-o", drawing]);
            if (!imported.ok) return imported;
            if (!fs.lstatSync(drawing, { throwIfNoEntry: false })?.isDirectory()) {
              return {
                ...imported,
                ok: false,
                error: "Wet Pixels did not produce a drawing directory.",
              };
            }
          }
          const proofPath = action.generateProof ? `${proofBase}.proof.png` : undefined;
          if (proofPath) {
            if (proofPath === input)
              throw new Error("Proof output would overwrite the input image.");
            const proof = await runFile(
              ["proof", drawing, "--scale", String(action.proofScale)],
              proofPath,
              [".png"],
            );
            if (!proof.ok) return proof;
          }
          const outputStat = fs.lstatSync(outputDir, { throwIfNoEntry: false });
          if (outputStat && !outputStat.isDirectory())
            throw new Error("Expected a regular sprite output directory.");
          fs.mkdirSync(outputDir, { recursive: true });
          const before = spriteOutputs(outputDir);
          const result = await run(["export", drawing, "--no-godot", "-o", outputDir]);
          if (!result.ok) return result;
          const outputs = [...spriteOutputs(outputDir)]
            .filter(([filename, fingerprint]) => before.get(filename) !== fingerprint)
            .map(([filename]) => filename)
            .sort();
          const sheets = outputs.filter((filename) => /\.png$/i.test(filename));
          const actorJsonPaths = outputs.filter((filename) =>
            actorJsonPattern.test(path.basename(filename)),
          );
          const data = { sheets, actorJsonPaths, proofPath, engineAgnostic: true };
          if (!sheets.length || !actorJsonPaths.length) {
            return {
              ...result,
              ok: false,
              data,
              error: "Sprite export must emit a PNG sheet and actor JSON metadata.",
            };
          }
          return verify(result, proofPath ? [...outputs, proofPath] : outputs, data);
        }
        case "plan_stage": {
          const args = ["plan", resolve(action.sourcePath)];
          if (action.cycle) args.push("--cycle");
          if (action.interaction) args.push("--interaction");
          if (action.size) args.push("--size", ...action.size.map(String));
          if (action.member) args.push("--member", action.member);
          if (action.cell) args.push("--cell", ...action.cell.map(String));
          if (action.ms !== undefined) args.push("--ms", String(action.ms));
          return await runFile(args, resolve(action.outputPlanPath), [".json"]);
        }
        case "render_stage": {
          const args = ["stage", resolve(action.planPath)];
          if (action.noGodot) args.push("--no-godot");
          if (action.durationMs !== undefined)
            args.push("--duration-ms", String(action.durationMs));
          if (action.zoom !== undefined) args.push("--zoom", String(action.zoom));
          if (action.atMs !== undefined) args.push("--at-ms", String(action.atMs));
          if (action.view) args.push("--view", action.view);
          return await runFile(args, resolve(action.outputPath), [
            ".png",
            ".gif",
            ".webp",
            ".html",
          ]);
        }
        case "sync_godot_stage": {
          const projectDir = fs.realpathSync(resolve(action.projectDir));
          if (!fs.statSync(projectDir).isDirectory())
            throw new Error("Expected a Godot project directory.");
          const addonPath = resolveContainedPlatformPath(projectDir, "addons/wet_pixels");
          const planPath = resolve(action.planPath);
          const projectArgs = ["--project", projectDir];
          if (action.dryRun) projectArgs.push("--dry-run");
          const stageArgs = action.stageName.startsWith("-")
            ? [...projectArgs, "--", action.stageName, planPath]
            : [action.stageName, planPath, ...projectArgs];
          const result = await run(["godot", "sync-stage", ...stageArgs]);
          const data = {
            dryRun: action.dryRun,
            stageName: action.stageName,
            projectDir,
            addonPath,
          };
          return result.ok && !action.dryRun
            ? verify(result, [addonPath], data)
            : { ...result, data };
        }
      }
    } catch (error) {
      return { ok: false, stdout, stderr, error: errorMessage(error) };
    } finally {
      clearTimeout(timer);
    }
  },

  verifyArtifact: verifyWetPixelsArtifact,
} satisfies ToolDriverPlugin<WetPixelsCompatProfile>;

if (!defaultToolDriverRegistry.has(wetPixelsToolDriver.id)) {
  defaultToolDriverRegistry.register(wetPixelsToolDriver);
}
