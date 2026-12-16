---
name: 3d-sculta-showcase
description: Combine external headless 3D modeling tools (Sculta MCP/CLI & Blender .glb models, .hdr HDRI environments, and .svg blueprints) with VideoCreator's upgraded Remotion Three.js `model_3d_showcase` shot and WebGL camera/animation rig.
---

# 3D Hard-Surface & Blueprint Showcase Skill (Sculta + HDRI + Animation)

Use this skill when combining external 3D CAD/mesh assets (`.glb` models + `.svg` engineering blueprints from `sculta` MCP / `sculta-3d`, Blender, or `presets/library/`) with VideoCreator's deterministic Remotion Three.js renderer.

## Separation of Responsibilities
- **External Hard-Surface Modeler (`sculta` MCP / `sculta`, GPL-3.0 companion process)**: Builds watertight hard-surface `.glb`/`.step`/`.blend` geometry and 3-view `.svg` technical blueprints.
- **External General/Organic Modeler (`blender --background`, `video/tools/blender_helper.py`)**: Handles organic modeling, Cycles/EEVEE rendering, `.blend`/`.obj`/`.fbx` → `.glb` conversion, and Draco optimization.
- **VideoCreator (`remotion-three-3d` engine plugin)**: Handles WebGL studio/dramatic/cyber lighting + real `.hdr`/`.exr` HDRI (`presets/hdri/`), Draco/Meshopt `.glb` decoding, deterministic frame-driven `THREE.AnimationMixer` playback, soft shadows, optional screen texture mapping (`screenAssetId` + `screenMeshName`), blueprint HUD overlay, typography, and audio sync.

## Workflow
1. Search `search_resource_library({ source: "models", hasGlb: true })` for 15 reusable models. For `gear`, `flange` or `enclosure`, specify `itemId` and `includeSource: true` to read the millimetre-based `.sculta` recipe. Edit a copy and export through the external Sculta companion. For a ready-made textured model, call `import_library_asset({ projectId, source: "models", itemId: "phone", materialId: "brushed-metal", assetId: "device" })`. The GLB embeds color, normal and packed occlusion/roughness/metalness maps on `Body`.
2. Register assets via `import_asset` or `import_library_asset`:
   - `kind: "model_3d"` for `.glb`
   - `kind: "env_hdr"` for `.hdr` / `.exr` (e.g. `import_library_asset(source="hdri", itemId="studio-softbox")`)
   - `kind: "svg_blueprint"` for `.svg`. For an animated trace, read `pathData`, `viewBox` and `strokeWidth` from a `vectors` item and pass them to `apply_shot_preset` with `presetId: "blueprint-trace"`.
   - `kind: "ui_capture"` / `"image"` for `screenAssetId`. Set `screenMeshName: "Screen"` on `phone`, `tablet` or `laptop`. Use the model's `screenCapture` dimensions when calling `capture_ui_page`.
3. Add or update a `model_3d_showcase` shot via `upsert_shot` / `set_shot_props`, binding `modelAssetId`, `hdriAssetId`, `blueprintAssetId`, `lightingPreset`, `cameraStartDeg`, `cameraOrbitDeg`, `enableShadows: true`, `animationClip`, `animationSpeed`, and `calloutSpecs`.
4. Inspect frames rapidly with `render_shot_still`, optionally compare against a diffusion anchor (`compare_with_reference`), then run `render_final` + `verify_qc`.
