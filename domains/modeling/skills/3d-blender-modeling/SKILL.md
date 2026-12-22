---
name: 3d-blender-modeling
description: Headless Blender 5.x 3D modeling, PBR/HDRI Cycles & EEVEE rendering, format conversion (.blend/.obj/.fbx/.stl -> .glb), and turntable export integrated with VideoCreator.
---

# Blender Headless 3D Modeling & Rendering Skill

Use this skill when a 3D task goes beyond hard-surface CAD (`sculta-3d`) — including organic/architectural scenes, multi-material PBR shading, Cycles photorealistic stills, procedural Geometry Nodes / `bpy` scripting, skeletal/keyframe animations, or converting `.blend` / `.obj` / `.fbx` / `.stl` assets into clean `.glb` for VideoCreator.

## Creative kickoff (≥3 proposals)
For a new 3D modeling or scene brief (unless the user already locked exact specs), present **≥3 distinct proposals** differing in visual/material aesthetic, geometry/staging workflow (e.g., studio hero product vs exploded cutaway vs environmental diorama), and render engine/polycount trade-offs, asking 1–3 concise clarifying questions on target format/platform before executing.

## Complementary 3D Modeling Stack
- **Parametric Hard-Surface & CAD (`sculta` MCP / `sculta-3d`)**: Instant watertight mechanical parts, enclosures, gears, threads, and 3-view `.svg` blueprints.
- **General / Organic / Photoreal 3D (`blender --background`)**: Complex sculpting, procedural worlds, UV/PBR texture baking, skeletal rigs, physics, and EEVEE/Cycles rendering.
- **Mesh Optimization (`gltf-transform` & Python `trimesh`)**: Draco/Meshopt compression, polygon inspection, texture resizing, and centering.
- **VideoCreator Stage (`model_3d_showcase` & `video_clip`)**: Real-time Three.js orbit/animation playback (supports Draco, Meshopt, `AnimationMixer`, `.hdr` HDRI lighting from `domains/modeling/presets/hdri/`, and soft shadows) or compositing Blender-rendered MP4/PNG plates.

## Product stills and reusable rigs

Use `modeling_env(action="registry"|"preflight")` to check `blender-3d`. Create transparent product stills via Modeling MCP `render_studio_still({ action: "still", projectDir, presetModelId: "phone", hdriId: "photostudio-softbox", placement: "right", width: 1920, height: 1080 })` (after `apply_material` for PBR embedding), then import the PNG into Media (`asset_manage(action="import")`) and typeset via `media_produce(action="image_template")`.

For custom scenes, inspect `modeling_catalog({ action: "search", source: "blender-rigs" })` (honors active `assetPacks`) or `media_catalog({ action: "search_library", source: "blender-rigs", itemId: "product-turntable", includeSource: true })`. Each entry includes a module path and example. In a Blender 5 background script, add `domains/modeling/presets/blender-rigs` to `sys.path` and import the functions you need.

| Module | Function | Use |
| --- | --- | --- |
| `lighting` | `studio(center, radius, hdri=...)` | Three area lights scaled to model size and HDRI reflections |
| `orbit` | `turntable(center, radius, frames=120)` | Frame the bounding sphere after setting render dimensions. The loop omits the duplicated last view. |
| `explode` | `explode(offsets, start=1, end=48, reassemble=96)`, `cutaway(objects, center, radius)` | Animate named parts or a Boolean section |
| `procedural` | `glass()`, `metal()` | Create Principled materials with bump and transmission or anisotropy |
| `pbr` | `load_material("american-walnut", repeats=(2, 2))` | Load UV maps with sRGB color and linear OpenGL normals and scalar data |

## Built-in Headless Companion CLI (`domains/modeling/tools/blender_helper.py`)

```powershell
# 1. Inspect mesh topology, bounds, materials, and embedded animations
blender --background --python domains/modeling/tools/blender_helper.py -- info --input model.blend

# 2. Convert .blend / .obj / .fbx / .stl to centered, Draco-compressed .glb
blender --background --python domains/modeling/tools/blender_helper.py -- convert --input scene.blend --output out/model.glb --center --draco

# 3. Render a photorealistic Cycles or fast EEVEE studio still with CC0 HDRI
blender --background --python domains/modeling/tools/blender_helper.py -- render --input out/model.glb --output out/hero.png --engine CYCLES --samples 32 --hdri domains/modeling/presets/hdri/studio-softbox.hdr --transparent

# 4. Render a 360-degree turntable PNG sequence (then encode via FFmpeg and import into VideoCreator video_clip)
blender --background --python domains/modeling/tools/blender_helper.py -- turntable --input out/model.glb --out-dir out/tt --frames 60 --engine EEVEE --hdri domains/modeling/presets/hdri/dramatic-rim.hdr
```

## Blender 5.3+ Compatibility & Write-Render Separation
- Read `references/blender-5.3-eevee-compat.md` whenever writing custom `bpy` compositing, EEVEE lighting, Cycles GPU, or Blender 5.x animation scripts.
- `domains/modeling/tools/blender_helper.py` exports reusable compatibility helpers (`configure_cycles_device`, `configure_eevee_safe_defaults`, `setup_compositor_glare`) and supports `--device auto|gpu|cpu`, `--shadow-pool-size`, `--shadow-resolution-scale`, `--bloom`, and `run-script` for low-res 3–5 frame smoke checks (`640×360`, `8` samples).
- Always run deterministic verification (`inspect_glb(action="verify_blender_script", ...)` — Python AST primary + TS fallback, checking `py_compile`, deprecated 4.x APIs, non-black/non-transparent frames, and EEVEE `Shadow buffer full` logs) and parallel write-render separation (`render_studio_still(action="author_scene"|"author_batch")` -> `render_studio_still(action="render_scene")` serialized behind `gpu_render`).

## Importing into VideoCreator & Modeling DAG
1. **Direct video track**: export `.glb` via `handoff_bundle(action="export")` (or `asset_manage(action="import", kind="model_3d")`) and HDRI (`asset_manage(action="import_library", source="hdri", itemId="photostudio-softbox")`), bind on `model_3d_showcase`, inspect via `render_media(action="still")`; or encode Cycles turntables to H.264 MP4 and bind to `video_clip`.
2. **Planned Modeling DAG**: start from `dag-3d-product-studio` or `dag-cross-domain-3d-to-video-and-game` using `modeling.generate_glb` (+ `modeling.glb_verify`), `modeling.apply_material`, and `modeling.render_still` before parallel fan-out to `video.import_model_showcase` and `game.godot.import_asset`.
