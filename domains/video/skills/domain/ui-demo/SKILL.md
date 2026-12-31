---
name: ui-demo
description: Capture real interface states and browser motion, then frame the result as a readable, outcome-driven UI demonstration.
domain: video
domains: [video, media]
kind: workflow
targetRoles: [worker:video_shot_coder, worker:video_template_filler, director]
loadPolicy: on_demand
---

# UI Demo

Use `tpl-ui-demo` and organize the sequence around a viewer goal, an action, and a visible result. Establish context before zooming into a detail, and keep viewport, sample data, and theme fixed between related states. Read `references` only when the brief needs deeper UI capture design; the rules below are the complete L1 contract.

## Language / 语言

Respond in the user's conversation language and preserve exact product names, UI labels, and approved copy. Respect a no-text request where it applies. Verify rendered labels, numbers, and glyphs in the captured PNG instead of assuming the page state matches the brief.

## Capture a page state

Call `web_capture(action="still")` with `projectId` and either `url` or `htmlContent`; set `width`, `height`, optional `waitForSelector`, and up to ten `actions` before the selector wait and optional `waitMs`. Use stable selectors, `fullPage: false` for viewport framing, and a separate capture for each editorial beat:

```js
web_capture({ action: "still", projectId, url, width: 1440, height: 900,
  actions: [{ type: "fill", selector: "[data-testid='search']", text: "Sample" },
    { type: "click", selector: "[data-testid='run-search']" }, { type: "wait", ms: 250 }],
  waitForSelector: "[data-testid='results']" })
```

Start from a seeded demo workspace or approved HTML specimen. Freeze and sanitize sensitive data before capture: replace names, emails, tokens, customer records, private URLs, and secrets with approved fixtures; inspect the PNG for private data and incidental browser chrome. Bind the returned `asset.id` to `ui_demo.props.assetId` and choose `device` (`browser`, `desktop`, or `mobile`). For multi-page journeys, use `web_capture(action="record")` where possible or import approved PNGs as `kind: "ui_capture"`.

## Capture live motion and compose

Use `web_capture(action="record")` for visible transitions, live demos, or WebGL. Supply exactly one of `url`, `htmlContent`, `localDir`, or `libraryItemId`, plus viewport, `durationSec`, and `fps`. Actions prepare the page; use `frameMode: "renderAt"` when the scene implements `window.renderAt(seconds)`. Bind the returned MP4 to `video_clip.props.videoAssetId`; recordings contain video only, so add narration separately. Use `fit: "contain"` when all UI must remain visible and `trimStartSec` to skip setup.

For a static `ui_demo`, use at most one `callout` with normalized `x`, `y`, `width`, `height`, and a label. Check it does not cover the control or result. Search `vectors` for `browser-window`, `phone-frame`, or `laptop-frame`; align media to `screenRect` and animate `pathData` with `SvgPathDraw` when useful. Use `shot_code(action="apply_preset")` for `terminal-focus`, `feature-zoom` (`screenAssetId`, `focusX`, `focusY`, `zoom`), or `before-after` (`beforeAssetId`, `afterAssetId`).

## Craft fixes and acceptance

- Capture crisp high-resolution states. Avoid blurry 3D perspective text and heavy CSS `transform: scale()` with extreme perspective; prefer layout-level `zoom`, clean 2D framing, or a larger capture viewport.
- Keep lists front-facing. Reserve an oblique or tilted angle for a single hero card, not for rows of labels or a whole settings page.
- Land fly-in elements into real UI slots, controls, or content boundaries; never leave a card or cursor floating mid-air with no destination.
- Start with a 5% safe margin and reserve space for subtitles and platform overlays. Render representative states with `render_media(action="still")`; then run `render_media(action="final")`, `qc_and_report(action="verify_qc")`, inspect the 3x2 contact sheet with `qc_and_report(action="keyframes")`, and review motion at playback size.