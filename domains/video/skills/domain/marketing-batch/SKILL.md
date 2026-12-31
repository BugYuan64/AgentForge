---
name: marketing-batch
description: Prepare CSV or JSON rows for template-driven marketing videos and matching static covers, then review per-item rendering and QC evidence.
domain: video
domains: [video, media]
kind: workflow
targetRoles: [worker:video_shot_coder, worker:video_template_filler, director]
loadPolicy: on_demand
---

# Batch Marketing Templates

## Language / 语言

Respond in the user's conversation language and preserve approved claims, brand names, qualifiers, and copy exactly through edits and translations. Verify rendered text and glyphs in each item before accepting the batch.

## Define one campaign layout

Use `tpl-marketing-batch` and `marketing_card`; deliver variants as parameter rows. Call `media_catalog(action="components")` before preparing rows.

- Supply `headline`, `metricValue`, `metricLabel`, and `sellingPoints` for every row. Set `brandName`, `badge`, and `ctaText` explicitly so template defaults do not enter production copy.
- Keep a headline to about 48 characters, a short metric such as `10x` or `-20%`, a metric label that states what was measured, three parallel selling points, and a CTA under 18 characters. Schema limits are 100/32/60/48 characters and 1-4 selling points of up to 80 characters.
- Preserve approved qualifiers and use one claim and one primary action per card. Keep bullets to one visual line where possible and verify wide glyphs, currency, and punctuation in the target font.
- Use default vertical `9:16` for feeds, but preview the most crowded row in every requested aspect. The preset is 60 frames, so 30 fps gives a two-second clip; keep copy short enough to scan in the hold.

## Prepare CSV or JSON

Use UTF-8 CSV headers matching component keys. Separate `sellingPoints` with `|` or `;` in a cell and quote cells containing commas. Give every row a stable unique `itemId`.

```csv
itemId,brandName,badge,headline,metricValue,metricLabel,sellingPoints,ctaText
spring-en,Northline,SPRING OFFER,Pack lighter,18 L,Carry capacity,Water-resistant shell|Padded straps|Quick-access pocket,See the pack
```

Pass a JSON array of row objects to MCP with `sellingPoints` as an array of strings. The CLI accepts the same array through `--json-file` and parses CSV through `--csv`.

Normalize each row to component props and check it against `MarketingCardPropsSchema` in `domains/video/src/shared/contracts/templates.ts`. Keep row metadata such as `itemId` separate from copy fields. Resolve missing values, invalid types, and over-budget copy before the full batch.

```js
batch_render({ templateId: "tpl-marketing-batch", aspect: "9:16", fps: 30,
  concurrency: 2, runQc: true, rows: [{ itemId: "spring-en", brandName: "Northline",
    badge: "SPRING OFFER", headline: "Pack lighter", metricValue: "18 L", metricLabel: "Carry capacity",
    sellingPoints: ["Water-resistant shell", "Padded straps", "Quick-access pocket"], ctaText: "See the pack" }] })
```

`npm run vc:video -- render_media --project-dir <user-dir> --json '{"action":"batch","templateId":"tpl-marketing-batch","csvPath":"campaign.csv"}'`

Each row creates its own project. Use text-only rows or a supported `imageSrc` that resolves independently. `productAssetId` belongs to that item's project and requires a separate import and rerender.

## Produce matching static covers

Search `media_catalog({ action: "search_library", source: "image-templates", itemId })` for a native layout per ratio and inspect `defaultProps`. Map approved campaign copy to its fields, then call `media_produce({ action: "image_template", projectId, presetId, assetId, props, imageAssetId })`. Use stable cover IDs keyed by row and ratio. Review each PNG for native aspect, typography, complete claim and CTA where required, and consistency with the matching video.

## Review, retry, and retain evidence

Run a pilot with the longest copy, a localized variant, and a typical row when available. Read `summaryMarkdownPath` (`batch-summary.md`) and inspect status, QC state, video, SHA256, and errors per item. Fix `validation_failed`, `render_failed`, and `qc_failed` rows by `itemId`, rerun only those rows with `runQc: true`, confirm accepted hashes and `passed` states, and inspect the corresponding 3x2 contact sheets before acceptance.

Preserve final files, summaries, and QC evidence before reclaiming build storage with `media_project(action="cleanup")` or `media_project(action="clear_cache")`. Use `dryRun: true` to preview cleanup.
