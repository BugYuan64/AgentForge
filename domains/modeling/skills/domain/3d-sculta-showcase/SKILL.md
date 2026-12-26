---
name: 3d-sculta-showcase
description: Combine external headless 3D modeling tools (Sculta MCP/CLI & Blender .glb models, .hdr HDRI environments, and .svg blueprints) with VideoCreator's upgraded Remotion Three.js `model_3d_showcase` shot and WebGL camera/animation rig.
domain: modeling
kind: workflow
targetRoles: [worker:modeling_sculta_coder]
loadPolicy: auto_on_domain_task
---

# 3D Hard-Surface & Blueprint Showcase Skill (Sculta + HDRI + Animation)

Open [Parametric CAD and stage craft](references/parametric-cad-and-stage-craft.md) via Gateway `domain_skill` or `modeling_catalog(action="read_skill", skillId="3d-sculta-showcase", subPath="references/parametric-cad-and-stage-craft.md")` when planning or reviewing this track.

Use this skill when combining external 3D CAD/mesh assets (`.glb` models + `.svg` engineering blueprints from internalized `sculta-mcp` / `sculta-3d`, Blender, or `domains/video/presets/library/`) with standalone `domains/modeling` MCP/CLI (`npm run vc:modeling` / `mcp:modeling`) and Remotion Three.js rendering. Keep default lookdev style-neutral and realize concrete user prompt material/lighting cues verbatim unless an on-demand style skill is loaded.

## Separation of Responsibilities
- **External Hard-Surface Modeler (`sculta-mcp` / `sculta`, GPL-3.0 isolated companion process via Modeling MCP `sculta_session`)**: Builds watertight hard-surface `.glb`/`.step`/`.blend` geometry and 3-view `.svg` technical blueprints.
- **External General/Organic Modeler (`blender --background`, `domains/modeling/tools/blender_helper.py`)**: Handles organic modeling, Cycles/EEVEE rendering, `.blend`/`.obj`/`.fbx` → `.glb` conversion, and Draco optimization.
- **VideoCreator (`remotion-three-3d` engine plugin)**: Handles WebGL lighting + real `.hdr`/`.exr` HDRI (`domains/modeling/presets/hdri/`), Draco/Meshopt `.glb` decoding, deterministic frame-driven `THREE.AnimationMixer` playback, soft shadows, optional screen texture mapping (`screenAssetId` + `screenMeshName`), blueprint HUD overlay, typography, and audio sync.

## Workflow
0. For a new 3D hard-surface/showcase brief (unless the user already locked one direction), present **≥3 distinct proposals** via `modeling_ideation` varying material/lighting look, CAD-to-stage presentation flow (e.g., studio orbit vs blueprint-to-solid reveal vs exploded inspection), and asset route, plus 1–3 clarifying questions on dimensions/target medium before modeling.
1. Search `modeling_catalog({ action: "search", source: "models" })` or `media_catalog({ action: "search_library", source: "models", hasGlb: true })` for 15 reusable models. For `gear`, `flange` or `enclosure`, read the `.sculta` recipe and execute via `sculta_session` (`eval`/`export`) or `generate_glb({ scultaScript, projectDir })`. For a ready-made textured model, call `apply_material` or `asset_manage({ action: "import_library", source: "models", itemId: "phone", assetId: "device" })`.
2. Register assets in Media via `asset_manage(action="import"|"import_library")`:
   - `kind: "model_3d"` for `.glb`
   - `kind: "env_hdr"` for `.hdr` / `.exr` (e.g. `asset_manage(action="import_library", source="hdri", itemId="studio-softbox")`)
   - `kind: "svg_blueprint"` for `.svg`. For an animated trace, pass `pathData`, `viewBox` and `strokeWidth` to `shot_code(action="apply_preset", presetId="blueprint-trace")`.
   - `kind: "ui_capture"` / `"image"` for `screenAssetId`. Set `screenMeshName: "Screen"` on `phone`, `tablet` or `laptop` via `web_capture(action="still")`.
3. Add or update a `model_3d_showcase` shot via `storyboard_manage(action="upsert_shot"|"set_props")`, binding `modelAssetId`, `hdriAssetId`, `blueprintAssetId`, `lightingPreset`, `cameraStartDeg`, `cameraOrbitDeg`, `enableShadows: true`, `animationClip`, `animationSpeed`, and `calloutSpecs`.
4. Inspect frames rapidly with `render_media(action="still")`, optionally compare against a diffusion anchor (`reference_manage(action="compare")`), then run `render_media(action="final")` + `qc_and_report(action="verify_qc")`.
5. For cross-domain delivery (same immutable `.glb` feeding both Video showcase and Godot 4 game scenes), export an `agentforge.handoff.v1` bundle via `domains/modeling` (`handoff_bundle(action="export", projectDir=...)`) and import it cleanly into `domains/video` (`worker_and_handoff(action="import_handoff")`) and `domains/game` (`godot_import_asset({ handoffBundlePath })`), or instantiate `dag-3d-product-studio` via `plan_manage`.
