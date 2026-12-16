---
name: ui-demo
description: Capture real interface states and browser motion for readable, outcome-driven UI demonstrations.
---

# UI Demo

## Plan the walkthrough

- Start with `tpl-ui-demo` and arrange the sequence around the viewer's goal, the action they take, and the visible result. Establish context before zooming into details.
- Use a seeded demo workspace or an approved HTML specimen. Keep the viewport, sample data and UI theme fixed between related states. Inspect captures for private data and incidental browser chrome before compositing.
- Choose the output aspect and the capture viewport together. `1440×900` desktop and `390×844` mobile are starting points. Frame the target task so labels remain readable at the final playback size.

## Capture a page state

Call `capture_ui_page` with `projectId` and either `url` or `htmlContent`. Set `width`, `height` and, when needed, `waitForSelector` for the visible end state. Use `fullPage: false` for viewport-based framing.

```js
capture_ui_page({
  projectId, url, width: 1440, height: 900,
  actions: [
    { type: "fill", selector: "[data-testid='search']", text: "Sample" },
    { type: "click", selector: "[data-testid='run-search']" },
    { type: "wait", ms: 250 },
  ],
  waitForSelector: "[data-testid='results']",
})
```

The tool runs up to ten `actions` before the selector wait and optional `waitMs`. Use stable selectors and capture a separate state for each editorial beat. Bind the returned `asset.id` to `ui_demo.props.assetId` and choose `device` (`browser`, `desktop`, or `mobile`).
For multi-page journeys or interaction sequences that exceed the built-in actions, optionally use a configured `playwright-mcp` to navigate and capture screenshots. Register exported PNGs with `import_asset` using `kind: "ui_capture"`.

## Capture live motion and compose

- Use `record_web_scene` for visible transitions, live demos or WebGL. Supply exactly one of `url`, `htmlContent`, `localDir`, or `libraryItemId`, plus the viewport, `durationSec` and `fps`. Actions prepare the page before recording. Use `frameMode: "renderAt"` when the scene implements `window.renderAt(seconds)` for deterministic playback.
- Bind the MP4's returned `asset.id` to `video_clip.props.videoAssetId` and add any narration separately. The recording contains video only. Use `fit: "contain"` when viewers need the full UI and set `trimStartSec` to skip setup. Time the storyboard shot so the visible action and result both fit.
- For a static `ui_demo` shot, use one `callout` with `label` and normalized `x`, `y`, `width`, `height` relative to the captured image. Check that the box and its label avoid covering relevant controls.
- Search `vectors` for `browser-window`, `phone-frame`, or `laptop-frame` for custom frames and `callout-line` or `marker-brackets` for emphasis. Align media to the vector's `screenRect` in `viewBox` units and use `pathData` as `d` with `SvgPathDraw` when animating a vector.
- Use `apply_shot_preset` with `terminal-focus` for short command output, `feature-zoom` for one control (`screenAssetId`, `focusX`, `focusY`, `zoom`), or `before-after` with `beforeAssetId` and `afterAssetId` for a matched-view comparison.

## Check legibility and continuity

- Start with a 5% safe margin and reserve extra space for the subtitle region and platform overlays. Check `subtitleStyle` on the storyboard and keep the affected element, cursor, callout and status text clear of the subtitle bar.
- Render representative states with `render_shot_still`. Review motion captures at playback size, especially cursor timing, text sharpness and the dwell on results. Run `render_final`, verify the result with `verify_qc` and inspect the 3×2 contact sheet via `get_keyframes`.
