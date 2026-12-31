---
name: data-viz
description: Build and verify animated charts, metric dashboards, and rankings with source-accurate numbers and readable end frames.
domain: video
domains: [video, media]
kind: workflow
targetRoles: [worker:video_shot_coder, worker:video_template_filler, director]
loadPolicy: on_demand
---

# Animated Data Visualization

Open [Chart narrative and primitives](references/chart-narrative-and-primitives.md) with `media_catalog({ action: "read_skill", skillId: "data-viz", relativePath: "references/chart-narrative-and-primitives.md" })` when planning or reviewing this track.

Without a style skill, keep chart styling strictly style-neutral. Derive palette, typography, and layout directly from the user's concrete prompt. Carry its directives and exact labels through the storyboard, render, and QC. The prompt takes precedence over optional style skills, examples, and templates. Use a prompt-driven chart if a template would impose a preset look.

## Choose the chart

- Use `data_viz` with `chartType: "bar"` for categorical comparisons, `"line"` for ordered trends, or `"leaderboard"` for descending ranks. Start with three to six points when space permits. The component accepts two to eight.
- Use a common baseline for comparisons. For a line chart, order samples by time and use evenly spaced intervals because the component spaces points uniformly. Keep gaps and estimates explicit in the copy.
- Pass one chart-level `unit` and a finite numeric `value` per point. Use a consistent scale and denominator. State the source, reporting period, or rounding in `subtitle` or `footerNote` wherever needed to interpret the chart.
- When the brief calls for a highlight, pair each accent with a short `note` or a visible label. Preserve approved category names, signs, and units. The leaderboard numbers rows sequentially, so choose another view when the source uses shared ranks.

## Set the numbers and choose the motion

On a project seeded with `tpl-data-viz`, update the `chart-main` shot and use the current project revision.

```js
storyboard_manage({ action: "set_props", projectId, shotId: "chart-main", props: {
  title: "Orders fulfilled", chartType: "bar", unit: "orders",
  subtitle: "Fulfillment report · second quarter", footerNote: "Includes completed orders only.",
  series: [{ label: "Apr", value: 1200 }, { label: "May", value: 1450 },
    { label: "Jun", value: 1600, highlight: true, note: "Quarter high" }]
} })
```

The recipes below are optional examples. Use one only if its data presentation, styling, and pacing fit the prompt. Inspect `media_catalog({ action: "search_library", source: "shots", itemId })` for `supportedProps`, `defaultProps`, and aspect ratios. Apply the chosen recipe to a dedicated shot and check `ok` and `diagnostics`.

| Recipe | Data and pacing |
| --- | --- |
| `spring-dashboard` | Three `labels` and percentage `values` from 0 to 100. Rings ease in and the center shows their mean. Display values round to integers. |
| `line-tracker` | Finite `values` at equal intervals, with `startLabel`, `endLabel`, and `unit`. The moving readout displays one decimal place. |
| `ranked-bars` | Four `labels`, four nonnegative `startValues`, and four nonnegative `endValues`, in matching order. Show both snapshot dates and identify intermediate rankings as interpolated. Display values round to integers. |

`shot_code({ action: "apply_preset", projectId, shotId: "output-trend", presetId: "line-tracker", durationInFrames: 150, props: { title: "Hourly output", values: [2.5, 4, 3.8, 7], unit: "kW", startLabel: "06:00", endLabel: "09:00" } })`

Use `data_viz` if the story needs more precision than the custom recipe displays. Compare both snapshots when using `ranked-bars` and avoid presenting the in-between motion as observed data.

## Typography, atmosphere, and acceptance

- Use prompt-specified typography. Import a matching family with `asset_manage({ action: "import_library", projectId, source: "fonts", itemId })` and set `storyboard.fontAssetId` via `storyboard_manage(action="replace")`. `source-han-sans-sc` and `jetbrains-mono` are optional examples. Set `monoFontAssetId` when the brief calls for a separate fixed-width family.
- The `aurora-grid` shader interlude is strictly optional. Use it only when requested or aligned with the user's visual prompt. Call `media_produce({ action: "shader", projectId, presetId: "aurora-grid", output: "video", width, height, durationSec, fps })` with the chosen shot settings. Bind the returned asset to `video_clip.props.videoAssetId` on its own shot.
- Use the requested chart pacing. If duration is open, try two seconds (60 frames at 30 fps) and check that labels and focal values stay readable. Allow more time when the readout needs to traverse the data.
- For a 75-frame shot, call `render_media({ action: "still", projectId, shotId: "chart-main", frame })` separately for frames 0, 35, and 74. Use `durationInFrames - 1` for the final index in other shots. Compare final values, signs, units and rank order to the source and inspect for collisions at delivery size.
- After `render_media({ action: "final", projectId })`, run `qc_and_report({ action: "verify_qc", projectId })` and inspect the 3×2 `contact-sheet.png` before reporting a pass.
