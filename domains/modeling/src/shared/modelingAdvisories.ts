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
].join("\n");

/** Registers the Phase-1 fallback used when no Director profile supplies mode rules. */
export function ensureModelingIdeationRulesRegistered(): void {
  registerDomainIdeationRules("modeling", () => MODELING_IDEATION_RULES);
}

export function evaluateModelingAdvisories(spec: Partial<ModelingPromptSpec>): ModelingAdvisory[] {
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
