---
name: style-kinetic-ink-poster
description: Author dramatic backlit-silhouette posters with painterly noise-perturbed energy plumes, deterministic spark trails, and high-saturation duo-tone contrast via Image domain HTML/Canvas precision render or diffusion + typography composite.
domain: image
kind: style
targetRoles: [director, worker, visual_reviewer]
loadPolicy: on_demand
styleKeywords: ["kinetic ink poster", "silhouette energy poster", "painterly beam poster", "剪影能量海报", "动感水墨海报", "笔触能量海报", "逆光剪影海报"]
---

# Kinetic Ink Silhouette Poster · 剪影笔触能量海报

Build bold, cinematic vertical or widescreen posters anchored by a **stark backlit hero silhouette**, a **sweeping painterly energy/smoke plume**, and **duo-tone high-saturation editorial contrast**. Strictly IP-free: apply the user's exact subject, silhouette, and language with zero borrowed character or franchise motifs.

Read [Silhouette plume and poster blueprint](references/silhouette-plume-and-poster-blueprint.md) via `image_catalog(action="read_skill", skillId="style-kinetic-ink-poster", subPath="references/silhouette-plume-and-poster-blueprint.md")` for Canvas brush-plume math, palette polarity pairs, and diffusion prompt tokens.

## 1. Dual-Track Image Pipeline Contract

- **Precision Canvas/HTML Track (`image_generate(action="render_html")`, `deviceScaleFactor: 2`)**: pre-paint static sky wash, grain, mist, and distant ink skyline onto an offscreen canvas layer; render the hero silhouette cleanly; sweep tapered brush strokes along a curved energy spine; scatter seeded embers faded by `Math.sin(Math.PI * life)`; and overlay crisp verbatim typography inside `>= 8%` safe margins using local fonts (`image_catalog(action="list_fonts")`).
- **Diffusion + Composite Track**: compile a clean **text-free** atmospheric plate via `image_prompt` (`executionTokens.forDiffusion` + `antiDriftNegatives`), then composite crisp vector/web-font typography and hairline graphic rules on top via `render_html` or `image_edit(action="composite")`.
- **Series Consistency**: for multi-poster campaigns, register the set via `image_project(action="series_upsert")`, lock one silhouette polarity + accent hue across cells, vary plume angle and crop scale per poster, and inspect via `image_edit(action="contact_sheet")`.

## 2. Visual, Color & Brush-Plume Discipline

- **Strong Duo-Tone Polarity**: pair one deep ink ground (`#0A0D12`, `#14101A`, or `#11181C`) against one luminous complementary accent family (electric cyan/indigo, vermilion/ember gold, mineral jade/cream, or ultraviolet/chalk white).
- **Painterly Tapered Plumes**: avoid smooth airbrushed neon tubes. Build energy beams, wind ribbons, flames, or ink bursts from dozens of curved tapered strokes aligned to local spine tangents with noise-perturbed orientation and crisp bright core falloff.
- **Scale & Negative Space**: reserve `30–45%` quiet atmospheric field so the backlit silhouette and diagonal plume dominate immediately at thumbnail size, leaving clean uncluttered rail space for approved headlines.

## 3. Visual Reviewer Checks (`imageScorecard`)

- `framingAspect`: verify immediate thumbnail silhouette readability, exact target aspect ratio, and `>= 8%` outer text safe margin.
- `materialLighting`: confirm painterly stroke texture and energetic core-to-edge falloff—reject flat smooth CSS linear gradients, plastic glow blobs, or muddy grey haze.
- `typographyAccuracy`: verify exact approved copy in crisp high-contrast type (`>= 4.5:1`), zero unintended text baked by diffusion, and zero clipping over the focal silhouette.
- `seriesContinuity`: across multi-poster sets, confirm unified ink grain, rim lighting logic, and accent color family while ensuring distinct silhouette crops and beam arcs.
