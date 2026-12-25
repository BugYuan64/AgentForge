---
name: 3d-blender-modeling
description: Headless Blender 5.x modular 3D modeling, PBR/HDRI Cycles & EEVEE rendering, UV/texture preparation, preset reuse, and Write-Render Separation for modeling workers.
domain: modeling
kind: workflow
targetRoles: [worker:blender_scene_coder, director]
loadPolicy: auto_on_domain_task
---

# Blender Headless 3D Modeling & Rendering Skill

Read `references/blender-5.3-eevee-compat.md` whenever authoring Blender 5.x compositing, Cycles GPU/hair/OIDN, EEVEE shadows, or layered animations, and `references/preset-reuse-and-modular-bpy.md` to reuse built-in CC0 materials, HDRIs, and rigs cleanly.

## 1. Modular Scene Authoring & Sandbox Contract

- **Entrypoint + Modular Sibling Files**: write the runnable entrypoint to `output/scene.py`. For multi-asset scenes, split geometry, shaders, and animation cleanly into sibling modules inside `output/` (e.g., `output/scene_materials.py`, `output/scene_assets.py`, `output/scene_anim.py`) imported from `output/scene.py` using `os.path.dirname(os.path.abspath(__file__))`.
- **Write-Render Separation**: never run heavy full-resolution final renders inside a coding worker pass. Verify syntax locally (`python -m py_compile output/scene.py`), and let the host run low-res smoke checks (`640×360`, 8 samples) and serialize final GPU renders behind the cross-process `gpu_render` lock.
- **Deterministic & Safe Python**: always seed `random.seed(...)` before procedural variation; never import `subprocess`, `socket`, `urllib`, `requests`, or call `eval`/`exec`/`os.system`/`shutil.rmtree`; never save `.blend` files to hardcoded absolute or `..` traversal paths.

## 2. Geometry & Material Craft Guardrails

- **No Raw Primitive Blockouts on Hero Subjects**: sculpt multi-scale curvature, bevels, seams, creases, and natural asymmetry. Reuse `domains/modeling/presets/materials/` (via `presets/blender-rigs/pbr.py` `load_material(...)`) and `domains/modeling/presets/hdri/` instead of reinventing bare flat procedural colors when realistic leather, wood, metal, paper, or marble is needed.
- **Clean Grounding & OBB Exclusion**: place every prop accurately on terrain/plinth heights with grounded contact shadows, and exclude scattered grass/foliage via oriented bounding boxes (OBBs) around every hero mesh so zero blades pierce cloth, props, or animals.
- **Sharpness-First Optics**: default hero and inspection cameras to `f/4.5–f/8.0` with exact world-space `focus_distance` targeting the focal hero surface. Never apply `f/1.4–f/2.6` shallow DoF across the hero cluster.
- **Cycles Quality & OIDN Fidelity**: use `configure_cycles_device(scene, "auto")` from `blender_helper.py` / `context/shared/common_3d.py`, AgX color management (`AgX - Medium High Contrast`), adaptive sampling (`adaptive_threshold = 0.015`), and `denoising_input_passes = 'RGB_ALBEDO_NORMAL'` so fine fur, whiskers, and textures stay sharp.
- **Clean Background & Frame Margins**: never leave stray truncated proxy branches, floating cylinders, or blocky low-poly background blobs visible inside camera frustums or water reflections.

## 3. Built-in Headless Companion CLI (`domains/modeling/tools/blender_helper.py`)

```powershell
# Inspect topology, bounds, materials, and embedded animations
blender --background --python domains/modeling/tools/blender_helper.py -- info --input model.blend

# Convert .blend / .obj / .fbx / .stl to centered, Draco-compressed .glb
blender --background --python domains/modeling/tools/blender_helper.py -- convert --input scene.blend --output out/model.glb --center --draco

# Render a photorealistic Cycles or EEVEE studio still with CC0 HDRI
blender --background --python domains/modeling/tools/blender_helper.py -- render --input out/model.glb --output out/hero.png --engine CYCLES --samples 64 --hdri domains/modeling/presets/hdri/studio-softbox.hdr --transparent

# Run custom scene script for smoke or multi-frame output
blender --background --python domains/modeling/tools/blender_helper.py -- run-script --script output/scene.py --out-dir out/frames --frames 1,25,50 --width 640 --height 360 --samples 8 --engine CYCLES --device auto
```

## 4. Real-Time GLB & Cross-Domain Handoff

- Whenever `targetDelivery` includes `web_threejs`, `godot_game`, or `interactive_html_showcase` (or `bakePolicy.required` is true), assign clean `TEXCOORD_0` UVs on all hero meshes and bake procedural Cycles shaders into embedded PBR image textures before exporting `.glb` (see `3d-uv-bake-and-realtime-parity`).
- Validate every script and output via `inspect_glb(action="verify_blender_script")` + `inspect_glb(action="qc")` + `inspect_glb(action="visual_review")` before exporting an `agentforge.handoff.v1` bundle.
