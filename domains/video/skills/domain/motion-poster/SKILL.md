---
name: motion-poster
description: Select an aspect, render a static master, then animate a kinetic poster with controlled typography and imagery.
domain: shared
domains: [image, video, media]
kind: workflow
targetRoles: [director, worker:video_template_filler]
loadPolicy: on_demand
---

# Static and Motion Posters

## Language / 语言

Respond in the user's conversation language and preserve exact names, brand marks, and approved copy. Respect a no-text request, and verify rendered glyphs, breaks, and wording against the actual PNG instead of assuming the template handled them.

## Select the composition

When no style skill is loaded, keep the poster strictly style-neutral. Derive palette, typography, and layout directly from the user's concrete prompt and preserve its directives verbatim from the static master through animation and QC. User directives take precedence over optional style skills, galleries, and presets. Check templates for inherited styling and use a prompt-driven layout if a template would impose a look.

Choose the delivery aspect first: `9:16` (1080 x 1920) for vertical feeds, `1:1` (1080 x 1080) for square video, or `16:9` (1920 x 1080) for wide screens. Fetch the storyboard with `storyboard_manage(action="get")`, set its dimensions, and save the full storyboard with `storyboard_manage(action="replace")`. Reflow type and reposition the subject per aspect, keeping the CTA and key lines inside the delivery safe zone.

Use the example 3×3 galleries under `examples/style-packs/static-visual/galleries/` only when the user opts in. Use `media_catalog({ action: "search_library", source: "image-templates", limit: 40 })` to inspect candidate layouts, their `defaultProps`, and native dimensions. `ceramic-orbit` is an optional `style-anchors` library example. Use it only if it fits the concrete prompt. `reference_manage({ action: "import", projectId, shotId, styleAnchorId })` adds a comparison anchor.

Preserve the supplied title and line breaks. If wrapping is open, try two to four short lines and check real glyph widths. Include an eyebrow, subline, or tags only when the brief calls for them.

## Static master and kinetic poster

Render exact typography with the selected layout and project asset IDs. Use `launch-orbit` only if this example preset fits the brief, and pass the user's approved copy in its props.

```js
media_produce({ action: "image_template", projectId, presetId: "launch-orbit", assetId: "launch-cover",
  props: { title, subtitle, brand, detail } })
```

When the brief calls for a transparent product cutout from a matching model preset, check `blender-3d` with `modeling_env(action="registry")`. Call `generate_glb({ projectDir, presetModelId })` in the Modeling domain, then render that GLB with `render_studio_still({ action: "still", projectDir, inputGlbPath, productStudio: true, transparent: true, placement, width, height })`. Import the PNG with `asset_manage({ action: "import", projectId, sourcePath, kind: "image" })`, bind its asset ID as `imageAssetId`, and preview placement at the target dimensions.

When `tpl-motion-poster` fits a kinetic brief, edit `poster-main` through `storyboard_manage({ action: "set_props", projectId, shotId, props })`. Set `eyebrow`, `bigLines`, `subline`, `metaTags`, `ctaText`, and `layout` (`editorial`, `split`, or `grid`) to match the prompt. `film-halo` is an optional library texture. Use `media_produce({ action: "shader", projectId, presetId: "film-halo", output: "image", ... })` only if it fits the prompt. Bind its ID to `backdropAssetId` and check title contrast at the chosen `backdropOpacity`.

Optional library examples include `editorial-cover` for an image-led title, `wordmark-weave` for a short wordmark, `film-gate` for an analog transition, and `glitch-sync` for a digital transition. Use each only when it fits the user's concrete prompt. Inspect `media_catalog({ action: "search_library", source: "shots", itemId, includeSource: true })` before `shot_code(action="apply_preset")`. Check `ok` and `diagnostics`, and set transition shots to `cut` where the chosen recipe expects it.

## Review

Follow the requested reveal order and check that the complete lockup stays legible. Inspect entry, motion peak, final hold, and both sides of any transition with `render_media({ action: "still", projectId, shotId, frame })`. Review spelling, glyph coverage, alpha edges, subject crop, safe margins, and display-size legibility independently for every aspect. For video delivery, run `render_media(action="final")` and `qc_and_report(action="verify_qc")`, inspect the 3x2 contact sheet, and review playback before calling it passed.

Read `references/layout-matrix.md` for layout rhythm and `references/typography-safe-zone.md` for CJK/Latin and safe-zone guidance.
