import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { isToolDisabled, ResourceDisabledError } from "../../../platform/config/index.js";
import type {
  AdapterTaskContext,
  AdapterToolProbe,
  ResourceSet,
} from "../../../platform/contracts/index.js";
import {
  atomicWritePlatformFile,
  resolveContainedPlatformPath,
} from "../../../platform/core/paths.js";
import {
  buildSafeSpawnInvocation,
  sanitizeWorkerEnv,
} from "../../../platform/core/processUtils.js";
import { buildResourceProviderFromMeta } from "../../../platform/plugins/capabilityProvider.js";
import { withRenderLock } from "../../../platform/roles/shared/renderLock.js";
import { verifyBlenderScript } from "./blenderVerify.js";
import {
  blenderModelingCommand,
  findModelingToolCommand,
  probeModelingTool,
  resolveScultaCommand,
  type ToolCommand,
} from "./drivers/toolCommand.js";

export {
  blenderModelingCommand,
  findModelingToolCommand,
  probeModelingTool,
  resolveScultaCommand,
  type ToolCommand,
};

import {
  MODELING_PROVIDER_IDS,
  type ModelingGenerateProviderId,
  modelingGenerateResourceSet,
} from "./modelingProviders.js";

export interface ModelingToolProbeContext {
  repoRoot: string;
}

export interface ModelingGenerateContext {
  repoRoot: string;
  dataRoot: string;
  taskContext: AdapterTaskContext;
  root: string;
  temporaryGlbPath: string;
  presetGlb: (presetId: string) => string;
}

export interface ModelingProviderModule {
  readonly providerId: string;
  readonly toolId?: string;
  readonly name: string;
  readonly description: string;
  readonly features: readonly string[];
  readonly outputKinds: readonly string[];
  readonly requiredTools: readonly string[];
  readonly priority: number;
  readonly estimatedCost: "low" | "medium" | "high";
  matchesParameters(params: Record<string, unknown>): boolean;
  probeTools(ctx: ModelingToolProbeContext): AdapterToolProbe[];
  generateGlb(ctx: ModelingGenerateContext): Promise<{ logs?: string }>;
}

type Vector3 = [number, number, number];

export function finiteTuple(value: unknown, length: number): value is number[] {
  return (
    Array.isArray(value) && value.length === length && Array.from(value).every(Number.isFinite)
  );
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

const MAX_MODELING_OUTPUT_BYTES = 16 * 1024 * 1024;
const MAX_MODELING_OUTPUT_CHARS = 8 * 1024 * 1024;

function appendBoundedTail(current: string, chunk: string, maxChars: number): string {
  const combined = current + chunk;
  if (combined.length <= maxChars) return combined;
  const marker = "[...output truncated...]\n";
  const tailLength = maxChars - marker.length;
  return marker + combined.slice(combined.length - tailLength);
}

export function runModelingTool(
  command: ToolCommand,
  args: string[],
  context: AdapterTaskContext,
  stdin?: string,
): Promise<string> {
  const invocation = buildSafeSpawnInvocation(command.filename, [...command.args, ...args]);
  const env = sanitizeWorkerEnv({ PYTHONDONTWRITEBYTECODE: "1" });
  const timeoutMs = context.task.budget.timeoutSec * 1000;
  if (invocation.windowsVerbatimArguments) {
    return new Promise((resolve, reject) => {
      const child = spawn(invocation.command, invocation.args, {
        cwd: context.stagingDir,
        signal: context.signal,
        timeout: timeoutMs,
        windowsHide: true,
        windowsVerbatimArguments: true,
        env,
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      let spawnError: Error | undefined;
      child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
        stdout = appendBoundedTail(stdout, chunk, MAX_MODELING_OUTPUT_CHARS);
      });
      child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
        stderr = appendBoundedTail(stderr, chunk, MAX_MODELING_OUTPUT_CHARS);
      });
      child.on("error", (error) => {
        spawnError = error;
      });
      child.on("close", (code, exitSignal) => {
        if (spawnError || code !== 0) {
          const detail = stderr.trim() || spawnError?.message || `exit ${exitSignal ?? code}`;
          reject(
            new Error(`${path.basename(command.resolvedPath)} failed: ${detail}`, {
              cause: spawnError,
            }),
          );
        } else {
          resolve([stdout.trim(), stderr.trim()].filter(Boolean).join("\n"));
        }
      });
      child.stdin?.on("error", () => {
        // Process exit and launch failures are reported by spawn's close/error events.
      });
      child.stdin?.end(stdin);
    });
  }
  return new Promise((resolve, reject) => {
    const child = execFile(
      invocation.command,
      invocation.args,
      {
        cwd: context.stagingDir,
        signal: context.signal,
        timeout: timeoutMs,
        maxBuffer: MAX_MODELING_OUTPUT_BYTES,
        windowsHide: true,
        env,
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

export function stringParameter(
  parameters: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = parameters[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value.trim())
    throw new Error(`${key} must be a non-empty string`);
  return value;
}

function disabledProbe(toolId: string, resourceId = toolId): AdapterToolProbe {
  return {
    toolId,
    available: false,
    required: false,
    detail: `Resource '${resourceId}' is disabled in plugin registry (enabled: false)`,
  };
}

// Keep the default resource descriptions shared with callers of modelingResourceSets().
const { providers: defaultProviders, ...generateSet } = modelingGenerateResourceSet();

function defaultMetadata(providerId: ModelingGenerateProviderId) {
  const { name, description, features, outputKinds, requiredTools, priority, estimatedCost } =
    defaultProviders.find((provider) => provider.id === providerId)!;
  return {
    providerId,
    name,
    description,
    features,
    outputKinds,
    requiredTools,
    priority,
    estimatedCost,
  };
}

export const builtinProceduralModelingModule: ModelingProviderModule = {
  ...defaultMetadata(MODELING_PROVIDER_IDS.builtin),
  matchesParameters: (p) => p.source === "procedural",
  probeTools: () => [],
  async generateGlb({ taskContext, temporaryGlbPath }) {
    const { parameters } = taskContext.task;
    const { size, baseColorFactor, metallicFactor, roughnessFactor } = parameters as BoxOptions;
    const name = stringParameter(parameters, "name");
    fs.writeFileSync(
      temporaryGlbPath,
      buildProceduralGlbBox({ name, size, baseColorFactor, metallicFactor, roughnessFactor }),
      { flag: "wx" },
    );
    return {};
  },
};

export const blenderBpyModelingModule: ModelingProviderModule = {
  ...defaultMetadata(MODELING_PROVIDER_IDS.blender),
  toolId: "blender-3d",
  matchesParameters: (p) => p.bpyScript !== undefined,
  probeTools() {
    if (isToolDisabled("blender-3d")) return [disabledProbe("blender-3d")];
    return [probeModelingTool("blender-3d", blenderModelingCommand())];
  },
  async generateGlb({ taskContext, root, temporaryGlbPath }) {
    const { parameters } = taskContext.task;
    const bpyScript = stringParameter(parameters, "bpyScript");
    if (!bpyScript) {
      if (parameters.scultaScript !== undefined)
        throw new Error("Blender modeling provider requires bpyScript");
      throw new Error(
        "Blender modeling provider requires bpyScript, a presetModelId, or a compatible source parameter",
      );
    }
    const verification = verifyBlenderScript({
      scriptCode: bpyScript,
      repoRoot: taskContext.repoRoot,
    });
    if (!verification.ok) {
      throw new Error(
        `Blender bpyScript failed pre-execution verification: ${verification.blockingIssues.join("; ")}`,
      );
    }
    const command = blenderModelingCommand();
    if (!probeModelingTool("blender-3d", command).available)
      throw new Error("Tool unavailable: blender-3d");
    const scriptPath = resolveContainedPlatformPath(root, "provider-script.py");
    atomicWritePlatformFile(root, scriptPath, bpyScript);
    const logs = await withRenderLock(
      {
        lockName: "gpu_render",
        repoRoot: taskContext.repoRoot,
        label: "provider:blender-bpy",
        signal: taskContext.signal,
      },
      () =>
        runModelingTool(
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
            temporaryGlbPath,
          ],
          taskContext,
        ),
    );
    if (!fs.statSync(temporaryGlbPath, { throwIfNoEntry: false })?.isFile()) {
      throw new Error("Blender modeling script did not write the target GLB");
    }
    return { logs };
  },
};

export const scultaParametricModelingModule: ModelingProviderModule = {
  ...defaultMetadata(MODELING_PROVIDER_IDS.sculta),
  toolId: "sculta-mcp",
  matchesParameters: (p) => p.scultaScript !== undefined,
  probeTools() {
    if (isToolDisabled("sculta-mcp")) {
      return [disabledProbe("sculta", "sculta-mcp"), disabledProbe("sculta-mcp")];
    }
    return [
      probeModelingTool("sculta", resolveScultaCommand("sculta")),
      probeModelingTool("sculta-mcp", resolveScultaCommand("sculta-mcp"), true),
    ];
  },
  async generateGlb({ taskContext, temporaryGlbPath }) {
    if (isToolDisabled("sculta-mcp")) {
      throw new ResourceDisabledError("modelingTools", "sculta-mcp");
    }
    const scultaScript = stringParameter(taskContext.task.parameters, "scultaScript");
    if (!scultaScript) throw new Error("Sculta modeling provider requires scultaScript");
    const command = resolveScultaCommand("sculta");
    if (!probeModelingTool("sculta", command).available)
      throw new Error("Tool unavailable: sculta CLI");
    const logs = await runModelingTool(
      command,
      ["eval", "--scene", "--out", temporaryGlbPath, "-"],
      taskContext,
      scultaScript,
    );
    return { logs };
  },
};

export class ModelingProviderRegistry {
  private readonly modules = new Map<string, ModelingProviderModule>();

  register(module: ModelingProviderModule): ModelingProviderModule {
    if (this.modules.has(module.providerId)) {
      throw new Error(`Duplicate modeling provider '${module.providerId}'`);
    }
    this.modules.set(module.providerId, module);
    return module;
  }

  get(providerId: string): ModelingProviderModule | undefined {
    return this.modules.get(providerId);
  }

  list(): ModelingProviderModule[] {
    return [...this.modules.values()];
  }

  inferProviderId(params: Record<string, unknown>): string {
    if (typeof params.providerId === "string") return params.providerId;
    for (const module of this.modules.values()) {
      if (module.providerId !== MODELING_PROVIDER_IDS.builtin && module.matchesParameters(params)) {
        return module.providerId;
      }
    }
    return MODELING_PROVIDER_IDS.builtin;
  }

  probeAllTools(
    ctx: ModelingToolProbeContext,
    requiredTools?: ReadonlySet<string>,
  ): AdapterToolProbe[] {
    const probes = new Map<string, AdapterToolProbe>();
    for (const module of this.modules.values()) {
      if (
        requiredTools &&
        requiredTools.size > 0 &&
        !module.requiredTools.some((t) => requiredTools.has(t)) &&
        (!module.toolId || !requiredTools.has(module.toolId))
      ) {
        continue;
      }
      for (const probe of module.probeTools(ctx)) {
        if (requiredTools && requiredTools.size > 0 && !requiredTools.has(probe.toolId)) continue;
        if (!probes.has(probe.toolId)) probes.set(probe.toolId, probe);
      }
    }
    return [...probes.values()];
  }

  toGenerateResourceSet(options?: { isEnabled?: (toolId: string) => boolean }): ResourceSet {
    return {
      ...generateSet,
      providers: this.list().map((mod) =>
        buildResourceProviderFromMeta(
          {
            id: mod.providerId,
            domain: "modeling",
            pool: "modelingTools",
            resourceSetId: generateSet.id,
            adapterId: "modeling",
            name: mod.name,
            description: mod.description,
            features: mod.features,
            outputKinds: mod.outputKinds,
            requiredTools: mod.requiredTools,
            priority: mod.priority,
            estimatedCost: mod.estimatedCost,
            toolId: mod.toolId,
          },
          mod.toolId ? (options?.isEnabled?.(mod.toolId) ?? true) : true,
        ),
      ),
    };
  }
}

export function createDefaultModelingProviderRegistry(): ModelingProviderRegistry {
  const registry = new ModelingProviderRegistry();
  registry.register(builtinProceduralModelingModule);
  registry.register(blenderBpyModelingModule);
  registry.register(scultaParametricModelingModule);
  return registry;
}
