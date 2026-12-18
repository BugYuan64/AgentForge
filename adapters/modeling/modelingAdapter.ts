import { execFile, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  isToolDisabled,
  ResourceDisabledError,
  resolveRuntimeToolCommand,
} from "../../platform/config/index.js";
import type {
  AdapterEnvironmentProbe,
  AdapterPatchContext,
  AdapterTaskContext,
  AdapterTaskExecutionResult,
  AdapterToolProbe,
  CapabilityDeclaration,
  CheckResult,
  CheckScope,
  CommittedTaskArtifact,
  CreationProject,
  DomainAdapter,
  DomainPatchOperation,
  PlanTaskRecord,
  StagedOutputFile,
} from "../../platform/contracts/index.js";
import { EntityIdSchema } from "../../platform/contracts/index.js";
import { platformShortId } from "../../platform/core/hash.js";
import {
  atomicWritePlatformFile,
  normalizePlatformRelativePath,
  resolveContainedPlatformPath,
} from "../../platform/core/paths.js";
import { workspaceClaimKey } from "../../platform/core/workspaceRegistry.js";
import { embedMaterial, embedMaterialBuffer } from "../../video/core/modelMaterial.js";
import { findPreset, resolvePresetFile } from "../../video/core/presetCatalog.js";
import {
  MODELING_PROVIDER_IDS,
  type ModelingGenerateProviderId,
  modelingGenerateProviderFromParameters,
  selectedProviderId,
} from "./modelingProviders.js";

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

function finiteTuple(value: unknown, length: number): value is number[] {
  return (
    Array.isArray(value) && value.length === length && Array.from(value).every(Number.isFinite)
  );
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

interface BoxOptions {
  name?: string;
  size?: Vector3;
  baseColorFactor?: [number, number, number, number];
  metallicFactor?: number;
  roughnessFactor?: number;
}

export function buildProceduralGlbBox({
  name = "Box",
  size = [1, 1, 1],
  baseColorFactor = [0.8, 0.8, 0.8, 1],
  metallicFactor = 0,
  roughnessFactor = 0.5,
}: BoxOptions = {}): Buffer {
  if (!finiteTuple(size, 3)) throw new Error("Box size must contain three finite dimensions");
  const half = (value: number) => Math.fround(value / 2);
  const [x, y, z] = [half(size[0]), half(size[1]), half(size[2])] as const;
  if ([x, y, z].some((value) => !Number.isFinite(value) || value <= 0)) {
    throw new Error("Box dimensions must produce positive, finite Float32 half-extents");
  }
  if (
    !finiteTuple(baseColorFactor, 4) ||
    [...baseColorFactor, metallicFactor, roughnessFactor].some(
      (value) => !Number.isFinite(value) || value < 0 || value > 1,
    )
  ) {
    throw new Error("Box material factors must be finite numbers in [0, 1]");
  }

  const corners: Vector3[] = [
    [-x, -y, -z],
    [x, -y, -z],
    [x, y, -z],
    [-x, y, -z],
    [-x, -y, z],
    [x, -y, z],
    [x, y, z],
    [-x, y, z],
  ];
  // Each face uses counterclockwise winding and its own normals and UVs.
  const faces = [
    { corners: [0, 3, 2, 1], normal: [0, 0, -1] },
    { corners: [4, 5, 6, 7], normal: [0, 0, 1] },
    { corners: [0, 4, 7, 3], normal: [-1, 0, 0] },
    { corners: [1, 2, 6, 5], normal: [1, 0, 0] },
    { corners: [0, 1, 5, 4], normal: [0, -1, 0] },
    { corners: [3, 7, 6, 2], normal: [0, 1, 0] },
  ];
  const uvs = [
    [0, 0],
    [1, 0],
    [1, 1],
    [0, 1],
  ];
  const vertexCount = 24;
  const indexCount = 36;
  const vertexStride = 32;
  const indexOffset = vertexCount * vertexStride;
  const bin = Buffer.alloc(indexOffset + indexCount * 2);
  for (const [faceIndex, face] of faces.entries()) {
    const firstVertex = faceIndex * 4;
    for (const [index, corner] of face.corners.entries()) {
      const vertex = [...corners[corner]!, ...face.normal, ...uvs[index]!];
      for (const [component, value] of vertex.entries()) {
        bin.writeFloatLE(value, (firstVertex + index) * vertexStride + component * 4);
      }
    }
    for (const [index, offset] of [0, 1, 2, 0, 2, 3].entries()) {
      bin.writeUInt16LE(firstVertex + offset, indexOffset + (faceIndex * 6 + index) * 2);
    }
  }

  const document = {
    asset: { version: "2.0" },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ name, mesh: 0 }],
    meshes: [
      {
        name,
        primitives: [
          { attributes: { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2 }, indices: 3, material: 0 },
        ],
      },
    ],
    materials: [{ pbrMetallicRoughness: { baseColorFactor, metallicFactor, roughnessFactor } }],
    accessors: [
      {
        bufferView: 0,
        componentType: 5126,
        count: vertexCount,
        type: "VEC3",
        min: [-x, -y, -z],
        max: [x, y, z],
      },
      { bufferView: 0, byteOffset: 12, componentType: 5126, count: vertexCount, type: "VEC3" },
      { bufferView: 0, byteOffset: 24, componentType: 5126, count: vertexCount, type: "VEC2" },
      {
        bufferView: 1,
        componentType: 5123,
        count: indexCount,
        type: "SCALAR",
        min: [0],
        max: [vertexCount - 1],
      },
    ],
    bufferViews: [
      { buffer: 0, byteLength: indexOffset, byteStride: vertexStride, target: 34962 },
      { buffer: 0, byteOffset: indexOffset, byteLength: bin.length - indexOffset, target: 34963 },
    ],
    buffers: [{ byteLength: bin.length }],
  };
  const json = Buffer.from(JSON.stringify(document));
  const padding = Buffer.alloc((4 - (json.length % 4)) % 4, 0x20);
  const header = Buffer.alloc(20);
  header.write("glTF", 0);
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(header.length + json.length + padding.length + 8 + bin.length, 8);
  header.writeUInt32LE(json.length + padding.length, 12);
  header.write("JSON", 16);
  const binHeader = Buffer.alloc(8);
  binHeader.writeUInt32LE(bin.length, 0);
  binHeader.write("BIN\0", 4);
  return Buffer.concat([header, json, padding, binHeader, bin]);
}

interface ToolCommand {
  filename: string;
  args: string[];
  resolvedPath: string;
}

function findToolCommand(command: string): ToolCommand {
  const hasDirectory = path.dirname(command) !== ".";
  const directories = hasDirectory ? [""] : (process.env.PATH ?? "").split(path.delimiter);
  const extensions =
    process.platform === "win32" && !path.extname(command) ? [".exe", ".com", ".cmd"] : [""];
  for (const directory of directories) {
    if (!hasDirectory && !directory) continue;
    for (const extension of extensions) {
      const filename = path.resolve(directory, command + extension);
      if (!fs.statSync(filename, { throwIfNoEntry: false })?.isFile()) continue;
      if (process.platform === "win32" && /\.cmd$/i.test(filename)) {
        // Resolve the npm Sculta launcher without invoking cmd.exe or interpolating task arguments.
        const bin = path.basename(filename, ".cmd");
        if (bin !== "sculta" && bin !== "sculta-mcp") continue;
        const entry = path.join(
          path.dirname(filename),
          "node_modules",
          "sculta-3d",
          "bin",
          `${bin}.mjs`,
        );
        if (fs.statSync(entry, { throwIfNoEntry: false })?.isFile()) {
          return { filename: process.execPath, args: [entry], resolvedPath: filename };
        }
        continue;
      }
      try {
        fs.accessSync(filename, fs.constants.X_OK);
        return { filename, args: [], resolvedPath: filename };
      } catch {
        // Keep searching PATH for an executable copy.
      }
    }
  }
  return { filename: command, args: [], resolvedPath: command };
}

const mcpInitialize = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "modeling-probe", version: "1" },
  },
});

function probeTool(toolId: string, command: ToolCommand, mcp = false): AdapterToolProbe {
  const result = spawnSync(command.filename, [...command.args, ...(mcp ? [] : ["--version"])], {
    encoding: "utf8",
    input: mcp ? `${mcpInitialize}\n` : "",
    timeout: 5000,
    windowsHide: true,
  });
  let version: string | undefined;
  if (result.status === 0) {
    const firstLine = (result.stdout.trim() || result.stderr.trim()).split(/\r?\n/, 1)[0];
    if (mcp && firstLine) {
      try {
        const response = record(JSON.parse(firstLine));
        const serverInfo = record(record(response?.result)?.serverInfo);
        if (typeof serverInfo?.version === "string") version = serverInfo.version;
      } catch {
        // An invalid handshake leaves the MCP server unavailable.
      }
    } else {
      version = firstLine || undefined;
    }
  }
  const available = result.status === 0 && (!mcp || Boolean(version));
  return {
    toolId,
    available,
    required: false,
    version,
    resolvedPath: available ? command.resolvedPath : undefined,
    detail: available
      ? (version ?? "Version command succeeded")
      : result.error?.message || result.stderr?.trim() || `Probe failed (exit ${result.status})`,
  };
}

function runTool(
  command: ToolCommand,
  args: string[],
  context: AdapterTaskContext,
  stdin?: string,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      command.filename,
      [...command.args, ...args],
      {
        cwd: context.stagingDir,
        signal: context.signal,
        timeout: context.task.budget.timeoutSec * 1000,
        windowsHide: true,
        env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
      },
      (error, stdout, stderr) => {
        if (error) {
          reject(
            new Error(
              `${path.basename(command.resolvedPath)} failed: ${stderr.trim() || error.message}`,
              { cause: error },
            ),
          );
        } else {
          resolve([stdout.trim(), stderr.trim()].filter(Boolean).join("\n"));
        }
      },
    );
    child.stdin?.on("error", () => {
      // Process exit and launch failures are reported by execFile's callback.
    });
    child.stdin?.end(stdin);
  });
}

function stringParameter(parameters: Record<string, unknown>, key: string): string | undefined {
  const value = parameters[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value.trim())
    throw new Error(`${key} must be a non-empty string`);
  return value;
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

  constructor(private readonly deps: { repoRoot: string; dataRoot: string }) {}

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
    if (!artifact) throw new Error("Modeling task did not produce a model_3d artifact");
    if (!/\.glb$/i.test(artifact.filename)) {
      throw new Error(`Modeling task output '${artifact.filename}' is not a GLB artifact`);
    }
    return [this.scenePatch({ project, task }, artifact)];
  }

  probe(): AdapterEnvironmentProbe {
    const blenderProbe: AdapterToolProbe = isToolDisabled("blender-3d")
      ? {
          toolId: "blender-3d",
          available: false,
          required: false,
          detail: "Resource 'blender-3d' is disabled in plugin registry (enabled: false)",
        }
      : probeTool("blender-3d", this.blenderCommand());
    const scultaDisabled = isToolDisabled("sculta-mcp");
    const scultaCliProbe: AdapterToolProbe = scultaDisabled
      ? {
          toolId: "sculta",
          available: false,
          required: false,
          detail: "Resource 'sculta-mcp' is disabled in plugin registry (enabled: false)",
        }
      : probeTool("sculta", findToolCommand("sculta"));
    const scultaMcpProbe: AdapterToolProbe = scultaDisabled
      ? {
          toolId: "sculta-mcp",
          available: false,
          required: false,
          detail: "Resource 'sculta-mcp' is disabled in plugin registry (enabled: false)",
        }
      : probeTool("sculta-mcp", findToolCommand("sculta-mcp"), true);
    return {
      adapterId: this.id,
      workspaceKind: this.workspaceKind,
      available: true,
      tools: [blenderProbe, scultaCliProbe, scultaMcpProbe],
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

  private blenderCommand(): ToolCommand {
    return findToolCommand(resolveRuntimeToolCommand("blender-3d", "blender"));
  }

  private presetGlb(presetId: string): string {
    const { repoRoot } = this.deps;
    const model = findPreset(repoRoot, "models", presetId);
    const filename = resolvePresetFile(repoRoot, "models", model);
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
    const scultaScript = stringParameter(parameters, "scultaScript");
    const explicitProvider = selectedProviderId(context.task);
    const assignedProviderId = context.attempt.providerId ?? context.task.executorPolicy.providerId;
    const inferredProvider = modelingGenerateProviderFromParameters(parameters);
    // A resource-set scheduler may auto-select a specialized adapter (for example
    // Sculta) even when the task parameters explicitly ask for procedural geometry.
    // Honor the parameter contract unless the caller explicitly selected a provider.
    const explicitInputIntent =
      parameters.source === "procedural" ||
      parameters.scultaScript !== undefined ||
      parameters.bpyScript !== undefined;
    const presetIntent = presetId !== undefined;
    const provider =
      explicitProvider ??
      (explicitInputIntent
        ? inferredProvider
        : presetIntent
          ? MODELING_PROVIDER_IDS.builtin
          : assignedProviderId !== undefined
            ? (assignedProviderId as ModelingGenerateProviderId)
            : inferredProvider);
    if (
      assignedProviderId !== undefined &&
      explicitProvider === undefined &&
      (parameters.scultaScript !== undefined || parameters.bpyScript !== undefined) &&
      inferredProvider !== provider
    ) {
      throw new Error(
        `Selected modeling provider '${provider}' cannot run parameters intended for '${inferredProvider}'; add requiredFeatures or request the matching provider`,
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
    if (
      capability === "modeling.generate_glb" &&
      provider === MODELING_PROVIDER_IDS.blender &&
      !stringParameter(parameters, "bpyScript") &&
      !stringParameter(parameters, "scultaScript") &&
      !stringParameter(parameters, "presetModelId")
    ) {
      throw new Error(
        "Blender modeling provider requires bpyScript, a presetModelId, or a compatible source parameter",
      );
    }
    const { repoRoot } = this.deps;
    const output = resolveContainedPlatformPath(root, filename);
    const temporary = resolveContainedPlatformPath(root, `${platformShortId("model")}.glb`);
    let logs: string | undefined;
    try {
      if (stagedInputGlb && materialId) {
        const material = findPreset(repoRoot, "materials", materialId);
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
          const model = findPreset(repoRoot, "models", presetId);
          const material = findPreset(repoRoot, "materials", materialId);
          fs.writeFileSync(temporary, embedMaterial(repoRoot, model, material), { flag: "wx" });
        } else {
          fs.copyFileSync(this.presetGlb(presetId), temporary, fs.constants.COPYFILE_EXCL);
        }
      } else if (provider === MODELING_PROVIDER_IDS.sculta) {
        if (isToolDisabled("sculta-mcp")) {
          throw new ResourceDisabledError("modelingTools", "sculta-mcp");
        }
        if (!scultaScript) throw new Error("Sculta modeling provider requires scultaScript");
        const command = findToolCommand("sculta");
        if (!probeTool("sculta", command).available)
          throw new Error("Tool unavailable: sculta CLI");
        logs = await runTool(
          command,
          ["eval", "--scene", "--out", temporary, "-"],
          context,
          scultaScript,
        );
      } else if (provider === MODELING_PROVIDER_IDS.blender) {
        const bpyScript = stringParameter(parameters, "bpyScript");
        if (!bpyScript) throw new Error("Blender modeling provider requires bpyScript");
        const command = this.blenderCommand();
        if (!probeTool("blender-3d", command).available)
          throw new Error("Tool unavailable: blender-3d");
        const scriptPath = resolveContainedPlatformPath(root, "provider-script.py");
        atomicWritePlatformFile(root, scriptPath, bpyScript);
        logs = await runTool(
          command,
          [
            "--background",
            "--factory-startup",
            "--disable-autoexec",
            "--python-exit-code",
            "1",
            "--python",
            scriptPath,
            "--",
            "--output",
            temporary,
          ],
          context,
        );
        if (!fs.statSync(temporary, { throwIfNoEntry: false })?.isFile()) {
          throw new Error("Blender modeling script did not write the target GLB");
        }
      } else {
        const { size, baseColorFactor, metallicFactor, roughnessFactor } = parameters as BoxOptions;
        const name = stringParameter(parameters, "name");
        fs.writeFileSync(
          temporary,
          buildProceduralGlbBox({ name, size, baseColorFactor, metallicFactor, roughnessFactor }),
          { flag: "wx" },
        );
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
    const command = this.blenderCommand();
    if (!probeTool("blender-3d", command).available)
      throw new Error("Tool unavailable: blender-3d");
    const input = this.inputGlb(context);
    const { parameters } = context.task;
    const output = resolveContainedPlatformPath(root, filename);
    const temporary = resolveContainedPlatformPath(root, `${platformShortId("render")}.png`);
    const args = [
      "--background",
      "--factory-startup",
      "--disable-autoexec",
      "--python-exit-code",
      "1",
      "--python",
      resolveContainedPlatformPath(this.deps.repoRoot, "video/tools/blender_helper.py"),
      "--",
      "render",
      "--engine",
      "CYCLES",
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
      const hdri = findPreset(this.deps.repoRoot, "hdri", hdriId);
      args.push("--hdri", resolvePresetFile(this.deps.repoRoot, "hdri", hdri));
    }
    if (parameters.transparent === true) args.push("--transparent");
    try {
      const logs = await runTool(command, args, context);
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
