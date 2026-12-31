---
name: style-colored-pencil-3d-world
description: Craft hand-drawn 3D Godot 4 worlds with directional colored-pencil hatching, LOD-thinned strokes, world-space anti-crawl ink outlines, paper-tooth grain, and slope-driven terrain masks.
domain: game
kind: style
targetRoles: [director, worker, visual_reviewer]
loadPolicy: on_demand
styleKeywords: ["colored pencil 3d", "hand-drawn 3d world", "pencil hatching 3d game", "彩铅3d世界", "手绘三维游戏", "彩铅排线3d", "墨线手绘3d"]
---

# Colored-Pencil 3D World · 彩铅排线三维世界

Build tactile illustrated 3D exploration and sandbox worlds in Godot 4 (`[gd_scene format=3]` + `.gdshader`). Distinct from `style-handdrawn-2d-storybook` (flat 2D washes) and `style-stylized-3d-cel` (clean anime bands), this style pairs **3D directional pencil hatching**, **anti-crawl world-space ink creases**, and **slope-aware terrain masks** while keeping play-space silhouettes razor clear.

Read [Godot 4 hatching and ink shader](references/godot4-hatching-and-ink-shader.md) via `game_skills(action="read", skillId="style-colored-pencil-3d-world", subPath="references/godot4-hatching-and-ink-shader.md")` before authoring `.gdshader` files.

## 1. Stage 1 & Stage 2 Pipeline Wiring

- **`game_world_architect` (Stage 1)**: lock a shared warm-paper palette, `DirectionalLight3D` sun angle, soft distance mist, and deterministic world seed inside `game-design-manifest.json` and `WorldEnvironment`. Wire `res://` shared shader params globally so actors, props, and terrain stay visually unified.
- **`game_scene_coder` (Stage 2)**: author valid Godot 4 `spatial` and screen-space post-pass `.gdshader` materials referencing only verified `res://` resources. Separate walkable paths, obstacles, actors, and hazards via clear luminance contrast before adding paper grain.
- **`game_script_coder` (Stage 2)**: keep terrain generation deterministic (seeded noise + slope/elevation/path masks) and share resolved height/dressing coordinates with gameplay collision bodies and AI actors so feet never float above drawn roads.

## 2. Shading, Anti-Crawl Ink & Terrain Discipline

- **Directional Colored-Pencil Hatching**: quantize diffuse irradiance into 3–4 readable bands, then layer directional hatching strokes aligned to surface shade. As distance grows (`lod_fade`), thin alternating strokes using `1.0 - mod(stroke_index, 2.0) * smoothstep(0.2, 0.95, lod_fade)` so distant hillsides stay clean instead of turning muddy grey.
- **Anti-Crawl World-Space Ink**: extract crease edges from relative center-vs-neighbor depth delta and perturb line UV wobble in **3D world coordinates** (never flat screen space, which swims during orbits). Apply a small stable `ink_id` depth bias via `INSTANCE_CUSTOM` to keep layered outlines flicker-free.
- **Paper Tooth & Contact Grounding**: multiply a subtle matte paper-tooth grain over shaded midtones (never blocking HUD glyphs or dark silhouette borders) and project soft contact shadows under bridges, eaves, and characters.
- **Terrain Material Masks**: drive grass, dirt path, cliff rock, and snow caps smoothly from elevation, moisture, and surface slope (attenuate paths on steep banks via `1.0 - smoothstep(0.55, 0.8, slope)`).
- **HUD Safe Zones**: anchor minimalist matte paper-backed HUD panels inside `>= 5%` viewport margins with crisp dark-ink contrast over both shadowed forest and sunlit beach tiles.

## 3. Verification & `gameScorecard`

- Run headless `--check-only` / `--import` checks separately from real graphical captures via `godot_verify(check="capture_sheet")` and `godot_verify(check="visual_review")`.
- `figureGroundReadability` & `visualCohesion`: verify playable actors pop cleanly against hatched backdrops, inspect orbiting captures for crawling/flickering ink lines, and confirm distant hatching thins gracefully without aliasing.
- `hitboxAlignment` & `hudSafeZones`: pair clean + `debugCollisions` captures on paths/ramps/ledges and confirm HUD text remains sharp over textured scenes at the smallest supported viewport.
