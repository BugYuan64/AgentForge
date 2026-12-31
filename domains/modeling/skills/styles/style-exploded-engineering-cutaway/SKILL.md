---
name: style-exploded-engineering-cutaway
description: Stage precision exploded engineering cutaways and interactive 3D hardware tours across Blender Cycles and offline WebGL2 HTML showcases with AABB-projected part packing, SVG leader callouts, and synchronized state telemetry.
domain: modeling
kind: style
targetRoles: [director, worker, visual_reviewer]
loadPolicy: on_demand
styleKeywords: ["exploded engineering cutaway", "exploded assembly 3d", "cutaway hardware showcase", "爆炸剖视", "工程爆炸图", "机械剖视展陈", "零件分解展示"]
---

# Exploded Engineering Cutaway · 工程爆炸剖视展陈

Stage multi-part machines, propulsion hardware, and consumer electronics as readable assembled-to-exploded showcases. Unlike `style-hard-surface-industrial-pbr` (which focuses on static metal lookdev), this style governs **assembly decomposition math, interior cavity modeling, synchronized callouts, and interactive inspection states** across Blender (`blender_scene_coder` / `modeling_sculta_coder`) and Three.js WebGL2 (`modeling_html_showcase_coder`).

Read [AABB explode and callout parity](references/aabb-explode-and-callout-parity.md) via `modeling_catalog(action="read_skill", skillId="style-exploded-engineering-cutaway", subPath="references/aabb-explode-and-callout-parity.md")` before coding decomposition layouts or callout projection.

## 1. Blender / Sculta Authoring Contract

- Build watertight outer shells **and** believable interior sub-assemblies (shafts, liners, cooling manifolds, PCBs, fasteners, seals) using `cad_sculta` + `procedural_bpy` so opening a shell never reveals hollow single-sided planes.
- Assign deterministic unique node/object names (`part_01_shell`, `part_02_core`, ...) and keep each sub-assembly's origin centered on its geometric centroid for predictable radial/axial explosion and picking.
- Reuse scanned CC0 metals/polymers from `domains/modeling/presets/materials/` and studio HDRIs from `domains/modeling/presets/hdri/`; bake procedural Cycles materials onto `TEXCOORD_0` (2K compact PBR) before GLB export (`3d-uv-bake-and-realtime-parity`) and emit `parity-manifest.json`.
- Render Cycles evidence stills at `f/5.6–f/8.0`, `AgX - Medium High Contrast`, `RGB_ALBEDO_NORMAL` OIDN: capture assembled hero, cutaway/mid-explode (`50%`), and full exploded inventory views.

## 2. Offline WebGL2 HTML Showcase (`modeling_html_showcase_coder`)

- Normalize any loaded GLB cleanly by scaling `targetSize / Math.max(bounds.x, bounds.y, bounds.z)` so orbit limits and camera framing remain deterministic across assemblies.
- Implement smooth explode interpolation (`smoothstep` expansion + pedestal fade past `40%` explode) paired with exponential camera tracking `1 - Math.exp(-7 * dt)` and a unified state object driving palette/operating mode, legend, and part-inspector callouts.
- For dense assemblies (`20+` parts), project each part's 8 AABB corners onto the camera view plane, row-pack bounding rects with padding, and unproject cell centers back to world offsets so tiny fasteners remain separated and pickable.
- Project 3D anchor coordinates onto screen space for crisp SVG leader callouts, and keep part counts/triangles strictly inside the closed-by-default `?` popover under `hudMode: "clean_gallery"`. Expose `assembled`, `mid_explode`, and `full_exploded` presets through `window.__SHOWCASE__`.

## 3. Visual Reviewer Checks (`modelingScorecard`)

- `geometryCraft`: verify sealed interior cavities, real fasteners/seams, and crisp Class-A bevels—reject hollow shells or floating disconnected parts in assembled view.
- `deliveryParity`: confirm stable `part_*` names survive GLB export, zero overlapping/clipped parts in `full_exploded`, and readable SVG leaders free of crossing lines.
- `opticalSharpness` & `materialLighting`: confirm clear material separation (anodized casing vs machined steel vs copper/ceramic internals) with zero glare washout from `UnrealBloomPass`.
- `groundingCleanEdges`: verify grounded plinth contact shadow in `assembled` view and clean HUD safe zones in `clean_gallery` capture.
