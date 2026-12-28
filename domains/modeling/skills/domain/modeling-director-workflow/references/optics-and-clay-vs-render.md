# Modeling Optics, Sharpness & Clay-vs-Render Craft Guide

## 1. Camera Optics & Anti-Blur Discipline

- **Hero & Inspection Cameras (`f/4.5 – f/8.0`)**: keep the entire primary subject cluster (hero subject + adjacent focal props) comfortably inside the depth of field. Never set `aperture_fstop < 2.8` on a primary showcase or turnaround camera unless an explicit macro-bokeh closeup is paired with a razor-sharp hero camera.
- **Explicit Focus Lock**: compute `focus_distance` directly from the world-space distance between camera location and the focal hero surface (e.g., character eyes or product emblem), never an arbitrary mid-air point.
- **Denoising Clarity (Cycles + OIDN)**:
  - Fine dark fur, hair strands, micro-leather grain, and foliage smear into gray fog when OIDN denoises low-sample noisy input.
  - Use `>= 128–256` samples for Cycles beauty finals with fine hair/glass/refraction (`>= 64` for Clay), enable `use_adaptive_sampling = True` (`adaptive_threshold = 0.015`), and set `denoising_input_passes = 'RGB_ALBEDO_NORMAL'` so OIDN preserves sharp silhouette and micro-texture edges.
- **Framing and corner inspection.** Reject accidental clipping, stray cylinders, floating geometry, and tangencies that obscure the hero or look like leftover scene geometry. Preserve deliberate foreground or midground framing with foliage branches, rock outcrops, architectural columns, guardrails, or streetlamps when they lead the eye, establish scale, or separate depth planes. A deliberate crop should preserve a readable silhouette and clear focal hierarchy.
- **Mandatory horizon and reflection check for `3d_scene_env`.** Inspect the establishing view and the hero/material close-up at `f/4.5–f/8.0`. Confirm the horizon transition and distant silhouettes remain legible, and check reflective hero surfaces, glass, and water where present for readable forms and lighting cues. Reject visible proxy mounds, blocky cones, or sky blotches that dominate the reflections.

## 2. Clay vs Cycles Showcase Contract

When `clayVsRenderSpec` is active:
- **Identical Camera & Timeline Lock**: Clay (`CLAY`) and Beauty (`BEAUTY`) passes MUST share the exact camera transform, focal length, resolution, and animation keyframes so hard cuts, vertical wipes, and diagonal splits align pixel-for-pixel.
- **Readable Sculptor Clay Shader**: use neutral mid-gray satin clay (base value ~0.48–0.56, AO cavity shading distance ~0.2m, roughness ~0.38–0.44, zero blown-out white clipping) under directional key + soft skylight so every bevel, crease, and fold reads crisply.
- **Intentional Material Contrast**: if `flatClayWater: true`, render water planes as smooth flat gray clay in `CLAY` mode and wind-rippled reflective water in `BEAUTY` mode; disable fine hair particle haze in `CLAY` if the brief calls for clean sculpted silhouette contrast.
