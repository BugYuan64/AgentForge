---
name: data-viz
description: Build and verify animated charts, metric dashboards, and rankings with source-accurate numbers and readable end frames.
---

# Animated Data Visualization

Open [Chart narrative and primitives](references/chart-narrative-and-primitives.md) with `read_skill({ skillId: "data-viz", relativePath: "references/chart-narrative-and-primitives.md" })` when planning or reviewing this track.

## Choose the chart

- Use `data_viz` with `chartType: "bar"` for categorical comparisons, `"line"` for ordered trends, or `"leaderboard"` for descending ranks. Start with three to six points when space permits. The component accepts two to eight.
- Use a common baseline for comparisons. For a line chart, order samples by time and use evenly spaced intervals because the component spaces points uniformly. Keep gaps and estimates explicit in the copy.
- Pass one chart-level `unit` and a finite numeric `value` per point. Use a consistent scale and denominator. State the source, reporting period, or rounding in `subtitle` or `footerNote` wherever needed to interpret the chart.
- Highlight one or two points and pair each accent with a short `note` or a visible label. Keep category names short and preserve signs and units. The leaderboard numbers rows sequentially, so choose another view when the source uses shared ranks.

## Set the numbers and choose the motion

On a project seeded with `tpl-data-viz`, update the `chart-main` shot and use the current project revision.

```js
set_shot_props({ projectId, shotId: "chart-main", expectedRevision, props: {
  title: "Orders fulfilled", chartType: "bar", unit: "orders",
  subtitle: "Fulfillment report · second quarter", footerNote: "Includes completed orders only.",
  series: [{ label: "Apr", value: 1200 }, { label: "May", value: 1450 },
    { label: "Jun", value: 1600, highlight: true, note: "Quarter high" }]
} })
```

For a custom chart recipe, inspect `search_resource_library({ source: "shots", itemId: "line-tracker" })` for its `supportedProps`, `defaultProps`, and aspect ratios. Apply the recipe to a dedicated shot and check the returned `ok` and `diagnostics`.

| Recipe | Data and pacing |
| --- | --- |
| `spring-dashboard` | Three `labels` and percentage `values` from 0 to 100. Rings ease in and the center shows their mean. Display values round to integers. |
| `line-tracker` | Finite `values` at equal intervals, with `startLabel`, `endLabel`, and `unit`. The moving readout displays one decimal place. |
| `ranked-bars` | Four `labels`, four nonnegative `startValues`, and four nonnegative `endValues`, in matching order. Show both snapshot dates and identify intermediate rankings as interpolated. Display values round to integers. |

`apply_shot_preset({ projectId, shotId: "output-trend", presetId: "line-tracker", durationInFrames: 150, expectedRevision, props: { title: "Hourly output", values: [2.5, 4, 3.8, 7], unit: "kW", startLabel: "06:00", endLabel: "09:00" } })`

Use `data_viz` if the story needs more precision than the custom recipe displays. Compare both snapshots when using `ranked-bars` and avoid presenting the in-between motion as observed data.

## Typography, atmosphere, and acceptance

- Import a legible family with `import_library_asset({ projectId, source: "fonts", itemId: "source-han-sans-sc" })`. Use the returned `asset.id` as `storyboard.fontAssetId` through `update_storyboard`. Import `jetbrains-mono` similarly for `monoFontAssetId` if numeric columns need fixed-width figures.
- For a quiet interlude, use `render_shader({ projectId, presetId: "aurora-grid", output: "video", width: 1920, height: 1080, durationSec: 2, fps: 30 })`. Bind the returned asset to `video_clip.props.videoAssetId` on its own shot and keep the chart area clear.
- Start a template chart at about two seconds, or 60 frames at 30 fps. Leave enough settled frames for viewers to read the labels and focal values. Preserve the custom recipe's longer pacing where the readout needs time to traverse its data.
- Check reveal, motion, and settled values with `render_shot_still({ projectId, shotId: "chart-main", frames: [0, 35, 74] })` for a 75-frame shot. Use `durationInFrames - 1` for the final index in other shots. Compare final values, signs, units and rank order to the source and inspect for collisions at delivery size.
- After `render_final({ projectId })`, run `verify_qc({ projectId })` and inspect the 3×2 `contact-sheet.png` before reporting a pass.
