import { execFile, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { z } from "zod";
import {
  isToolDisabled,
  ResourceDisabledError,
} from "../../../../platform/config/runtimeContext.js";
import { resolveContainedPlatformPath } from "../../../../platform/core/paths.js";
import {
  buildSafeSpawnInvocation,
  sanitizeWorkerEnv,
} from "../../../../platform/core/processUtils.js";
import {
  defaultToolDriverRegistry,
  type ToolDriverPlugin,
  type ToolDriverSlotConfig,
  type ToolInvokeRequest,
  type ToolProbeReport,
  type ToolVerifyInput,
  type ToolVerifyResult,
} from "../../../../platform/plugins/toolDriver.js";
import { withRenderLock } from "../../../../platform/roles/shared/renderLock.js";
import { verifyBlenderScript } from "../blenderVerify.js";
import { blenderModelingCommand, findModelingToolCommand } from "./toolCommand.js";

const execFileAsync = promisify(execFile);

export interface BlenderClassifiedError {
  code:
    | "RESOURCE_DISABLED"
    | "TOOL_UNAVAILABLE"
    | "GPU_BACKEND_ERROR"
    | "SHADOW_BUFFER_FULL"
    | "SCRIPT_VERIFICATION_FAILED"
    | "TIMEOUT"
    | "ABORTED"
    | "UNKNOWN";
  retryable: boolean;
  message: string;
  hint: string;
}

export function classifyBlenderFailure(error: unknown, stderr = ""): BlenderClassifiedError {
  const msg = `${error instanceof Error ? error.message : String(error)}\n${stderr}`.trim();
  const low = msg.toLowerCase();
  if (error instanceof ResourceDisabledError || /disabled in plugin registry/i.test(msg)) {
    return {
      code: "RESOURCE_DISABLED",
      retryable: false,
      message: msg.slice(0, 400),
      hint: "Enable 'blender-3d' via explicit user approval (modeling_env configure).",
    };
  }
  if (/enoent|tool unavailable|not found.*blender/i.test(low)) {
    return {
      code: "TOOL_UNAVAILABLE",
      retryable: false,
      message: msg.slice(0, 400),
      hint: "Install Blender 5.3+ or set modelingTools.blender-3d.command.",
    };
  }
  if (/aborted|abort/i.test(low)) {
    return {
      code: "ABORTED",
      retryable: false,
      message: msg.slice(0, 400),
      hint: "Job was cancelled by caller.",
    };
  }
  if (/timed out|etimedout/i.test(low)) {
    return {
      code: "TIMEOUT",
      retryable: true,
      message: msg.slice(0, 400),
      hint: "Reduce samples/resolution or switch to EEVEE for smoke checks.",
    };
  }
  if (/\b(?:cuda|hip|optix|vulkan)\s+error\b/i.test(low)) {
    return {
      code: "GPU_BACKEND_ERROR",
      retryable: true,
      message: msg.slice(0, 400),
      hint: "Retry with device='cpu' to bypass GPU driver failure.",
    };
  }
  if (/shadow buffer full/i.test(low)) {
    return {
      code: "SHADOW_BUFFER_FULL",
      retryable: false,
      message: msg.slice(0, 400),
      hint: "Use configure_eevee_safe_defaults(shadow_pool_size='512') and disable shadows on auxiliary lights.",
    };
  }
  if (/failed pre-execution verification|syntaxerror|attributeerror/i.test(low)) {
    return {
      code: "SCRIPT_VERIFICATION_FAILED",
      retryable: false,
      message: msg.slice(0, 400),
      hint: "Inspect blender_script_verify blockingIssues and fix deprecated/unsafe bpy code.",
    };
  }
  return {
    code: "UNKNOWN",
    retryable: false,
    message: msg.slice(0, 400),
    hint: "Inspect Blender stdout/stderr logs for root cause.",
  };
}

function parseBlenderHelperJson(stdout: string): Record<string, unknown> | undefined {
  for (const line of stdout.split(/\r?\n/).reverse()) {
    const idx = line.indexOf("VIDEOCREATOR_BLENDER_JSON:");
    if (idx >= 0) {
      try {
        return JSON.parse(line.slice(idx + "VIDEOCREATOR_BLENDER_JSON:".length)) as Record<
          string,
          unknown
        >;
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

const blenderInfoOptionsSchema = z.object({
  inputPath: z.string().trim().min(1),
});

const blenderGlbImageOptions = {
  glbImageFormat: z.enum(["AUTO", "JPEG", "WEBP"]).optional(),
  glbImageQuality: z.number().int().min(1).max(100).optional(),
};

const blenderConvertOptionsSchema = z.object({
  inputPath: z.string().trim().min(1),
  outputPath: z.string().trim().min(1),
  center: z.boolean().optional(),
  draco: z.boolean().optional(),
  ...blenderGlbImageOptions,
});

const blenderTurntableOptionsSchema = z.object({
  inputPath: z.string().trim().min(1),
  outDir: z.string().trim().min(1),
  frames: z.number().int().min(2).max(360).default(12),
  width: z.number().int().positive().default(1280),
  height: z.number().int().positive().default(720),
  samples: z.number().int().positive().default(16),
  engine: z.enum(["EEVEE", "CYCLES"]).default("EEVEE"),
  device: z.enum(["auto", "gpu", "cpu"]).default("auto"),
  hdriPath: z.string().optional(),
  elevation: z.number().finite().default(20),
  transparent: z.boolean().optional(),
  bloom: z.boolean().optional(),
});

const blenderRenderSceneOptionsSchema = z.object({
  scriptPath: z.string().trim().min(1),
  outDir: z.string().trim().min(1),
  frames: z.array(z.number().int().positive()).optional(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  samples: z.number().int().positive().optional(),
  engine: z.enum(["EEVEE", "CYCLES"]).optional(),
  device: z.enum(["auto", "gpu", "cpu"]).default("auto"),
  hdriPath: z.string().optional(),
  transparent: z.boolean().optional(),
  bloom: z.boolean().optional(),
  cameras: z.union([z.literal("all"), z.array(z.string().min(1))]).optional(),
  clayPass: z.boolean().optional(),
  exportGlbPath: z.string().trim().min(1).optional(),
  exportParityPath: z.string().trim().min(1).optional(),
  saveBlendPath: z.string().trim().min(1).optional(),
  rigsDir: z.string().optional(),
  resume: z.boolean().optional(),
  ...blenderGlbImageOptions,
});

const blenderRenderSequenceOptionsSchema = z
  .object({
    scriptPath: z.string().trim().min(1).optional(),
    blendPath: z.string().trim().min(1).optional(),
    outDir: z.string().trim().min(1),
    frameStart: z.number().int().optional(),
    frameEnd: z.number().int().optional(),
    step: z.number().int().positive().optional(),
    width: z.number().int().nonnegative().optional(),
    height: z.number().int().nonnegative().optional(),
    samples: z.number().int().nonnegative().optional(),
    engine: z.enum(["EEVEE", "CYCLES"]).optional(),
    device: z.enum(["auto", "gpu", "cpu"]).optional(),
    adaptiveThreshold: z.number().finite().optional(),
    maxBounces: z.number().int().nonnegative().optional(),
    persistentData: z.boolean().optional(),
    resume: z.boolean().optional(),
    hdriPath: z.string().optional(),
    transparent: z.boolean().optional(),
    bloom: z.boolean().optional(),
    rigsDir: z.string().optional(),
  })
  .refine(({ scriptPath, blendPath }) => scriptPath || blendPath, {
    message: "render_sequence requires scriptPath or blendPath.",
  });

function blenderGlbImageArgs({
  glbImageFormat,
  glbImageQuality,
}: z.infer<typeof blenderConvertOptionsSchema> | z.infer<typeof blenderRenderSceneOptionsSchema>) {
  return [
    ...(glbImageFormat !== undefined ? ["--glb-image-format", glbImageFormat] : []),
    ...(glbImageQuality !== undefined ? ["--glb-image-quality", String(glbImageQuality)] : []),
  ];
}

const blenderProcessOptionsSchema = z.object({
  cwd: z.string().min(1).optional(),
  env: z.record(z.string()).optional(),
  timeoutMs: z.number().int().nonnegative().optional(),
});

const blenderScriptOptionsSchema = z.object({
  scriptPath: z.string().refine((value) => value.trim().length > 0, "scriptPath is required"),
  scriptArgs: z.array(z.string()).default([]),
  blendFile: z
    .string()
    .refine((value) => value.trim().length > 0)
    .optional(),
});

const blenderProductStudioOptionsSchema = z
  .object({
    inputGlbPath: z.string().trim().min(1),
    outputPngPath: z.string().trim().min(1),
    hdriPath: z.string().trim().min(1),
    engine: z.enum(["CYCLES", "EEVEE"]).default("CYCLES"),
    width: z.number().int().positive().default(1280),
    height: z.number().int().positive().default(720),
    samples: z.number().int().positive().default(16),
    azimuth: z.number().finite().default(24),
    elevation: z.number().finite().default(14),
    placement: z.enum(["center", "left", "right", "lower"]).default("center"),
    screenImagePath: z.string().min(1).optional(),
  })
  .strict();

export interface BlenderCompatProfile {
  transport: "local_binary";
  version?: string;
  capabilities: string[];
  major?: number;
  minor?: number;
  isBlender53Plus: boolean;
  useCompositingNodeGroup: boolean;
  eeveeShadowPoolDefault: string;
  gpuAutoDetect: boolean;
  bundledPythonPackages?: { PIL: boolean; numpy: boolean };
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
    transport: "local_binary",
    ...parsed,
    capabilities: ["python_exec", "cycles_render", "eevee_render", "glb_export"],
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

function resolveBlenderCommand(slot: ToolDriverSlotConfig | undefined) {
  const configured = slot?.command?.trim();
  const base = configured ? findModelingToolCommand(configured) : blenderModelingCommand();
  if (!slot?.args?.length) return base;
  return { ...base, args: [...base.args, ...slot.args.filter((arg) => !base.args.includes(arg))] };
}

function dedupeLeadingBackgroundFlag(baseArgs: string[], extraArgs: string[]): string[] {
  const args =
    extraArgs[0] === "--background" && baseArgs.includes("--background")
      ? extraArgs.slice(1)
      : extraArgs;
  return [...baseArgs, ...args];
}

const bundledPythonPackagesSchema = z.object({ PIL: z.boolean(), numpy: z.boolean() });
const bundledPythonPackagesCache = new Map<string, z.infer<typeof bundledPythonPackagesSchema>>();

function probeBundledPythonPackages(
  command: ReturnType<typeof resolveBlenderCommand> & { version?: string },
  env: NodeJS.ProcessEnv | undefined,
  passEnv: string[] | undefined,
  timeoutMs: number,
): BlenderCompatProfile["bundledPythonPackages"] {
  const cacheKey = `${command.resolvedPath}|${command.version ?? ""}`;
  const cached = bundledPythonPackagesCache.get(cacheKey);
  if (cached) return cached;

  try {
    const args = [
      "--background",
      "--factory-startup",
      "--python-expr",
      "import importlib.util as u, json; print('AF_PY_PKGS:' + json.dumps({'PIL': bool(u.find_spec('PIL')), 'numpy': bool(u.find_spec('numpy'))}))",
    ];
    const inv = buildSafeSpawnInvocation(
      command.filename,
      dedupeLeadingBackgroundFlag(command.args, args),
    );
    const res = spawnSync(inv.command, inv.args, {
      encoding: "utf8",
      windowsHide: true,
      windowsVerbatimArguments: inv.windowsVerbatimArguments,
      timeout: Math.min(timeoutMs, 8_000),
      env: sanitizeWorkerEnv({ PYTHONDONTWRITEBYTECODE: "1" }, { baseEnv: env, passEnv }),
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (res.error || res.status !== 0) return undefined;

    const payload = /^AF_PY_PKGS:(.+)$/m.exec(res.stdout)?.[1];
    if (!payload) return undefined;
    const packages = bundledPythonPackagesSchema.parse(JSON.parse(payload));
    bundledPythonPackagesCache.set(cacheKey, packages);
    return packages;
  } catch {
    return undefined;
  }
}

async function invokeBlenderProcess(
  slot: ToolDriverSlotConfig | undefined,
  req: ToolInvokeRequest,
  args: string[],
  defaultTimeoutMs: number,
) {
  req.signal?.throwIfAborted();
  const options = blenderProcessOptionsSchema.parse(req.args ?? {});
  const command = resolveBlenderCommand(slot);
  const inv = buildSafeSpawnInvocation(
    command.filename,
    dedupeLeadingBackgroundFlag(command.args, args),
  );
  const { stdout, stderr } = await execFileAsync(inv.command, inv.args, {
    cwd: req.cwd ?? options.cwd ?? req.repoRoot,
    env: sanitizeWorkerEnv(
      { PYTHONDONTWRITEBYTECODE: "1", ...options.env },
      { baseEnv: req.env, passEnv: slot?.passEnv },
    ),
    timeout: req.timeoutMs ?? options.timeoutMs ?? defaultTimeoutMs,
    signal: req.signal,
    encoding: "utf8",
    windowsHide: true,
    windowsVerbatimArguments: inv.windowsVerbatimArguments,
    maxBuffer: 16 * 1024 * 1024,
  });
  return { ok: true, stdout, stderr, exitCode: 0 };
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
    const command = resolveBlenderCommand(slot);
    const probeArgs = slot?.probeArgs?.length ? slot.probeArgs : ["--version"];
    const inv = buildSafeSpawnInvocation(
      command.filename,
      dedupeLeadingBackgroundFlag(command.args, probeArgs),
    );
    const res = spawnSync(inv.command, inv.args, {
      encoding: "utf8",
      windowsHide: true,
      windowsVerbatimArguments: inv.windowsVerbatimArguments,
      timeout: ctx.timeoutMs ?? 6_000,
      env: sanitizeWorkerEnv(
        { PYTHONDONTWRITEBYTECODE: "1" },
        { baseEnv: ctx.env, passEnv: slot?.passEnv },
      ),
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
    const packages = probeBundledPythonPackages(
      { ...command, version: compat.version },
      ctx.env,
      slot?.passEnv,
      ctx.timeoutMs ?? 6_000,
    );
    if (packages) compat.bundledPythonPackages = packages;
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
    if (req.action === "run_script") {
      const { scriptPath, scriptArgs, blendFile } = blenderScriptOptionsSchema.parse(
        req.args ?? {},
      );
      // Keep a relative blend filename starting with '-' from being treated as a Blender option.
      const blendPath = blendFile?.startsWith("-") ? `.${path.sep}${blendFile}` : blendFile;
      return invokeBlenderProcess(
        slot,
        req,
        [
          "--background",
          "--factory-startup",
          "--disable-autoexec",
          "--python-exit-code",
          "1",
          ...(blendPath ? [blendPath] : []),
          "--python",
          scriptPath,
          ...(scriptArgs.length ? ["--", ...scriptArgs] : []),
        ],
        600_000,
      );
    }
    if (req.action === "version") {
      const result = await invokeBlenderProcess(slot, req, ["--version"], 6_000);
      return {
        ...result,
        data: parseBlenderVersion([result.stdout, result.stderr].join("\n")),
      };
    }
    if (
      req.action === "info" ||
      req.action === "convert" ||
      req.action === "turntable" ||
      req.action === "render_scene" ||
      req.action === "render_sequence"
    ) {
      const command = resolveBlenderCommand(slot);
      const helperPath = resolveBlenderHelperPath(req.repoRoot);
      const extraEnv: Record<string, string> = {
        PYTHONDONTWRITEBYTECODE: "1",
        AGENTFORGE_BLENDER_HELPER_DIR: path.dirname(helperPath),
      };
      let helperSubArgs: string[];
      let lockName: "preview_render" | "gpu_render" | undefined;
      let outputPaths: string[] | undefined;

      if (req.action === "info") {
        const opts = blenderInfoOptionsSchema.parse(req.args ?? {});
        helperSubArgs = ["info", "--input", path.resolve(opts.inputPath)];
      } else if (req.action === "convert") {
        const opts = blenderConvertOptionsSchema.parse(req.args ?? {});
        helperSubArgs = [
          "convert",
          "--input",
          path.resolve(opts.inputPath),
          "--output",
          path.resolve(opts.outputPath),
          ...(opts.center ? ["--center"] : []),
          ...(opts.draco ? ["--draco"] : []),
          ...blenderGlbImageArgs(opts),
        ];
        outputPaths = [path.resolve(opts.outputPath)];
      } else if (req.action === "turntable") {
        const opts = blenderTurntableOptionsSchema.parse(req.args ?? {});
        helperSubArgs = [
          "turntable",
          "--input",
          path.resolve(opts.inputPath),
          "--out-dir",
          path.resolve(opts.outDir),
          "--frames",
          String(opts.frames),
          "--width",
          String(opts.width),
          "--height",
          String(opts.height),
          "--samples",
          String(opts.samples),
          "--engine",
          opts.engine,
          "--device",
          opts.device,
          "--elevation",
          String(opts.elevation),
          ...(opts.hdriPath ? ["--hdri", path.resolve(opts.hdriPath)] : []),
          ...(opts.transparent ? ["--transparent"] : []),
          ...(opts.bloom ? ["--bloom"] : []),
        ];
        lockName = opts.engine === "CYCLES" ? "gpu_render" : "preview_render";
      } else if (req.action === "render_sequence") {
        const opts = blenderRenderSequenceOptionsSchema.parse(req.args ?? {});
        if (opts.rigsDir) extraEnv.AGENTFORGE_BLENDER_RIGS_DIR = path.resolve(opts.rigsDir);
        helperSubArgs = [
          "render-sequence",
          ...(opts.blendPath ? ["--blend", path.resolve(opts.blendPath)] : []),
          ...(opts.scriptPath ? ["--script", path.resolve(opts.scriptPath)] : []),
          "--out-dir",
          path.resolve(opts.outDir),
          ...(opts.frameStart !== undefined ? ["--frame-start", String(opts.frameStart)] : []),
          ...(opts.frameEnd !== undefined ? ["--frame-end", String(opts.frameEnd)] : []),
          ...(opts.step !== undefined ? ["--step", String(opts.step)] : []),
          ...(opts.width !== undefined ? ["--width", String(opts.width)] : []),
          ...(opts.height !== undefined ? ["--height", String(opts.height)] : []),
          ...(opts.samples !== undefined ? ["--samples", String(opts.samples)] : []),
          ...(opts.engine ? ["--engine", opts.engine] : []),
          ...(opts.device ? ["--device", opts.device] : []),
          ...(opts.adaptiveThreshold !== undefined
            ? ["--adaptive-threshold", String(opts.adaptiveThreshold)]
            : []),
          ...(opts.maxBounces !== undefined ? ["--max-bounces", String(opts.maxBounces)] : []),
          ...(opts.persistentData ? ["--persistent-data"] : []),
          ...(opts.resume ? ["--resume"] : []),
          ...(opts.hdriPath ? ["--hdri", path.resolve(opts.hdriPath)] : []),
          ...(opts.transparent ? ["--transparent"] : []),
          ...(opts.bloom ? ["--bloom"] : []),
          ...(opts.rigsDir ? ["--rigs-dir", path.resolve(opts.rigsDir)] : []),
        ];
        lockName =
          opts.engine === "EEVEE" && (opts.width ?? 0) < 1280 ? "preview_render" : "gpu_render";
      } else {
        const opts = blenderRenderSceneOptionsSchema.parse(req.args ?? {});
        if (opts.rigsDir) extraEnv.AGENTFORGE_BLENDER_RIGS_DIR = path.resolve(opts.rigsDir);
        helperSubArgs = [
          "run-script",
          "--script",
          path.resolve(opts.scriptPath),
          "--out-dir",
          path.resolve(opts.outDir),
          "--device",
          opts.device,
          ...(opts.frames?.length ? ["--frames", opts.frames.join(",")] : []),
          ...(opts.width ? ["--width", String(opts.width)] : []),
          ...(opts.height ? ["--height", String(opts.height)] : []),
          ...(opts.samples ? ["--samples", String(opts.samples)] : []),
          ...(opts.engine ? ["--engine", opts.engine] : []),
          ...(opts.hdriPath ? ["--hdri", path.resolve(opts.hdriPath)] : []),
          ...(opts.transparent ? ["--transparent"] : []),
          ...(opts.bloom ? ["--bloom"] : []),
          ...(opts.cameras
            ? ["--cameras", Array.isArray(opts.cameras) ? opts.cameras.join(",") : opts.cameras]
            : []),
          ...(opts.clayPass ? ["--clay-pass"] : []),
          ...(opts.exportGlbPath ? ["--export-glb", path.resolve(opts.exportGlbPath)] : []),
          ...(opts.exportParityPath
            ? ["--export-parity", path.resolve(opts.exportParityPath)]
            : []),
          ...blenderGlbImageArgs(opts),
          ...(opts.resume ? ["--resume"] : []),
          ...(opts.saveBlendPath ? ["--save-blend", path.resolve(opts.saveBlendPath)] : []),
          ...(opts.rigsDir ? ["--rigs-dir", path.resolve(opts.rigsDir)] : []),
        ];
        lockName =
          opts.engine === "CYCLES" || (opts.width ?? 0) >= 1280 ? "gpu_render" : "preview_render";
      }

      const fullArgs = [
        "--background",
        "--factory-startup",
        "--disable-autoexec",
        "--python-exit-code",
        "1",
        "--python",
        helperPath,
        "--",
        ...helperSubArgs,
      ];
      const execFn = async () => {
        const inv = buildSafeSpawnInvocation(
          command.filename,
          dedupeLeadingBackgroundFlag(command.args, fullArgs),
        );
        const res = await execFileAsync(inv.command, inv.args, {
          cwd: req.cwd ?? req.repoRoot,
          windowsHide: true,
          windowsVerbatimArguments: inv.windowsVerbatimArguments,
          timeout: req.timeoutMs ?? (req.action === "render_sequence" ? 3_600_000 : 600_000),
          env: sanitizeWorkerEnv(extraEnv, { baseEnv: req.env, passEnv: slot?.passEnv }),
          signal: req.signal,
          maxBuffer: 16 * 1024 * 1024,
        });
        const stdout = String(res.stdout ?? "");
        const stderr = String(res.stderr ?? "");
        const payload = parseBlenderHelperJson(stdout);
        return {
          ok: true,
          data: payload,
          ...(outputPaths ? { outputPaths } : {}),
          stdout,
          stderr,
          exitCode: 0,
        };
      };
      return lockName
        ? withRenderLock(
            {
              lockName,
              maxConcurrency: lockName === "gpu_render" ? 1 : 2,
              repoRoot: req.repoRoot ?? process.cwd(),
              label: `blender-${req.action}`,
              signal: req.signal,
            },
            execFn,
          )
        : execFn();
    }
    if (req.action !== "render_product_studio") {
      throw new Error(`Unsupported blender-3d driver action '${req.action}'.`);
    }
    const parsed = blenderProductStudioOptionsSchema.safeParse(req.args ?? {});
    if (!parsed.success) {
      if (
        parsed.error.issues.some(
          ({ path: [field] }) =>
            field === "inputGlbPath" || field === "outputPngPath" || field === "hdriPath",
        )
      ) {
        throw new Error(
          "blender-3d render_product_studio requires inputGlbPath, outputPngPath, and hdriPath.",
        );
      }
      throw parsed.error;
    }
    const {
      inputGlbPath,
      outputPngPath,
      hdriPath,
      engine,
      width,
      height,
      samples,
      azimuth,
      elevation,
      placement,
      screenImagePath,
    } = parsed.data;
    const command = resolveBlenderCommand(slot);
    const helperPath = resolveBlenderHelperPath(req.repoRoot);
    const blenderArgs = [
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
        const inv = buildSafeSpawnInvocation(
          command.filename,
          dedupeLeadingBackgroundFlag(command.args, blenderArgs),
        );
        const res = await execFileAsync(inv.command, inv.args, {
          cwd: req.cwd ?? req.repoRoot,
          windowsHide: true,
          windowsVerbatimArguments: inv.windowsVerbatimArguments,
          timeout: req.timeoutMs ?? 600_000,
          env: sanitizeWorkerEnv(
            {
              PYTHONDONTWRITEBYTECODE: "1",
              AGENTFORGE_BLENDER_HELPER_DIR: path.dirname(helperPath),
            },
            { baseEnv: req.env, passEnv: slot?.passEnv },
          ),
          signal: req.signal,
          maxBuffer: 16 * 1024 * 1024,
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
