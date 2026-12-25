import type { ModelingPromptSpec } from "../../../../platform/contracts/index.js";
import { registerDomainIdeationRules } from "../../../../platform/orchestration/expertDispatch.js";

export interface ModelingAdvisory {
  code: string;
  severity: "info" | "warning";
  message: string;
  suggestedAction: string;
}

export const MODELING_IDEATION_RULES = [
  "Follow the staged modeling-director-workflow for Phase 1 and preserve the brief's concrete constraints in userIntentAnchor.",
  "Keep proposals style-neutral unless the brief or a staged style skill specifies a direction. The user's explicit direction takes precedence.",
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
