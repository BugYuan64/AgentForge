---
name: style-photoreal-nature-diorama
description: Craft photorealistic outdoor nature dioramas with sunlit foliage translucency, dappled canopy light, reflective water, tactile fur/dewdrop micro-detail, and natural AgX color grading.
domain: modeling
kind: style
targetRoles: [director, worker, visual_reviewer]
loadPolicy: on_demand
styleKeywords: ["photoreal nature diorama", "lakeside diorama", "botanical diorama", "写实自然生态", "自然生态微景", "池畔生态微景", "斑驳树影微景"]
---

# Photoreal Nature Diorama · 写实自然生态微景

## Material & Lighting Anchors

- **Physical Sky + Dappled Canopy Key**: pair Blender physical atmospheric sky (`MULTIPLE_SCATTERING`) or an outdoor CC0 HDRI with a warm angled directional sun casting organic gobo leaf shadows across sunlit hero focal zones and cool emerald/cyan bounce shadow pockets.
- **Botanical & Micro-Surface Contrast**: drive grass and foliage with `Principled BSDF + Translucent BSDF` (avoiding slow Random Walk SSS on mass blades) and per-instance hue/value randomization; reserve crisp specular clearcoat and physical IOR (`1.333`) for water droplets, wet noses/corneas, and rippled pond surfaces.
- **Optics & Atmosphere**: keep the primary hero cluster razor-sharp (`f/4.5–f/6.3`), reserve soft foreground bokeh strictly for peripheral botanical framing, and use `AgX - Medium High Contrast` with OIDN `RGB_ALBEDO_NORMAL` denoising so fur, leaf veins, and water highlights stay crisp.

- **Midground and Horizon.** Bridge the hero area to the distant landscape with dense, uneven bands of groundcover, shrubs, and clustered treelines. Shape two or three overlapping horizon tiers with distinct ridge profiles and rock or forest breakup. Reduce contrast and saturation with distance and tint the farthest tier toward the sky haze.
- **Realtime Foliage.** Use 512×512 RGBA twig and leaf cards with mip-safe margins and varied heights and species. Export `alphaMode: "MASK"` and `doubleSided: true`, then validate an `alphaCutoff` in the `0.35–0.45` range across camera presets. Enable Three.js `alphaToCoverage` on the cutout materials under MSAA.

## Review Checks

- Reject plastic uniform-green turf, blocky low-poly background hills reflected in water, stray clipped branches entering frame corners, grass blades piercing props, or OIDN-smeared fur.
- Inspect the wide establishing view and the water or ground reflection plane. Verify continuous silhouettes, clear separation between distant tiers, and foliage cutouts that preserve fine twigs without visible card planes or dark fringes.
