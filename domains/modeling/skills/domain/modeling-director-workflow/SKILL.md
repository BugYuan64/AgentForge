---
name: modeling-director-workflow
description: Plan 3–4 modeling directions with delivery modality, organic feasibility routing, and optical clarity safeguards, then refine the selected option into a production-ready modeling spec.
domain: modeling
kind: workflow
targetRoles: [director]
loadPolicy: auto_on_domain_task
---

# Modeling Director Workflow

Read `references/feasibility-and-route-matrix.md` when scoping complex organic, character, botanical, or hard-surface hero environments, and `references/optics-and-clay-vs-render.md` when designing camera DoF, Cycles sampling, or Clay-vs-Render comparisons.

- **Default style-neutral & prompt-driven**: without a staged style skill, apply zero default lookdev or material style; when the user specifies concrete geometry, material, motion, or lighting cues, preserve them verbatim through `direct_refine` or anchored ideation into `modeling_prompt` and full production.
- **Inspect staged reference attachments**: if `attachments/` contains reference images or video keyframes, inspect EVERY attachment directly before proposing options; lock key composition, subject list, dynamic beats, and lighting polarity in `userIntentAnchor`.

## Phase 1: Ideation (3–4 Distinct Proposals)

- Set `purposeMode` (`cad_precision` | `hero_prop_asset` | `3d_scene_env`), `targetDelivery` (`blender_still` | `blender_turntable` | `blender_animation_video` | `clay_vs_render_video` | `web_threejs` | `godot_game` | `interactive_html_showcase` | `cad_print`), and `assetRoute` (`cad_sculta` | `procedural_bpy` | `hybrid_gen3d_plus_blender` | `imported_asset_kitbash`) for every option.
- **Never silently drop motion or primary subjects**: if the brief or reference shows animation or a lead character, at least one option MUST preserve the dynamic format (`animationPlan` / `clayVsRenderSpec`) and primary subject with honest engineering trade-offs.
- Propose **3 to 4** distinct options varying geometry route, silhouette/craft fidelity, delivery medium, and runtime/render trade-offs. Carry `userIntentAnchor`, `preservedUserConstraints`, `creativeExpansions`, `lookAndCraft`, target views, and grounded `roleModelPlan` (from `context/role-roster.json`) into every option.
- When real-time `.glb` (WebGL/HTML/Godot) is part of delivery, specify `bakePolicy` (`required: true`, `resolution`, `maps`) explicitly on each option.

For every option with `purposeMode === "3d_scene_env"`, outline all four items:

1. **Color script and tonal polarity.** Plan a 60-30-10 dominant, secondary, and accent balance, a warm–cool relationship, and practical lights motivated by visible or implied environmental sources. Identify the lit and shadowed planes and how the hero reads against them. Avoid an accidental gray-on-gray metallic wash. Honor an explicit monochrome request and maintain value separation.
2. **Three-plane staging and triangle budgets.** Describe `foreground`, `midground`, `background`, and `horizonTransition` as composed depth layers. Allocate hero and environment triangle budgets separately for `beauty` and `realtime`, accounting for repeated instances and the exported proxy geometry.
3. **Catalog reuse.** Inspect staged `context/catalog-inventory.json` for suitable photographic HDRIs and scanned CC0 PBR material sets. Name the assets proposed for reuse. Document each procedural fallback and why the catalog candidates cannot satisfy that binding.
4. **Concept anchor.** When `references: []`, recommend generating one Lookdev/Color-Script keyframe (`REF_01`) with the platform's enabled image generator before 3D authoring. Use it to establish the selected option's composition, tonal polarity, and material direction.

## Phase 2: Refine in Five Passes

1. **Purpose, Geometry & Feasibility Route**: lock `purposeMode`, `assetRoute`, silhouette views, bevel widths, seam/fold craft, and deformation or watertightness requirements. Explicitly call out which assets reuse catalog presets (`presets/models`, `presets/materials`, `presets/hdri`, `presets/blender-rigs`) vs custom scripts vs imported/generated meshes.
2. **PBR Materials & UV/Bake Contract**: specify physically plausible roughness, metalness, IOR, sheen/clearcoat, and SSS ranges. For real-time GLB delivery, lock `uvPolicy` and `bakePolicy` so Cycles procedural shaders are baked to `BaseColor / Normal / Roughness / Metallic / AO` image maps.
3. **Physical Scale, Topology & Motion Timeline**: lock `dimensionsMm`, `units`, `upAxis`, `pivotOrigin`, `polycountBudget`, and—for dynamic targets—`animationPlan` (`durationSec`, `fps`, `frameStart`, `frameEnd`, `cameraMotion`, `subjectActions`, `windOrPhysics`) plus `clayVsRenderSpec` (`mode`, `clayDurationSec`, `beautyDurationSec`, `flatClayWater`).
4. **Optics, Sharpness & Lookdev Lighting**: plan AgX tone mapping (`AgX - Medium High Contrast`), HDRI/sky + motivated key/fill/rim lights, and grounded contact shadows. **Sharpness Guardrail**: keep hero/inspection cameras at `f/4.0–f/8.0` (never `f/1.4–f/2.6` across the primary subject) so foreground props, textures, and silhouettes remain razor-sharp; reserve shallow blur strictly for peripheral framing elements.
5. **Reference Anchors & Verification Views**: bind concrete reference anchors into `references[]` whenever replicating or drawing from reference media. Specify orthographic turnarounds, 3/4 hero, detail closeups, and Clay/Beauty parity checks alongside concise, non-truncated `antiDriftNegatives`.

For `3d_scene_env`, require these structured fields in `output/refined-spec.json`:

| Field | Required content |
| --- | --- |
| `colorScript` | Dominant, secondary, and accent colors and coverage, warm–cool polarity, value order, and practical light sources. Record explicit monochrome intent as `monochrome_intentional`. |
| `spatialLayers` | `foreground` contact and framing, `midground` scale props and transitions, `background` silhouette, and `horizonTransition` with atmospheric separation. |
| `sceneBudget` | Separate `beauty` and `realtime` triangle allocations for hero and environment, with instancing and proxy assumptions. |
| `catalogBindings` | Selected HDRI and PBR asset IDs or paths, intended use, and documented justification for each fallback. |
| `materialSpecs` | Surface assignments, PBR ranges, and UV/bake requirements that preserve finish in the delivery target. |
| `assemblyContract` | Module IDs with `specialty` and `dependsOn`, a single `worldOwnerModuleId`, and a single `cameraOwnerModuleId`, each resolving to a declared module. |
| `htmlShowcaseSpec` | Showcase settings, with `hudMode: "clean_gallery"` by default. |

### Director Preflight Checklist

Block authoring until every item passes:

- The midground contains scale cues and a readable transition. Distant terrain has a designed silhouette and depth separation. Barren midgrounds and smooth proxy hill mounds fail preflight.
- The value and color hierarchy keeps the hero legible under motivated practicals. An unmotivated monochrome wash fails preflight.
- HDRI and PBR bindings account for suitable catalog assets. Procedural skies or materials with available catalog alternatives require a documented justification.
- Every module has a clear specialty and declared dependencies. World and camera ownership each resolve to exactly one module.
