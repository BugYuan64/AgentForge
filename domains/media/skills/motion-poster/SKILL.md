---
name: motion-poster
description: Select an aspect and 3x3 visual gallery, render a static master, then animate a kinetic poster with controlled typography and imagery.
---

# Static and Motion Posters

## Language / 语言

Respond in the user's conversation language and preserve exact names, brand marks, and approved copy. Respect a no-text request, and verify rendered glyphs, breaks, and wording against the actual PNG instead of assuming the template handled them.

## Select the composition

Choose the delivery aspect first: `9:16` (1080 x 1920) for vertical feeds, `1:1` (1080 x 1080) for square video, or `16:9` (1920 x 1080) for wide screens. Set dimensions with `update_storyboard`, then reflow type and reposition the subject per aspect; keep CTA and key lines inside the delivery safe zone.

Browse optional example 3x3 visual galleries under `examples/style-packs/static-visual/galleries/` (opt-in only; never auto-loaded) and `search_resource_library({ source: "image-templates", limit: 40 })` for native image-template layouts. Inspect `defaultProps`, native dimensions, and the selected gallery's cells before choosing. Search `style-anchors` (for example `ceramic-orbit`) for palette, lighting direction, and focal placement; `import_reference({ projectId, shotId, styleAnchorId })` adds a comparison anchor.

Keep a hero title to two to four short lines, usually around 14 characters per line, then check real glyph widths. Use an eyebrow, compact subline, and two to four tags only when they carry distinct information.

## Static master and kinetic poster

Render exact typography with the selected template and project asset IDs:

```js
render_image_template({ projectId, presetId: "launch-orbit", assetId: "launch-cover",
  props: { title: "New Resonance", subtitle: "A ceramic speaker", brand: "FORM / AUDIO",
    detail: "18 September / East Hall" } })
```

For a transparent product cutout, check `blender-3d` in `get_plugin_registry`, then call `render_blender_preset({ projectId, presetId: "phone", placement: "right", width: 1920, height: 1080, assetId: "product-cutout" })`. Bind its `asset.id` as `imageAssetId`; preview vertical placement at target dimensions.

For a kinetic poster, start with `tpl-motion-poster` and edit `poster-main` through `set_shot_props({ projectId, shotId, props })` with `eyebrow`, `bigLines`, `subline`, `metaTags`, `ctaText`, and `layout` (`editorial`, `split`, or `grid`). Optional atmospheric texture can come from `render_shader({ projectId, presetId: "film-halo", output: "image", ... })`; bind its ID to `backdropAssetId` and judge title contrast at `backdropOpacity` around `0.32`.

Inspect `search_resource_library({ source: "shots", itemId, includeSource: true })` before `apply_shot_preset`. Good recipes are `editorial-cover` for an image-led title, `wordmark-weave` for a short wordmark, `film-gate` for an analog transition, and `glitch-sync` for a digital transition. Check `ok` and `diagnostics`; set transition shots to `cut` where the recipe expects it.

## Review

Reveal the title before supporting copy and hold the complete lockup long enough to read the CTA. Inspect entry, motion peak, final hold, and both sides of any transition with `render_shot_still({ projectId, shotId, frames })`. Review spelling, glyph coverage, alpha edges, subject crop, safe margins, and display-size legibility independently for every aspect. For video delivery, run `render_final` and `verify_qc`, inspect the 3x2 contact sheet, and review playback before calling it passed.

Read `references/layout-matrix.md` for layout rhythm and `references/typography-safe-zone.md` for CJK/Latin and safe-zone guidance.