import fs from "node:fs";
import path from "node:path";
import { isToolDisabled, ResourceDisabledError } from "../../../platform/config/runtimeContext.js";
import type {
  AdapterEnvironmentProbe,
  AdapterPatchContext,
  AdapterProbeOptions,
  AdapterTaskContext,
  AdapterTaskExecutionResult,
  CapabilityDeclaration,
  CheckResult,
  CheckScope,
  CommittedTaskArtifact,
  CreationProject,
  DomainAdapter,
  DomainPatchOperation,
  PlanTaskRecord,
  StagedOutputFile,
} from "../../../platform/contracts/index.js";
import { EntityIdSchema } from "../../../platform/contracts/index.js";
import { platformShortId } from "../../../platform/core/hash.js";
import {
  atomicWritePlatformFile,
  normalizePlatformRelativePath,
  resolveContainedPlatformPath,
} from "../../../platform/core/paths.js";
import { workspaceClaimKey } from "../../../platform/core/workspaceRegistry.js";
import { withRenderLock } from "../../../platform/roles/shared/renderLock.js";
import { smokeVerifyBlenderScene } from "./blenderWorker.js";
import "./drivers/index.js";
import { findModelingPreset, resolveModelingPresetFile } from "./modelingPresets.js";
import {
  MODELING_GENERATE_CAPABILITY,
  MODELING_PROVIDER_IDS,
  modelingGenerateResourceSet,
} from "./modelingProviders.js";
import { embedMaterial, embedMaterialBuffer } from "./modelMaterial.js";
import {
  blenderModelingCommand,
  createDefaultModelingProviderRegistry,
  type ModelingProviderRegistry,
  probeModelingTool,
  runModelingTool,
  stringParameter,
} from "./providerRegistry.js";

import {
  type GlbInspectionReport,
  inspectGlbFile,
  validateSvgBlueprint,
} from "./shared/glbInspect.js";
import {
  convertModelViaDriver,
  renderSceneViaDriver,
  renderTurntableViaDriver,
  verifyBlenderScriptViaDriver,
} from "./shared/modelingService.js";
import { runModelingQc } from "./shared/qc.js";

export { buildProceduralGlbBox } from "./providerRegistry.js";
export { type GlbInspectionReport, inspectGlbFile };

type Vector3 = [number, number, number];

type ScenePatchModel = {
  artifactId: string;
  relativePath: string;
  materialId: string | null;
  scale?: Vector3;
  notes?: string;
};

type ScenePatchPayload = {
  models: Record<string, ScenePatchModel>;
  copyModelArtifacts: Array<{
    artifactId: string;
    modelKey: string;
    relativePath: string;
    sha256: string;
  }>;
  renderSettings?: {
    engine?: string;
    samples?: number;
    hdriId?: string;
    width?: number;
    height?: number;
  };
};

function integerParameter(
  parameters: Record<string, unknown>,
  key: string,
  fallback: number,
): string {
  const value = parameters[key] ?? fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${key} must be a positive integer`);
  }
  return String(value);
}

function outputFilename(parameters: Record<string, unknown>, fallback: string): string {
  const filename = stringParameter(parameters, "outputFilename") ?? fallback;
  if (
    filename.length > 180 ||
    filename.trim() !== filename ||
    [...filename].some((character) => character.charCodeAt(0) < 32) ||
    /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])\./i.test(filename) ||
    /[<>:"/\\|?*]/.test(filename) ||
    !filename.toLowerCase().endsWith(path.extname(fallback))
  ) {
    throw new Error(`outputFilename must be a single ${path.extname(fallback)} filename`);
  }
  return filename;
}

export class ModelingDomainAdapter implements DomainAdapter {
  readonly id = "modeling";
  readonly workspaceKind = "modeling" as const;

  private readonly providerRegistry: ModelingProviderRegistry;

  constructor(
    private readonly deps: {
      repoRoot: string;
      dataRoot: string;
      providerRegistry?: ModelingProviderRegistry;
    },
  ) {
    this.providerRegistry = deps.providerRegistry ?? createDefaultModelingProviderRegistry();
  }

  inferProviderId(task: PlanTaskRecord): string | undefined {
    if (task.capability !== MODELING_GENERATE_CAPABILITY) return undefined;
    return this.providerRegistry.inferProviderId(task.parameters);
  }

  private workspaceId(project: CreationProject, task: PlanTaskRecord): string {
    return EntityIdSchema.parse(
      task.workspaceId ??
        task.parameters.workspaceId ??
        project.workspaceRefs.find((ref) => ref.kind === this.workspaceKind)?.workspaceId ??
        project.id,
    );
  }

  private modelKey(task: PlanTaskRecord): string {
    const requested = task.parameters.modelKey;
    if (requested !== undefined) {
      if (typeof requested !== "string" || !requested.trim()) {
        throw new Error("modelKey must be a non-empty string");
      }
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/.test(requested)) {
        throw new Error("modelKey contains unsupported characters or is too long");
      }
      return requested;
    }
    const output = stringParameter(task.parameters, "outputFilename") ?? "model.glb";
    const stem = path.posix
      .basename(output.replaceAll("\\", "/"), path.posix.extname(output))
      .replace(/[^A-Za-z0-9._-]+/g, "-")
      .replace(/^[^A-Za-z0-9]+/, "")
      .slice(0, 120);
    if (!stem) return "model";
    return stem;
  }

  private workspaceBaseRevision(project: CreationProject, workspaceId: string): number {
    const ref = project.workspaceRefs.find(
      (entry) => entry.kind === this.workspaceKind && entry.workspaceId === workspaceId,
    );
    if (ref) return ref.revision;
    try {
      const filename = resolveContainedPlatformPath(
        this.deps.dataRoot,
        `creation-projects/${EntityIdSchema.parse(project.id)}/workspaces/modeling/${workspaceId}/scene.json`,
      );
      const parsed = JSON.parse(fs.readFileSync(filename, "utf8")) as { revision?: unknown };
      if (
        typeof parsed.revision === "number" &&
        Number.isSafeInteger(parsed.revision) &&
        parsed.revision >= 1
      ) {
        return parsed.revision;
      }
    } catch {
      // A workspace may not exist yet for a direct adapter invocation.
    }
    return 1;
  }

  private scenePatch(
    context: Pick<AdapterPatchContext, "project" | "task">,
    artifact: CommittedTaskArtifact,
  ): DomainPatchOperation {
    const { project, task } = context;
    const workspaceId = this.workspaceId(project, task);
    const modelKey = this.modelKey(task);
    const params = task.parameters;
    // Each version owns a content-addressed path, so a scene update can retain old GLBs.
    const relativePath = normalizePlatformRelativePath(
      `assets/models/${artifact.sha256}/${artifact.filename}`,
    );
    const model: ScenePatchModel = {
      relativePath,
      artifactId: artifact.id,
      materialId: stringParameter(params, "materialId") ?? null,
    };
    const payload: ScenePatchPayload = {
      models: { [modelKey]: model },
      copyModelArtifacts: [
        { artifactId: artifact.id, modelKey, relativePath, sha256: artifact.sha256 },
      ],
    };
    const scale = params.scale;
    if (
      Array.isArray(scale) &&
      scale.length === 3 &&
      scale.every((value) => typeof value === "number" && Number.isFinite(value))
    ) {
      model.scale = [scale[0] as number, scale[1] as number, scale[2] as number] as Vector3;
    }
    const notes =
      typeof params.notes === "string" && params.notes.trim()
        ? params.notes.slice(0, 500)
        : undefined;
    if (notes) model.notes = notes;

    const renderSettings: NonNullable<ScenePatchPayload["renderSettings"]> = {};
    if (typeof params.engine === "string" && params.engine.trim())
      renderSettings.engine = params.engine.slice(0, 32);
    if (
      typeof params.samples === "number" &&
      Number.isSafeInteger(params.samples) &&
      params.samples > 0
    )
      renderSettings.samples = params.samples;
    if (typeof params.width === "number" && Number.isSafeInteger(params.width) && params.width > 0)
      renderSettings.width = params.width;
    if (
      typeof params.height === "number" &&
      Number.isSafeInteger(params.height) &&
      params.height > 0
    )
      renderSettings.height = params.height;
    if (typeof params.hdriId === "string" && params.hdriId.trim())
      renderSettings.hdriId = params.hdriId.trim();
    if (Object.keys(renderSettings).length > 0) payload.renderSettings = renderSettings;

    return {
      workspaceKind: this.workspaceKind,
      workspaceId,
      patchKind: "modeling_scene_patch",
      baseRevision: this.workspaceBaseRevision(project, workspaceId),
      payload,
      summary: `Register ${modelKey} in modeling workspace`,
    };
  }

  finalizeSubmissionPatches(input: AdapterPatchContext): DomainPatchOperation[] {
    const { project, task, artifacts } = input;
    if (
      task.capability !== "modeling.generate_glb" &&
      task.capability !== "modeling.apply_material"
    ) {
      return [];
    }
    const artifact = artifacts.find((entry) => entry.kind === "model_3d");
    if (!artifact) {
      if (task.executorPolicy.mode === "worker" && task.outputSpec.kind !== "model_3d") {
        return [];
      }
      throw new Error("Modeling task did not produce a model_3d artifact");
    }
    if (!/\.glb$/i.test(artifact.filename)) {
      throw new Error(`Modeling task output '${artifact.filename}' is not a GLB artifact`);
    }
    return [this.scenePatch({ project, task }, artifact)];
  }

  probe(options?: AdapterProbeOptions): AdapterEnvironmentProbe {
    const requested = options?.requiredTools?.length ? new Set(options.requiredTools) : undefined;
    const tools = this.providerRegistry.probeAllTools({ repoRoot: this.deps.repoRoot }, requested);
    return {
      adapterId: this.id,
      workspaceKind: this.workspaceKind,
      available: true,
      tools,
      capabilities: this.capabilities(),
      notes:
        "Preset assembly, material embedding, GLB inspection and procedural meshes run locally.",
    };
  }

  capabilities(): CapabilityDeclaration[] {
    const defaults = {
      adapterId: this.id,
      workspaceKind: this.workspaceKind,
      requiredTools: [],
      optionalTools: [],
      supportsWorkers: false,
      mutatesWorkspace: false,
      requiredWriteClaims: [],
    };
    return [
      {
        ...defaults,
        capability: "modeling.generate_glb",
        description:
          "Generate a procedural box, export a Sculta script, or assemble a catalog GLB and update the modeling scene.",
        outputKinds: ["model_3d"],
        optionalTools: ["sculta-mcp"],
        mutatesWorkspace: true,
      },
      {
        ...defaults,
        capability: "modeling.render_still",
        description: "Render a GLB still with headless Blender Cycles.",
        outputKinds: ["image"],
        requiredTools: ["blender-3d"],
      },
      {
        ...defaults,
        capability: "modeling.inspect_glb",
        description: "Report GLB structure, mesh counts, material bindings and position bounds.",
        outputKinds: ["report"],
      },
      {
        ...defaults,
        capability: "modeling.apply_material",
        description:
          "Embed a catalog PBR material into an upstream staged GLB artifact or catalog preset GLB and bind it in the modeling scene.",
        outputKinds: ["model_3d"],
        mutatesWorkspace: true,
      },
      {
        ...defaults,
        capability: "modeling.author_blender_scene",
        description:
          "Author and deterministically verify a Blender 5.3+ bpy scene script under write-render separation (low-res smoke check + blender_script_verify).",
        outputKinds: ["script", "image"],
        optionalTools: ["blender-3d"],
        supportsWorkers: true,
        mutatesWorkspace: true,
      },
      {
        ...defaults,
        capability: "modeling.render_scene",
        description:
          "Render a verified Blender 5.3+ bpy scene script behind the serialized gpu_render lock.",
        outputKinds: ["image"],
        requiredTools: ["blender-3d"],
      },
      {
        ...defaults,
        capability: "modeling.turntable",
        description:
          "Render a 360-degree PNG turntable sequence from a staged or preset GLB model.",
        outputKinds: ["image"],
        requiredTools: ["blender-3d"],
      },
      {
        ...defaults,
        capability: "modeling.convert",
        description:
          "Convert .blend/.obj/.fbx/.stl/.ply/.usd models to centered/Draco GLB 2.0 via headless Blender.",
        outputKinds: ["model_3d"],
        requiredTools: ["blender-3d"],
      },
      {
        ...defaults,
        capability: "modeling.qc",
        description:
          "Run deterministic GLB structure, polycount/UV/normal budget, SVG blueprint, and rendered frame QC.",
        outputKinds: ["qc_report"],
        optionalTools: ["ffmpeg"],
      },
    ];
  }

  resolveRequiredWriteClaims(project: CreationProject, task: PlanTaskRecord): string[] {
    if (
      task.capability !== "modeling.generate_glb" &&
      task.capability !== "modeling.apply_material" &&
      task.capability !== "modeling.author_blender_scene"
    ) {
      return [];
    }
    return [workspaceClaimKey(project.id, this.workspaceKind, this.workspaceId(project, task))];
  }

  getCheckScope(_checkerId: string): CheckScope {
    return "artifact";
  }

  async executeTask(context: AdapterTaskContext): Promise<AdapterTaskExecutionResult> {
    context.signal.throwIfAborted();
    const { capability, parameters } = context.task;
    const staging = path.resolve(context.stagingDir);
    fs.mkdirSync(staging, { recursive: true });
    const root = fs.realpathSync(staging);
    let filename: string;
    let mimeType: string;
    let logs: string | undefined;
    let metadata: Record<string, unknown> = {};
    let patches: AdapterTaskExecutionResult["submission"]["patches"] = [];
    const extraOutputs: StagedOutputFile[] = [];

    switch (capability) {
      case "modeling.generate_glb":
      case "modeling.apply_material": {
        filename = outputFilename(parameters, "model.glb");
        mimeType = "model/gltf-binary";
        const result = await this.generateGlb(context, root, filename);
        logs = result.logs;
        metadata = { inspection: result.report };
        metadata = {
          ...metadata,
          modelKey: this.modelKey(context.task),
          modelingWorkspaceId: this.workspaceId(context.project, context.task),
        };
        patches = [];
        break;
      }
      case "modeling.render_still":
        filename = outputFilename(parameters, "render.png");
        mimeType = "image/png";
        logs = await this.renderStill(context, root, filename);
        break;
      case "modeling.inspect_glb": {
        filename = "glb-inspection.json";
        mimeType = "application/json";
        const report = inspectGlbFile(this.inputGlb(context));
        atomicWritePlatformFile(
          root,
          resolveContainedPlatformPath(root, filename),
          `${JSON.stringify(report, null, 2)}\n`,
        );
        metadata = { valid: report.valid };
        break;
      }
      case "modeling.author_blender_scene": {
        filename = outputFilename(parameters, "scene.py");
        mimeType = "text/x-python";
        const inlineScript = stringParameter(parameters, "bpyScript");
        const sourceScriptPath = stringParameter(parameters, "scriptPath");
        const targetScript = resolveContainedPlatformPath(root, filename);
        if (inlineScript) {
          atomicWritePlatformFile(root, targetScript, `${inlineScript.trimEnd()}\n`);
        } else if (sourceScriptPath) {
          fs.copyFileSync(path.resolve(sourceScriptPath), targetScript);
        } else {
          throw new Error("modeling.author_blender_scene requires bpyScript or scriptPath");
        }
        if (parameters.smokeRender === true) {
          if (isToolDisabled("blender-3d")) {
            throw new ResourceDisabledError("modelingTools", "blender-3d");
          }
          const blenderCmd = blenderModelingCommand();
          if (!probeModelingTool("blender-3d", blenderCmd).available) {
            throw new Error(
              "modeling.author_blender_scene(smokeRender=true) requires an available 'blender-3d' binary.",
            );
          }
        }
        const smoke = await smokeVerifyBlenderScene({
          repoRoot: this.deps.repoRoot,
          scriptPath: targetScript,
          smokeOutDir: path.join(context.workDir, "smoke"),
          runSmokeRender: parameters.smokeRender === true,
          frames: Array.isArray(parameters.frames)
            ? parameters.frames.filter((n): n is number => typeof n === "number")
            : undefined,
          width: typeof parameters.width === "number" ? parameters.width : 640,
          height: typeof parameters.height === "number" ? parameters.height : 360,
          samples: typeof parameters.samples === "number" ? parameters.samples : 8,
          signal: context.signal,
        });
        logs = smoke.renderLogs;
        metadata = { verification: smoke.verify, renderedFrames: smoke.renderedFrames };
        if (!smoke.ok) {
          throw new Error(
            `Blender scene verification failed: ${smoke.verify.blockingIssues.join("; ")}`,
          );
        }
        break;
      }
      case "modeling.render_scene": {
        const scriptArtifact = Object.values(context.inputArtifacts).find((a) =>
          /\.py$/i.test(a.filename),
        );
        const scriptPath =
          stringParameter(parameters, "scriptPath") ?? scriptArtifact?.stagedInputPath;
        if (!scriptPath) {
          throw new Error(
            "modeling.render_scene requires scriptPath or a staged .py input artifact",
          );
        }
        const renderOutDir = path.join(context.workDir, "scene-renders");
        const rendered = await renderSceneViaDriver({
          repoRoot: this.deps.repoRoot,
          scriptPath,
          outDir: renderOutDir,
          frames: Array.isArray(parameters.frames)
            ? parameters.frames.filter((n): n is number => typeof n === "number")
            : undefined,
          width: typeof parameters.width === "number" ? parameters.width : undefined,
          height: typeof parameters.height === "number" ? parameters.height : undefined,
          samples: typeof parameters.samples === "number" ? parameters.samples : undefined,
          engine:
            parameters.engine === "CYCLES" || parameters.engine === "EEVEE"
              ? parameters.engine
              : undefined,
          device:
            parameters.device === "auto" ||
            parameters.device === "gpu" ||
            parameters.device === "cpu"
              ? parameters.device
              : "auto",
          transparent: parameters.transparent === true,
          bloom: parameters.bloom === true,
          signal: context.signal,
        });
        const validFrames = rendered.renderedFrames.filter((frame) => {
          const st = fs.statSync(frame, { throwIfNoEntry: false });
          return Boolean(st?.isFile() && st.size > 0);
        });
        const firstFrame = validFrames[0];
        if (!firstFrame) {
          throw new Error("modeling.render_scene produced no non-empty output PNG frames");
        }
        filename = outputFilename(parameters, "scene-render.png");
        mimeType = "image/png";
        fs.copyFileSync(firstFrame, resolveContainedPlatformPath(root, filename));
        for (let i = 1; i < validFrames.length; i++) {
          const extraName = `scene-render-${String(i + 1).padStart(4, "0")}.png`;
          fs.copyFileSync(validFrames[i]!, resolveContainedPlatformPath(root, extraName));
          extraOutputs.push({
            stagedRelativePath: extraName,
            filename: extraName,
            kind: context.task.outputSpec.kind,
            mimeType: "image/png",
            metadata: { frameIndex: i + 1 },
          });
        }
        logs = [rendered.stdout, rendered.stderr].filter(Boolean).join("\n");
        metadata = {
          renderedFrames: validFrames,
          frameCount: validFrames.length,
          verify: rendered.verify,
        };
        break;
      }
      case "modeling.turntable": {
        const input = this.inputGlb(context);
        const ttOutDir = path.join(context.workDir, "turntable");
        const hdriId = stringParameter(parameters, "hdriId");
        const hdriPath = hdriId
          ? resolveModelingPresetFile(
              this.deps.repoRoot,
              "hdri",
              findModelingPreset(this.deps.repoRoot, "hdri", hdriId),
            )
          : undefined;
        const tt = await renderTurntableViaDriver({
          repoRoot: this.deps.repoRoot,
          inputPath: input,
          outDir: ttOutDir,
          frames: typeof parameters.frames === "number" ? parameters.frames : 8,
          width: typeof parameters.width === "number" ? parameters.width : 960,
          height: typeof parameters.height === "number" ? parameters.height : 540,
          samples: typeof parameters.samples === "number" ? parameters.samples : 8,
          engine:
            parameters.engine === "CYCLES" || parameters.engine === "EEVEE"
              ? parameters.engine
              : "EEVEE",
          device:
            parameters.device === "auto" ||
            parameters.device === "gpu" ||
            parameters.device === "cpu"
              ? parameters.device
              : "auto",
          hdriPath,
          elevation: typeof parameters.elevation === "number" ? parameters.elevation : 20,
          transparent: parameters.transparent === true,
          bloom: parameters.bloom === true,
          signal: context.signal,
        });
        const validFrames = tt.renderedFrames.filter((frame) => {
          const st = fs.statSync(frame, { throwIfNoEntry: false });
          return Boolean(st?.isFile() && st.size > 0);
        });
        const firstFrame = validFrames[0];
        if (!firstFrame) {
          throw new Error("modeling.turntable produced no non-empty output PNG frames");
        }
        filename = outputFilename(parameters, "turntable-0001.png");
        mimeType = "image/png";
        fs.copyFileSync(firstFrame, resolveContainedPlatformPath(root, filename));
        for (let i = 1; i < validFrames.length; i++) {
          const extraName = `turntable-${String(i + 1).padStart(4, "0")}.png`;
          fs.copyFileSync(validFrames[i]!, resolveContainedPlatformPath(root, extraName));
          extraOutputs.push({
            stagedRelativePath: extraName,
            filename: extraName,
            kind: context.task.outputSpec.kind,
            mimeType: "image/png",
            metadata: { frameIndex: i + 1 },
          });
        }
        logs = [tt.stdout, tt.stderr].filter(Boolean).join("\n");
        metadata = { renderedFrames: validFrames, frameCount: validFrames.length };
        break;
      }
      case "modeling.convert": {
        const anyInput = Object.values(context.inputArtifacts)[0];
        const inputPath = stringParameter(parameters, "inputPath") ?? anyInput?.stagedInputPath;
        if (!inputPath) {
          throw new Error("modeling.convert requires inputPath or a staged input artifact");
        }
        filename = outputFilename(parameters, "converted.glb");
        mimeType = "model/gltf-binary";
        const converted = await convertModelViaDriver({
          repoRoot: this.deps.repoRoot,
          inputPath,
          outputPath: resolveContainedPlatformPath(root, filename),
          center: parameters.center === true,
          draco: parameters.draco === true,
          signal: context.signal,
        });
        logs = [converted.stdout, converted.stderr].filter(Boolean).join("\n");
        metadata = { inspection: converted.inspection };
        break;
      }
      case "modeling.qc": {
        const glbArtifact = Object.values(context.inputArtifacts).find((a) =>
          /\.glb$/i.test(a.filename),
        );
        const svgArtifact = Object.values(context.inputArtifacts).find((a) =>
          /\.svg$/i.test(a.filename),
        );
        const pngArtifacts = Object.values(context.inputArtifacts)
          .filter((a) => /\.png$/i.test(a.filename))
          .map((a) => a.stagedInputPath);
        const qcReport = runModelingQc({
          projectId: context.project.id,
          glbPath: glbArtifact?.stagedInputPath ?? stringParameter(parameters, "glbPath"),
          blueprintSvgPath:
            svgArtifact?.stagedInputPath ?? stringParameter(parameters, "blueprintSvgPath"),
          framePaths: [
            ...pngArtifacts,
            ...(Array.isArray(parameters.framePaths)
              ? parameters.framePaths.filter((p): p is string => typeof p === "string")
              : []),
          ],
          polycountBudget:
            typeof parameters.polycountBudget === "number" ? parameters.polycountBudget : undefined,
          requireUv: parameters.requireUv === true,
          requireBlueprintSvg: parameters.requireBlueprintSvg === true,
        });
        filename = "modeling-qc.json";
        mimeType = "application/json";
        atomicWritePlatformFile(
          root,
          resolveContainedPlatformPath(root, filename),
          `${JSON.stringify(qcReport, null, 2)}\n`,
        );
        metadata = { state: qcReport.state, qcId: qcReport.qcId };
        if (qcReport.state === "failed") {
          const failedSummary = qcReport.checks
            .filter((c) => c.blocking && c.verdict === "failed")
            .map((c) => `${c.id}: ${c.summary}`)
            .join("; ");
          throw new Error(`Modeling QC failed: ${failedSummary}`);
        }
        break;
      }
      default:
        throw new Error(`Unsupported modeling capability '${capability}'`);
    }

    const output: StagedOutputFile = {
      stagedRelativePath: filename,
      filename,
      kind: context.task.outputSpec.kind,
      mimeType,
      metadata,
    };
    return {
      submission: {
        taskId: context.task.id,
        attemptId: context.attempt.attemptId,
        summary: `${capability} wrote ${filename}`,
        outputs: [output, ...extraOutputs],
        patches,
        selfChecks: [],
      },
      logs,
    };
  }

  async runCheck(
    input: Parameters<NonNullable<DomainAdapter["runCheck"]>>[0],
  ): Promise<Omit<CheckResult, "id" | "createdAt">> {
    if (input.checkerId === "modeling.blender_script_verify") {
      const report = verifyBlenderScriptViaDriver({
        scriptPath: input.artifactPath,
        repoRoot: this.deps.repoRoot,
      });
      const summary = report.ok
        ? "Blender script passed syntax and 5.3+ compatibility verification"
        : report.blockingIssues.join("; ").slice(0, 600);
      return {
        projectId: input.project.id,
        planId: input.task.planId,
        taskId: input.task.id,
        attemptId: input.attempt.attemptId,
        checkerId: input.checkerId,
        kind: "automatic",
        verdict: report.ok ? "passed" : "failed",
        blocking: true,
        summary,
        metrics: {
          syntaxOk: report.syntaxOk,
          deprecatedApiCount: report.deprecatedApiIssues.length,
          blockingCount: report.blockingIssues.length,
        },
        evidence: [],
      };
    }
    if (input.checkerId === "modeling.sculta_verify") {
      const targetPath = input.artifactPath ?? "";
      const ext = path.extname(targetPath).toLowerCase();
      if (ext === ".svg") {
        const svg = validateSvgBlueprint(targetPath, { isPath: true });
        return {
          projectId: input.project.id,
          planId: input.task.planId,
          taskId: input.task.id,
          attemptId: input.attempt.attemptId,
          checkerId: input.checkerId,
          kind: "automatic",
          verdict: svg.ok ? "passed" : "failed",
          blocking: true,
          summary: svg.ok
            ? `Valid SVG blueprint (${svg.primitiveCount} primitives)`
            : svg.errors.join("; ").slice(0, 600),
          metrics: { ...svg },
          evidence: [],
        };
      }
      const report = inspectGlbFile(targetPath);
      return {
        projectId: input.project.id,
        planId: input.task.planId,
        taskId: input.task.id,
        attemptId: input.attempt.attemptId,
        checkerId: input.checkerId,
        kind: "automatic",
        verdict: report.valid ? "passed" : "failed",
        blocking: true,
        summary: report.valid
          ? `Valid Sculta GLB (${report.meshCount} mesh(es), ${report.triangleCount ?? 0} tris)`
          : report.errors.join("; ").slice(0, 600),
        metrics: { ...report },
        evidence: [],
      };
    }
    if (input.checkerId === "modeling.mesh_budget") {
      const budget =
        typeof input.task.parameters.polycountBudget === "number"
          ? input.task.parameters.polycountBudget
          : undefined;
      const report = inspectGlbFile(input.artifactPath ?? "", {
        polycountBudget: budget,
        requireUv: input.task.parameters.requireUv === true,
      });
      return {
        projectId: input.project.id,
        planId: input.task.planId,
        taskId: input.task.id,
        attemptId: input.attempt.attemptId,
        checkerId: input.checkerId,
        kind: "automatic",
        verdict: report.valid ? "passed" : "failed",
        blocking: true,
        summary: report.valid
          ? `Mesh budget passed (${report.triangleCount ?? 0} tris)`
          : report.errors.join("; ").slice(0, 600),
        metrics: { ...report },
        evidence: [],
      };
    }
    if (
      input.checkerId === "modeling.render_verify" ||
      input.checkerId === "modeling.turntable_qc"
    ) {
      const frame = input.artifactPath ?? "";
      const frameSet = new Set<string>();
      if (frame) {
        const resolved = path.resolve(frame);
        frameSet.add(resolved);
        const dir = path.dirname(resolved);
        if (fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
          for (const entry of fs.readdirSync(dir).sort()) {
            if (!/\.png$/i.test(entry)) continue;
            const candidate = path.join(dir, entry);
            if (fs.statSync(candidate, { throwIfNoEntry: false })?.isFile()) {
              frameSet.add(candidate);
            }
          }
        }
      }
      const qc = runModelingQc({
        projectId: input.project.id,
        framePaths: [...frameSet].sort(),
      });
      return {
        projectId: input.project.id,
        planId: input.task.planId,
        taskId: input.task.id,
        attemptId: input.attempt.attemptId,
        checkerId: input.checkerId,
        kind: "automatic",
        verdict: qc.state === "passed" ? "passed" : "failed",
        blocking: true,
        summary: qc.checks.map((c) => `${c.id}:${c.verdict}`).join(", "),
        metrics: { state: qc.state },
        evidence: [],
      };
    }
    if (input.checkerId !== "modeling.glb_verify")
      throw new Error(`Unsupported modeling checker '${input.checkerId}'`);
    const report = inspectGlbFile(input.artifactPath ?? "");
    if (!input.artifactPath) report.errors = ["No GLB artifact path was provided"];
    const passed = report.valid && report.meshCount > 0 && report.hasBounds;
    const errors = report.errors.join("; ");
    return {
      projectId: input.project.id,
      planId: input.task.planId,
      taskId: input.task.id,
      attemptId: input.attempt.attemptId,
      checkerId: input.checkerId,
      kind: "automatic",
      verdict: passed ? "passed" : "failed",
      blocking: true,
      summary: passed
        ? `Valid GLB 2.0 with ${report.meshCount} mesh(es) and POSITION bounds`
        : errors.length > 600
          ? `${errors.slice(0, 597)}...`
          : errors,
      metrics: { ...report },
      evidence: [],
    };
  }

  private presetGlb(presetId: string): string {
    const { repoRoot } = this.deps;
    const model = findModelingPreset(repoRoot, "models", presetId);
    const filename = resolveModelingPresetFile(repoRoot, "models", model);
    if (path.extname(filename).toLowerCase() !== ".glb")
      throw new Error(`Model preset '${presetId}' is not a GLB`);
    return filename;
  }

  private inputGlb(context: AdapterTaskContext): string {
    const artifact = Object.values(context.inputArtifacts).find(({ filename }) =>
      /\.glb$/i.test(filename),
    );
    if (artifact) {
      const input = resolveContainedPlatformPath(
        context.inputsDir,
        path.relative(context.inputsDir, artifact.stagedInputPath),
      );
      if (fs.statSync(input, { throwIfNoEntry: false })?.isFile()) return input;
      throw new Error(`Staged GLB input '${artifact.filename}' is missing`);
    }
    const presetId = stringParameter(context.task.parameters, "presetModelId");
    if (presetId) return this.presetGlb(presetId);
    throw new Error("A staged .glb input artifact or presetModelId is required");
  }

  private async generateGlb(context: AdapterTaskContext, root: string, filename: string) {
    const { parameters, capability } = context.task;
    const presetId = stringParameter(parameters, "presetModelId");
    const materialId = stringParameter(parameters, "materialId");
    stringParameter(parameters, "scultaScript");
    if (parameters.providerId !== undefined && typeof parameters.providerId !== "string") {
      const ids = this.providerRegistry.list().map((module) => module.providerId);
      throw new Error(
        `Unknown modeling provider '${String(parameters.providerId)}'. Expected one of: ${ids.join(", ")}`,
      );
    }
    const stagedInputGlb =
      capability === "modeling.apply_material" && !presetId
        ? (() => {
            try {
              return this.inputGlb(context);
            } catch {
              return undefined;
            }
          })()
        : undefined;
    if (
      capability === "modeling.apply_material" &&
      (!materialId || (!presetId && !stagedInputGlb))
    ) {
      throw new Error(
        "modeling.apply_material requires materialId and either a staged .glb input artifact or presetModelId",
      );
    }
    const { repoRoot, dataRoot } = this.deps;
    const output = resolveContainedPlatformPath(root, filename);
    const temporary = resolveContainedPlatformPath(root, `${platformShortId("model")}.glb`);
    let logs: string | undefined;
    try {
      if (stagedInputGlb && materialId) {
        const material = findModelingPreset(repoRoot, "materials", materialId);
        const bodyMaterialName = stringParameter(parameters, "bodyMaterialName");
        fs.writeFileSync(
          temporary,
          embedMaterialBuffer(fs.readFileSync(stagedInputGlb), repoRoot, material, {
            bodyMaterialName,
            label: path.basename(stagedInputGlb),
          }),
          { flag: "wx" },
        );
      } else if (presetId) {
        if (materialId) {
          const model = findModelingPreset(repoRoot, "models", presetId);
          const material = findModelingPreset(repoRoot, "materials", materialId);
          fs.writeFileSync(temporary, embedMaterial(repoRoot, model, material), { flag: "wx" });
        } else {
          fs.copyFileSync(this.presetGlb(presetId), temporary, fs.constants.COPYFILE_EXCL);
        }
      } else {
        const explicitProvider = context.task.executorPolicy.providerId ?? parameters.providerId;
        const assignedProviderId = context.attempt.providerId;
        const inferredProvider = this.providerRegistry.inferProviderId(parameters);
        // A scheduler may choose a specialized provider even for an explicit procedural box.
        // Honor procedural input unless the caller explicitly selected a provider.
        const procedural =
          parameters.source === "procedural" && inferredProvider === MODELING_PROVIDER_IDS.builtin;
        const provider =
          explicitProvider ??
          (procedural ? inferredProvider : (assignedProviderId ?? inferredProvider));
        const module = this.providerRegistry.get(provider);
        if (!module) throw new Error(`Unsupported modeling provider '${provider}'`);
        if (
          assignedProviderId !== undefined &&
          explicitProvider === undefined &&
          module.providerId !== assignedProviderId
        ) {
          throw new Error(
            `Refusing to substitute modeling provider '${module.providerId}' for scheduled provider '${assignedProviderId}'.`,
          );
        }
        const providerMeta = modelingGenerateResourceSet().providers.find(
          (entry) => entry.id === module.providerId,
        );
        if (providerMeta) {
          if (providerMeta.enabled === false) {
            throw new Error(`Modeling provider '${module.providerId}' is disabled.`);
          }
          for (const toolId of providerMeta.requiredTools) {
            if (isToolDisabled(toolId)) {
              throw new ResourceDisabledError("modelingTools", toolId);
            }
          }
        }
        const res = await module.generateGlb({
          repoRoot,
          dataRoot,
          taskContext: context,
          root,
          temporaryGlbPath: temporary,
          presetGlb: (id) => this.presetGlb(id),
        });
        logs = res.logs;
        if (materialId) {
          const material = findModelingPreset(repoRoot, "materials", materialId);
          const bodyMaterialName = stringParameter(parameters, "bodyMaterialName");
          const materialized = embedMaterialBuffer(fs.readFileSync(temporary), repoRoot, material, {
            bodyMaterialName,
            label: filename,
          });
          fs.writeFileSync(temporary, materialized);
        }
      }
      context.signal.throwIfAborted();
      const report = inspectGlbFile(temporary);
      if (!report.valid) throw new Error(`Invalid generated GLB: ${report.errors.join("; ")}`);
      fs.renameSync(temporary, output);
      return { report, logs };
    } finally {
      fs.rmSync(temporary, { force: true });
    }
  }

  private async renderStill(
    context: AdapterTaskContext,
    root: string,
    filename: string,
  ): Promise<string> {
    if (isToolDisabled("blender-3d")) {
      throw new ResourceDisabledError("modelingTools", "blender-3d");
    }
    const command = blenderModelingCommand();
    if (!probeModelingTool("blender-3d", command).available)
      throw new Error("Tool unavailable: blender-3d");
    const input = this.inputGlb(context);
    const { parameters } = context.task;
    const output = resolveContainedPlatformPath(root, filename);
    const temporary = resolveContainedPlatformPath(root, `${platformShortId("render")}.png`);
    const rawEngine = stringParameter(parameters, "engine");
    const engine = rawEngine ? rawEngine.trim().toUpperCase() : "CYCLES";
    if (engine !== "CYCLES" && engine !== "EEVEE") {
      throw new Error(`engine must be 'CYCLES' or 'EEVEE' (received '${rawEngine}')`);
    }
    const args = [
      "--background",
      "--factory-startup",
      "--disable-autoexec",
      "--python-exit-code",
      "1",
      "--python",
      resolveContainedPlatformPath(this.deps.repoRoot, "domains/modeling/tools/blender_helper.py"),
      "--",
      "render",
      "--engine",
      engine,
      "--input",
      input,
      "--output",
      temporary,
      "--width",
      integerParameter(parameters, "width", 1920),
      "--height",
      integerParameter(parameters, "height", 1080),
      "--samples",
      integerParameter(parameters, "samples", 32),
    ];
    const hdriId = stringParameter(parameters, "hdriId");
    if (hdriId) {
      const hdri = findModelingPreset(this.deps.repoRoot, "hdri", hdriId);
      args.push("--hdri", resolveModelingPresetFile(this.deps.repoRoot, "hdri", hdri));
    }
    if (parameters.transparent === true) args.push("--transparent");
    if (parameters.productStudio !== undefined && typeof parameters.productStudio !== "boolean") {
      throw new Error("productStudio must be a boolean");
    }
    if (parameters.productStudio === true) args.push("--product-studio");
    const placement = stringParameter(parameters, "placement");
    if (placement !== undefined) {
      if (!["center", "left", "right", "lower"].includes(placement)) {
        throw new Error(
          `placement must be one of center, left, right, lower (received '${placement}')`,
        );
      }
      args.push("--placement", placement);
    }
    if (parameters.azimuth !== undefined) {
      if (typeof parameters.azimuth !== "number" || !Number.isFinite(parameters.azimuth)) {
        throw new Error("azimuth must be a finite number");
      }
      args.push("--azimuth", String(parameters.azimuth));
    }
    if (parameters.elevation !== undefined) {
      if (typeof parameters.elevation !== "number" || !Number.isFinite(parameters.elevation)) {
        throw new Error("elevation must be a finite number");
      }
      args.push("--elevation", String(parameters.elevation));
    }
    const device = stringParameter(parameters, "device");
    if (device !== undefined) {
      if (!["auto", "gpu", "cpu"].includes(device.toLowerCase())) {
        throw new Error(`device must be auto, gpu, or cpu (received '${device}')`);
      }
      args.push("--device", device.toLowerCase());
    }
    if (parameters.bloom === true) args.push("--bloom");
    const screenImagePath = stringParameter(parameters, "screenImagePath");
    if (screenImagePath !== undefined) {
      if (parameters.productStudio !== true) {
        throw new Error("screenImagePath requires productStudio=true");
      }
      const resolvedScreen = path.resolve(screenImagePath);
      if (!fs.statSync(resolvedScreen, { throwIfNoEntry: false })?.isFile()) {
        throw new Error(`screenImagePath file not found: '${resolvedScreen}'`);
      }
      args.push("--screen", resolvedScreen);
    }
    try {
      const logs = await withRenderLock(
        {
          lockName: "gpu_render",
          maxConcurrency: 1,
          repoRoot: this.deps.repoRoot,
          label: `modeling.render_still:${filename}`,
          signal: context.signal,
        },
        () => runModelingTool(command, args, context),
      );
      context.signal.throwIfAborted();
      const png = fs.readFileSync(temporary);
      if (png.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a") {
        throw new Error("Blender produced an invalid PNG");
      }
      fs.renameSync(temporary, output);
      return logs;
    } finally {
      fs.rmSync(temporary, { force: true });
    }
  }
}
