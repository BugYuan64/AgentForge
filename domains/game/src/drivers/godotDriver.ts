import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  findGodotTemplateVersions,
  normalizeGodotVersion,
} from "../../../../platform/config/envCheck.js";
import {
  getActiveToolConfig,
  isToolDisabled,
  ResourceDisabledError,
  resolveRuntimeToolCommand,
} from "../../../../platform/config/runtimeContext.js";
import { resolveContainedPlatformPath } from "../../../../platform/core/paths.js";
import { buildSafeSpawnInvocation } from "../../../../platform/core/processUtils.js";
import { runFfmpeg } from "../../../../platform/drivers/ffmpegDriver.js";
import {
  defaultToolDriverRegistry,
  type StructuredPluginError,
  type ToolDriverPlugin,
  type ToolInvokeResult,
  type ToolProbeReport,
  type ToolVerifyInput,
  type ToolVerifyResult,
} from "../../../../platform/plugins/toolDriver.js";

export interface GodotCompatProfile {
  transport: "local_binary";
  version?: string;
  capabilities: string[];
  major?: number;
  minor?: number;
  configVersion: 5;
  supportedRenderers: readonly ["forward_plus", "mobile", "gl_compatibility"];
}

export interface GodotTemplatesCompatProfile {
  transport: "local_fs";
  version?: string;
  capabilities: string[];
  templatesDir?: string;
  installedVersions: string[];
}

export interface GodotGraphicalProbeResult {
  available: boolean;
  detail: string;
}

const MAX_OUTPUT_BYTES = 256_000;
const GODOT_ERROR_LINE_RE =
  /^(?:\s|\x1b\[[0-9;]*m)*(?:(?:SCRIPT|PARSE) ERROR\b|ERROR:|(?:GDScript )?Parse Error\b)/i;
const GODOT_SCRIPT_ERROR_LINE_RE =
  /^(?:\s|\x1b\[[0-9;]*m)*(?:(?:SCRIPT|PARSE) ERROR\b|(?:GDScript )?Parse Error\b)/i;
const GRAPHICS_STARTUP_ERROR_RES = [
  /(?:cannot|could not|unable to|failed to) open (?:the )?(?:x11 )?display|no (?:suitable gpu|display|available video driver)/i,
  /(?:unable|failed) to initialize (?:the )?video driver|display\s*server.*(?:fail|unavailable)/i,
  /(?:vulkan|open\s*gl|egl).*(?:fail|error|unavailable|not supported)|(?:fail|error|cannot|unable).*(?:vulkan|open\s*gl|egl)/i,
  /headless.*(?:error|fail|only|mode|display)|(?:error|fail).*headless|\bdummy renderer\b/i,
  /movie maker.*(?:dummy|headless)|(?:dummy|headless).*movie maker/i,
];

const GODOT_CAPTURE_PLAN_SCRIPT = `
func load_plan(plan_path: String) -> Variant:
\tvar file := FileAccess.open(plan_path, FileAccess.READ)
\tif file == null:
\t\tprinterr("Cannot read capture plan: " + plan_path)
\t\treturn null
\tvar plan: Variant = JSON.parse_string(file.get_as_text())
\tif not plan is Dictionary:
\t\tprinterr("Capture plan must contain a JSON object: " + plan_path)
\t\treturn null
\treturn plan

func apply_plan(plan: Dictionary) -> void:
\tfor _i in range(2):
\t\tawait process_frame
\tfor _i in range(2):
\t\tawait physics_frame
\tif plan.has("callMethod"):
\t\tvar call: Dictionary = plan["callMethod"]
\t\tvar target := current_scene
\t\tvar node_path: String = call.get("nodePath", "")
\t\tif target != null and not node_path.is_empty():
\t\t\ttarget = target.get_node_or_null(NodePath(node_path))
\t\tvar method: String = call["method"]
\t\tif target != null and target.has_method(method):
\t\t\ttarget.callv(method, call.get("args", []))
\tfor action_step in plan.get("actions", []):
\t\tvar step: Dictionary = action_step
\t\tvar press := InputEventAction.new()
\t\tpress.action = step["action"]
\t\tpress.pressed = true
\t\tpress.strength = 1.0
\t\tInput.parse_input_event(press)
\t\tfor _i in range(int(step.get("holdFrames", 6))):
\t\t\tawait physics_frame
\t\tvar release := InputEventAction.new()
\t\trelease.action = press.action
\t\trelease.pressed = false
\t\trelease.strength = 0.0
\t\tInput.parse_input_event(release)
\t\tfor _i in range(int(step.get("waitAfterFrames", 2))):
\t\t\tawait physics_frame
\tif plan.has("mouseClick"):
\t\tvar click: Dictionary = plan["mouseClick"]
\t\tvar press := InputEventMouseButton.new()
\t\tpress.position = Vector2(click["x"], click["y"])
\t\tpress.global_position = press.position
\t\tpress.button_index = int(click.get("buttonIndex", MOUSE_BUTTON_LEFT)) as MouseButton
\t\tpress.pressed = true
\t\tInput.parse_input_event(press)
\t\tawait physics_frame
\t\tvar release := press.duplicate() as InputEventMouseButton
\t\trelease.pressed = false
\t\tInput.parse_input_event(release)
\t\tfor _i in range(int(click.get("waitAfterFrames", 2))):
\t\t\tawait physics_frame
\tfor timeline_step in plan.get("timeline", []):
\t\tvar step: Dictionary = timeline_step
\t\t# Deliver all input changes within the same frame. Presses persist until released.
\t\tfor action in step.get("release", []):
\t\t\tsend_plan_action(action, false)
\t\tfor action in step.get("press", []):
\t\t\tsend_plan_action(action, true)
\t\tif step.has("callMethod"):
\t\t\tcall_plan_method(step["callMethod"])
\t\tfor _i in range(int(step.get("holdFrames", 6)) + int(step.get("waitAfterFrames", 2))):
\t\t\tawait physics_frame

func send_plan_action(action: String, pressed: bool) -> void:
\tvar event := InputEventAction.new()
\tevent.action = action
\tevent.pressed = pressed
\tevent.strength = 1.0 if pressed else 0.0
\tInput.parse_input_event(event)

func call_plan_method(call: Dictionary) -> void:
\tvar target := current_scene
\tvar node_path: String = call.get("nodePath", "")
\tif target != null and not node_path.is_empty():
\t\ttarget = target.get_node_or_null(NodePath(node_path))
\tvar method: String = call["method"]
\tif target != null and target.has_method(method):
\t\ttarget.callv(method, call.get("args", []))
`;

export const GODOT_CAPTURE_SCRIPT = `extends SceneTree

func _initialize() -> void:
\tif DisplayServer.get_name() == "headless":
\t\tprinterr("Godot started in headless mode")
\t\tquit(1)
\t\treturn
\tcapture.call_deferred()

func capture() -> void:
\tvar args := OS.get_cmdline_user_args()
\tif args.size() < 2:
\t\tprinterr("Capture script requires scene path and output PNG path")
\t\tquit(1)
\t\treturn
\tvar plan: Variant = null
\tif args.size() >= 4:
\t\tplan = load_plan(args[3])
\t\tif plan == null:
\t\t\tquit(1)
\t\t\treturn
\t\tif plan.get("debugCollisions", false):
\t\t\tdebug_collisions_hint = true
\tif change_scene_to_file(args[0]) != OK:
\t\tprinterr("Failed to open scene: " + args[0])
\t\tquit(1)
\t\treturn
\tif plan != null:
\t\tawait apply_plan(plan)
\tvar wait_frames := 2
\tif args.size() >= 3 and args[2].is_valid_int():
\t\twait_frames = max(1, int(args[2]))
\tfor _i in range(wait_frames):
\t\tawait RenderingServer.frame_post_draw
\tvar image := root.get_texture().get_image()
\tif image == null or image.is_empty():
\t\tprinterr("Capture produced no image")
\t\tquit(1)
\t\treturn
\tquit(0 if image.save_png(args[1]) == OK else 1)

${GODOT_CAPTURE_PLAN_SCRIPT}`;

const GODOT_MOVIE_SCRIPT = `extends SceneTree

func _initialize() -> void:
\tif DisplayServer.get_name() == "headless":
\t\tprinterr("Godot started in headless mode")
\t\tquit(1)
\t\treturn
\trecord.call_deferred()

func record() -> void:
\tvar args := OS.get_cmdline_user_args()
\tvar plan: Variant = load_plan(args[1])
\tif plan == null:
\t\tquit(1)
\t\treturn
\tif plan.get("debugCollisions", false):
\t\tdebug_collisions_hint = true
\tvar scene := args[0]
\tif scene.is_empty():
\t\tscene = ProjectSettings.get_setting("application/run/main_scene", "")
\tif scene.is_empty() or change_scene_to_file(scene) != OK:
\t\tprinterr("Failed to open movie scene: " + scene)
\t\tquit(1)
\t\treturn
\tawait apply_plan(plan)

${GODOT_CAPTURE_PLAN_SCRIPT}`;

export function defaultGodotTemplatesDir(): string {
  if (process.platform === "win32") {
    return path.join(
      process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"),
      "Godot",
      "export_templates",
    );
  }
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", "Godot", "export_templates");
  }
  return path.join(
    process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share"),
    "godot",
    "export_templates",
  );
}

export function extractGodotGraphicsDiagnostic(output: string): string | undefined {
  return output
    .split(/\r?\n/)
    .find(
      (line) =>
        !GODOT_SCRIPT_ERROR_LINE_RE.test(line) &&
        GRAPHICS_STARTUP_ERROR_RES.some((pattern) => pattern.test(line)),
    )
    ?.trim();
}

export function extractGodotErrorLines(output: string): string[] {
  return output
    .split(/\r?\n/)
    .filter((line) => GODOT_ERROR_LINE_RE.test(line))
    .map((line) => line.trim());
}

export function classifyGodotFailure(input: {
  message?: string;
  stdout?: string;
  stderr?: string;
  exitCode?: number | null;
  aborted?: boolean;
  timedOut?: boolean;
}): StructuredPluginError {
  const combined = `${input.message ?? ""}\n${input.stdout ?? ""}\n${input.stderr ?? ""}`;
  if (input.aborted) {
    return { code: "CANCELLED", message: input.message || "Godot operation cancelled." };
  }
  if (input.timedOut || /timed?\s*out|ETIMEDOUT/i.test(combined)) {
    return {
      code: "TIMEOUT",
      message: input.message || "Godot process timed out.",
      hint: "Ensure headless test scripts call quit() or pass quitAfter frames.",
    };
  }
  if (/disabled \(enabled=false\)|is disabled in plugin registry/i.test(combined)) {
    return {
      code: "DISABLED",
      message: input.message || "Godot resource is disabled in plugin registry.",
      hint: "Request explicit user approval before enabling gameTools.godot.",
    };
  }
  if (/not configured or not found on PATH|ENOENT/i.test(combined)) {
    return {
      code: "BINARY_MISSING",
      message: input.message || "Godot 4.x binary not found.",
      hint: "Configure gameTools.godot.command or GODOT4_BIN.",
    };
  }
  if (/Expected template|export templates directory not found|version.*match/i.test(combined)) {
    return {
      code: "TEMPLATE_VERSION_MISMATCH",
      message: input.message || "Matching Godot export templates are missing.",
      hint: "Install export templates matching the exact Godot binary version.",
    };
  }
  if (/export_presets\.cfg|preset .*not found/i.test(combined)) {
    return {
      code: "EXPORT_PRESET_MISSING",
      message: input.message || "Requested export preset was not found in export_presets.cfg.",
      hint: "Upsert the preset via godot_export(action='export_preset_upsert').",
    };
  }
  const gfxDiag = extractGodotGraphicsDiagnostic(combined);
  if (gfxDiag || /no display session available/i.test(combined)) {
    return {
      code: "GRAPHICS_UNAVAILABLE",
      message: gfxDiag || input.message || "No display session available for graphical capture.",
      hint: "Run on a session with a real display/GPU driver; headless never counts as visual approval.",
    };
  }
  if (/PARSE ERROR|Parse Error|Compile Error/i.test(combined)) {
    return {
      code: "SCRIPT_PARSE_ERROR",
      message:
        extractGodotErrorLines(combined)[0] || input.message || "GDScript parse error detected.",
    };
  }
  if (/SCRIPT ERROR|ERROR:/i.test(combined)) {
    return {
      code: "RUNTIME_ERROR",
      message: extractGodotErrorLines(combined)[0] || input.message || "Godot runtime error.",
    };
  }
  if (typeof input.exitCode === "number" && input.exitCode !== 0) {
    return {
      code: "TEST_ASSERT_FAILED",
      message: input.message || `Godot exited with non-zero code ${input.exitCode}.`,
    };
  }
  return {
    code: "GODOT_ERROR",
    message: input.message || "Godot invocation failed.",
  };
}

export function probeGodotBinary(
  options: {
    configuredCommand?: string;
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
    bypassDisabledCheck?: boolean;
  } = {},
): {
  available: boolean;
  disabled: boolean;
  resolvedPath?: string;
  version?: string;
  detail: string;
} {
  const env = options.env ?? process.env;
  if (!options.bypassDisabledCheck && isToolDisabled("godot")) {
    return {
      available: false,
      disabled: true,
      detail: "Resource 'godot' is disabled in plugin registry (enabled: false)",
    };
  }
  const configured =
    options.configuredCommand ||
    env.GODOT4_BIN ||
    (options.bypassDisabledCheck ? "" : resolveRuntimeToolCommand("godot", ""));
  let detail = "Godot 4.x binary not configured or not found on PATH";
  const candidates = ["godot4", "godot"];
  if (process.platform === "win32") candidates.push("godot_console", "godot_console.exe");
  for (const command of configured ? [configured] : candidates) {
    const resolvedPath = /[\\/]/.test(command) ? path.resolve(command) : command;
    const invocation = buildSafeSpawnInvocation(resolvedPath, ["--version"]);
    const result = spawnSync(invocation.command, invocation.args, {
      encoding: "utf8",
      windowsHide: true,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
      timeout: options.timeoutMs ?? 10_000,
      env,
    });
    if (result.error || result.status !== 0) continue;
    const rawVersion = `${result.stdout}\n${result.stderr}`.trim();
    const version = normalizeGodotVersion(rawVersion);
    if (version) {
      return {
        available: true,
        disabled: false,
        resolvedPath,
        version,
        detail: `Godot ${version}`,
      };
    }
    detail = `Godot 4.x is required. '${command} --version' reported '${rawVersion.slice(0, 160)}'`;
  }
  return { available: false, disabled: false, detail };
}

export function probeGodotTemplatesDir(
  options: {
    templatesDir?: string;
    expectedGodotVersion?: string;
    repoRoot?: string;
    env?: NodeJS.ProcessEnv;
    bypassParentDisabledCheck?: boolean;
  } = {},
): {
  available: boolean;
  disabled: boolean;
  resolvedPath?: string;
  versions: string[];
  versionMatch: boolean;
  detail: string;
} {
  const env = options.env ?? process.env;
  if (!options.bypassParentDisabledCheck && isToolDisabled("godot")) {
    return {
      available: false,
      disabled: true,
      versions: [],
      versionMatch: false,
      detail: "Disabled because parent engine 'godot' is disabled in plugin registry",
    };
  }
  if (!options.templatesDir && isToolDisabled("godot-export-templates")) {
    return {
      available: false,
      disabled: true,
      versions: [],
      versionMatch: false,
      detail: "Resource 'godot-export-templates' is disabled in plugin registry (enabled: false)",
    };
  }
  const configured =
    options.templatesDir || env.GODOT_EXPORT_TEMPLATES_DIR
      ? ""
      : resolveRuntimeToolCommand("godot-export-templates", "") ||
        getActiveToolConfig("godot-export-templates")?.command;
  const rawDir =
    options.templatesDir ||
    env.GODOT_EXPORT_TEMPLATES_DIR ||
    configured ||
    defaultGodotTemplatesDir();
  const dir =
    !path.isAbsolute(rawDir) && options.repoRoot
      ? path.resolve(options.repoRoot, rawDir)
      : path.resolve(rawDir);
  if (!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
    return {
      available: false,
      disabled: false,
      resolvedPath: dir,
      versions: [],
      versionMatch: false,
      detail: `Godot export templates directory not found at '${dir}'.`,
    };
  }
  const versions = findGodotTemplateVersions(dir);
  const versionMatch = options.expectedGodotVersion
    ? versions.includes(options.expectedGodotVersion)
    : versions.length > 0;
  const detail = versionMatch
    ? `Found non-empty Godot export templates under '${dir}' (${versions.join(", ")}).`
    : options.expectedGodotVersion
      ? `Expected template '${options.expectedGodotVersion}', found [${versions.join(", ")}].`
      : `No non-empty Godot export templates found under '${dir}'.`;
  return {
    available: versionMatch,
    disabled: false,
    resolvedPath: dir,
    versions,
    versionMatch,
    detail,
  };
}

export async function runGodotSubprocess(options: {
  command: string;
  args: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  signal?: AbortSignal;
  graphical?: boolean;
}): Promise<{
  ok: boolean;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  error?: string;
  timedOut: boolean;
  aborted: boolean;
  firstDiagnostic?: string;
  firstGraphicsDiagnostic?: string;
}> {
  const timeoutMs = options.timeoutMs ?? 60_000;
  const timeoutController = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    timeoutController.abort(new Error(`Godot process timed out after ${timeoutMs}ms`));
  }, timeoutMs);
  timer.unref?.();
  const effectiveSignal = options.signal
    ? AbortSignal.any([options.signal, timeoutController.signal])
    : timeoutController.signal;

  try {
    effectiveSignal.throwIfAborted();
    return await new Promise((resolve) => {
      const invocation = buildSafeSpawnInvocation(options.command, options.args);
      const child = spawn(invocation.command, invocation.args, {
        cwd: options.cwd,
        env: options.env,
        windowsHide: true,
        windowsVerbatimArguments: invocation.windowsVerbatimArguments,
        signal: effectiveSignal,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      let spawnError: string | undefined;
      let firstDiagnostic: string | undefined;
      let firstGraphicsDiagnostic: string | undefined;

      const append = (existing: string, chunk: string) => {
        const next = existing + chunk;
        if (options.graphical) {
          firstGraphicsDiagnostic ??= extractGodotGraphicsDiagnostic(next);
        }
        if (!firstDiagnostic) {
          firstDiagnostic = extractGodotErrorLines(next)[0];
        }
        return next.length > MAX_OUTPUT_BYTES ? next.slice(-MAX_OUTPUT_BYTES) : next;
      };

      child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        stdout = append(stdout, chunk);
      });
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
        stderr = append(stderr, chunk);
      });
      child.on("error", (err) => {
        spawnError = err.message;
      });
      child.on("close", (exitCode) => {
        const aborted = Boolean(options.signal?.aborted) && !timedOut;
        const ok = exitCode === 0 && !spawnError && !timedOut && !aborted;
        resolve({
          ok,
          stdout,
          stderr,
          exitCode,
          error: timedOut
            ? `Godot process timed out after ${timeoutMs}ms`
            : aborted
              ? "Godot process aborted"
              : spawnError,
          timedOut,
          aborted,
          firstDiagnostic,
          firstGraphicsDiagnostic,
        });
      });
    });
  } catch (err) {
    const aborted = Boolean(options.signal?.aborted) && !timedOut;
    return {
      ok: false,
      stdout: "",
      stderr: "",
      exitCode: null,
      error: err instanceof Error ? err.message : String(err),
      timedOut,
      aborted,
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function probeGodotGraphicsSession(
  godotPath: string,
  options: { env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): Promise<GodotGraphicalProbeResult> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "videocreator-godot-graphics-"));
  try {
    fs.writeFileSync(
      path.join(root, "project.godot"),
      'config_version=5\n[application]\nrun/main_scene="res://probe.tscn"\n[rendering]\nrenderer/rendering_method="gl_compatibility"\n',
      "utf8",
    );
    fs.writeFileSync(
      path.join(root, "probe.tscn"),
      '[gd_scene format=3]\n[node name="Probe" type="Node"]\n',
      "utf8",
    );
    fs.writeFileSync(
      path.join(root, "probe.gd"),
      [
        "extends SceneTree",
        "",
        "func _initialize() -> void:",
        '\tif DisplayServer.get_name() == "headless":',
        '\t\tprinterr("Godot started in headless mode")',
        "\t\tquit(1)",
        "\t\treturn",
        "\tread_frame.call_deferred()",
        "",
        "func read_frame() -> void:",
        "\tawait RenderingServer.frame_post_draw",
        "\tvar image := root.get_texture().get_image()",
        "\tif image == null or image.is_empty():",
        '\t\tprinterr("Godot graphics probe produced no image")',
        "\t\tquit(1)",
        "\t\treturn",
        "\tquit(0)",
        "",
      ].join("\n"),
      "utf8",
    );
    const run = await runGodotSubprocess({
      command: godotPath,
      args: [
        "--path",
        root,
        "--position",
        "-32000,-32000",
        "--resolution",
        "1x1",
        "--audio-driver",
        "Dummy",
        "--script",
        path.join(root, "probe.gd"),
      ],
      env: options.env,
      timeoutMs: options.timeoutMs ?? 10_000,
      graphical: true,
    });
    if (run.firstGraphicsDiagnostic) {
      return {
        available: false,
        detail: `Godot graphics initialization unavailable: ${run.firstGraphicsDiagnostic}`,
      };
    }
    if (run.ok && !run.firstDiagnostic) {
      return { available: true, detail: "Godot rendered a frame and read it back successfully" };
    }
    return {
      available: false,
      detail: `Godot graphics probe failed: ${run.error ?? run.firstDiagnostic ?? `exit code ${run.exitCode}`}`,
    };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

export function verifyPngFileHeader(filename: string): {
  ok: boolean;
  width?: number;
  height?: number;
  error?: string;
} {
  const fd = fs.openSync(filename, "r");
  let header: Buffer;
  try {
    header = Buffer.alloc(33);
    const read = fs.readSync(fd, header, 0, 33, 0);
    header = header.subarray(0, read);
  } finally {
    fs.closeSync(fd);
  }
  if (
    header.length !== 33 ||
    header.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a" ||
    header.readUInt32BE(8) !== 13 ||
    header.toString("ascii", 12, 16) !== "IHDR"
  ) {
    return { ok: false, error: `Invalid PNG header at '${filename}'.` };
  }
  const width = header.readUInt32BE(16);
  const height = header.readUInt32BE(20);
  if (width <= 0 || height <= 0 || width >= 0x80000000 || height >= 0x80000000) {
    return { ok: false, width, height, error: `Invalid PNG dimensions (${width}x${height}).` };
  }
  return { ok: true, width, height };
}

function readHeader(filename: string, size: number): Buffer {
  const fd = fs.openSync(filename, "r");
  try {
    const buf = Buffer.alloc(size);
    return buf.subarray(0, fs.readSync(fd, buf, 0, size, 0));
  } finally {
    fs.closeSync(fd);
  }
}

function verifyGodotArtifact(input: ToolVerifyInput): ToolVerifyResult {
  const artifactPaths = new Set(input.artifactPaths ?? []);
  if (input.filePath) artifactPaths.add(input.filePath);
  const blockingIssues: string[] = [];
  const warnings: string[] = [];
  const metrics: Record<string, unknown> = {};
  if (artifactPaths.size === 0) blockingIssues.push("No Godot artifacts supplied.");
  for (const artifactPath of artifactPaths) {
    try {
      const resolved = path.resolve(input.repoRoot ?? process.cwd(), artifactPath);
      const stat = fs.statSync(resolved, { throwIfNoEntry: false });
      if (!stat?.isFile() || stat.size === 0) {
        blockingIssues.push(`Expected a non-empty Godot artifact file at '${artifactPath}'.`);
        continue;
      }
      const ext = path.extname(resolved).toLowerCase();
      if (ext === ".png") {
        const png = verifyPngFileHeader(resolved);
        if (!png.ok) blockingIssues.push(png.error ?? `Invalid PNG '${artifactPath}'.`);
        else metrics.png = { width: png.width, height: png.height };
      } else if (ext === ".glb") {
        const magic = readHeader(resolved, 4).toString("ascii");
        if (magic !== "glTF") blockingIssues.push(`Invalid GLB magic at '${artifactPath}'.`);
      } else if (ext === ".pck") {
        const magic = readHeader(resolved, 4).toString("ascii");
        if (magic !== "GDPC") blockingIssues.push(`Invalid Godot PCK magic at '${artifactPath}'.`);
      } else if (ext === ".zip" || ext === ".apk") {
        const magic = readHeader(resolved, 2).toString("ascii");
        if (magic !== "PK") blockingIssues.push(`Invalid ZIP/APK signature at '${artifactPath}'.`);
      } else if (ext === ".wasm") {
        const magic = readHeader(resolved, 4).toString("hex");
        if (magic !== "0061736d")
          blockingIssues.push(`Invalid WebAssembly magic at '${artifactPath}'.`);
      }
    } catch (error) {
      blockingIssues.push(`Could not inspect Godot artifact '${artifactPath}': ${String(error)}`);
    }
  }
  return { ok: blockingIssues.length === 0, blockingIssues, warnings, metrics };
}

function listCompatProfile(probe: ToolProbeReport<GodotCompatProfile>): GodotCompatProfile {
  const parts = probe.version?.match(/^(\d+)\.(\d+)/);
  return {
    transport: "local_binary",
    version: probe.version,
    capabilities: ["headless_check", "movie_capture", "export"],
    major: parts ? Number.parseInt(parts[1]!, 10) : undefined,
    minor: parts ? Number.parseInt(parts[2]!, 10) : undefined,
    configVersion: 5,
    supportedRenderers: ["forward_plus", "mobile", "gl_compatibility"],
  };
}

function clampMovieSetting(value: unknown, fallback: number, max: number): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.min(max, Math.max(1, Math.trunc(value)))
    : fallback;
}

function movieOutputPaths(outputPath: string, frames: number): string[] {
  if (path.extname(outputPath).toLowerCase() !== ".png") {
    const stat = fs.statSync(outputPath, { throwIfNoEntry: false });
    return stat?.isFile() && stat.size > 0 ? [outputPath] : [];
  }
  // Godot writes numbered PNGs for its PNG movie format.
  const { dir, name } = path.parse(outputPath);
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => {
      if (!entry.isFile() || !entry.name.startsWith(name)) return false;
      const frame = entry.name.slice(name.length).match(/^(\d+)\.png$/i);
      return frame !== null && Number(frame[1]) <= frames;
    })
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
    .map((filename) => path.join(dir, filename));
}

export const godotToolDriver: ToolDriverPlugin<GodotCompatProfile> = {
  id: "godot",
  pool: "gameTools",
  licenseBoundary: "standard",
  workerSkillRefs: [{ skillId: "game-godot-4" }],

  probe(slot, ctx): ToolProbeReport<GodotCompatProfile> {
    if (slot?.enabled === false) {
      return {
        toolId: "godot",
        available: false,
        status: "disabled",
        detail: "Resource 'godot' is disabled in plugin registry (enabled: false).",
      };
    }
    const result = probeGodotBinary({
      configuredCommand: slot?.command?.trim() || undefined,
      env: ctx.env,
      timeoutMs: ctx.timeoutMs,
    });
    if (result.disabled) {
      return {
        toolId: "godot",
        available: false,
        status: "disabled",
        detail: result.detail,
      };
    }
    const report: ToolProbeReport<GodotCompatProfile> = {
      toolId: "godot",
      available: result.available,
      status: result.available ? "ready" : "blocked",
      resolvedPath: result.resolvedPath,
      version: result.version,
      detail: result.detail,
    };
    return { ...report, compat: listCompatProfile(report) };
  },

  getCompatProfile: listCompatProfile,

  async invoke(slot, req): Promise<ToolInvokeResult> {
    const bypassDisabled = req.args?.bypassDisabledCheck === true;
    if (!bypassDisabled && (slot?.enabled === false || isToolDisabled("godot"))) {
      throw new ResourceDisabledError("gameTools", "godot");
    }
    req.signal?.throwIfAborted();
    const godot = probeGodotBinary({
      configuredCommand:
        (typeof req.args?.godotCommand === "string" && req.args.godotCommand.trim()) ||
        slot?.command?.trim() ||
        undefined,
      env: req.env,
      timeoutMs: req.action === "version" ? req.timeoutMs : undefined,
      bypassDisabledCheck: bypassDisabled,
    });
    if (!godot.available || !godot.resolvedPath) {
      return { ok: false, error: godot.detail };
    }
    if (req.action === "version") {
      return { ok: true, data: { resolvedPath: godot.resolvedPath, version: godot.version } };
    }
    if (req.action === "graphics_probe") {
      const gfx = await probeGodotGraphicsSession(godot.resolvedPath, {
        env: req.env,
        timeoutMs: req.timeoutMs,
      });
      return {
        ok: gfx.available,
        data: { available: gfx.available, detail: gfx.detail },
        error: gfx.available ? undefined : gfx.detail,
      };
    }

    const projectDir = req.args?.projectDir;
    if (typeof projectDir !== "string" || !projectDir.trim()) {
      throw new Error(`godot '${req.action}' requires projectDir.`);
    }
    const root = path.resolve(req.cwd ?? req.repoRoot ?? process.cwd(), projectDir);
    const timeoutMs =
      req.timeoutMs ?? (typeof req.args?.timeoutMs === "number" ? req.args.timeoutMs : 60_000);

    if (req.action === "import_scan") {
      const run = await runGodotSubprocess({
        command: godot.resolvedPath,
        args: ["--headless", "--path", root, "--import"],
        cwd: req.cwd,
        env: req.env,
        timeoutMs,
        signal: req.signal,
      });
      return {
        ok: run.ok && !run.firstDiagnostic,
        stdout: run.stdout,
        stderr: run.stderr,
        exitCode: run.exitCode,
        error: run.error ?? run.firstDiagnostic,
        data: {
          timedOut: run.timedOut,
          aborted: run.aborted,
          errors: extractGodotErrorLines(`${run.stdout}\n${run.stderr}`),
        },
      };
    }

    if (req.action === "run_headless") {
      const rawArgs = req.args?.args;
      const args = Array.isArray(rawArgs)
        ? rawArgs.filter((arg): arg is string => typeof arg === "string")
        : [];
      const separator = args.findIndex((arg) => arg === "--" || arg === "++");
      const engineArgs = separator === -1 ? args : args.slice(0, separator);
      if (engineArgs.some((arg) => arg === "--path" || arg.startsWith("--path="))) {
        throw new Error("godot run_headless uses projectDir to set --path.");
      }
      const quitAfter =
        typeof req.args?.quitAfter === "number" && Number.isInteger(req.args.quitAfter)
          ? req.args.quitAfter
          : Array.isArray(rawArgs)
            ? undefined
            : 1;
      const hasQuitAfter = engineArgs.some(
        (arg) => arg === "--quit-after" || arg.startsWith("--quit-after=") || arg === "--quit",
      );
      const effectiveArgs = [
        "--headless",
        "--path",
        root,
        ...(!hasQuitAfter && quitAfter !== undefined && quitAfter !== 0
          ? ["--quit-after", String(quitAfter)]
          : []),
        ...args,
      ];
      const run = await runGodotSubprocess({
        command: godot.resolvedPath,
        args: effectiveArgs,
        cwd: req.cwd,
        env: req.env,
        timeoutMs,
        signal: req.signal,
      });
      return {
        ok: run.ok && !run.firstDiagnostic,
        stdout: run.stdout,
        stderr: run.stderr,
        exitCode: run.exitCode,
        error: run.error ?? run.firstDiagnostic,
        data: {
          timedOut: run.timedOut,
          aborted: run.aborted,
          errors: extractGodotErrorLines(`${run.stdout}\n${run.stderr}`),
        },
      };
    }

    if (req.action === "check_script") {
      const scriptPath = req.args?.scriptPath;
      if (typeof scriptPath !== "string" || !scriptPath.trim()) {
        throw new Error("godot check_script requires scriptPath.");
      }
      const relativePath = scriptPath.startsWith("res://")
        ? scriptPath.slice(6)
        : path.isAbsolute(scriptPath)
          ? path.relative(root, scriptPath)
          : scriptPath;
      const scriptAbsPath = resolveContainedPlatformPath(root, relativePath);
      const run = await runGodotSubprocess({
        command: godot.resolvedPath,
        args: ["--headless", "--path", root, "--check-only", "--script", scriptAbsPath],
        cwd: req.cwd,
        env: req.env,
        timeoutMs,
        signal: req.signal,
      });
      return {
        ok: run.ok && !run.firstDiagnostic,
        stdout: run.stdout,
        stderr: run.stderr,
        exitCode: run.exitCode,
        error: run.error ?? run.firstDiagnostic,
        data: {
          timedOut: run.timedOut,
          aborted: run.aborted,
          errors: extractGodotErrorLines(`${run.stdout}\n${run.stderr}`),
        },
      };
    }

    if (req.action === "visual_capture") {
      const sceneResource = req.args?.sceneResource;
      const outputPath = req.args?.outputPath;
      const scriptPath = req.args?.scriptPath;
      const planJsonPath = req.args?.planJsonPath;
      const waitFrames =
        typeof req.args?.waitFrames === "number" && Number.isInteger(req.args.waitFrames)
          ? Math.max(1, req.args.waitFrames)
          : 2;
      if (typeof sceneResource !== "string" || typeof outputPath !== "string") {
        throw new Error("godot visual_capture requires sceneResource and outputPath.");
      }
      const tempDriverDir =
        typeof scriptPath === "string"
          ? undefined
          : fs.mkdtempSync(path.join(os.tmpdir(), "vc-godot-capdrv-"));
      const driverPath =
        typeof scriptPath === "string"
          ? path.resolve(scriptPath)
          : path.join(tempDriverDir!, "capture-driver.gd");
      try {
        if (tempDriverDir) {
          fs.writeFileSync(driverPath, GODOT_CAPTURE_SCRIPT, "utf8");
        }
        fs.mkdirSync(path.dirname(path.resolve(outputPath)), { recursive: true });
        const run = await runGodotSubprocess({
          command: godot.resolvedPath,
          args: [
            "--path",
            root,
            "--script",
            driverPath,
            "--",
            sceneResource,
            path.resolve(outputPath),
            String(waitFrames),
            ...(typeof planJsonPath === "string" ? [path.resolve(planJsonPath)] : []),
          ],
          cwd: req.cwd,
          env: req.env,
          timeoutMs,
          signal: req.signal,
          graphical: true,
        });
        return {
          ok: run.ok && !run.firstDiagnostic && !run.firstGraphicsDiagnostic,
          stdout: run.stdout,
          stderr: run.stderr,
          exitCode: run.exitCode,
          outputPaths: [path.resolve(outputPath)],
          error: run.firstGraphicsDiagnostic ?? run.error ?? run.firstDiagnostic,
          data: {
            timedOut: run.timedOut,
            aborted: run.aborted,
            firstGraphicsDiagnostic: run.firstGraphicsDiagnostic,
            errors: extractGodotErrorLines(`${run.stdout}\n${run.stderr}`),
          },
        };
      } finally {
        if (tempDriverDir) fs.rmSync(tempDriverDir, { recursive: true, force: true });
      }
    }

    if (req.action === "record_movie") {
      const output = req.args?.outputPath;
      if (typeof output !== "string" || !/\.(avi|png|mp4)$/i.test(output)) {
        throw new Error("godot record_movie requires an .avi, .png, or .mp4 outputPath.");
      }
      const outputPath = path.resolve(output);
      const { dir, name, ext } = path.parse(outputPath);
      const outputFormat = ext.toLowerCase();
      const fps = clampMovieSetting(req.args?.fps, 30, 60);
      const frames = clampMovieSetting(req.args?.frames, 90, 600);
      const sceneResource = req.args?.sceneResource;
      if (
        sceneResource !== undefined &&
        (typeof sceneResource !== "string" || !sceneResource.startsWith("res://"))
      ) {
        throw new Error("godot record_movie sceneResource must be a res:// scene path.");
      }
      const capturePlan = req.args?.capturePlan;
      const rawOutputPath =
        outputFormat === ".mp4" ? path.join(dir, `.${name}-${randomUUID()}.avi`) : outputPath;
      const mp4Path =
        outputFormat === ".mp4"
          ? outputPath
          : outputFormat === ".avi" && req.args?.transcodeMp4 === true
            ? path.join(dir, `${name}.mp4`)
            : undefined;
      fs.mkdirSync(dir, { recursive: true });
      const tempDriverDir =
        capturePlan === undefined
          ? undefined
          : fs.mkdtempSync(path.join(os.tmpdir(), "vc-godot-moviedrv-"));
      try {
        const args = [
          "--path",
          root,
          "--write-movie",
          rawOutputPath,
          "--fixed-fps",
          String(fps),
          "--quit-after",
          String(frames),
        ];
        if (tempDriverDir) {
          const scriptPath = path.join(tempDriverDir, "movie-driver.gd");
          const planJsonPath = path.join(tempDriverDir, "capture-plan.json");
          fs.writeFileSync(scriptPath, GODOT_MOVIE_SCRIPT, "utf8");
          fs.writeFileSync(planJsonPath, JSON.stringify(capturePlan), "utf8");
          args.push("--script", scriptPath, "--", sceneResource ?? "", planJsonPath);
        } else if (sceneResource) {
          args.push(sceneResource);
        }

        const run = await runGodotSubprocess({
          command: godot.resolvedPath,
          args,
          cwd: req.cwd,
          env: req.env,
          timeoutMs,
          signal: req.signal,
          graphical: true,
        });
        const result: ToolInvokeResult = {
          ok: run.ok && !run.firstDiagnostic && !run.firstGraphicsDiagnostic,
          stdout: run.stdout,
          stderr: run.stderr,
          exitCode: run.exitCode,
          error: run.firstGraphicsDiagnostic ?? run.error ?? run.firstDiagnostic,
          data: {
            fps,
            frames,
            timedOut: run.timedOut,
            aborted: run.aborted,
            firstGraphicsDiagnostic: run.firstGraphicsDiagnostic,
            errors: extractGodotErrorLines(`${run.stdout}\n${run.stderr}`),
          },
        };
        if (!result.ok) return result;

        const outputPaths = movieOutputPaths(rawOutputPath, frames);
        if (outputPaths.length === 0) {
          return { ...result, ok: false, error: "Godot did not produce any movie output." };
        }
        if (!mp4Path) return { ...result, outputPaths };

        try {
          await runFfmpeg(
            [
              "-y",
              "-i",
              rawOutputPath,
              "-c:v",
              "libx264",
              "-pix_fmt",
              "yuv420p",
              "-movflags",
              "+faststart",
              mp4Path,
            ],
            { cwd: req.cwd, env: req.env, timeoutMs, signal: req.signal },
          );
          if (outputFormat === ".mp4") fs.rmSync(rawOutputPath, { force: true });
          return {
            ...result,
            outputPaths: outputFormat === ".mp4" ? [mp4Path] : [outputPath, mp4Path],
          };
        } catch (error) {
          return {
            ...result,
            ok: false,
            outputPaths,
            error: error instanceof Error ? error.message : String(error),
            data: { ...result.data, aborted: req.signal?.aborted === true },
          };
        }
      } finally {
        if (tempDriverDir) fs.rmSync(tempDriverDir, { recursive: true, force: true });
      }
    }

    if (
      req.action === "export_release" ||
      req.action === "export_debug" ||
      req.action === "export_pack"
    ) {
      const preset = req.args?.preset;
      const outputPath = req.args?.outputPath;
      if (
        typeof preset !== "string" ||
        !preset.trim() ||
        typeof outputPath !== "string" ||
        !outputPath.trim()
      ) {
        throw new Error(`godot ${req.action} requires preset and outputPath.`);
      }
      const flag = `--${req.action.replace("_", "-")}`;
      fs.mkdirSync(path.dirname(path.resolve(outputPath)), { recursive: true });
      const run = await runGodotSubprocess({
        command: godot.resolvedPath,
        args: ["--headless", "--path", root, flag, preset, path.resolve(outputPath)],
        cwd: req.cwd,
        env: req.env,
        timeoutMs,
        signal: req.signal,
      });
      return {
        ok: run.ok && !run.firstDiagnostic,
        stdout: run.stdout,
        stderr: run.stderr,
        exitCode: run.exitCode,
        outputPaths: [path.resolve(outputPath)],
        error: run.error ?? run.firstDiagnostic,
        data: {
          timedOut: run.timedOut,
          aborted: run.aborted,
          errors: extractGodotErrorLines(`${run.stdout}\n${run.stderr}`),
        },
      };
    }

    throw new Error(`Unsupported godot driver action '${req.action}'.`);
  },

  verifyArtifact: verifyGodotArtifact,
  classifyError: (error) =>
    classifyGodotFailure({ message: error instanceof Error ? error.message : String(error) }),
};

function buildGodotTemplatesCompatProfile(
  probe: Pick<ToolProbeReport, "available" | "version" | "resolvedPath">,
  installedVersions: string[],
): GodotTemplatesCompatProfile {
  return {
    transport: "local_fs",
    version: probe.version,
    capabilities: probe.available ? ["discover_templates", "check_template_version"] : [],
    templatesDir: probe.resolvedPath,
    installedVersions,
  };
}

export const godotTemplatesToolDriver: ToolDriverPlugin<GodotTemplatesCompatProfile> = {
  id: "godot-export-templates",
  pool: "gameTools",
  licenseBoundary: "standard",
  workerSkillRefs: [{ skillId: "game-godot-4" }],

  getCompatProfile(probe) {
    return buildGodotTemplatesCompatProfile(probe, probe.compat?.installedVersions ?? []);
  },

  probe(slot, ctx): ToolProbeReport<GodotTemplatesCompatProfile> {
    if (slot?.enabled === false) {
      return {
        toolId: "godot-export-templates",
        available: false,
        status: "disabled",
        detail:
          "Resource 'godot-export-templates' is disabled in plugin registry (enabled: false).",
      };
    }
    const godotProbe = probeGodotBinary({ env: ctx.env, timeoutMs: ctx.timeoutMs });
    const result = probeGodotTemplatesDir({
      templatesDir: slot?.command?.trim() || undefined,
      expectedGodotVersion: godotProbe.version,
      repoRoot: ctx.repoRoot,
      env: ctx.env,
    });
    return {
      toolId: "godot-export-templates",
      available: result.available,
      status: result.disabled ? "disabled" : result.available ? "ready" : "blocked",
      resolvedPath: result.resolvedPath,
      compat: buildGodotTemplatesCompatProfile(result, result.versions),
      detail: result.detail,
    };
  },

  verifyArtifact: verifyGodotArtifact,
  classifyError: (error) =>
    classifyGodotFailure({ message: error instanceof Error ? error.message : String(error) }),
};

if (!defaultToolDriverRegistry.has(godotToolDriver.id)) {
  defaultToolDriverRegistry.register(godotToolDriver);
}
if (!defaultToolDriverRegistry.has(godotTemplatesToolDriver.id)) {
  defaultToolDriverRegistry.register(godotTemplatesToolDriver);
}
