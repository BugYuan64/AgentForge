---
name: style-dawn-interior-cinema
description: Craft photoreal sunlit architectural interiors across Blender Cycles and offline WebGL2 HTML showcases with low-angle morning sunlight, baked TEXCOORD_1 indirect GI lightmaps, calibrated AO, thin-lens cinema framing, and room-bounded orbit presets.
domain: modeling
kind: style
targetRoles: [director, worker, visual_reviewer]
loadPolicy: on_demand
styleKeywords: ["dawn interior cinema", "sunlit architectural interior", "golden hour room 3d", "清晨室内电影感", "晨光室内建筑", "写实室内漫游", "电影感室内光影"]
---

# Dawn Interior Cinema · 清晨室内电影感

Stage serene, filmic architectural interiors where low-angle morning or late-afternoon sunlight carves pools of warmth across wood, plaster, stone, and fabric while cool sky fill lingers in shadows. Complements `style-photoreal-nature-diorama` (outdoor botanical) with full **indirect GI lightmap baking and real-time WebGL2 architectural parity**.

Read [Interior GI and lightmap parity](references/interior-gi-and-lightmap-parity.md) via `modeling_catalog(action="read_skill", skillId="style-dawn-interior-cinema", subPath="references/interior-gi-and-lightmap-parity.md")` for UV-channel isolation, lightmap calibration, and room-camera constraints.

## 1. Blender Architectural & Lighting Contract (`blender_scene_coder`)

- **Real Metric Architecture**: model recessed window reveals, baseboards, door jambs, mullions, curtain pleats, chamfered furniture edges, and ceiling coves in physical meters (`Z = 0.000m` floor datum) so raking sun throws authentic shadow geometry across floors and walls.
- **Catalog Material Reuse**: source oak/walnut floors, travertine/marble counters, lime plaster, and woven linen from `domains/modeling/presets/materials/` using metric world-space `UV_SCALE` (`TEXCOORD_0`), and pair an outdoor photographic HDRI from `domains/modeling/presets/hdri/` matching the sun azimuth.
- **Dual-Temperature Key**: place low-elevation sun (`8–18°`) outside the primary window aperture casting crisp mullion shafts against cool skylight fill (`6500–8500K`) and subtle warm practical accents (`2400–2800K`) inside shadow alcoves. Avoid unbounded `ShaderNodeVolumeScatter` boxes on Cycles GPU; prefer compositor glare/mist passes for subtle airiness.
- **Deterministic Geometry & GI Bake**: seed procedural drapes, foliage, and clutter deterministically so re-bakes remain compatible with `TEXCOORD_1` non-overlapping indirect GI lightmap and AO textures (`3d-uv-bake-and-realtime-parity`). Export `parity-manifest.json` declaring `keyLight` and `atmosphere`.

## 2. Offline WebGL2 HTML Showcase (`modeling_html_showcase_coder`)

- Bind `window.__AGENTFORGE_LIGHTMAP_BASE64__` onto architectural receivers using `texture.channel = 1` (`TEXCOORD_1`) for indirect GI bounce, while keeping the `THREE.DirectionalLight` sun (`PCFShadowMap`, tightly fitted shadow frustum) **live** for crisp specular response and moving foliage shadows.
- Calibrate `aoMapIntensity` and ambient fill down carefully whenever indirect GI lightmap is active so wall/floor corners are **never darkened twice**.
- Cap texture anisotropy at `Math.min(6, renderer.capabilities.getMaxAnisotropy())` on grazing timber floors and stone slabs; use native hardware MSAA + `THREE.ACESFilmicToneMapping` (`toneMappingExposure: 0.95–1.18`), avoiding `UnrealBloomPass` white glare on window openings.
- Keep `OrbitControls` polar/distance bounds safely inside room walls/ceiling and provide curated room viewpoints (`establishing_room`, `window_shaft_detail`, `hearth_or_desk_macro`) under `hudMode: "clean_gallery"`.

## 3. Visual Reviewer Checks (`modelingScorecard`)

- `materialLighting`: verify convincing warm-sun vs cool-bounce polarity, smooth highlight roll-off on window walls, and zero double-darkened black corners.
- `geometryCraft`: verify chamfered woodwork, recessed mullions, grounded rugs/furniture legs (`Z = 0`), and believable cloth folds—reject floating decor or paper-thin walls leaking sunlight.
- `opticalSharpness`: keep wide architectural and detail shots crisp (`f/4.5–f/8.0` in Cycles; avoid overly smeared OIDN on wood grain/linen weave).
- `deliveryParity`: confirm live WebGL2 window azimuth, exposure, and indirect bounce match Cycles `REF_*` / parity stills with zero walls clipping the camera.
