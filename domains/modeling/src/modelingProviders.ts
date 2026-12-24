import type {
  CapabilityDeclaration,
  ResourceProvider,
  ResourceSet,
} from "../../../platform/contracts/index.js";

export const MODELING_GENERATE_RESOURCE_SET_ID = "modeling.generate_model";
export const MODELING_GENERATE_CAPABILITY = "modeling.generate_glb";
export const MODELING_PROVIDER_IDS = {
  builtin: "builtin-procedural",
  blender: "blender-bpy",
  sculta: "sculta-parametric",
} as const;

export type ModelingGenerateProviderId =
  (typeof MODELING_PROVIDER_IDS)[keyof typeof MODELING_PROVIDER_IDS];

export function modelingGenerateResourceSet(): ResourceSet {
  const provider = (
    id: string,
    name: string,
    features: string[],
    requiredTools: string[],
    priority: number,
    description: string,
    estimatedCost: "low" | "medium" | "high",
  ): ResourceProvider => ({
    id,
    resourceSetId: MODELING_GENERATE_RESOURCE_SET_ID,
    name,
    description,
    kind: "adapter",
    adapterId: "modeling",
    features,
    outputKinds: ["model_3d"],
    requiredTools,
    optionalTools: [],
    priority,
    estimatedCost,
    enabled: true,
    notes: "",
  });
  return {
    id: MODELING_GENERATE_RESOURCE_SET_ID,
    name: "Model generation providers",
    description:
      "Select a geometry provider for modeling.generate_glb; all providers use the same GLB artifact contract.",
    capability: MODELING_GENERATE_CAPABILITY,
    workspaceKind: "modeling",
    providers: [
      provider(
        MODELING_PROVIDER_IDS.builtin,
        "Built-in procedural geometry",
        ["procedural", "simple", "fast"],
        [],
        80,
        "Create a lightweight procedural mesh without external executables.",
        "low",
      ),
      provider(
        MODELING_PROVIDER_IDS.blender,
        "Blender bpy scripting",
        ["organic", "hard_surface", "animation", "materials", "scene"],
        ["blender-3d"],
        110,
        "Generate or convert models with headless Blender and bpy.",
        "high",
      ),
      provider(
        MODELING_PROVIDER_IDS.sculta,
        "Sculta parametric modeling",
        ["hard_surface", "parametric", "watertight", "blueprint"],
        ["sculta-mcp"],
        120,
        "Run a parametric Sculta script and validate the exported GLB.",
        "medium",
      ),
    ],
  };
}

export function modelingResourceSets(generateSetOverride?: ResourceSet): ResourceSet[] {
  return [
    generateSetOverride ?? modelingGenerateResourceSet(),
    {
      id: "modeling.apply_material",
      name: "GLB PBR material embedding",
      description: "Embed catalog PBR maps into an upstream staged GLB or preset GLB.",
      capability: "modeling.apply_material",
      workspaceKind: "modeling",
      providers: [
        {
          id: "builtin-pbr-embed",
          resourceSetId: "modeling.apply_material",
          name: "Built-in GLB PBR embedder",
          description: "Embeds baseColor, normal, and ORM textures directly into a GLB 2.0 buffer.",
          kind: "adapter",
          adapterId: "modeling",
          features: ["pbr", "glb", "deterministic", "fast"],
          outputKinds: ["model_3d"],
          requiredTools: [],
          optionalTools: [],
          priority: 100,
          estimatedCost: "low",
          enabled: true,
          notes: "",
        },
      ],
    },
    {
      id: "modeling.render_still",
      name: "3D studio still rendering",
      description: "Render transparent Cycles studio stills from a GLB model.",
      capability: "modeling.render_still",
      workspaceKind: "modeling",
      providers: [
        {
          id: "blender-cycles-still",
          resourceSetId: "modeling.render_still",
          name: "Blender Cycles studio still",
          description: "Renders a photoreal transparent PNG still with HDRI studio lighting.",
          kind: "adapter",
          adapterId: "modeling",
          features: ["cycles", "hdri", "transparent", "photoreal"],
          outputKinds: ["image", "image_png"],
          requiredTools: ["blender-3d"],
          optionalTools: [],
          priority: 110,
          estimatedCost: "high",
          enabled: true,
          notes: "",
        },
      ],
    },
    {
      id: "modeling.render_scene",
      name: "3D Blender scene rendering",
      description: "Render an authored Blender scene script behind the serialized gpu_render lock.",
      capability: "modeling.render_scene",
      workspaceKind: "modeling",
      providers: [
        {
          id: "blender-scene-render",
          resourceSetId: "modeling.render_scene",
          name: "Blender scene render",
          description: "Executes a verified bpy scene script and renders final PNG frame(s).",
          kind: "adapter",
          adapterId: "modeling",
          features: ["cycles", "eevee", "scene", "bpy"],
          outputKinds: ["image", "image_png"],
          requiredTools: ["blender-3d"],
          optionalTools: [],
          priority: 110,
          estimatedCost: "high",
          enabled: true,
          notes: "",
        },
      ],
    },
    {
      id: "modeling.turntable",
      name: "3D turntable rendering",
      description: "Render a 360-degree PNG turntable sequence from a GLB model.",
      capability: "modeling.turntable",
      workspaceKind: "modeling",
      providers: [
        {
          id: "blender-turntable",
          resourceSetId: "modeling.turntable",
          name: "Blender 360 turntable",
          description:
            "Renders multi-angle turntable frames for silhouette and material inspection.",
          kind: "adapter",
          adapterId: "modeling",
          features: ["turntable", "eevee", "cycles"],
          outputKinds: ["image", "image_png"],
          requiredTools: ["blender-3d"],
          optionalTools: [],
          priority: 100,
          estimatedCost: "medium",
          enabled: true,
          notes: "",
        },
      ],
    },
    {
      id: "modeling.convert",
      name: "3D format conversion",
      description:
        "Convert .blend/.obj/.fbx/.stl/.ply/.usd models to GLB 2.0 via headless Blender.",
      capability: "modeling.convert",
      workspaceKind: "modeling",
      providers: [
        {
          id: "blender-convert",
          resourceSetId: "modeling.convert",
          name: "Blender GLB converter",
          description: "Imports external 3D formats and exports centered/Draco GLB 2.0.",
          kind: "adapter",
          adapterId: "modeling",
          features: ["convert", "glb", "draco", "center"],
          outputKinds: ["model_3d"],
          requiredTools: ["blender-3d"],
          optionalTools: [],
          priority: 100,
          estimatedCost: "medium",
          enabled: true,
          notes: "",
        },
      ],
    },
    {
      id: "modeling.qc",
      name: "3D modeling QC",
      description: "Deterministic GLB/SVG/render QC verification and contact-sheet generation.",
      capability: "modeling.qc",
      workspaceKind: "modeling",
      providers: [
        {
          id: "builtin-modeling-qc",
          resourceSetId: "modeling.qc",
          name: "Built-in modeling QC verifier",
          description:
            "Checks GLB structure, polycount budget, UV/normals, SVG blueprints, and frames.",
          kind: "adapter",
          adapterId: "modeling",
          features: ["qc", "glb", "svg", "deterministic"],
          outputKinds: ["qc_report"],
          requiredTools: [],
          optionalTools: ["ffmpeg"],
          priority: 100,
          estimatedCost: "low",
          enabled: true,
          notes: "",
        },
      ],
    },
  ];
}

export function modelingGenerateProviderFromParameters(
  parameters: Record<string, unknown>,
): ModelingGenerateProviderId {
  const requested = parameters.providerId;
  if (requested !== undefined) {
    if (
      typeof requested !== "string" ||
      !Object.values(MODELING_PROVIDER_IDS).includes(requested as ModelingGenerateProviderId)
    ) {
      throw new Error(
        `Unknown modeling provider '${String(requested)}'. Expected one of: ${Object.values(MODELING_PROVIDER_IDS).join(", ")}`,
      );
    }
    return requested as ModelingGenerateProviderId;
  }
  if (typeof parameters.bpyScript === "string" && parameters.bpyScript.trim())
    return MODELING_PROVIDER_IDS.blender;
  if (typeof parameters.scultaScript === "string" && parameters.scultaScript.trim())
    return MODELING_PROVIDER_IDS.sculta;
  return MODELING_PROVIDER_IDS.builtin;
}

export function modelingProviderFeatureInference(providerId: ModelingGenerateProviderId): string[] {
  const fallback: Record<ModelingGenerateProviderId, string[]> = {
    [MODELING_PROVIDER_IDS.builtin]: ["procedural"],
    [MODELING_PROVIDER_IDS.blender]: ["organic", "scene"],
    [MODELING_PROVIDER_IDS.sculta]: ["hard_surface", "parametric"],
  };
  return fallback[providerId];
}

export function modelingProviderCapability(
  providerId: ModelingGenerateProviderId,
): CapabilityDeclaration {
  const set = modelingGenerateResourceSet();
  const provider = set.providers.find((entry) => entry.id === providerId)!;
  return {
    capability: MODELING_GENERATE_CAPABILITY,
    adapterId: "modeling",
    workspaceKind: "modeling",
    description: provider.description,
    outputKinds: provider.outputKinds,
    requiredTools: provider.requiredTools,
    optionalTools: provider.optionalTools,
    mutatesWorkspace: true,
    requiredWriteClaims: [],
    supportsWorkers: false,
  };
}

export function selectedProviderId(task: {
  executorPolicy?: { providerId?: string };
}): ModelingGenerateProviderId | undefined {
  const id = task.executorPolicy?.providerId;
  if (id === undefined) return undefined;
  if (!Object.values(MODELING_PROVIDER_IDS).includes(id as ModelingGenerateProviderId))
    throw new Error(`Unknown modeling provider '${id}'`);
  return id as ModelingGenerateProviderId;
}
