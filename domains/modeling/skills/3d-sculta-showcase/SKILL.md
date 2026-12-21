---
name: 3d-sculta-showcase
description: Combine external headless 3D modeling tools (Sculta MCP/CLI & Blender .glb models, .hdr HDRI environments, and .svg blueprints) with VideoCreator's upgraded Remotion Three.js `model_3d_showcase` shot and WebGL camera/animation rig.
---

# 3D Hard-Surface & Blueprint Showcase Skill (Sculta + HDRI + Animation)

Open [Parametric CAD and stage craft](references/parametric-cad-and-stage-craft.md) with `read_skill({ skillId: "3d-sculta-showcase", relativePath: "references/parametric-cad-and-stage-craft.md" })` when planning or reviewing this track.

Use this skill when combining external 3D CAD/mesh assets (`.glb` models + `.svg` engineering blueprints from internalized `sculta-mcp` / `sculta-3d`, Blender, or `domains/media/presets/library/`) with standalone `domains/modeling` MCP/CLI (`npm run vc:modeling` / `mcp:modeling`) and Remotion Three.js rendering.

## Separation of Responsibilities
- **External Hard-Surface Modeler (`sculta-mcp` / `sculta`, GPL-3.0 isolated companion process)**: Builds watertight hard-surface `.glb`/`.step`/`.blend` geometry and 3-view `.svg` technical blueprints.
- **External General/Organic Modeler (`blender --background`, `domains/modeling/tools/blender_helper.py`)**: Handles organic modeling, Cycles/EEVEE rendering, `.blend`/`.obj`/`.fbx` → `.glb` conversion, and Draco optimization.
- **VideoCreator (`remotion-three-3d` engine plugin)**: Handles WebGL lighting + real `.hdr`/`.exr` HDRI (`domains/modeling/presets/hdri/`), Draco/Meshopt `.glb` decoding, deterministic frame-driven `THREE.AnimationMixer` playback, soft shadows, optional screen texture mapping (`screenAssetId` + `screenMeshName`), blueprint HUD overlay, typography, and audio sync.

## Workflow
0. For a new 3D hard-surface/showcase brief (unless the user already locked one direction), present **≥3 distinct proposals** varying material/lighting look, CAD-to-stage presentation flow (e.g., studio orbit vs blueprint-to-solid reveal vs exploded inspection), and asset route, plus 1–3 clarifying questions on dimensions/target medium before modeling.
1. Search `search_resource_library({ source: "models", hasGlb: true })` for 15 reusable models. For `gear`, `flange` or `enclosure`, specify `itemId` and `includeSource: true` to read the millimetre-based `.sculta` recipe. Edit a copy and export through the external Sculta companion. For a ready-made textured model, call `import_library_asset({ projectId, source: "models", itemId: "phone", materialId: "brushed-metal", assetId: "device" })`. The GLB embeds color, normal and packed occlusion/roughness/metalness maps on `Body`.
2. Register assets via `import_asset` or `import_library_asset`:
   - `kind: "model_3d"` for `.glb`
   - `kind: "env_hdr"` for `.hdr` / `.exr` (e.g. `import_library_asset(source="hdri", itemId="studio-softbox")`)
   - `kind: "svg_blueprint"` for `.svg`. For an animated trace, read `pathData`, `viewBox` and `strokeWidth` from a `vectors` item and pass them to `apply_shot_preset` with `presetId: "blueprint-trace"`.
   - `kind: "ui_capture"` / `"image"` for `screenAssetId`. Set `screenMeshName: "Screen"` on `phone`, `tablet` or `laptop`. Use the model's `screenCapture` dimensions when calling `capture_ui_page`.
3. Add or update a `model_3d_showcase` shot via `upsert_shot` / `set_shot_props`, binding `modelAssetId`, `hdriAssetId`, `blueprintAssetId`, `lightingPreset`, `cameraStartDeg`, `cameraOrbitDeg`, `enableShadows: true`, `animationClip`, `animationSpeed`, and `calloutSpecs`.
4. Inspect frames rapidly with `render_shot_still`, optionally compare against a diffusion anchor (`compare_with_reference`), then run `render_final` + `verify_qc`.
5. For cross-domain delivery (same immutable `.glb` feeding both Media showcase and Godot 4 game scenes), export an `agentforge.handoff.v1` bundle via `domains/modeling` (`handoff_bundle(action="export")`) and import it cleanly into `domains/media` (`worker_and_handoff(action="import_handoff")`) and `domains/game` (`godot_import_asset({ handoffBundlePath })`), or instantiate `dag-3d-product-studio` via `plan_manage`.
