---
name: style-lit-25d-pixel-stage
description: Craft 2D pixel spritesheets with pivot/foot-contact fidelity (engine-agnostic for Godot 4 and Web/H5) and real-time 2.5D dynamic lighting, rain reflections, and snow weather stages in Godot 4.8 via optional wet-pixels.
domain: game
kind: style
targetRoles: [director, worker, visual_reviewer]
loadPolicy: on_demand
styleKeywords: ["wet pixels", "2.5d pixel", "lit pixel stage", "dynamic pixel lighting", "rainy pixel art", "wet-pixels", "2.5d像素", "动态光影像素", "雨夜像素", "湿地反射像素"]
---

# Lit 2.5D Pixel Stage · 动态光影像素舞台

Wet Pixels uses zero image or video generation models. The MIT-licensed toolkit compiles layered pixel art from user PNGs, ZIP or Aseprite packs, or its Python `Drawing` API. Use frame proofs and per-frame anchors to correct sliding feet, inconsistent pixel grids, flickering outlines, and missing sockets before importing assets into a game.

Read the [Wet Pixels pipeline and Godot 4.8 stage reference](references/wet-pixels-pipeline-and-godot48-stage.md) for installation, atlas consumers, and graphical acceptance checks.

## Track A — Sprite sheets for Godot 4 and Web/H5

1. Inspect third-party packs with `catalog` before using their assets. The `export_sprite_sheet` action runs `import` for a source file, accepts an existing drawing directory, and runs `proof` by default.
2. Fix foot contacts, pivots, frame timing, and sockets in the source drawing. Export with `export --no-godot` to obtain `sheet.png` and `actor.json`. Keep each actor’s sheet and metadata together and use nearest-neighbor sampling.
3. Import the pair through `game_import_asset` with SHA-256 provenance. Use the atlas coordinates, clip durations, pivots, and sockets in either `godot4` or `web_h5`.

## Track B — Godot 4.8 Compatibility stage

1. Use `plan_stage` to establish camera bounds, ground contact, light positions, shelter, and weather cues.
2. Use `render_stage` for a layout proof and lit previews. Compare the `paint`, `shadow`, `bounce`, `reflection`, and `weather` views at matching timecodes.
3. Run `sync_godot_stage` with `dryRun: true` (`--dry-run`) first. Review the proposed changes before syncing the stage and `addons/wet_pixels` to the target project. Keep collision, controls, and game state in the parent scene. Advance the stage deterministically via `advance(delta)` on the parent’s game clock.

## Resource approval and verification

- The `wet-pixels` resource defaults to `enabled: false` and requires Option B approval. Install the CLI in an isolated external Python 3.10+ / Pillow 10+ venv and set `WET_PIXELS_BIN`. Leave the global `.agents/skills/pixel` path untouched.
- In `0.2.0 alpha.1`, depth ranks, ramp light, and large actor counts are experimental. Check the intended actor count in the actual target scene.
- Verify with `game_verify(check="capture_sheet")` and `game_verify(check="visual_review")` using real graphics captures. Compare foot contact and the loop seam at playback speed, check shelter and reflections during motion, and record unavailable graphical checks separately.
