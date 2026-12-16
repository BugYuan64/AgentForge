---
name: motion-poster
description: Typeset static posters and covers, then adapt the composition into a kinetic poster with controlled imagery, transitions, and typography.
---

# Static and Motion Posters

## Select the composition

- Set the target aspect early. Use `9:16` (1080 × 1920) for vertical posts, `1:1` (1080 × 1080) for square video, or `16:9` (1920 × 1080) for wide screens. Set the video dimensions with `update_storyboard`, then reflow type and reposition the subject for each aspect. Keep key lines, dates, and CTAs inside the delivery safe area.
- Browse the 18 static layouts with `search_resource_library({ source: "image-templates", limit: 40 })`. Read the selected preset's native dimensions and `defaultProps`. Examples include `amber-fragrance` for 9:16, `fern-notes` for 1:1 at 1200 × 1200, and `launch-orbit` for 16:9.
- Inspect `search_resource_library({ source: "style-anchors", itemId: "ceramic-orbit" })` for a starting palette, lighting direction, and focal placement. For a motion shot, `import_reference({ projectId, shotId, styleAnchorId: "ceramic-orbit" })` adds the reference for visual comparison.
- Keep the hero title to two to four short lines when the composition calls for multiple lines. Aim for about 14 characters per line, then check actual glyph widths. Add an eyebrow, a compact subline, and two to four tags when they carry distinct information.

## Render a static master

Use the selected preset's text keys as strings in `props`. The preset supplies canvas dimensions and fallback image and font. Pass the project asset ID as `imageAssetId` and a catalog font as `fontId` to override them.

```js
render_image_template({ projectId, presetId: "launch-orbit", assetId: "launch-cover",
  props: { title: "New Resonance", subtitle: "A ceramic speaker", brand: "FORM / AUDIO",
    detail: "18 September · East Hall" } })
```

For an optional transparent product cutout, check `get_plugin_registry` for the `blender-3d` tool, then call `render_blender_preset({ projectId, presetId: "phone", placement: "right", width: 1920, height: 1080, assetId: "product-cutout" })`. Pass the returned `asset.id` to the chosen image template as `imageAssetId`. Preview a vertical cutout with `placement: "lower"` at the target dimensions.

## Animate the poster

- Start with `tpl-motion-poster` and edit `poster-main` using `set_shot_props({ projectId, shotId: "poster-main", props: { eyebrow: "AUTUMN SHOW", bigLines: ["LIGHT", "& FORM"], subline: "Material studies", metaTags: ["18 SEP", "EAST HALL"], ctaText: "Reserve a seat", layout: "editorial" } })`. Try `split` for a title and details column or `grid` for modular type and tags.
- For atmospheric texture, call `render_shader({ projectId, presetId: "film-halo", output: "image", width: 1080, height: 1920, timeSec: 1 })`. Bind the returned ID to `motion_poster.props.backdropAssetId`. Start around `backdropOpacity: 0.32` and judge contrast across the full title.
- Inspect the chosen `shots` catalog item for its prop names before calling `apply_shot_preset`. Check the returned `ok` and `diagnostics`.

| Recipe | Use |
| --- | --- |
| `editorial-cover` | Pair a one- or two-line `title` and short `subtitle` with `imageAssetId`. |
| `wordmark-weave` | Reveal a short title or an optional transparent logo supplied as `logoAssetId`. |
| `film-gate` | Use a brief analog-style transition between `fromAssetId` and `toAssetId`. Set the shot transition to `cut`. |
| `glitch-sync` | Use a brief digital-style transition with the same image props and `cut`. Inspect the effect at playback speed. |

`apply_shot_preset({ projectId, shotId: "cover-reveal", presetId: "editorial-cover", props: { title: "Light\n& Form", subtitle: "Material studies", imageAssetId: "product-cutout" } })`

## Check the final frames

- Reveal the title before supporting copy and hold the complete lockup long enough to read the CTA. Inspect the entry, a motion peak, the final hold, and both sides of any transition using `render_shot_still({ projectId, shotId: "poster-main", frames: [0, 30, 74] })` for a 75-frame shot.
- Review the static PNG and motion stills at their intended display size. Check spelling, line breaks, glyph coverage, alpha edges, subject crops, and safe margins independently for each delivery aspect.
- For video delivery, call `render_final({ projectId })` and `verify_qc({ projectId })`. Inspect the 3×2 contact sheet and play the cut to verify timing before reporting a pass.
