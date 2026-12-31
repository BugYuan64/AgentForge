---
name: style-bioluminescent-aquatic-diorama
description: Build cutaway aquatic basins and bioluminescent deep-sea or tidal dioramas in Blender Cycles and WebGL2 with per-channel optical extinction, dual-layer mip-stabilized caustics, shared waterline meniscus blending, and coupled luminous particle reflections.
domain: modeling
kind: style
targetRoles: [director, worker, visual_reviewer]
loadPolicy: on_demand
styleKeywords: ["bioluminescent aquatic diorama", "underwater cutaway diorama", "deep sea bioluminescent 3d", "深海生物发光", "潮汐微缩景观", "水下切面微景", "萤火虫红树林微景"]
---

# Bioluminescent Aquatic Diorama · 深海 / 潮汐生物发光微景

Create atmospheric underwater ecosystems, tidal root cutaways, and bioluminescent night basins across Blender Cycles (`blender_scene_coder`) and offline Three.js WebGL2 (`modeling_html_showcase_coder`). Pairs luminous biological highlights with physically grounded water optics and deep-space contrast.

Read [Underwater extinction and bioluminescence](references/underwater-extinction-and-bioluminescence.md) via `modeling_catalog(action="read_skill", skillId="style-bioluminescent-aquatic-diorama", subPath="references/underwater-extinction-and-bioluminescence.md")` for Beer-Lambert attenuation, waterline meniscus blending, and spatial-grid firefly coupling.

## 1. Blender Scene & Cutaway Contract (`blender_scene_coder`)

- **Cutaway Basin Clarity**: frame stratified seabed soil, rock shelves, instanced roots/corals, and hovering fish/fauna cleanly inside a crisp cutaway volume or continuous seafloor fog transition.
- **Clamped Bioluminescence**: keep emissive strength controlled (`AgX - Medium High Contrast`) so glowing organisms retain rich cyan, emerald, chartreuse, or warm amber core hue instead of clipping to flat white blobs.
- **Water & Surface Masks**: paint/bake a smooth shoreline or root-collar mask into vertex colors (`COLOR_0`, feathered with `smoothstep`) so real-time WebGL2 reflections blend seamlessly with zero hard polygon cuts.
- **Performance & Parity**: keep distant seabed/rocks lightweight, avoid unbounded volumetric scatter boxes on Cycles GPU, bake PBR maps cleanly to `TEXCOORD_0`, and export `parity-manifest.json`.

## 2. Offline WebGL2 HTML Showcase (`modeling_html_showcase_coder`)

- **Per-Channel Optical Extinction**: attenuate submerged geometry with wavelength-dependent Beer-Lambert falloff `exp(-extinctionRgb * waterDistance)` (absorbing red fastest, green moderately, blue slowest—scaled independently by clarity/sediment uniforms) so shallow reefs shift naturally toward deep abyssal vents.
- **Dual-Layer Caustics**: project two counter-angled, independently drifting caustic patterns over shallow surfaces and choose mip bias from screen footprint to eliminate shimmer.
- **Shared Wave-Field Waterline**: when the camera crosses the surface, drive both water mesh height and camera post-pass from one wave function: blend air/water using `smoothstep(-0.075, 0.075, signedWaterDistance)` plus a tight meniscus rim `exp(-26 * abs(signedWaterDistance))`.
- **Coupled Luminous Particles & Water Mirror**: bucket fireflies/plankton into spatial grid cells (`~1.3` units) blending `72%` local neighbor phase sums + `28%` global phase sums for organic pulsing. Render reflections by reusing the additive glow buffer at `y' = 2 * tideY - y` clipped cleanly to water bounds.
- **Ping-Pong Ripple Fallback**: use a `256×256` ping-pong render target for surface ripples when float render targets are available, with a deterministic analytic damped-ripple fallback otherwise. Keep `hudMode: "clean_gallery"` clean with `above_surface`, `waterline_split`, and `abyss_hero` presets.

## 3. Visual Reviewer Checks (`modelingScorecard`)

- `materialLighting`: confirm rich wavelength-shifted underwater depth, preserved hue inside bioluminescent cores, and subtle non-washed-out bloom (no blinding white glare).
- `geometryCraft` & `groundingCleanEdges`: confirm grounded roots/corals/rocks with contact silhouettes, zero floating debris intersecting cutaway glass walls, and clean water-wall meniscus edges.
- `opticalSharpness`: check caustic shimmer stability and sharp silhouettes on foreground hero organisms (`f/4.5–f/6.3` in Cycles).
- `deliveryParity`: verify smooth mirror alignment between airborne glowing particles and their water reflections, plus readable `clean_gallery` framing across all three presets.
