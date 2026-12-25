# Preset Reuse & Modular `bpy` Scene Architecture

## 1. Reuse Built-In Catalog Assets First

Before hand-coding procedural approximations, inspect `modeling_catalog(action="search")`:
- **PBR Materials (`domains/modeling/presets/materials/`)**: real CC0 `baseColor`, `normal`, `roughness`, `metalness`, `ao`, and `height` maps (including `black-leather`, `american-walnut`, `anodized-aluminum`, `brushed-metal`, `beige-paper`, `black-marble`, etc.). Load them in Blender 5 via `presets/blender-rigs/pbr.py`:
  ```python
  import sys
  from pathlib import Path
  rigs_dir = Path(os.environ.get("AGENTFORGE_BLENDER_RIGS_DIR", ""))
  if rigs_dir.is_dir() and str(rigs_dir) not in sys.path:
      sys.path.insert(0, str(rigs_dir))
  from pbr import load_material
  leather_mat = load_material("black-leather", repeats=(3, 3), normal_strength=0.8)
  ```
  Ensure target meshes have clean UV coordinates (`TEXCOORD_0`) before binding image-based PBR presets.
- **CC0 HDRIs (`domains/modeling/presets/hdri/`)**: `daylight-clean.hdr`, `soft-window.hdr`, `photostudio-softbox.hdr`, `sunset-cinematic.hdr`, `dramatic-rim.hdr`, `table-mountain.hdr`, etc.
- **Reusable Rigs (`domains/modeling/presets/blender-rigs/`)**: `lighting.studio(...)`, `orbit.turntable(...)`, `explode.explode(...)`, `procedural.glass()` / `metal()`.

## 2. Recommended Modular Split for Complex Scenes

Split complex `bpy` scene builds inside `output/` rather than dumping 1,500 lines into one brittle file:
1. `output/scene_materials.py` — shader builders, catalog PBR loader wrappers, and `CLAY` override material builder.
2. `output/scene_assets.py` — clean per-object mesh builders with explicit UV unwrapping, grounded pivot placement, and OBB foliage-exclusion bounds.
3. `output/scene_anim.py` — optional camera trajectories, object/rig keyframes, and wind/foliage motion curves.
4. `output/scene.py` — deterministic seed, scene assembly, `SCENE_RENDER_MODE=BEAUTY|CLAY` switch, camera setup, optional `.blend` / `.glb` export, and smoke-safe entry point.
