---
name: style-spectral-ocean-coastal
description: Author sunlit coastal islands and continuous underwater exploration worlds in Godot 4 with 3-cascade ocean waves, shore-distance foam, per-channel underwater extinction, mip-stabilized dual caustics, and staggered instance LODs.
domain: game
kind: style
targetRoles: [director, worker, visual_reviewer]
loadPolicy: on_demand
styleKeywords: ["spectral ocean coastal", "underwater exploration 3d", "coastal island 3d game", "频谱海洋", "海岛潜航游戏", "水下探索3d", "海岸生态3d"]
---

# Spectral Ocean & Coastal World · 频谱海洋与潜航世界

Create seamless surface-to-submerged 3D island, reef, and diving exploration slices in Godot 4. Balances luminous daylight sky reflection above water against atmospheric wavelength-attenuated depth below water using one unified wave model.

Read [Godot 4 coastal ocean and caustics](references/godot4-coastal-ocean-and-caustics.md) via `game_skills(action="read", skillId="style-spectral-ocean-coastal", subPath="references/godot4-coastal-ocean-and-caustics.md")` for wave cascade math, waterline transition post-pass, and staggered LOD visibility ranges.

## 1. Stage 1 & Stage 2 Pipeline Wiring

- **`game_world_architect` (Stage 1)**: define shared ocean parameters (`swell_scale`, `mid_scale`, `fine_scale`, `water_level`, `clarity`) in one autoload/resource so GDScript buoyancy queries, shader vertex displacement, and camera waterline transitions match identically.
- **`game_scene_coder` (Stage 2)**: build `spatial` shaders for ocean surface (three wave bands + Fresnel + shoreline foam), seafloor caustics (dual counter-angled layers), and a screen-space waterline post-pass triggered as the camera crosses `water_level`.
- **`game_script_coder` (Stage 2)**: drive swimming/diving/flight transitions, coastal foam emitter anchoring, and fixed-step (`1/30 s` or `60 Hz`) fish/fauna steering independent of render frame cadence using deterministic seeded biome cells.

## 2. Ocean Optics, Caustics & LOD Discipline

- **Three-Cascade Ocean Waves**: combine broad swell (`~180 m`), mid chop (`~28 m`), and fine crests (`~4.5 m`) with slope-derived normals and crest foam masks. Use the signed shore distance from terrain height to fade breaking foam and spray smoothly along beaches.
- **Shared Waterline Post-Pass**: blend above-water and underwater view across `smoothstep(-0.075, 0.075, signed_water_dist)` with a thin meniscus rim `exp(-26.0 * abs(signed_water_dist))` so crossing waves feels crisp and continuous instead of hard-popping blue fog.
- **Per-Channel Underwater Extinction & Dual Caustics**: attenuate red fastest, green moderately, and blue slowest via `exp(-extinction_rgb * water_depth)`. Project two counter-rotated scrolling caustic layers with mip bias from pixel footprint to eliminate shimmering sparkle on distant reefs.
- **Staggered Instance LOD**: scatter per-instance `visibility_range_begin` / `visibility_range_end` by a deterministic `±13%` factor across coral/kelp/tree groves so LOD transitions never sweep visibly in unison across a hillside.
- **HUD Safe Zones**: keep diving oxygen/depth/compass widgets crisp and legible over both bright sun-glint surface water and dark deep trenches (`>= 5%` viewport margin, subtle translucent backing).

## 3. Verification & `gameScorecard`

- Capture all **three optical states** in `godot_verify(check="capture_sheet")` whenever diving/submerging is in scope: above-water coastal establishing view, mid-wave waterline crossing, and submerged reef/trench view.
- `figureGroundReadability` & `visualCohesion`: verify player/collectibles/hazards stay clearly separated from caustic shimmer and distant fog, with smooth sky-to-ocean Fresnel continuity.
- `hitboxAlignment` & `stateClarity`: confirm shoreline collisions, swimming buoyancy, and underwater transition cues agree with the visual wave surface.
