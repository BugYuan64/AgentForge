---
name: style-holographic-foil-card
description: Design collector holographic foil and lenticular card artwork in the standalone Image domain combining cutout subject layering, noise-warped iridescent sweeps, alpha-masked edge glints, and zero-offset crisp HTML/SVG typography.
domain: image
kind: style
targetRoles: [director, worker, visual_reviewer]
loadPolicy: on_demand
styleKeywords: ["holographic foil card", "trading card foil", "iridescent collector card", "lenticular card", "全息收藏卡", "镭射烫膜卡", "全息镭射卡", "光栅收藏卡"]
---

# Holographic Foil Card · 全息镭射收藏卡

Produce museum-grade holographic foil trading cards, limited-edition product spec cards, and dual-state lenticular visuals through VideoCreator's **dual-track Image pipeline**: diffusion art plates + precision Chromium HTML/SVG typography and foil compositing (`image_template_coder`).

Read [Foil layer and prompt blueprint](references/foil-layer-and-prompt-blueprint.md) via `image_catalog(action="read_skill", skillId="style-holographic-foil-card", subPath="references/foil-layer-and-prompt-blueprint.md")` when assembling `image_prompt` tokens or HTML/Canvas foil overlays.

## 1. Dual-Track Image Pipeline Contract

1. **Generate Clean Base Plates (`image_generate(action="generate")`)**: keep the diffusion pass **strictly text-free** (no small stats, rarities, serial numbers, or card borders baked through diffusion). Lock subject identity using `identity_truth` references and separate foreground hero art from backdrop atmosphere when layered depth is desired.
2. **Isolate Subject Cutout (`image_edit(action="remove_background")`)**: extract crisp alpha edges on the hero figure/object (`cutoutCleanliness` >= 6) so iridescent contour glints can wrap cleanly behind/around the subject silhouette.
3. **Assemble Final Card in Precision Chromium (`image_generate(action="render_html" | "author_batch")`)**: load local fonts via `image_catalog(action="list_fonts")`, lock exact aspect ratio (commonly `5:7` or `3:4`, `deviceScaleFactor: 2`), and keep **printed typography, frame rules, stat bars, and approved copy locked at zero parallax offset** above the foil layer.
4. **QC & Handoff**: run `image_qc_and_handoff(action="verify_qc")` → `image_qc_and_handoff(action="visual_review")` (`imageScorecard`) → `image_qc_and_handoff(action="export_handoff")` when downstream `video` or `modeling` domains animate the layered card.

## 2. Foil, Specular & Lenticular Craft Rules

- **Three-Layer Optical Stack**: separate (a) deep matte/metallic backdrop art, (b) noise-warped spectral rainbow foil sweep + sparse micro-stars masked selectively off faces/skin/matte paper text panels, and (c) crisp opaque subject cutout + contour glint rim + razor-sharp surface typography.
- **Anti-Muddy Restraint**: never wash the whole card in opaque neon rainbow soup. Reserve peak spectral saturation for diagonal glint bands, border bevels, and alpha-masked contour rims so the hero reads effortlessly.
- **Card-Space View Alignment (for Multi-Angle / Downstream Handoff)**: when exporting layered parallax assets for Three.js/Godot/Remotion, offset artwork UVs by `V.xy / max(abs(V.z), 0.35) * depth * 0.14` while keeping surface typography at original `(u, v)`.

## 3. Visual Reviewer Checks (`imageScorecard`)

- `typographyAccuracy`: verify verbatim approved copy, crisp hairline rules, high contrast over foil patterns, and zero hallucinated serial numbers/logos/watermarks.
- `materialLighting`: confirm believable diagonal metallic sheen and selective spectral highlight falloff without washing out hero midtones.
- `cutoutCleanliness`: inspect alpha contour around hair, thin props, and foil edge glints for zero white/grey haloing.
- `framingAspect` & `seriesContinuity`: verify exact card ratio, consistent border grid/margins (`>= 8%` inner copy safety), and unified foil hue grammar across multi-card series.
