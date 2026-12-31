# Chart narrative and primitives

## Choose geometry from the claim

| Viewer task | Use | Contract or layout choice |
| --- | --- | --- |
| Compare categories, show an equally sampled trend or order distinct ranks | Template `data_viz` | `chartType: "bar"`, `"line"` or `"leaderboard"`. Use `series` with 2–8 `{ label, value, highlight?, note? }` points. Keep one chart-level `unit`. |
| Explain a periodic or spatial mechanism | `OrbitDiagram` or local SVG | Use true angular phase where the claim relies on it. Mark exaggerated size, distance or speed in the diagram. |
| Compare a baseline, outcome and target inside a custom composition | `MetricCompareBar` or local bars | Share a zero baseline and units. Show signed deltas beside the raw numbers. |
| Relate dated events, unequal intervals or two overlapping periods | `TimelineTrack` for sequence, custom axis for elapsed time | Scale dated intervals on the custom axis and label intentional discontinuities. |
| Explain a policy, threshold or conditional exception | `RuleMatrixCard` or a local grid | Use small explicit row and column headers. Reveal the tested cell, rule and result together. |

Read the custom TSX cheatsheet with `media_catalog({ action: "read_skill", skillId: "custom-shot-authoring", relativePath: "references/custom-tsx-cheatsheet.md" })` for the exact props and imports.

## Stage one insight per shot

1. Write the claim in one sentence and identify which part of the data proves it.
2. Start with 3–6 points for comparisons or trends within the template’s 2–8 point contract. Use one focal series or state and one comparison. Split dense matrices, legends and panel sets across shots.
3. Keep chart labels short. Use at most one focal annotation in a busy area and up to two highlighted points when communicating their relationship.
4. Establish the axes and denominator before the reveal. Animate the evidence that changes the claim, then hold a stable end frame long enough to read the largest label and the focal value aloud.
5. Run a glance test at delivery size. A reader should be able to identify the chart’s subject, units and conclusion without narration.

## Keep quantities honest

- Store finite numeric values in the source unit. Check signs, sorting, totals, denominator and reporting period. Compute results from unrounded values and round only for display.
- For signed bars, use a shared zero line and display direction. For line charts with unequal sampling, use actual time coordinates in custom TSX. Template lines space observations uniformly.
- Distinguish percentage-point change from percent change. `40% → 52%` is `+12 pp` or `+30%` relative to 40%. Choose the measure the claim uses and label it.
- Template labels format numbers with up to two fractional digits. Use custom labels when fixed trailing zeros, more precision, locale-specific grouping or scientific notation are required.
- Label estimated, missing and interpolated data explicitly. Preserve ties with custom rank labels when needed. Show source and period in `subtitle` or `footerNote`; keep details needed to interpret the chart in frame.

## Color and safe zones

- Give each semantic category a stable label and color. Pair contrast with another channel such as shape, line dash, direct label or pattern so color vision and grayscale preserve the distinction.
- Keep body labels at least 4.5:1 against the underlying plate. Check accents in motion and on texture. Reserve high saturation for the reading order’s focal value.
- At 1920 × 1080, use `x = 88..1832`, `y = 128..850` for axes, notes and labels. Leave `y = 855..1080` for subtitles. Reflow for portrait or square with the actual font and caption rails.
- A moving marker and its label must fit at both endpoints and at the dramatic peak. Keep animated highlights out of the caption lane and verify enough clearance at maximum subtitle size.

## Verify against source and render

```js
for (const frame of [0, 35, 74]) {
  await render_media({ action: "still", projectId, shotId, frame });
}
```

Use those indices for a 75-frame shot. For another duration, sample the reveal peak and `durationInFrames - 1`. Inspect the full-size images for clipping and verify the final values against the source.

| Sample | Check |
| --- | --- |
| Opening | Baseline, units, labels and axis direction are established. |
| Focal | Highlight answers the claim. Values retain meaning during interpolation. |
| Settled | Totals, tie handling, signs, rounding and source note agree with the source. |
| Caption overlap | Longest active line and chart annotations remain separately legible. |

Play the shot for temporal comparisons and check the final render and QC sheet for changes caused by scaling or transitions.

## Respect primitive geometry

- `TimelineTrack` spaces milestones evenly in item order. Use it for a sequence of events and switch to a custom axis for elapsed-time comparisons.
- `MetricCompareBar` displays up to eight items and includes zero and any supplied `target` in its scale. Put the target in the same unit as the values.
- With `RuleMatrixCard`, match each row’s `cells` to `columns` and write the outcome in the cell so `status` color reinforces the result.
- With `OrbitDiagram`, verify that motion direction and rate support the explanation. Label a stylized orbit as schematic when its shape or period is illustrative.
