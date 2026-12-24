import fs from "node:fs";
import path from "node:path";
import {
  isToolDisabled,
  normalizeGodotVersion,
  ResourceDisabledError,
} from "../../../platform/config/index.js";
import type {
  AdapterEnvironmentProbe,
  AdapterProbeOptions,
  AdapterTaskContext,
  AdapterTaskExecutionResult,
  CapabilityDeclaration,
  CheckResult,
  CheckScope,
  CreationProject,
  DomainAdapter,
  DomainPatchOperation,
  PlanTaskRecord,
  StagedOutputFile,
} from "../../../platform/contracts/index.js";
import { sha256Buffer } from "../../../platform/core/hash.js";
import { atomicWritePlatformFile } from "../../../platform/core/paths.js";
import { workspaceClaimKey } from "../../../platform/core/workspaceRegistry.js";
import { dispatchPlatformVisualReview } from "../../../platform/orchestration/index.js";
import {
  buildGodotProjectConfig,
  type GodotProjectPatch,
  isFile,
  readGameWorkspace,
  resolveGamePath,
  resolveGameWorkspace,
  validateGodotScriptSource,
  validateGodotWorkspace,
} from "./gameWorkspace.js";
import {
  buildGameDeliveryReport,
  checkGameExportReadiness,
  exportGameProject,
  findLatestPersistedCaptures,
  type GodotRuntimeProbeOptions,
  probeGodotViaDriver,
  runGameHeadlessCheck,
  runGameVisualCapture,
  starterSceneForDimension,
  starterScriptForDimension,
} from "./shared/gameService.js";
import { validateGamePatchFiles } from "./shared/gdscriptSandbox.js";

export type GodotProbeOptions = GodotRuntimeProbeOptions;
export { normalizeGodotVersion };

export function probeGodotEnvironment(options: GodotProbeOptions = {}) {
  return probeGodotViaDriver(options);
}

type CheckOutcome = Pick<CheckResult, "verdict" | "summary" | "metrics">;
type CheckInput = Parameters<NonNullable<DomainAdapter["runCheck"]>>[0];

const sceneManifest = "godot_scene_manifest";
const checkReport = "godot_check_report";
const mainScene = "scenes/main.tscn";
const mainScript = "scripts/main.gd";

function optionalString(params: Record<string, unknown>, key: string): string | undefined {
  const value = params[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`'${key}' must be a non-empty string`);
  }
  return value;
}

function workspaceId(project: CreationProject, task: PlanTaskRecord): string {
  return (
    task.workspaceId ??
    project.workspaceRefs.find((ref) => ref.kind === "game")?.workspaceId ??
    "game"
  );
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

  private isDisabled(): boolean {
    return !this.deps.probeOptions?.godotCommand && isToolDisabled("godot");
  }

  private assertEngineEnabled(): void {
    if (this.isDisabled()) {
      throw new ResourceDisabledError("gameTools", "godot");
    }
  }

  probe(request?: AdapterProbeOptions): AdapterEnvironmentProbe {
    if (this.isDisabled()) {
      return {
        adapterId: this.id,
        workspaceKind: this.workspaceKind,
        available: false,
        tools: [
          {
            toolId: "godot",
            required: false,
            available: false,
            detail: "Resource 'godot' is disabled in plugin registry (enabled: false)",
          },
          {
            toolId: "godot-export-templates",
            required: false,
            available: false,
            detail: "Disabled because parent engine 'godot' is disabled in plugin registry",
          },
          {
            toolId: "godot-graphics-session",
            required: false,
            available: false,
            detail: "Disabled because parent engine 'godot' is disabled in plugin registry",
          },
        ],
        capabilities: this.capabilities(),
        notes: "Resource 'godot' is disabled in plugin registry (enabled: false).",
      };
    }

    const requiredTools = request?.requiredTools;
    const needs = (toolId: string) => requiredTools === undefined || requiredTools.includes(toolId);
    const options = this.deps.probeOptions ?? {};
    const needGodot =
      needs("godot") || needs("godot-export-templates") || needs("godot-graphics-session");
    const needGraphics = needs("godot-graphics-session");
    const probed = needGodot
      ? probeGodotViaDriver(
          needGraphics
            ? options
            : { ...options, hasDisplaySession: false, probeGraphicalContext: undefined },
        )
      : undefined;

    const godot = probed?.godot ?? {
      toolId: "godot",
      required: false,
      available: false,
      detail: "Not probed for this task",
    };
    const templates =
      needs("godot-export-templates") && probed
        ? probed.exportTemplates
        : {
            toolId: "godot-export-templates",
            required: false,
            available: false,
            detail: "Not probed for this task",
          };
    const graphics =
      needGraphics && probed
        ? { available: probed.hasGraphicalSession, detail: probed.graphicsDetail }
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
        "Scaffolding, multi-type asset import, GDScript/scene authoring, and static workspace lint run locally without Godot.",
    };
  }

  capabilities(): CapabilityDeclaration[] {
    const items: Array<[string, string, string[], string[], boolean, boolean]> = [
      [
        "scaffold",
        "Scaffold a Godot 4 project and starter scene.",
        [sceneManifest],
        [],
        true,
        false,
      ],
      [
        "import_asset",
        "Package verified multi-type assets and register scenes.",
        [sceneManifest, "godot_scene"],
        [],
        true,
        false,
      ],
      [
        "write_script",
        "Stage and register a sandbox-checked GDScript file.",
        ["godot_script"],
        [],
        true,
        true,
      ],
      [
        "author_scene",
        "Stage and register Godot .tscn scenes, .tres resources, or .gdshader files.",
        ["godot_scene", sceneManifest],
        [],
        true,
        true,
      ],
      [
        "headless_check",
        "Run Godot's headless asset import and optional test script.",
        [checkReport],
        ["godot"],
        false,
        false,
      ],
      [
        "visual_capture",
        "Capture a persisted rendered PNG in a graphical Godot session.",
        ["image"],
        ["godot", "godot-graphics-session"],
        false,
        false,
      ],
      [
        "visual_review",
        "Dispatch multimodal visual review over persisted captures.",
        ["visual_review_report"],
        [],
        false,
        false,
      ],
      [
        "export",
        "Export a Godot package using version-matched export templates.",
        ["godot_export"],
        ["godot", "godot-export-templates"],
        false,
        false,
      ],
      [
        "report",
        "Build a SHA-256 verified game delivery report package.",
        ["game_report"],
        [],
        false,
        false,
      ],
    ];
    return items.map(
      ([name, description, outputKinds, requiredTools, mutatesWorkspace, supportsWorkers]) => ({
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
        supportsWorkers,
      }),
    );
  }

  resolveRequiredWriteClaims(project: CreationProject, task: PlanTaskRecord): string[] {
    const { capability, parameters } = task;
    if (
      !this.capabilities().some(
        (entry) => entry.capability === capability && entry.mutatesWorkspace,
      )
    ) {
      return [];
    }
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
    this.assertEngineEnabled();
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
      case "game.godot.author_scene":
        return this.authorScene(context, staging, patch);
      case "game.godot.headless_check":
        return this.headlessCheck(context, root, staging);
      case "game.godot.visual_capture":
        return this.visualCapture(context, root, staging);
      case "game.godot.visual_review":
        return this.visualReview(context, root, staging);
      case "game.godot.export":
        return this.exportProject(context, root, staging);
      case "game.godot.report":
        return this.buildReport(context, root, staging);
      default:
        throw new Error(`Unsupported Godot capability '${capability}'`);
    }
  }

  async runCheck(input: CheckInput): Promise<Omit<CheckResult, "id" | "createdAt">> {
    this.assertEngineEnabled();
    const params = input.params ?? {};
    const { project, task, attempt, checkerId } = input;
    let result: CheckOutcome;
    try {
      switch (checkerId) {
        case "game.godot.headless_check": {
          const root = input.workspaceRootOverride
            ? path.resolve(input.workspaceRootOverride)
            : resolveGameWorkspace(this.deps.dataRoot, project.id, workspaceId(project, task));
          const customArgs = Array.isArray(params.args)
            ? params.args.filter((arg): arg is string => typeof arg === "string")
            : undefined;
          const run = await runGameHeadlessCheck({
            projectRoot: root,
            repoRoot: this.deps.repoRoot,
            testScript: optionalString(params, "testScript"),
            customArgs,
            quitAfter: typeof params.quitAfter === "number" ? params.quitAfter : undefined,
            timeoutMs: 30_000,
            probeOptions: this.deps.probeOptions,
          });
          result = run.outcome;
          break;
        }
        case "game.godot.visual_capture": {
          const root = input.workspaceRootOverride
            ? path.resolve(input.workspaceRootOverride)
            : resolveGameWorkspace(this.deps.dataRoot, project.id, workspaceId(project, task));
          const run = await runGameVisualCapture({
            projectRoot: root,
            repoRoot: this.deps.repoRoot,
            scene: optionalString(params, "scene") ?? optionalString(task.parameters, "scene"),
            headlessOnly: params.headlessOnly === true,
            probeOptions: this.deps.probeOptions,
          });
          result = {
            verdict: run.capture.verdict,
            summary: run.capture.summary,
            metrics: {
              ...run.capture.metrics,
              ...(run.capture.capturePath ? { capturePath: run.capture.capturePath } : {}),
            },
          };
          break;
        }
        case "game.godot.workspace_lint": {
          const root = input.workspaceRootOverride
            ? path.resolve(input.workspaceRootOverride)
            : resolveGameWorkspace(this.deps.dataRoot, project.id, workspaceId(project, task));
          result = validateGodotWorkspace(root);
          break;
        }
        case "game.godot.export_readiness": {
          const root = input.workspaceRootOverride
            ? path.resolve(input.workspaceRootOverride)
            : resolveGameWorkspace(this.deps.dataRoot, project.id, workspaceId(project, task));
          result = checkGameExportReadiness({
            projectRoot: fs.existsSync(root) ? root : undefined,
            preset: optionalString(params, "preset"),
            probeOptions: this.deps.probeOptions,
          });
          break;
        }
        default:
          throw new Error(`Unsupported Godot checker '${checkerId}'`);
      }
    } catch (error) {
      result = {
        verdict: "failed",
        summary: error instanceof Error ? error.message : String(error),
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
    const dimension =
      context.task.parameters.dimension === "2d" || state?.dimension === "2d" ? "2d" : "3d";
    const main = state?.mainScene ?? mainScene;
    const configPath = resolveGamePath(root, "project.godot");
    const config = buildGodotProjectConfig(
      context.project.name,
      {
        mainScene: main,
        autoloads: state?.autoloads ?? {},
        inputActions: state?.inputActions ?? {},
        dimension,
      },
      isFile(configPath) ? fs.readFileSync(configPath, "utf8") : undefined,
    );
    const files = [
      { relativePath: mainScene, content: starterSceneForDimension(dimension, mainScript) },
      { relativePath: mainScript, content: starterScriptForDimension(dimension) },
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
      dimension,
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
            dimension,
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
    if (sha256Buffer(bytes) !== input.sha256) {
      throw new Error(`Immutable input artifact '${input.artifactId}' failed its SHA-256 check`);
    }
    if (bytes.subarray(0, 4).toString("ascii") !== "glTF") {
      throw new Error(`Input '${input.filename}' has invalid GLB magic`);
    }
    const relativePath = `assets/models/${filename}`;
    const sceneName = filenameOnly(
      optionalString(params, "sceneName") ?? path.parse(filename).name,
    );
    const scenePath = `scenes/${sceneName.endsWith(".tscn") ? sceneName : `${sceneName}.tscn`}`;
    const nodeName = path.posix.parse(scenePath).name.replace(/[^\w -]/g, "_");
    const scene = `[gd_scene load_steps=2 format=3]\n\n[ext_resource type="PackedScene" path="res://${relativePath}" id="1_model"]\n\n[node name="${nodeName}" instance=ExtResource("1_model")]\n`;
    const asset = {
      artifactId: input.artifactId,
      relativePath,
      kind: input.kind,
      sha256: input.sha256,
    };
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
    validateGodotScriptSource(content);
    const relativePath = `scripts/${filename}`;
    const check = validateGamePatchFiles([{ relativePath, content }]);
    if (!check.ok) {
      throw new Error(check.blockingIssues.map((i) => i.message).join("; "));
    }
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

  private authorScene(
    context: AdapterTaskContext,
    staging: string,
    makePatch: (payload: GodotProjectPatch, summary: string) => DomainPatchOperation,
  ) {
    const params = context.task.parameters;
    const rawFiles = Array.isArray(params.writeFiles)
      ? (params.writeFiles as Array<{
          relativePath: string;
          content: string;
          encoding?: "utf8" | "base64";
        }>)
      : [];
    if (rawFiles.length === 0) {
      const name =
        optionalString(params, "sceneName") ?? optionalString(params, "filename") ?? "scene";
      const filename = filenameOnly(/\.tscn$/i.test(name) ? name : `${name}.tscn`, ".tscn");
      const content = optionalString(params, "content");
      if (!content) throw new Error("author_scene requires writeFiles or scene content");
      rawFiles.push({ relativePath: `scenes/${filename}`, content, encoding: "utf8" });
    }
    const check = validateGamePatchFiles(rawFiles);
    if (!check.ok) {
      throw new Error(check.blockingIssues.map((i) => i.message).join("; "));
    }
    const registerScenes = rawFiles.map((f) => f.relativePath).filter((p) => /\.tscn$/i.test(p));
    for (const file of rawFiles) {
      stageFile(
        staging,
        file.relativePath,
        file.encoding === "base64" ? Buffer.from(file.content, "base64") : file.content,
      );
    }
    const summary = `Authored ${rawFiles.length} Godot scene/resource file(s)`;
    return submission(
      context,
      summary,
      rawFiles.map((f) =>
        output(
          f.relativePath,
          /\.tscn$/i.test(f.relativePath) ? "godot_scene" : sceneManifest,
          "text/plain",
        ),
      ),
      [
        makePatch(
          {
            writeFiles: rawFiles.map((f) => ({
              relativePath: f.relativePath,
              content: f.content,
              encoding: f.encoding ?? "utf8",
            })),
            ...(registerScenes.length > 0 ? { registerScenes } : {}),
          },
          summary,
        ),
      ],
    );
  }

  private async headlessCheck(context: AdapterTaskContext, root: string, staging: string) {
    const signal = AbortSignal.any([
      context.signal,
      AbortSignal.timeout((context.task.budget?.timeoutSec ?? 300) * 1000),
    ]);
    const run = await runGameHeadlessCheck({
      projectRoot: root,
      repoRoot: this.deps.repoRoot,
      testScript: optionalString(context.task.parameters, "testScript"),
      quitAfter:
        typeof context.task.parameters.quitAfter === "number"
          ? context.task.parameters.quitAfter
          : undefined,
      signal,
      probeOptions: this.deps.probeOptions,
    });
    const report = "godot-headless-check.json";
    stageJson(staging, report, {
      verdict: run.outcome.verdict,
      summary: run.outcome.summary,
      job: run.job,
    });
    if (run.outcome.verdict !== "passed") throw new Error(run.outcome.summary);
    return submission(context, run.outcome.summary, [
      output(report, checkReport, "application/json"),
    ]);
  }

  private async visualCapture(context: AdapterTaskContext, root: string, staging: string) {
    const params = context.task.parameters;
    const signal = AbortSignal.any([
      context.signal,
      AbortSignal.timeout((context.task.budget?.timeoutSec ?? 300) * 1000),
    ]);
    const run = await runGameVisualCapture({
      projectRoot: root,
      repoRoot: this.deps.repoRoot,
      scene: optionalString(params, "scene"),
      headlessOnly: params.headlessOnly === true,
      signal,
      probeOptions: this.deps.probeOptions,
    });
    if (run.capture.verdict !== "passed" || !run.capture.capturePath) {
      throw new Error(run.capture.summary);
    }
    const stagedPng = path.join(staging, "capture.png");
    fs.mkdirSync(staging, { recursive: true });
    fs.copyFileSync(run.capture.capturePath, stagedPng);
    return submission(context, run.capture.summary, [output("capture.png", "image", "image/png")]);
  }

  private async visualReview(context: AdapterTaskContext, root: string, staging: string) {
    const latest = findLatestPersistedCaptures(root);
    const review = await dispatchPlatformVisualReview({
      repoRoot: this.deps.repoRoot,
      dataRoot: this.deps.dataRoot,
      evidence: {
        domain: "game",
        projectId: context.project.id,
        round: 1,
        previousIssues: [],
        graphicalSessionAvailable: latest.capturePaths.length > 0,
        evidenceImages: latest.capturePaths.map((p) => ({ path: p, kind: "keyframe" as const })),
        styleFidelityChecks: Array.isArray(context.task.parameters.styleFidelityChecks)
          ? context.task.parameters.styleFidelityChecks.filter(
              (s): s is string => typeof s === "string",
            )
          : [],
      },
      skills: ["visual-qc-review", "game-godot-4"],
      skillSearchRoots: ["host/skills", "domains/game/skills"],
      dryRun: context.task.parameters.dryRun === true,
    });
    const rel = "visual-review-report.json";
    stageJson(staging, rel, review);
    return submission(
      context,
      `Visual review verdict: ${review.report?.verdict ?? "needs_brain_visual_review"}`,
      [output(rel, "visual_review_report", "application/json")],
    );
  }

  private async exportProject(context: AdapterTaskContext, root: string, staging: string) {
    const params = context.task.parameters;
    const preset = optionalString(params, "preset");
    const filename = optionalString(params, "filename");
    if (!preset || !filename) {
      throw new Error("Godot export requires a preset and output filename");
    }
    const safeFilename = filenameOnly(filename);
    const signal = AbortSignal.any([
      context.signal,
      AbortSignal.timeout((context.task.budget?.timeoutSec ?? 300) * 1000),
    ]);
    const res = await exportGameProject({
      projectRoot: root,
      repoRoot: this.deps.repoRoot,
      preset,
      filename: safeFilename,
      debug: params.debug === true,
      outputDir: staging,
      allowUnverifiedSlice: params.allowUnverifiedSlice === true,
      signal,
      probeOptions: this.deps.probeOptions,
    });
    if (!res.ok) throw new Error(res.summary);
    return submission(context, res.summary, [
      output(safeFilename, "godot_export", "application/octet-stream"),
    ]);
  }

  private buildReport(context: AdapterTaskContext, root: string, staging: string) {
    const pkg = buildGameDeliveryReport({
      projectId: context.project.id,
      projectRoot: root,
    });
    const rel = "game-delivery-report.json";
    stageJson(staging, rel, pkg);
    return submission(context, `Game delivery report built (${pkg.effectiveState})`, [
      output(rel, "game_report", "application/json"),
    ]);
  }
}
