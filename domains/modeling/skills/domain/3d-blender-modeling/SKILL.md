---
name: 3d-blender-modeling
description: Headless Blender 5.x modular 3D modeling, PBR/HDRI Cycles & EEVEE rendering, UV/texture preparation, preset reuse, and Write-Render Separation for modeling workers.
domain: modeling
kind: workflow
targetRoles: [worker:blender_scene_coder]
loadPolicy: auto_on_domain_task
---

# Blender Headless 3D Modeling & Rendering Skill

Start with `context/asset-manifest.json` and read `context/refined-spec.json` when staged. Match the brief against staged assets and the built-in catalog. Prefer scanned CC0 PBR materials from `domains/modeling/presets/materials/` and photographic CC0 HDRIs from `domains/modeling/presets/hdri/`. Record which requirement the catalog could not meet and why a custom shader is necessary when taking that fallback.

Read `references/blender-5.3-eevee-compat.md` whenever authoring Blender 5.x compositing, Cycles GPU/hair/OIDN, EEVEE shadows, or layered animations, and `references/preset-reuse-and-modular-bpy.md` to reuse built-in CC0 materials, HDRIs, and rigs cleanly.

## 1. Modular Scene Authoring & Sandbox Contract

- **Entrypoint + Modular Sibling Files**: write the runnable entrypoint to `output/scene.py`. For multi-asset scenes, split geometry, shaders, and animation cleanly into sibling modules inside `output/` (e.g., `output/scene_materials.py`, `output/scene_assets.py`, `output/scene_anim.py`) imported from `output/scene.py` using `os.path.dirname(os.path.abspath(__file__))`.
- **Multi-Module Assembly Contract.** Follow `assemblyContract` for `+X` forward, the `Z=0.000m` ground datum, shared attachment datums, and each module's polycount budget. Build only the parts assigned to your module and respect its forbidden parts list so parallel workers align components and avoid duplicating lamps or hardware.
- **Write-Render Separation**: never run heavy full-resolution final renders inside a coding worker pass. Verify syntax locally (`python -m py_compile output/scene.py`), and let the host run low-res smoke checks (`640×360`, 8 samples) and serialize final GPU renders behind the cross-process `gpu_render` lock.
- **Deterministic & Safe Python**: always seed `random.seed(...)` before procedural variation; never import `subprocess`, `socket`, `urllib`, `requests`, or call `eval`/`exec`/`os.system`/`shutil.rmtree`; never save `.blend` files to hardcoded absolute or `..` traversal paths.

## 2. Geometry & Material Craft Guardrails

- **No Raw Primitive Blockouts on Hero Subjects**: sculpt multi-scale curvature, bevels, seams, creases, and natural asymmetry. Reuse `domains/modeling/presets/materials/` (via `presets/blender-rigs/pbr.py` `load_material(...)`) and `domains/modeling/presets/hdri/` instead of reinventing bare flat procedural colors when realistic leather, wood, metal, paper, or marble is needed.
- **Watertight Closure.** Seal exposed cavities on hard-surface and vehicle assets with wheel-well liners, underbody floorpans, and recessed intake backplates. Model aero plates with thin sections and beveled edges.
- **Class-A Curved Panels.** Sweep grazing stripe or softbox reflections across curved automotive and industrial panels, including across adjoining panel transitions, before final export. Reject wavy highlights, pinched SubD lofts, and unexpected breaks in reflection flow. Route micro-droplet normals exclusively to `Coat Normal` so the base curvature stays smooth.
- **Metric UVs and Weathering.** Project tileable ground and architectural UVs in world space using `UV_SCALE` in meters per repeat. Share an origin across adjoining surfaces. Author separate wear, grime, and wet-margin roughness masks so asphalt, concrete, exposed rock, and hero paint retain distinct tactile responses.
- **Clean Grounding & OBB Exclusion**: place every prop accurately on terrain/plinth heights with grounded contact shadows, and exclude scattered grass/foliage via oriented bounding boxes (OBBs) around every hero mesh so zero blades pierce cloth, props, or animals.
- **Sharpness-First Optics**: default hero and inspection cameras to `f/4.5–f/8.0` with exact world-space `focus_distance` targeting the focal hero surface. Never apply `f/1.4–f/2.6` shallow DoF across the hero cluster.
- **Cycles Quality & OIDN Fidelity**: use `configure_cycles_device(scene, "auto")` from `blender_helper.py` / `context/shared/common_3d.py`, AgX color management (`AgX - Medium High Contrast`), adaptive sampling (`adaptive_threshold = 0.015`), and `denoising_input_passes = 'RGB_ALBEDO_NORMAL'` so fine fur, whiskers, and textures stay sharp.
- **Clean Background & Frame Margins**: never leave stray truncated proxy branches, floating cylinders, or blocky low-poly background blobs visible inside camera frustums or water reflections.
- **Three-Plane Outdoor Staging (`3d_scene_env`).** Build a grounded foreground hero, a midground transition ring, and a layered distant horizon. For roads, use guardrails, motivated warm streetlamps, cliff crags, and windswept pines. For architecture, use perimeter walls and a treeline. Give distant mountains or coastal cliffs two or three concentric or tiered silhouettes. Shape each with four to six frequency harmonics and rock or forest breakup textures. Desaturate distant layers, soften their contrast, and shift their tint toward the horizon mist. Bare Gaussian oval mounds fail the silhouette check.
- **Cycles GPU Performance.** Use a mist pass in the compositor or an atmospheric sky for broad haze. Avoid oversized or unbounded `ShaderNodeVolumeScatter` boxes, which can make Cycles GPU renders 2–3× slower.

## 3. Built-in Headless Companion CLI (`domains/modeling/tools/blender_helper.py`)

```powershell
# Inspect topology, bounds, materials, and embedded animations
blender --background --python domains/modeling/tools/blender_helper.py -- info --input model.blend

# Convert .blend / .obj / .fbx / .stl to centered, Draco-compressed .glb
blender --background --python domains/modeling/tools/blender_helper.py -- convert --input scene.blend --output out/model.glb --center --draco

# Render a photorealistic Cycles or EEVEE studio still with CC0 HDRI
blender --background --python domains/modeling/tools/blender_helper.py -- render --input out/model.glb --output out/hero.png --engine CYCLES --samples 64 --hdri domains/modeling/presets/hdri/photostudio-softbox.hdr --transparent

# Run custom scene script for smoke or multi-frame output
blender --background --python domains/modeling/tools/blender_helper.py -- run-script --script output/scene.py --out-dir out/frames --frames 1,25,50 --width 640 --height 360 --samples 8 --engine CYCLES --device auto
```

- **Sequence Resume.** Use `render-sequence --resume` with the same render settings and frame output directory to resume after a crash and skip completed frames.
- Blender's bundled Python excludes `PIL` (Pillow) by default.
  Synthesize textures in system Python or use `bpy.data.images` with `numpy` inside Blender.
- **Parity and GLB Export.** Use `--export-parity <parity.json>` for the camera and HDRI sidecar and `--glb-image-format JPEG --glb-image-quality 92` for compact opaque baked textures that tolerate compression. Preserve RGBA for cutout materials. The helper automatically exports active vertex colors as `COLOR_0` when present.

## 4. Real-Time GLB & Cross-Domain Handoff

- Whenever `targetDelivery` includes `web_threejs`, `godot_game`, or `interactive_html_showcase` (or `bakePolicy.required` is true), assign clean `TEXCOORD_0` UVs on all hero meshes and bake procedural Cycles shaders into embedded PBR image textures before exporting `.glb` (see `3d-uv-bake-and-realtime-parity`).
- Validate every script and output via `inspect_glb(action="verify_blender_script")` + `inspect_glb(action="qc")` + `inspect_glb(action="visual_review")` before exporting an `agentforge.handoff.v1` bundle.
