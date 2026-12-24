import type { ModelingPromptSpec } from "../../../../platform/contracts/index.js";
import { registerDomainIdeationRules } from "../../../../platform/orchestration/expertDispatch.js";

export interface ModelingAdvisory {
  code: string;
  severity: "info" | "warning";
  message: string;
  suggestedAction: string;
}

export const MODELING_IDEATION_RULES = [
  "## Modeling Phase-1 Proposal Discipline (3–4 Focused 3D Options, Zero Truncation)",
  "- Produce **3 to 4** distinct 3D options (`CreativeProposalBundleSchema`) differing in geometry track (`cad_precision` / `hero_prop_asset` / `3d_scene_env`), silhouette/craft, and delivery trade-offs.",
  "- Populate top-level `userIntentAnchor` capturing EVERY concrete dimension (`dimensionsMm`), tolerance, watertight requirement, `targetDelivery`, axis/units, and material cue verbatim; each option MUST list `preservedUserConstraints` and `creativeExpansions`.",
  "- Include `lookAndCraft` (microSurface, lightingArchitecture, colorArc, antiDriftNegatives), target views (`front`, `top`, `side`, `three_quarter`, `exploded`), and `roleModelPlan` reflecting enabled role adapters from `context/role-roster.json` without inventing priority weights.",
].join("\n");

let ideationRulesRegistered = false;

/** Registers modeling-domain Phase-1 Director ideation rules cleanly without coupling `platform/`. */
export function ensureModelingIdeationRulesRegistered(): void {
  if (ideationRulesRegistered) return;
  registerDomainIdeationRules("modeling", () => MODELING_IDEATION_RULES);
  ideationRulesRegistered = true;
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
  return advisories;
}
