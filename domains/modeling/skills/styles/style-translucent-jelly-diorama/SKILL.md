---
name: style-translucent-jelly-diorama
description: Build tactile translucent jelly miniatures and volume-preserving soft-body 3D showcases in Blender Cycles and WebGL2 with depth-based thickness refraction, Beer-Lambert color absorption, damped spring squash, and height-attenuated tinted shadows.
domain: modeling
kind: style
targetRoles: [director, worker, visual_reviewer]
loadPolicy: on_demand
styleKeywords: ["translucent jelly diorama", "soft-body jelly 3d", "gummy refractive miniature", "果冻微缩景观", "半透果冻质感", "软体果冻3d", "果冻折射微景"]
---

# Translucent Jelly Diorama · 半透果冻折射微景

Author high-tactility translucent gel objects, soft-body character studies, and miniature cutaway dioramas encased in refractive jelly across Blender Cycles (`blender_scene_coder`) and offline Three.js WebGL2 (`modeling_html_showcase_coder`).

Read [Jelly transmission and volume squash](references/jelly-transmission-and-volume-squash.md) via `modeling_catalog(action="read_skill", skillId="style-translucent-jelly-diorama", subPath="references/jelly-transmission-and-volume-squash.md")` for Beer-Lambert thickness math, volume-preserving squash formulas, and tinted shadow layering.

## 1. Blender Cycles Lookdev Contract (`blender_scene_coder`)

- **Nested Optical Contrast**: pair a crisp **opaque interior world** (cutaway rock/hardware, internal organ/core, coral/launch pad) inside a smooth beveled translucent outer volume so internal silhouettes refract visibly through the jelly walls.
- **Shader Recipe**: `Principled BSDF` (`Transmission Weight: 0.88–0.96`, `IOR: 1.36–1.44`, `Roughness: 0.04–0.14`, `Coat Weight: 0.6–1.0`, `Coat Roughness: 0.03–0.08`) paired with `Volume Absorption` matching the jelly tint (never opaque flat tinted glass).
- **Studio Staging**: favor a clean cream/alabaster seamless sweep (or bright neutral architectural cyclorama) with crisp grazing strip softboxes to sculpt glossy meniscus rims; lock optics to `f/5.6–f/8.0`, `AgX - Medium High Contrast`, and `RGB_ALBEDO_NORMAL` OIDN.
- Bake opaque interior assets cleanly to `TEXCOORD_0` and tag the translucent outer gel volume with a stable name (`jelly_shell`) so the WebGL2 showcase binds custom refraction/thickness shaders cleanly on load.

## 2. Offline WebGL2 HTML Showcase (`modeling_html_showcase_coder`)

- **Thickness-Driven Refraction & Absorption**: render the opaque interior scene to an offscreen color + depth target, render jelly back-face distance, and compute `thickness = max(0.0, min(backDist, opaqueDist) - frontDist)`. Drive UV refraction offset and Beer-Lambert transmission `exp(-absorption * thickness)` so thick corners deepen richly while thin edges stay luminous.
- **Volume-Preserving Soft-Body Physics**: step squash/bounce on a fixed `1/120 s` accumulator. Constrain axial scaling so the three-axis product equals `1.0`—either vertical `s` with transverse `1 / Math.sqrt(s)`, or exponential axes `exp(q)`, `exp(-q / 2 + o)`, `exp(-q / 2 - o)`. For plastic press dents, redistribute clamped kernel volume into a surrounding bulge ring (`cbrt(1 + dV)`).
- **Three-Layer Ground Shadow**: separate soft shadow, tight contact shadow, and tinted caustic transmission shadow, attenuating each independently with height off the floor so bouncing feels physically grounded.
- **Clean Gallery HUD**: keep any wireframe/mesh deformation inspection uniform (`meshOn`) tucked inside the closed-by-default `?` drawer under `hudMode: "clean_gallery"`. Expose `overview`, `rim_macro`, and `squash_peak` presets in `window.__SHOWCASE__`.

## 3. Visual Reviewer Checks (`modelingScorecard`)

- `materialLighting`: verify genuine internal thickness tinting, glossy rim highlights, and colored caustic/transmission shadows—reject flat uniform transparency or milky grey washouts.
- `geometryCraft` & `groundingCleanEdges`: confirm crisp beveled outer meniscus edges, legible interior diorama details, and zero clipping into the studio floor during squash peak.
- `opticalSharpness`: verify interior subjects stay crisp through refracted faces (keep refraction UV distortion restrained) and native hardware MSAA keeps curves razor-smooth.
- `deliveryParity`: confirm `jelly_shell` shader parity against Cycles stills and verify `clean_gallery` hides any mesh-debug overlay by default.
