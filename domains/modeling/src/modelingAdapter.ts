import fs from "node:fs";
import path from "node:path";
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
import { withRenderLock } from "../../../platform/workers/renderLock.js";
import { verifyBlenderScript } from "./blenderVerify.js";
import { smokeVerifyBlenderScene } from "./blenderWorker.js";
import "./drivers/index.js";
import { findModelingPreset, resolveModelingPresetFile } from "./modelingPresets.js";
import { MODELING_GENERATE_CAPABILITY, MODELING_PROVIDER_IDS } from "./modelingProviders.js";
import { embedMaterial, embedMaterialBuffer } from "./modelMaterial.js";
import {
  blenderModelingCommand,
  createDefaultModelingProviderRegistry,
  finiteTuple,
  type ModelingProviderRegistry,
  probeModelingTool,
  runModelingTool,
  stringParameter,
} from "./providerRegistry.js";

export { buildProceduralGlbBox } from "./providerRegistry.js";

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

export interface GlbInspectionReport {
  valid: boolean;
  version?: number;
  byteLength: number;
  meshCount: number;
  materialCount: number;
  nodeCount: number;
  primitiveCount: number;
  hasBounds: boolean;
  bounds?: { min: Vector3; max: Vector3 };
  errors: string[];
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function isIndex(value: unknown, length: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value < length;
}

function readGlbDocument(bytes: Buffer): Record<string, unknown> {
  if (bytes.length < 20) throw new Error("GLB header or JSON chunk header is truncated");
  if (bytes.readUInt32LE(0) !== 0x46546c67) throw new Error("Invalid GLB magic (expected glTF)");
  if (bytes.readUInt32LE(4) !== 2) throw new Error("Unsupported GLB version (expected 2)");
  if (bytes.readUInt32LE(8) !== bytes.length)
    throw new Error("GLB length does not match file size");

  const jsonLength = bytes.readUInt32LE(12);
  const jsonEnd = 20 + jsonLength;
  if (bytes.readUInt32LE(16) !== 0x4e4f534a) throw new Error("First GLB chunk must be JSON");
  if (jsonLength % 4 || jsonEnd > bytes.length) throw new Error("Invalid GLB JSON chunk length");
  if (jsonEnd < bytes.length) {
    if (jsonEnd + 8 > bytes.length) throw new Error("GLB BIN chunk header is truncated");
    const binLength = bytes.readUInt32LE(jsonEnd);
    if (bytes.readUInt32LE(jsonEnd + 4) !== 0x004e4942) {
      throw new Error("Second GLB chunk must be BIN");
    }
    if (binLength % 4 || jsonEnd + 8 + binLength !== bytes.length) {
      throw new Error("Invalid GLB BIN chunk length");
    }
  }

  const json = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
    bytes.subarray(20, jsonEnd),
  );
  const document = record(JSON.parse(json));
  if (!document || record(document.asset)?.version !== "2.0") {
    throw new Error('GLB JSON must declare glTF asset version "2.0"');
  }
  return document;
}

export function inspectGlbFile(filePath: string): GlbInspectionReport {
  const report: GlbInspectionReport = {
    valid: false,
    byteLength: 0,
    meshCount: 0,
    materialCount: 0,
    nodeCount: 0,
    primitiveCount: 0,
    hasBounds: false,
    errors: [],
  };
  try {
    const bytes = fs.readFileSync(filePath);
    report.byteLength = bytes.length;
    if (bytes.length >= 8 && bytes.readUInt32LE(0) === 0x46546c67) {
      report.version = bytes.readUInt32LE(4);
    }
    const document = readGlbDocument(bytes);
    inspectMeshes(document, report);
  } catch (error) {
    report.errors.push((error as Error).message);
  }
  report.valid = report.errors.length === 0 && report.hasBounds && report.meshCount > 0;
  return report;
}

function inspectMeshes(document: Record<string, unknown>, report: GlbInspectionReport): void {
  const meshes: unknown[] = Array.isArray(document.meshes) ? document.meshes : [];
  const accessors: unknown[] = Array.isArray(document.accessors) ? document.accessors : [];
  report.meshCount = meshes.length;
  report.materialCount = Array.isArray(document.materials) ? document.materials.length : 0;
  report.nodeCount = Array.isArray(document.nodes) ? document.nodes.length : 0;
  if (!meshes.length) report.errors.push("GLB contains no meshes");

  const positions = new Set<number>();
  for (const [meshIndex, entry] of meshes.entries()) {
    const primitives = record(entry)?.primitives;
    if (!Array.isArray(primitives) || !primitives.length) {
      report.errors.push(`Mesh ${meshIndex} has no primitives`);
      continue;
    }
    report.primitiveCount += primitives.length;
    for (const [index, value] of primitives.entries()) {
      const label = `Mesh ${meshIndex} primitive ${index}`;
      const primitive = record(value);
      if (primitive?.material !== undefined && !isIndex(primitive.material, report.materialCount)) {
        report.errors.push(`${label} has an invalid material index`);
      }
      const position = record(primitive?.attributes)?.POSITION;
      if (!isIndex(position, accessors.length)) {
        report.errors.push(`${label} has no valid POSITION accessor`);
      } else {
        positions.add(position);
      }
    }
  }

  const bounds: NonNullable<GlbInspectionReport["bounds"]> = {
    min: [Infinity, Infinity, Infinity],
    max: [-Infinity, -Infinity, -Infinity],
  };
  let boundedPositions = 0;
  for (const index of positions) {
    const accessor = record(accessors[index]);
    const min = accessor?.min;
    const max = accessor?.max;
    if (
      !finiteTuple(min, 3) ||
      !finiteTuple(max, 3) ||
      min.some((value, axis) => value > max[axis]!) ||
      min.every((value, axis) => value === max[axis])
    ) {
      report.errors.push(
        `POSITION accessor ${index} must have finite, ordered min/max bounds with non-zero extent`,
      );
      continue;
    }
    boundedPositions++;
    for (const axis of [0, 1, 2] as const) {
      bounds.min[axis] = Math.min(bounds.min[axis], min[axis]!);
      bounds.max[axis] = Math.max(bounds.max[axis], max[axis]!);
    }
  }
  report.hasBounds = boundedPositions > 0 && boundedPositions === positions.size;
  if (report.hasBounds) report.bounds = bounds;
}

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
        optionalTools: ["sculta"],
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
      },
    ];
  }

  resolveRequiredWriteClaims(project: CreationProject, task: PlanTaskRecord): string[] {
    if (
      task.capability !== "modeling.generate_glb" &&
      task.capability !== "modeling.apply_material"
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
        outputs: [output],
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
      const report = verifyBlenderScript({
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
    if (capability !== "modeling.apply_material" && materialId && !presetId) {
      throw new Error("materialId requires presetModelId");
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
          inferredProvider !== MODELING_PROVIDER_IDS.builtin &&
          assignedProviderId !== inferredProvider
        ) {
          throw new Error(
            `Selected modeling provider '${assignedProviderId}' cannot run parameters intended for '${inferredProvider}'; add requiredFeatures or request the matching provider`,
          );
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
