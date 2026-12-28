# Preset Reuse & Modular `bpy` Scene Architecture

## 1. Reuse Built-In Catalog Assets First

Read `context/asset-manifest.json` first and check `context/refined-spec.json` when staged. Use `modeling_catalog(action="search")` to fill catalog gaps before authoring procedural approximations. Record the reason for any custom shader fallback.

- **PBR Materials (`domains/modeling/presets/materials/`)**: real CC0 `baseColor`, `normal`, `roughness`, `metalness`, `ao`, and `height` maps (including `black-leather`, `american-walnut`, `anodized-aluminum`, `brushed-metal`, `beige-paper`, `black-marble`, etc.). Load them in Blender 5 via `presets/blender-rigs/pbr.py`:
  ```python
  import os
  import sys
  from pathlib import Path

  rigs_dir = os.environ.get("AGENTFORGE_BLENDER_RIGS_DIR", "")
  if rigs_dir:
      rigs_path = Path(rigs_dir)
      if rigs_path.is_dir() and str(rigs_path) not in sys.path:
          sys.path.insert(0, str(rigs_path))
  from pbr import load_material
  leather_mat = load_material("black-leather", repeats=(3, 3), normal_strength=0.8)
  ```
  Ensure target meshes have clean UV coordinates (`TEXCOORD_0`) before binding image-based PBR presets.
- **CC0 HDRIs (`domains/modeling/presets/hdri/`).** The photographic 2048×1024 Poly Haven options include `venice-sunset.hdr`, `table-mountain.hdr`, `shanghai-bund.hdr`, `daylight-garage.hdr`, `photostudio-softbox.hdr`, `photostudio-contrast.hdr`, and `soft-window.hdr`. The separate 512×256 procedural presets include `studio-softbox.hdr`, `daylight-clean.hdr`, `sunset-cinematic.hdr`, and `dramatic-rim.hdr`. Use the exact photographic filename in both the Blender invocation and its parity manifest when matching studio reflections.
- **Reusable Rigs (`domains/modeling/presets/blender-rigs/`)**: `lighting.studio(...)`, `orbit.turntable(...)`, `explode.explode(...)`, `procedural.glass()` / `metal()`.

## 2. Recommended Modular Split for Complex Scenes

Split complex `bpy` scene builds inside `output/` rather than dumping 1,500 lines into one brittle file:
1. `output/scene_materials.py` — shader builders, catalog PBR loader wrappers, and `CLAY` override material builder.
2. `output/scene_assets.py` — clean per-object mesh builders with explicit UV unwrapping, grounded pivot placement, and OBB foliage-exclusion bounds.
3. `output/scene_anim.py` — optional camera trajectories, object/rig keyframes, and wind/foliage motion curves.
4. `output/scene.py` — deterministic seed, scene assembly, `SCENE_RENDER_MODE=BEAUTY|CLAY` switch, camera setup, optional `.blend` / `.glb` export, and smoke-safe entry point.

### Outdoor Specialist Modules

- `hero` owns hero geometry, panel continuity, and hero-specific materials and exports the shared OBBs.
- `midground_props` owns the transition ring, including structures, practical fixtures, and foliage placement outside hero OBBs.
- `distant_horizon` owns ridge meshes, rock and forest breakup, and distance tints.
- `lookdev_integration` assembles those modules against `assemblyContract` and owns the shared lighting, HDRI azimuth, haze, cameras, and parity export. Keep `output/scene.py` as the runnable entrypoint.

## 3. Metric Projection and Horizon Recipes

- **World-space UVs.** Set `UV_SCALE` to the physical width in meters covered by one repeat. At each mesh loop, transform the vertex through `obj.matrix_world` and subtract the common projection origin. Divide the resulting coordinates in meters by `UV_SCALE` and write the two projected axes to the material UV layer. Use XY for flat ground and a consistent horizontal axis plus Z for vertical faces. Convert scene units to meters if one Blender unit differs from one meter. Use the resulting UVs for all maps in a material set, and layer separately controlled wear, grime, and wet-margin roughness masks.
- **Tiered horizon.** Build `FootHill`, `CloudHill`, and `MistHill` as terrain bands of increasing radius behind the transition ring. For each angular profile, add four to six sine harmonics with independently chosen amplitudes and phases to a base elevation. Use broad frequencies for ridges and valleys, then add localized rock or treeline breakup. Give `FootHill` the strongest texture and contrast, soften and desaturate `CloudHill`, and tint `MistHill` toward the sky or mist color. Check overlap and silhouette continuity from the wide camera and in reflective surfaces.
