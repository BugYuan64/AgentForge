import type { ModelingPromptSpec } from "../../../../platform/contracts/index.js";
import { registerDomainIdeationRules } from "../../../../platform/orchestration/expertDispatch.js";

export interface ModelingAdvisory {
  code: string;
  severity: "info" | "warning";
  message: string;
  suggestedAction: string;
}

export const MODELING_IDEATION_RULES = [
  "## Modeling Phase-1 Proposal Discipline (3–4 Focused Options, Style-Neutral Default, Inline JSON Schema)",
  "- Follow the staged `modeling-director-workflow` for Phase 1. Keep proposals style-neutral unless the brief or a staged style skill specifies a direction; explicit user directives always take precedence.",
  "- Produce **3 to 4** genuinely distinct proposals in `output/proposals.json`. Do NOT search the workspace for TypeScript schemas; follow the exact JSON keys below.",
  '- Required top-level keys: `{ "schemaVersion": 1, "domain": "modeling", "briefSummary": string, "userIntentAnchor": { "corePremise": string, "preservedConstraints": string[], "mandatoryCopy"?: string[], "explicitStyleCues"?: string[], "explicitProhibitions"?: string[] }, "recommendedProposalId": string, "comparisonSummary": string, "openQuestions"?: [{ "id": string, "question": string, "whyItMatters": string, "defaultChoice"?: string, "options"?: string[] }], "proposals": [...] }`.',
  '- Every item in `proposals[]` MUST include: `id` (slug e.g. `"opt-a"`), `title`, `thematicLens`, `recommendedTheme` (`"obsidian-editorial"` | `"ivory-press"` | `"cobalt-tech"` | `"emerald-pulse"` | `"amber-studio"`), `styleDirection` (distinct 8..1000 chars), `flowStructure` (2..16 string beats), `differentiators` (2..8 strings), `toolingAndAssets` (1..12 strings), `tradeoffs` (<= 500 chars), `preservedUserConstraints` (string[]), `creativeExpansions` (string[]), `lookAndCraft` (`{ microSurface, lightingArchitecture, colorArc, antiDriftNegatives }`), `roleModelPlan` (`[{ role, executorId, currentModel, effort?, rationale? }]` grounded in `context/role-roster.json`), PLUS modeling fields: `purposeMode` (`"cad_precision"` | `"hero_prop_asset"` | `"3d_scene_env"`), `targetDelivery` (`"blender_still"` | `"blender_turntable"` | `"blender_animation_video"` | `"clay_vs_render_video"` | `"web_threejs"` | `"godot_game"` | `"interactive_html_showcase"` | `"cad_print"`), `assetRoute` (`"cad_sculta"` | `"procedural_bpy"` | `"hybrid_gen3d_plus_blender"` | `"imported_asset_kitbash"`), optional `animationPlan` (`{ durationSec, fps, frameStart, frameEnd, cameraMotion, subjectActions, windOrPhysics }`), optional `clayVsRenderSpec` (`{ mode, clayDurationSec?, beautyDurationSec?, flatClayWater? }`), and `bakePolicy` (`{ required, resolution?, maps? }`) whenever real-time GLB/WebGL/HTML delivery is requested.',
  "- For a 3d_scene_env proposal, use lookAndCraft.colorArc to specify a deliberate color script with warm-cool contrast and motivated practical lights by default. If the brief calls for monochrome, describe the intended value hierarchy. Carry this intent into colorScript during refinement.",
  "- For a 3d_scene_env proposal, start four flowStructure beats with foreground:, midground:, background:, and horizonTransition: and describe the staging intent for each. Carry all four into spatialLayers during refinement.",
  "- Explain the hero-vs-environment triangle allocation in tradeoffs for 3d_scene_env, with separate beauty and real-time budgets when both are delivered. Carry those allocations into sceneBudget.",
  "- In toolingAndAssets and lookAndCraft.lightingArchitecture, prioritize catalog PBR sets and photographic HDRI for 3d_scene_env. Use a toolingAndAssets entry starting with lightingProvenance: to name the HDRI asset or fallback source. Carry asset bindings into catalogBindings during refinement.",
  "- For 3d_scene_env with an empty reference list, recommend generating or importing one 2D concept or palette anchor as REF_01 by default. Record the recommendation in toolingAndAssets and preserve any user restrictions on references.",
  "- For a 3d_scene_env interactive_html_showcase, add a toolingAndAssets entry such as hudMode: clean_gallery and carry the mode into htmlShowcaseSpec. Use clean_gallery by default.",
].join("\n");

/** Registers the Phase-1 fallback used when no Director profile supplies mode rules. */
export function ensureModelingIdeationRulesRegistered(): void {
  registerDomainIdeationRules("modeling", () => MODELING_IDEATION_RULES);
}

type ModelingAdvisoryInput = Partial<
  Omit<ModelingPromptSpec, "colorScript" | "spatialLayers" | "htmlShowcaseSpec">
> & {
  colorScript?: Partial<NonNullable<ModelingPromptSpec["colorScript"]>>;
  spatialLayers?: Partial<NonNullable<ModelingPromptSpec["spatialLayers"]>>;
  htmlShowcaseSpec?: Partial<NonNullable<ModelingPromptSpec["htmlShowcaseSpec"]>>;
  lookAndCraft?: { colorArc?: string };
  flowStructure?: string[];
  toolingAndAssets?: string[];
};

export function evaluateModelingAdvisories(spec: ModelingAdvisoryInput): ModelingAdvisory[] {
  const advisories: ModelingAdvisory[] = [];
  if (spec.purposeMode === "cad_precision" && (!spec.views || spec.views.length < 3)) {
    advisories.push({
      code: "cad_missing_ortho_views",
      severity: "warning",
      message:
        "Precision CAD spec has fewer than 3 orthographic views for blueprint cross-checking.",
      suggestedAction: "Include front, top, and side views and export matching .svg blueprints.",
    });
  }
  if (
    (spec.targetDelivery === "godot_game" || spec.targetDelivery === "web_threejs") &&
    spec.polycountBudget === undefined
  ) {
    advisories.push({
      code: "realtime_missing_polycount_budget",
      severity: "warning",
      message: `Real-time delivery '${spec.targetDelivery}' lacks a polycountBudget.`,
      suggestedAction: "Specify polycountBudget and consider LOD decimation for smooth framerate.",
    });
  }
  if (spec.targetDelivery === "godot_game" && !spec.collisionShape) {
    advisories.push({
      code: "godot_missing_collision_shape",
      severity: "info",
      message: "Godot target does not declare collisionShape.",
      suggestedAction: "Declare collisionShape (box, sphere, capsule, convex, or trimesh).",
    });
  }
  if (spec.purposeMode === "3d_scene_env" && !spec.lookdevLighting && !spec.lightingMood) {
    advisories.push({
      code: "scene_missing_lighting_direction",
      severity: "info",
      message: "3D scene environment specifies no lighting mood or lookdev lighting architecture.",
      suggestedAction:
        "Specify HDRI / 3-point lighting mood and color management (AgX Medium High Contrast).",
    });
  }
  if (spec.purposeMode === "3d_scene_env") {
    const layers = spec.spatialLayers;
    const hasSpatialLayers = layers
      ? Boolean(
          layers.foreground && layers.midground && layers.background && layers.horizonTransition,
        )
      : ["foreground", "midground", "background", "horizonTransition"].every((plane) =>
          spec.flowStructure?.some((beat) => {
            const [label, ...intent] = beat.split(":");
            return label?.trim().toLowerCase() === plane.toLowerCase() && intent.join(":").trim();
          }),
        );
    if (!hasSpatialLayers) {
      advisories.push({
        code: "MODELING_ENV_MISSING_SPATIAL_LAYERS",
        severity: "warning",
        message:
          "Environment staging needs a foreground, midground, background, and horizon transition.",
        suggestedAction:
          "Describe each plane and how the landscape, silhouettes, or sky meet at the horizon.",
      });
    }
    const hasColorScript = spec.colorScript
      ? Boolean(spec.colorScript.intent?.trim() && spec.colorScript.tonalRelationship)
      : Boolean(spec.lookAndCraft?.colorArc?.trim());
    if (!hasColorScript) {
      advisories.push({
        code: "MODELING_ENV_MISSING_COLOR_SCRIPT",
        severity: "warning",
        message: "The environment has no declared color script or tonal relationship.",
        suggestedAction:
          "Record the palette, value hierarchy, and any motivated practical lights in colorScript.",
      });
    }
    const declaresLightingSource =
      spec.catalogBindings?.some((binding) => binding.kind === "hdri" && binding.assetId.trim()) ||
      spec.toolingAndAssets?.some((asset) => /^lightingProvenance\s*:\s*\S/iu.test(asset.trim()));
    if (!declaresLightingSource) {
      advisories.push({
        code: "MODELING_ENV_UNDECLARED_LIGHTING_PROVENANCE",
        severity: "info",
        message: "The environment has no declared lighting source or HDRI asset binding.",
        suggestedAction:
          "Record the HDRI and PBR assets in catalogBindings, or document the lighting fallback.",
      });
    }
    if (spec.references?.length === 0) {
      advisories.push({
        code: "MODELING_ENV_RECOMMEND_CONCEPT_ANCHOR",
        severity: "info",
        message: "The environment has an empty reference list.",
        suggestedAction:
          "Generate or import one 2D concept or palette anchor as REF_01 when the brief allows references.",
      });
    }
    const declaresHudMode =
      spec.htmlShowcaseSpec?.hudMode ||
      spec.toolingAndAssets?.some((asset) =>
        /^hudMode\s*:\s*(?:clean_gallery|minimal_controls|debug_telemetry)\s*$/iu.test(
          asset.trim(),
        ),
      );
    if (spec.targetDelivery === "interactive_html_showcase" && !declaresHudMode) {
      advisories.push({
        code: "MODELING_HTML_UNSPECIFIED_HUD_MODE",
        severity: "info",
        message: "The environment's interactive showcase has no declared HUD mode.",
        suggestedAction:
          "Set htmlShowcaseSpec.hudMode to the intended mode, using clean_gallery by default.",
      });
    }
  }
  if (spec.watertight && !spec.dimensionsMm && !spec.proportions) {
    advisories.push({
      code: "watertight_missing_scale",
      severity: "warning",
      message: "Watertight asset omits both dimensionsMm and proportions.",
      suggestedAction: "Lock real-world dimensions in millimeters before CAD/Blender generation.",
    });
  }
  if (
    spec.structureKind === "organic" &&
    (!spec.assetRoute || spec.assetRoute === "procedural_bpy") &&
    /\b(?:characters?|animals?|fur|furred|furry|cloth|clothing|fabric|feathers?|wildlife|creatures?)\b|角色|人物|动物|生物|毛发|皮毛|羽毛|布料|服装/iu.test(
      spec.subjectTruth ?? "",
    )
  ) {
    advisories.push({
      code: "organic_procedural_feasibility_warning",
      severity: "warning",
      message:
        "The organic subject may need character anatomy, grooming, or cloth detail that is difficult to produce procedurally.",
      suggestedAction:
        "Validate procedural feasibility early or consider a staged base mesh for Blender refinement.",
    });
  }
  if (
    (spec.targetDelivery === "web_threejs" ||
      spec.targetDelivery === "godot_game" ||
      spec.targetDelivery === "interactive_html_showcase") &&
    !spec.bakePolicy?.required
  ) {
    advisories.push({
      code: "realtime_uv_bake_recommended",
      severity: "warning",
      message: "The interactive delivery has no required texture bake.",
      suggestedAction:
        "Plan UVs and bake the PBR maps needed to preserve the material look in the target runtime.",
    });
  }
  const shallowAperture = /\bf\s*\/\s*(?:1\.(?:\d+|x)|2\.(?:[0-5]\d*|60*))(?![\d\p{L}])/iu;
  if (
    [spec.lookdevLighting, spec.lightingMood].some((value) => value && shallowAperture.test(value))
  ) {
    advisories.push({
      code: "shallow_dof_blur_risk",
      severity: "warning",
      message: "The specified wide aperture may blur important geometry and reference landmarks.",
      suggestedAction:
        "Check sharpness in the rendered review views and use a narrower aperture or a separate detail view as needed.",
    });
  }
  return advisories;
}
