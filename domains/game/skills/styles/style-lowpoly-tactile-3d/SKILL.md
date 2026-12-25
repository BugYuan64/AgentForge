---
name: style-lowpoly-tactile-3d
description: Craft stylized low-poly tactile 3D Godot 4 scenes with faceted matte shading, crisp color-coded silhouettes, soft directional sunlight, and uncluttered diegetic feedback.
domain: game
kind: style
targetRoles: [director, worker, visual_reviewer]
loadPolicy: on_demand
styleKeywords: ["low-poly 3d", "lowpoly tactile", "stylized low-poly", "低多边形", "低模触感", "积木风3d"]
---

# Low-Poly Tactile 3D · 低多边形触感 3D

## Visual & shading anchors

- Build modular low-poly silhouettes (flat or crisp-creased shading with deliberate planar facets) using a matte miniature-toy response (`roughness 0.72–0.90`, `metallic 0.0–0.1`) so forms read like tactile painted wood or matte resin.
- Separate traversal ground, interactive actors, hazards, and collectibles through high-value-contrast palette coding and clear shape language readable from the primary gameplay camera.
- Light with one warm directional sun casting soft grounded shadows plus cool sky ambient fill (`WorldEnvironment` procedural sky + gentle distance haze) while avoiding murky dark fog or heavy post-process bloom.
- Keep HUD minimal, flat-matte, and anchored inside viewport safe zones; favor crisp world-space indicators (scale squash/stretch, tactile dust puffs, rim pulse) for jump, pickup, and impact feedback.

## Verification checks

- Verify silhouette readability, grounded contact shadows, clean frame pacing, and zero z-fighting or faceted clipping in real graphical captures via `godot_verify(visual_review)`.
- Keep headless verification recorded separately from graphical evidence.
