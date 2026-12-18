import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  findGodotTemplateVersions,
  getActiveToolConfig,
  isToolDisabled,
  resolveRuntimeToolCommand,
} from "../../platform/config/index.js";
import type {
  AdapterEnvironmentProbe,
  AdapterProbeOptions,
  AdapterTaskContext,
  AdapterTaskExecutionResult,
  AdapterToolProbe,
  CapabilityDeclaration,
  CheckResult,
  CheckScope,
  CreationProject,
  DomainAdapter,
  DomainPatchOperation,
  PlanTaskRecord,
  StagedOutputFile,
} from "../../platform/contracts/index.js";
import { sha256Buffer } from "../../platform/core/hash.js";
import { atomicWritePlatformFile } from "../../platform/core/paths.js";
import { workspaceClaimKey } from "../../platform/core/workspaceRegistry.js";
import { buildSafeSpawnInvocation } from "../../platform/workers/processUtils.js";
import {
  buildGodotProjectConfig,
  type GodotProjectPatch,
  readGameWorkspace,
  resolveGamePath,
  resolveGameWorkspace,
} from "./gameWorkspace.js";

type GraphicalContextProbe = { available: boolean; detail: string };

export interface GodotProbeOptions {
  godotCommand?: string;
  exportTemplatesDir?: string;
  hasDisplaySession?: boolean;
  probeGraphicalContext?: (godotPath: string) => GraphicalContextProbe;
}

export function normalizeGodotVersion(raw: string): string | undefined {
  return /^\s*(4\.\d+(?:\.\d+)?\.(?:stable|dev\d+|alpha\d+|beta\d+|rc\d+))(?=\.|\s|$)/im
    .exec(raw)?.[1]
    ?.toLowerCase();
}

function defaultTemplatesDir(): string {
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

const missingGodot = "Godot 4.x binary not configured or not found on PATH";
const noDisplaySession = "No display session available";

function resolveGodotSpawn(command: string, args: string[]) {
  const invocation = buildSafeSpawnInvocation(command, args);
  return {
    file: invocation.command,
    args: invocation.args,
    windowsVerbatimArguments: invocation.windowsVerbatimArguments,
  };
}

function probeGodot(options: GodotProbeOptions): AdapterToolProbe {
  if (!options.godotCommand && !process.env.GODOT4_BIN && isToolDisabled("godot")) {
    return {
      toolId: "godot",
      available: false,
      required: false,
      detail: "Resource 'godot' is disabled in plugin registry (enabled: false)",
    };
  }
  const configured =
    options.godotCommand || process.env.GODOT4_BIN || resolveRuntimeToolCommand("godot", "");
  let detail = missingGodot;
  for (const command of configured ? [configured] : ["godot4", "godot"]) {
    const resolvedPath = /[\\/]/.test(command) ? path.resolve(command) : command;
    const invocation = resolveGodotSpawn(resolvedPath, ["--version"]);
    const result = spawnSync(invocation.file, invocation.args, {
      encoding: "utf8",
      windowsHide: true,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
      timeout: 10_000,
    });
    if (result.error || result.status !== 0) continue;
    const rawVersion = `${result.stdout}\n${result.stderr}`.trim();
    const version = normalizeGodotVersion(rawVersion);
    if (version) {
      return {
        toolId: "godot",
        available: true,
        required: false,
        resolvedPath,
        version,
        detail: `Godot ${version}`,
      };
    }
    detail = `Godot 4.x is required. '${command} --version' reported '${rawVersion.slice(0, 160)}'`;
  }
  return { toolId: "godot", available: false, required: false, detail };
}

function probeGraphicalSession(
  godot: AdapterToolProbe,
  options: GodotProbeOptions,
): GraphicalContextProbe {
  if (options.hasDisplaySession === false) return { available: false, detail: noDisplaySession };
  if (!godot.available || !godot.resolvedPath)
    return { available: false, detail: `Cannot verify a graphics context: ${godot.detail}` };
  const hasDisplaySignal =
    options.hasDisplaySession ??
    (!process.env.VIDEOCREATOR_HEADLESS_ONLY &&
      (process.platform === "win32" || process.platform === "darwin"
        ? !process.env.CI
        : Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY)));
  if (!hasDisplaySignal) return { available: false, detail: noDisplaySession };
  try {
    return (options.probeGraphicalContext ?? initializeGraphics)(godot.resolvedPath);
  } catch (error) {
    return { available: false, detail: `Godot graphics probe failed: ${errorMessage(error)}` };
  }
}

function initializeGraphics(command: string): GraphicalContextProbe {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "videocreator-godot-graphics-"));
  try {
    fs.writeFileSync(
      path.join(root, "project.godot"),
      'config_version=5\n[application]\nrun/main_scene="res://probe.tscn"\n[rendering]\nrenderer/rendering_method="gl_compatibility"\n',
    );
    fs.writeFileSync(
      path.join(root, "probe.tscn"),
      '[gd_scene format=3]\n[node name="Probe" type="Node"]\n',
    );
    fs.writeFileSync(
      path.join(root, "probe.gd"),
      `extends SceneTree

func _initialize() -> void:
	if DisplayServer.get_name() == "headless":
		printerr("Godot started in headless mode")
		quit(1)
`,
    );
    const invocation = resolveGodotSpawn(command, [
      "--path",
      root,
      "--position",
      "-32000,-32000",
      "--resolution",
      "1x1",
      "--audio-driver",
      "Dummy",
      "--quit-after",
      "1",
      "--script",
      path.join(root, "probe.gd"),
    ]);
    const run = spawnSync(invocation.file, invocation.args, {
      encoding: "utf8",
      windowsHide: true,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
      timeout: 10_000,
    });
    const result = summarizeGraphicalRun(
      {
        exitCode: run.status,
        stdout: run.stdout ?? "",
        stderr: run.stderr ?? "",
        error: run.error?.message,
      },
      "Godot graphics initialization probe",
    );
    return { available: result.verdict === "passed", detail: result.summary };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

export function probeGodotEnvironment(options: GodotProbeOptions = {}): {
  godot: AdapterToolProbe;
  exportTemplates: AdapterToolProbe;
  versionMatch: boolean;
  hasGraphicalSession: boolean;
  graphicsDetail: string;
} {
  const godot = probeGodot(options);
  const graphics = probeGraphicalSession(godot, options);
  return {
    ...probeExportTemplates(options, godot),
    hasGraphicalSession: graphics.available,
    graphicsDetail: graphics.detail,
  };
}

function probeExportTemplates(options: GodotProbeOptions, godot = probeGodot(options)) {
  if (
    !options.exportTemplatesDir &&
    !process.env.GODOT_EXPORT_TEMPLATES_DIR &&
    isToolDisabled("godot-export-templates")
  ) {
    return {
      godot,
      exportTemplates: {
        toolId: "godot-export-templates",
        available: false,
        required: false,
        detail: "Resource 'godot-export-templates' is disabled in plugin registry (enabled: false)",
      },
      versionMatch: false,
    };
  }
  // The registry's executable resolver ignores directories, so also read the active directory setting.
  const configured =
    options.exportTemplatesDir || process.env.GODOT_EXPORT_TEMPLATES_DIR
      ? ""
      : resolveRuntimeToolCommand("godot-export-templates", "") ||
        getActiveToolConfig("godot-export-templates")?.command;
  const templatesDir = path.resolve(
    options.exportTemplatesDir ||
      process.env.GODOT_EXPORT_TEMPLATES_DIR ||
      configured ||
      defaultTemplatesDir(),
  );
  const versions = findGodotTemplateVersions(templatesDir);
  const versionMatch = godot.version !== undefined && versions.includes(godot.version);
  const detail = versionMatch
    ? `Found non-empty Godot export templates for '${godot.version}'; the export preset must match an installed platform and architecture`
    : godot.version
      ? `Expected template '${godot.version}', found [${versions.join(", ")}]. Install non-empty export templates under '${templatesDir}'.`
      : "Cannot match export templates without a Godot 4.x version";
  return {
    godot,
    exportTemplates: {
      toolId: "godot-export-templates",
      available: versionMatch,
      required: false,
      resolvedPath: templatesDir,
      version: versionMatch ? godot.version : undefined,
      detail,
    },
    versionMatch,
  };
}

type ExportPreflight = ReturnType<typeof probeExportTemplates>;
type CheckOutcome = Pick<CheckResult, "verdict" | "summary" | "metrics">;
type CheckInput = Parameters<NonNullable<DomainAdapter["runCheck"]>>[0];
type GodotRun = {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  error?: string;
  firstDiagnostic?: string;
  firstGraphicsDiagnostic?: string;
};

const sceneManifest = "godot_scene_manifest";
const checkReport = "godot_check_report";
const mainScene = "scenes/main.tscn";
const mainScript = "scripts/main.gd";
const starterScript = "extends Node3D\n";
const starterScene = `[gd_scene load_steps=3 format=3]

[ext_resource type="Script" path="res://${mainScript}" id="1"]

[sub_resource type="BoxMesh" id="BoxMesh_main"]

[node name="Main" type="Node3D"]
script = ExtResource("1")

[node name="Camera" type="Camera3D" parent="."]
position = Vector3(0, 0, 4)
current = true

[node name="Light" type="DirectionalLight3D" parent="."]
rotation_degrees = Vector3(-30, -30, 0)

[node name="Box" type="MeshInstance3D" parent="."]
mesh = SubResource("BoxMesh_main")
`;

const captureScript = `extends SceneTree

func _initialize() -> void:
	if DisplayServer.get_name() == "headless":
		printerr("Godot started in headless mode")
		quit(1)
		return
	capture.call_deferred()

func capture() -> void:
	var args := OS.get_cmdline_user_args()
	if change_scene_to_file(args[0]) != OK:
		quit(1)
		return
	await RenderingServer.frame_post_draw
	await RenderingServer.frame_post_draw
	var image := root.get_texture().get_image()
	if image == null or image.is_empty():
		printerr("Capture produced no image")
		quit(1)
		return
	quit(0 if image.save_png(args[1]) == OK else 1)
`;

function optionalString(params: Record<string, unknown>, key: string): string | undefined {
  const value = params[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value.trim())
    throw new Error(`'${key}' must be a non-empty string`);
  return value;
}

function workspaceId(project: CreationProject, task: PlanTaskRecord): string {
  return (
    task.workspaceId ??
    project.workspaceRefs.find((ref) => ref.kind === "game")?.workspaceId ??
    "game"
  );
}

function fileHeader(filename: string, size: number): Buffer {
  const handle = fs.openSync(filename, "r");
  try {
    const header = Buffer.alloc(size);
    return header.subarray(0, fs.readSync(handle, header));
  } finally {
    fs.closeSync(handle);
  }
}

function isFile(filename: string): boolean {
  return fs.statSync(filename, { throwIfNoEntry: false })?.isFile() ?? false;
}

function hasGlbMagic(filename: string): boolean {
  return isFile(filename) && fileHeader(filename, 4).toString("ascii") === "glTF";
}

function verifyCapture(filename?: string): CheckOutcome {
  if (!filename || !isFile(filename))
    return { verdict: "failed", summary: "No graphical capture PNG was produced", metrics: {} };
  const png = fileHeader(filename, 33);
  if (
    png.length !== 33 ||
    png.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a" ||
    png.readUInt32BE(8) !== 13 ||
    png.toString("ascii", 12, 16) !== "IHDR"
  ) {
    return { verdict: "failed", summary: "Capture has an invalid PNG header", metrics: {} };
  }
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  return width > 0 && height > 0 && width < 0x80000000 && height < 0x80000000
    ? {
        verdict: "passed",
        summary: `Verified graphical capture PNG (${width} x ${height})`,
        metrics: { width, height },
      }
    : {
        verdict: "failed",
        summary: "Capture has invalid PNG dimensions",
        metrics: { width, height },
      };
}

function unavailable(summary: string): CheckOutcome {
  return { verdict: "unavailable", summary, metrics: {} };
}

function graphicalAvailability(
  godot: AdapterToolProbe,
  options: GodotProbeOptions,
  params: Record<string, unknown>,
): CheckOutcome | undefined {
  if (params.headlessOnly === true)
    return unavailable("Graphical capture requires a graphics display session");
  // With an explicitly enabled display, the actual capture can verify graphics in the target project.
  if (godot.available && options.hasDisplaySession === true && !options.probeGraphicalContext)
    return undefined;
  const probe = probeGraphicalSession(godot, options);
  if (!probe.available) {
    return unavailable(
      probe.detail === noDisplaySession
        ? "Graphical capture unavailable due to a missing graphics display session"
        : probe.detail,
    );
  }
}

function exportReadiness(probe: ExportPreflight): CheckOutcome {
  const { godot, exportTemplates, versionMatch } = probe;
  if (!godot.available) return unavailable(godot.detail);
  if (!exportTemplates.available || !versionMatch) return unavailable(exportTemplates.detail);
  return {
    verdict: "passed",
    summary: `Godot export template preflight passed. ${exportTemplates.detail}`,
    metrics: { version: godot.version, versionMatch },
  };
}

const godotErrorLine =
  /^(?:\s|\x1b\[[0-9;]*m)*(?:(?:SCRIPT|PARSE) ERROR\b|ERROR:|(?:GDScript )?Parse Error\b)/i;
const godotScriptErrorLine =
  /^(?:\s|\x1b\[[0-9;]*m)*(?:(?:SCRIPT|PARSE) ERROR\b|(?:GDScript )?Parse Error\b)/i;
const graphicsStartupErrors = [
  /(?:cannot|could not|unable to|failed to) open (?:the )?(?:x11 )?display|no (?:suitable gpu|display|available video driver)/i,
  /(?:unable|failed) to initialize (?:the )?video driver|display\s*server.*(?:fail|unavailable)/i,
  /(?:vulkan|open\s*gl|egl).*(?:fail|error|unavailable|not supported)|(?:fail|error|cannot|unable).*(?:vulkan|open\s*gl|egl)/i,
  /headless.*(?:error|fail|only|mode|display)|(?:error|fail).*headless|\bdummy renderer\b/i,
];

function graphicsDiagnostic(output: string): string | undefined {
  return output
    .split(/\r?\n/)
    .find(
      (line) =>
        !godotScriptErrorLine.test(line) &&
        graphicsStartupErrors.some((pattern) => pattern.test(line)),
    )
    ?.trim();
}

function summarizeGraphicalRun(run: GodotRun, action: string): CheckOutcome {
  const diagnostic =
    run.firstGraphicsDiagnostic ?? graphicsDiagnostic(`${run.stdout}\n${run.stderr}`);
  return diagnostic
    ? unavailable(`Godot graphics initialization unavailable: ${diagnostic}`)
    : summarizeRun(run, action);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function summarizeRun(run: GodotRun, action: string): CheckOutcome {
  const diagnostics = `${run.stdout}\n${run.stderr}`;
  const errors = diagnostics.split(/\r?\n/).filter((line) => godotErrorLine.test(line));
  if (run.firstDiagnostic && !errors.includes(run.firstDiagnostic))
    errors.unshift(run.firstDiagnostic);
  const verdict = run.exitCode === 0 && !run.error && errors.length === 0 ? "passed" : "failed";
  const summary =
    verdict === "passed"
      ? `${action} completed successfully`
      : `${action} failed: ${run.error ?? errors[0]?.trim() ?? `exit code ${run.exitCode}`}`;
  return { verdict, summary, metrics: { ...run, errors } };
}

function runGodot(
  command: string,
  args: string[],
  signal: AbortSignal,
  graphical = false,
): Promise<GodotRun> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const invocation = resolveGodotSpawn(command, args);
    const child = spawn(invocation.file, invocation.args, {
      signal,
      windowsHide: true,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let error: string | undefined;
    let firstDiagnostic: string | undefined;
    let firstGraphicsDiagnostic: string | undefined;
    const append = (output: string, chunk: string) => {
      const combined = output + chunk;
      if (graphical) firstGraphicsDiagnostic ??= graphicsDiagnostic(combined);
      if (!firstDiagnostic)
        firstDiagnostic = combined.split(/\r?\n/).find((line) => godotErrorLine.test(line));
      return combined.slice(-256_000);
    };
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout = append(stdout, chunk);
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr = append(stderr, chunk);
    });
    child.on("error", (cause) => {
      error = cause.message;
    });
    child.on("close", (exitCode) => {
      if (signal.aborted) reject(signal.reason);
      else resolve({ exitCode, stdout, stderr, error, firstDiagnostic, firstGraphicsDiagnostic });
    });
  });
}

function testScriptArgs(root: string, params: Record<string, unknown>): string[] | undefined {
  const script = optionalString(params, "testScript");
  if (!script) return undefined;
  const filename = resolveGamePath(root, script.replace(/^res:\/\//, ""));
  if (!isFile(filename)) throw new Error(`Godot test script '${script}' does not exist`);
  return ["--headless", "--path", root, "--script", filename];
}

function lintWorkspace(root: string): CheckOutcome {
  const errors: string[] = [];
  const state = readGameWorkspace(root);
  if (!state) errors.push("Missing workspace.json");
  const configPath = resolveGamePath(root, "project.godot");
  const config = isFile(configPath) ? fs.readFileSync(configPath, "utf8") : "";
  const preamble = config.split(/^\s*\[/m, 1)[0] ?? "";
  if (!/^\s*config_version\s*=\s*5\s*(?:;[^\r\n]*)?$/m.test(preamble)) {
    errors.push("project.godot must declare config_version=5");
  }
  function verifyFile(resource: string, source: string): string | undefined {
    try {
      const filename = resolveGamePath(root, resource.replace(/^res:\/\//, ""));
      if (isFile(filename)) {
        if (/\.glb$/i.test(filename) && !hasGlbMagic(filename))
          errors.push(`${source}: '${resource}' has invalid GLB magic`);
        return filename;
      }
      errors.push(`${source}: '${resource}' does not exist`);
    } catch (error) {
      errors.push(`${source}: ${String(error)}`);
    }
    return undefined;
  }
  const scenes = new Set(state?.scenes ?? []);
  if (state?.mainScene) scenes.add(state.mainScene);
  const scenesDir = resolveGamePath(root, "scenes");
  if (fs.statSync(scenesDir, { throwIfNoEntry: false })?.isDirectory()) {
    for (const entry of fs.readdirSync(scenesDir, { recursive: true, withFileTypes: true })) {
      if (entry.isFile() && /\.tscn$/i.test(entry.name)) {
        scenes.add(
          path.relative(root, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"),
        );
      }
    }
  }
  const application = config
    .split(/^\s*\[application\]\s*(?:;[^\r\n]*)?$/m)[1]
    ?.split(/^\s*\[/m, 1)[0];
  const declaredMain = application?.match(/^\s*run\/main_scene\s*=\s*("(?:[^"\\]|\\.)*")/m)?.[1];
  if (declaredMain) {
    const resource = JSON.parse(declaredMain) as string;
    // UID-based configuration can be backed by the explicit scene recorded in workspace.json.
    if (!resource.startsWith("uid://") || !state?.mainScene)
      scenes.add(resource.replace(/^res:\/\//, ""));
  }
  for (const scene of scenes) {
    const filename = verifyFile(scene, "Scene");
    if (!filename || !/\.tscn$/i.test(filename)) continue;
    const source = fs.readFileSync(filename, "utf8");
    for (const match of source.matchAll(
      /^\s*\[ext_resource\b[^\r\n]*?\bpath\s*=\s*("(?:[^"\\]|\\.)*\.glb")/gim,
    )) {
      verifyFile(JSON.parse(match[1]!) as string, scene);
    }
  }
  for (const asset of state?.assets ?? []) verifyFile(asset.relativePath, "Asset");
  return {
    verdict: errors.length ? "failed" : "passed",
    summary: errors.length
      ? errors.join(". ")
      : "Godot 4 workspace configuration and declared resources are valid",
    metrics: { errors, sceneCount: scenes.size, assetCount: state?.assets.length ?? 0 },
  };
}

function stageFile(root: string, relativePath: string, content: string | Buffer): void {
  atomicWritePlatformFile(root, resolveGamePath(root, relativePath), content);
}

function stageJson(root: string, relativePath: string, value: unknown): void {
  stageFile(root, relativePath, `${JSON.stringify(value, null, 2)}\n`);
}

function output(stagedRelativePath: string, kind: string, mimeType?: string): StagedOutputFile {
  return {
    stagedRelativePath,
    filename: path.posix.basename(stagedRelativePath),
    kind,
    mimeType,
    metadata: {},
  };
}

function submission(
  context: AdapterTaskContext,
  summary: string,
  outputs: StagedOutputFile[],
  patches: DomainPatchOperation[] = [],
): AdapterTaskExecutionResult {
  return {
    submission: {
      taskId: context.task.id,
      attemptId: context.attempt.attemptId,
      summary,
      outputs,
      patches,
      selfChecks: [],
    },
  };
}

function filenameOnly(name: string, ext?: string): string {
  if (
    !/^[A-Za-z0-9_][A-Za-z0-9_. -]{0,159}$/.test(name) ||
    (ext && path.extname(name).toLowerCase() !== ext)
  ) {
    throw new Error(`Invalid Godot output filename '${name}'${ext ? ` (expected ${ext})` : ""}`);
  }
  return name;
}

export class GameDomainAdapter implements DomainAdapter {
  readonly id = "game-godot";
  readonly workspaceKind = "game" as const;

  constructor(
    private readonly deps: { repoRoot: string; dataRoot: string; probeOptions?: GodotProbeOptions },
  ) {}

  probe(request?: AdapterProbeOptions): AdapterEnvironmentProbe {
    const requiredTools = request?.requiredTools;
    const needs = (toolId: string) => requiredTools === undefined || requiredTools.includes(toolId);
    const options = this.deps.probeOptions ?? {};
    const godot =
      needs("godot") || needs("godot-export-templates") || needs("godot-graphics-session")
        ? probeGodot(options)
        : {
            toolId: "godot",
            required: false,
            available: false,
            detail: "Not probed for this task",
          };
    const templates = needs("godot-export-templates")
      ? probeExportTemplates(options, godot).exportTemplates
      : {
          toolId: "godot-export-templates",
          required: false,
          available: false,
          detail: "Not probed for this task",
        };
    const graphics = needs("godot-graphics-session")
      ? probeGraphicalSession(godot, options)
      : { available: false, detail: "Graphics context not probed for this task" };
    return {
      adapterId: this.id,
      workspaceKind: this.workspaceKind,
      available: true,
      tools: [
        godot,
        templates,
        {
          toolId: "godot-graphics-session",
          required: false,
          available: graphics.available,
          detail: graphics.detail,
        },
      ],
      capabilities: this.capabilities(),
      notes:
        "Scaffolding, GLB asset import, GDScript authoring, and static workspace lint run locally without Godot.",
    };
  }

  capabilities(): CapabilityDeclaration[] {
    const items: Array<[string, string, string[], string[], boolean]> = [
      ["scaffold", "Scaffold a Godot 4 project and starter scene.", [sceneManifest], [], true],
      [
        "import_asset",
        "Package an immutable GLB and register its Godot scene.",
        [sceneManifest, "godot_scene"],
        [],
        true,
      ],
      [
        "write_script",
        "Stage and register a GDScript source file after a static header check.",
        ["godot_script"],
        [],
        true,
      ],
      [
        "headless_check",
        "Run Godot's headless asset import and optional test script.",
        [checkReport],
        ["godot"],
        false,
      ],
      [
        "visual_capture",
        "Capture a rendered PNG in a graphical Godot session.",
        ["image"],
        ["godot", "godot-graphics-session"],
        false,
      ],
      [
        "export",
        "Export a Godot package using an exact version match for export templates.",
        ["godot_export"],
        ["godot", "godot-export-templates"],
        false,
      ],
    ];
    return items.map(([name, description, outputKinds, requiredTools, mutatesWorkspace]) => ({
      capability: `game.godot.${name}`,
      adapterId: this.id,
      workspaceKind: this.workspaceKind,
      description,
      outputKinds,
      requiredTools,
      optionalTools: [],
      mutatesWorkspace,
      requiredWriteClaims: mutatesWorkspace
        ? [workspaceClaimKey("{{projectId}}", "game", "{{workspaceId}}")]
        : [],
      supportsWorkers: false,
    }));
  }

  resolveRequiredWriteClaims(project: CreationProject, task: PlanTaskRecord): string[] {
    const { capability, parameters } = task;
    if (
      !this.capabilities().some(
        (entry) => entry.capability === capability && entry.mutatesWorkspace,
      )
    )
      return [];
    const claims = [workspaceClaimKey(project.id, this.workspaceKind, workspaceId(project, task))];
    const target = [
      parameters.sceneName,
      parameters.scene,
      capability === "game.godot.scaffold" ? mainScene : undefined,
      capability === "game.godot.import_asset" ? parameters.filename : undefined,
    ].find((value): value is string => typeof value === "string" && value.trim().length > 0);
    if (!target) return claims;
    const slug = path.posix
      .basename(target.trim().replaceAll("\\", "/"))
      .replace(/\.(?:tscn|scn|glb)$/i, "")
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .slice(0, 149);
    if (slug) claims.push(`game:scene:${slug}`);
    return claims;
  }

  getCheckScope(checkerId: string): CheckScope {
    switch (checkerId) {
      case "game.godot.workspace_lint":
      case "game.godot.headless_check":
      case "game.godot.visual_capture":
        return "workspace";
      default:
        return "artifact";
    }
  }

  async executeTask(context: AdapterTaskContext): Promise<AdapterTaskExecutionResult> {
    context.signal.throwIfAborted();
    const id = workspaceId(context.project, context.task);
    const root = resolveGameWorkspace(this.deps.dataRoot, context.project.id, id);
    const staging = path.resolve(context.stagingDir);
    const { capability } = context.task;
    const patch = (payload: GodotProjectPatch, summary: string): DomainPatchOperation => ({
      workspaceKind: this.workspaceKind,
      workspaceId: id,
      patchKind: "godot_project_patch",
      baseRevision: readGameWorkspace(root)?.revision ?? 1,
      payload,
      summary,
    });
    switch (capability) {
      case "game.godot.scaffold":
        return this.scaffold(context, staging, root, patch);
      case "game.godot.import_asset":
        return this.importAsset(context, staging, patch);
      case "game.godot.write_script":
        return this.writeScript(context, staging, patch);
      case "game.godot.headless_check":
        return this.headlessCheck(context, root, staging);
      case "game.godot.visual_capture":
        return this.visualCapture(context, root, staging);
      case "game.godot.export":
        return this.exportProject(context, root, staging);
      default:
        throw new Error(`Unsupported Godot capability '${capability}'`);
    }
  }

  async runCheck(input: CheckInput): Promise<Omit<CheckResult, "id" | "createdAt">> {
    const params = input.params ?? {};
    const { project, task, attempt, checkerId } = input;
    let result: CheckOutcome;
    try {
      switch (checkerId) {
        case "game.godot.headless_check":
        case "game.godot.visual_capture":
        case "game.godot.workspace_lint": {
          const root = input.workspaceRootOverride
            ? path.resolve(input.workspaceRootOverride)
            : resolveGameWorkspace(this.deps.dataRoot, project.id, workspaceId(project, task));
          if (checkerId === "game.godot.headless_check") {
            result = this.runHeadlessChecker(root, params);
          } else if (checkerId === "game.godot.visual_capture") {
            result = await this.runVisualChecker(input, root, params);
          } else {
            result = lintWorkspace(root);
          }
          break;
        }
        case "game.godot.export_readiness":
          result = exportReadiness(probeExportTemplates(this.deps.probeOptions ?? {}));
          break;
        default:
          throw new Error(`Unsupported Godot checker '${checkerId}'`);
      }
    } catch (error) {
      result = {
        verdict: "failed",
        summary: errorMessage(error),
        metrics: {},
      };
    }
    return {
      projectId: project.id,
      planId: task.planId,
      taskId: task.id,
      attemptId: attempt.attemptId,
      checkerId,
      kind: "automatic",
      blocking: true,
      evidence: [],
      ...result,
      summary: result.summary.slice(0, 600),
    };
  }

  private scaffold(
    context: AdapterTaskContext,
    staging: string,
    root: string,
    makePatch: (payload: GodotProjectPatch, summary: string) => DomainPatchOperation,
  ) {
    const state = readGameWorkspace(root);
    const main = state?.mainScene ?? mainScene;
    const configPath = resolveGamePath(root, "project.godot");
    const config = buildGodotProjectConfig(
      context.project.name,
      {
        mainScene: main,
        autoloads: state?.autoloads ?? {},
        inputActions: state?.inputActions ?? {},
      },
      isFile(configPath) ? fs.readFileSync(configPath, "utf8") : undefined,
    );
    const files = [
      { relativePath: mainScene, content: starterScene },
      { relativePath: mainScript, content: starterScript },
    ];
    const writeFiles = files.filter(
      ({ relativePath }) => !isFile(resolveGamePath(root, relativePath)),
    );
    stageFile(staging, "project.godot", config);
    for (const { relativePath, content } of files) {
      const source = resolveGamePath(root, relativePath);
      stageFile(staging, relativePath, isFile(source) ? fs.readFileSync(source) : content);
    }
    const manifest = "scene-manifest.json";
    stageJson(staging, manifest, {
      schemaVersion: 1,
      engine: "godot4",
      mainScene: main,
      scenes: [mainScene],
      scripts: [mainScript],
      assets: [],
    });
    const summary = "Scaffolded Godot 4 project";
    return submission(
      context,
      summary,
      [output(manifest, sceneManifest, "application/json")],
      [
        makePatch(
          {
            mainScene: main,
            registerScenes: [mainScene],
            registerScripts: [mainScript],
            writeFiles,
          },
          summary,
        ),
      ],
    );
  }

  private importAsset(
    context: AdapterTaskContext,
    staging: string,
    makePatch: (payload: GodotProjectPatch, summary: string) => DomainPatchOperation,
  ) {
    const params = context.task.parameters;
    const key = optionalString(params, "inputKey");
    const input = key
      ? Object.hasOwn(context.inputArtifacts, key)
        ? context.inputArtifacts[key]
        : undefined
      : Object.values(context.inputArtifacts).find((artifact) => /\.glb$/i.test(artifact.filename));
    if (!input) throw new Error("Godot asset import requires a GLB input artifact");
    const filename = filenameOnly(optionalString(params, "filename") ?? input.filename, ".glb");
    const bytes = fs.readFileSync(input.stagedInputPath);
    if (sha256Buffer(bytes) !== input.sha256)
      throw new Error(`Immutable input artifact '${input.artifactId}' failed its SHA-256 check`);
    if (bytes.subarray(0, 4).toString("ascii") !== "glTF")
      throw new Error(`Input '${input.filename}' has invalid GLB magic`);
    const relativePath = `assets/models/${filename}`;
    const sceneName = filenameOnly(
      optionalString(params, "sceneName") ?? path.parse(filename).name,
    );
    const scenePath = `scenes/${sceneName.endsWith(".tscn") ? sceneName : `${sceneName}.tscn`}`;
    const nodeName = path.posix.parse(scenePath).name.replace(/[^\w -]/g, "_");
    const scene = `[gd_scene load_steps=2 format=3]\n\n[ext_resource type="PackedScene" path="res://${relativePath}" id="1_model"]\n\n[node name="${nodeName}" instance=ExtResource("1_model")]\n`;
    const asset = { artifactId: input.artifactId, relativePath, kind: input.kind };
    const manifest = "scene-manifest.json";
    stageFile(staging, relativePath, bytes);
    stageFile(staging, scenePath, scene);
    stageJson(staging, manifest, {
      schemaVersion: 1,
      engine: "godot4",
      scenes: [scenePath],
      assets: [asset],
    });
    const summary = `Imported Godot model '${filename}'`;
    return submission(
      context,
      summary,
      [
        output(manifest, sceneManifest, "application/json"),
        output(scenePath, "godot_scene", "text/plain"),
      ],
      [
        makePatch(
          {
            registerAssets: [asset],
            registerScenes: [scenePath],
            writeFiles: [
              { relativePath, content: bytes.toString("base64"), encoding: "base64" },
              { relativePath: scenePath, content: scene },
            ],
          },
          summary,
        ),
      ],
    );
  }

  private writeScript(
    context: AdapterTaskContext,
    staging: string,
    makePatch: (payload: GodotProjectPatch, summary: string) => DomainPatchOperation,
  ) {
    const params = context.task.parameters;
    const name = optionalString(params, "name") ?? optionalString(params, "filename") ?? "main";
    const filename = filenameOnly(/\.gd$/i.test(name) ? name : `${name}.gd`, ".gd");
    const content = optionalString(params, "content") ?? optionalString(params, "script");
    const body = content
      ?.split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith("#"));
    const header = body?.find(
      (line) => !/^@tool(?:\s*#.*)?$/.test(line) && !/^@icon\("[^"\r\n]+"\)(?:\s*#.*)?$/.test(line),
    );
    const type = '(?:[A-Za-z_]\\w*(?:\\.[A-Za-z_]\\w*)*|"[^"\\r\\n]+")';
    const declaration = new RegExp(
      `^(?:extends\\s+${type}|class_name\\s+[A-Za-z_]\\w*(?:\\s+extends\\s+${type})?)\\s*(?:#.*)?$`,
    );
    if (!content || !header || !declaration.test(header)) {
      throw new Error("GDScript requires a valid 'extends' or 'class_name' header");
    }
    const relativePath = `scripts/${filename}`;
    stageFile(staging, relativePath, content);
    const summary = `Staged GDScript '${filename}'`;
    return submission(
      context,
      summary,
      [output(relativePath, "godot_script", "text/plain")],
      [
        makePatch(
          { registerScripts: [relativePath], writeFiles: [{ relativePath, content }] },
          summary,
        ),
      ],
    );
  }

  private async headlessCheck(context: AdapterTaskContext, root: string, staging: string) {
    const godot = probeGodot(this.deps.probeOptions ?? {});
    const report = "godot-headless-check.json";
    if (!godot.available || !godot.resolvedPath) {
      stageJson(staging, report, unavailable(godot.detail));
      throw new Error(godot.detail);
    }
    const signal = AbortSignal.any([
      context.signal,
      AbortSignal.timeout((context.task.budget?.timeoutSec ?? 300) * 1000),
    ]);
    const script = testScriptArgs(root, context.task.parameters);
    const imported = summarizeRun(
      await runGodot(godot.resolvedPath, ["--headless", "--path", root, "--import"], signal),
      "Godot headless import",
    );
    const checked =
      imported.verdict === "passed" && script
        ? summarizeRun(
            await runGodot(godot.resolvedPath, script, signal),
            "Godot headless test script",
          )
        : undefined;
    const result = checked ?? imported;
    stageJson(staging, report, {
      verdict: result.verdict,
      summary: result.summary,
      import: imported,
      script: checked,
    });
    if (result.verdict !== "passed") throw new Error(result.summary);
    return submission(context, result.summary, [output(report, checkReport, "application/json")]);
  }

  private runHeadlessChecker(root: string, params: Record<string, unknown>): CheckOutcome {
    const godot = probeGodot(this.deps.probeOptions ?? {});
    if (!godot.available || !godot.resolvedPath) return unavailable(godot.detail);
    const customArgs = params.args;
    let args = testScriptArgs(root, params) ?? ["--headless", "--path", root, "--quit-after", "1"];
    if (customArgs !== undefined) {
      if (
        !Array.isArray(customArgs) ||
        !customArgs.every((arg): arg is string => typeof arg === "string")
      )
        throw new Error("Godot checker 'args' must be an array of strings");
      const separator = customArgs.indexOf("--");
      const flags = separator < 0 ? customArgs : customArgs.slice(0, separator);
      if (flags.some((arg) => ["--version", "--help", "-h", "-?"].includes(arg))) {
        throw new Error("Godot checker arguments must run a project check");
      }
      const pathIndex = flags.indexOf("--path");
      if (
        pathIndex >= 0 &&
        (flags.lastIndexOf("--path") !== pathIndex ||
          path.resolve(flags[pathIndex + 1] ?? "") !== root)
      ) {
        throw new Error("Godot checker --path must refer to the game workspace");
      }
      args = flags.includes("--headless") ? customArgs : ["--headless", ...customArgs];
      if (pathIndex < 0) args = ["--path", root, ...args];
    }
    const invocation = resolveGodotSpawn(godot.resolvedPath, args);
    const run = spawnSync(invocation.file, invocation.args, {
      encoding: "utf8",
      windowsHide: true,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
      timeout: 30_000,
    });
    return summarizeRun(
      {
        exitCode: run.status,
        stdout: run.stdout ?? "",
        stderr: run.stderr ?? "",
        error: run.error?.message,
      },
      "Godot headless check",
    );
  }

  private async runVisualChecker(
    input: CheckInput,
    root: string,
    params: Record<string, unknown>,
  ): Promise<CheckOutcome> {
    const options = this.deps.probeOptions ?? {};
    const godot = probeGodot(options);
    const availability = graphicalAvailability(godot, options, params);
    if (availability) return availability;
    const { task, artifactPath } = input;
    if (
      !input.workspaceRootOverride &&
      artifactPath &&
      (task.outputSpec?.kind === "image" || /\.png$/i.test(artifactPath))
    ) {
      // A supplied image still needs a verified graphics context when the display was forced on.
      if (options.hasDisplaySession === true && !options.probeGraphicalContext) {
        const graphics = probeGraphicalSession(godot, options);
        if (!graphics.available) return unavailable(graphics.detail);
      }
      return verifyCapture(artifactPath);
    }
    const staging = fs.mkdtempSync(path.join(os.tmpdir(), "videocreator-godot-capture-"));
    try {
      return await this.captureScene(
        godot.resolvedPath!,
        root,
        staging,
        optionalString(params, "scene") ?? optionalString(task.parameters, "scene"),
        AbortSignal.timeout(30_000),
      );
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }
  }

  private async visualCapture(context: AdapterTaskContext, root: string, staging: string) {
    const params = context.task.parameters;
    const options = this.deps.probeOptions ?? {};
    const godot = probeGodot(options);
    const availability = graphicalAvailability(godot, options, params);
    if (availability) throw new Error(availability.summary);
    const signal = AbortSignal.any([
      context.signal,
      AbortSignal.timeout((context.task.budget?.timeoutSec ?? 300) * 1000),
    ]);
    const result = await this.captureScene(
      godot.resolvedPath!,
      root,
      staging,
      optionalString(params, "scene"),
      signal,
    );
    if (result.verdict !== "passed") throw new Error(result.summary);
    return submission(context, result.summary, [output("capture.png", "image", "image/png")]);
  }

  private async captureScene(
    command: string,
    root: string,
    staging: string,
    targetScene: string | undefined,
    signal: AbortSignal,
  ): Promise<CheckOutcome> {
    const scene = targetScene ?? readGameWorkspace(root)?.mainScene ?? mainScene;
    const scenePath = resolveGamePath(root, scene.replace(/^res:\/\//, ""));
    if (!isFile(scenePath)) throw new Error(`Capture scene '${scene}' does not exist`);
    const resource = `res://${path.relative(root, scenePath).split(path.sep).join("/")}`;
    const capture = resolveGamePath(staging, "capture.png");
    if (fs.existsSync(capture)) throw new Error("Capture output already exists in this attempt");
    const driver = "capture-driver.gd";
    stageFile(staging, driver, captureScript);
    const run = await runGodot(
      command,
      ["--path", root, "--script", resolveGamePath(staging, driver), "--", resource, capture],
      signal,
      true,
    );
    const completed = summarizeGraphicalRun(run, "Godot graphical capture");
    return completed.verdict === "passed" ? verifyCapture(capture) : completed;
  }

  private async exportProject(context: AdapterTaskContext, root: string, staging: string) {
    const probe = probeExportTemplates(this.deps.probeOptions ?? {});
    const readiness = exportReadiness(probe);
    if (readiness.verdict !== "passed") throw new Error(readiness.summary);
    const params = context.task.parameters;
    const preset = optionalString(params, "preset");
    const filename = optionalString(params, "filename");
    if (!preset || !filename) throw new Error("Godot export requires a preset and output filename");
    if (/[\r\n\0]/.test(preset) || preset.length > 120) {
      throw new Error(`Invalid Godot export preset '${preset}'`);
    }
    const safeFilename = filenameOnly(filename);
    const target = resolveGamePath(staging, safeFilename);
    fs.mkdirSync(staging, { recursive: true });
    if (fs.existsSync(target)) throw new Error("Export output already exists in this attempt");
    const signal = AbortSignal.any([
      context.signal,
      AbortSignal.timeout((context.task.budget?.timeoutSec ?? 300) * 1000),
    ]);
    const run = await runGodot(
      probe.godot.resolvedPath!,
      ["--headless", "--path", root, "--export-release", preset, target],
      signal,
    );
    const result = summarizeRun(run, "Godot export");
    if (result.verdict !== "passed") throw new Error(result.summary);
    if (!isFile(target) || fs.statSync(target).size === 0)
      throw new Error("Godot export did not produce a package");
    return submission(context, result.summary, [
      output(safeFilename, "godot_export", "application/octet-stream"),
    ]);
  }
}
