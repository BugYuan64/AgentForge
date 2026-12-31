---
name: style-parchment-mechanical-codex
description: Author parchment-and-ink mechanical codex 3D scenes pairing aged timber/brass assemblies with live sketch-to-solid split dividers, progressive quill-stroke reveals, and synchronized articulated mechanism timelines.
domain: modeling
kind: style
targetRoles: [director, worker, visual_reviewer]
loadPolicy: on_demand
styleKeywords: ["parchment mechanical codex", "renaissance sketch 3d", "blueprint ink to solid", "达芬奇手稿风", "羊皮纸机械图鉴", "手稿线稿转实体", "复古机械手稿3d"]
---

# Parchment Mechanical Codex · 羊皮纸手稿机械图鉴

Stage historical or speculative mechanical inventions as living drafting folios where hand-inked parchment linework and tactile aged-wood/brass solid geometry share **one articulated pose**. Tailored for `blender_scene_coder` + `modeling_html_showcase_coder` with full `window.__SHOWCASE__` parity.

Read [Codex ink-to-solid rig](references/codex-ink-to-solid-rig.md) via `modeling_catalog(action="read_skill", skillId="style-parchment-mechanical-codex", subPath="references/codex-ink-to-solid-rig.md")` for split-plane shading, dash-reveal timing, and integrated crank playback.

## 1. Blender Authoring Contract (`blender_scene_coder`)

- Construct authentic mechanical joinery: chamfered hardwood beams, dovetails, brass bushings, riveted iron straps, spoked gears, axles, and cords—avoid bare cylinders passing unjoined through blocks.
- Reuse aged wood, tarnished brass, forged iron, and woven parchment/linen PBR assets from `domains/modeling/presets/materials/`; light inside a warm museum drafting key (`AgX - Medium High Contrast`, soft warm side raking key + subtle cool skylight bounce, `f/5.6–f/8.0`).
- Assign clean crease weights / sharp edges so Freestyle / Line Art renders (and exported GLB edge-line geometry) trace crisp contour and construction lines without muddy internal mesh triangles.
- Keep articulated sub-assemblies (crank, bevel gear, escapement, wing/rotor) parented cleanly around exact rotation pivots and export both `TEXCOORD_0` baked PBR maps and `parity-manifest.json`.

## 2. Offline WebGL2 HTML Showcase (`modeling_html_showcase_coder`)

- Drive **both** the ink-line edge mesh and the shaded PBR solid geometry from **the exact same articulated pose transform** so switching or splitting between sketch and solid yields zero offset.
- Implement a smooth split-plane uniform (`uSplitX`, interactive slider/handle) transitioning parchment ink-sketch mode (warm sepia lines + cross-hatching) seamlessly into shaded timber/brass solids across the screen.
- When animating folio construction reveal, grow line-mesh dash length progressively along part paths; fade in shaded hatch fills only after `45%` of that part's line-reveal interval has elapsed.
- Tabulate integrated mechanical motion at `1/120 s` fixed intervals so scrubbing `window.__SHOWCASE__.setTime(t)` evaluates exact crank/gear phase deterministically for automated turntable and comparison sheets.
- Expose `sketch_page`, `split_codex`, and `solid_workbench` presets under `hudMode: "clean_gallery"` (compact toggle + optional explode control; zero debug telemetry leaks).

## 3. Visual Reviewer Checks (`modelingScorecard`)

- `geometryCraft` & `deliveryParity`: verify believable mechanical load paths, gear mesh clearance, and **pixel-exact alignment** between ink lines and solid geometry along the split plane.
- `materialLighting`: contrast warm matte parchment inkwork against rich oiled timber, burnished brass speculars, and soft contact shadows—reject blown-out white paper or glossy plastic wood.
- `opticalSharpness`: verify fine construction strokes stay crisp without moiré or z-fighting shimmer against solid faces (apply tiny polygon offset / depth bias).
- `groundingCleanEdges`: confirm drafting sheet sits cleanly on the workbench/plinth with subtle framing margins.
