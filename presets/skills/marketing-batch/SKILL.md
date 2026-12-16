---
name: marketing-batch
description: Prepare CSV or JSON rows for template-driven marketing videos and matching static covers, then review per-item rendering and QC evidence.
---

# Batch Marketing Templates

## Define one campaign layout

Use `tpl-marketing-batch` with the `marketing_card` component. Keep the campaign on the template track and deliver variants as parameter rows. Call `get_component_catalog` for the fields before preparing a new set of rows.

- Supply `headline`, `metricValue`, `metricLabel`, and `sellingPoints` for every row. Set the campaign's `brandName`, `badge`, and `ctaText` explicitly so template defaults do not enter production copy.
- Aim for a headline of at most 48 characters, a short metric such as `10×` or `−40%`, a metric label that specifies what was measured, three parallel selling points, and a CTA under 18 characters. The schema accepts up to 100 characters for `headline`, 32 for `metricValue`, 60 for `metricLabel`, 48 for `ctaText`, and one to four selling points of up to 80 characters each.
- Preserve approved claims and their qualifiers through edits and translations. Use one claim and one primary action per card. Keep bullets to one visual line where possible and verify wide glyphs, currency, and punctuation in the target font.
- Use the default vertical `9:16` layout for feeds. Preview the most crowded row in every requested aspect. The preset uses 60 frames, so the default 30 fps gives a two-second clip. Check the settled card at playback speed and keep copy short enough to scan in the available hold.

## Prepare CSV or JSON

Use headers with the exact component keys in UTF-8 CSV. Separate `sellingPoints` with `|` or `;` within a cell and quote cells containing commas. A stable, unique `itemId` keeps each variant traceable in the batch summaries.

```csv
itemId,brandName,badge,headline,metricValue,metricLabel,sellingPoints,ctaText
spring-en,Northline,SPRING OFFER,Pack lighter,18 L,Carry capacity,Water-resistant shell|Padded straps|Quick-access pocket,See the pack
```

Pass a JSON array of row objects to MCP, with `sellingPoints` represented as an array of strings. The CLI accepts the same array through `--json-file` and parses CSV through `--csv`.

Before the pilot, normalize each CSV or JSON row to component props and check it against `MarketingCardPropsSchema` in `video/contracts/templates.ts`. Keep row metadata such as `itemId` separate from the copy fields. Resolve missing fields, invalid types, and over-budget copy per row before launching the full batch.

```js
batch_render({ templateId: "tpl-marketing-batch", aspect: "9:16", fps: 30,
  concurrency: 2, runQc: true, rows: [{ itemId: "spring-en", brandName: "Northline",
    badge: "SPRING OFFER", headline: "Pack lighter", metricValue: "18 L", metricLabel: "Carry capacity",
    sellingPoints: ["Water-resistant shell", "Padded straps", "Quick-access pocket"], ctaText: "See the pack" }] })
```

`npm run vc -- batch-render --template tpl-marketing-batch --csv campaign.csv`

Each row creates its own project. Use text-only rows or a supported `imageSrc` that resolves independently. `productAssetId` refers to an asset inside the item's project and requires a separate import and rerender when using the new projects created by the batch.

## Produce matching static covers

- Select a native `image-templates` layout per ratio. Search `search_resource_library({ source: "image-templates", itemId: "amber-fragrance" })` for its accepted `defaultProps` keys, then map the approved campaign copy to them.
- Call `render_image_template({ projectId, presetId: "amber-fragrance", assetId: "spring-en-cover", props: { title: "Pack lighter", subtitle: "18 L carry capacity", brand: "Northline", detail: "Spring offer" } })`. Supply a project-local `imageAssetId` for approved campaign imagery. Use stable cover asset IDs keyed by row and ratio when producing multiple sizes.
- Review PNGs for their native aspect, approved typography, complete claim and CTA where required, and consistency with each row's video.

## Review, retry, and retain evidence

- Run a pilot with the longest copy, a localized variant, and a typical row where available. Read the returned `summaryMarkdownPath` (`batch-summary.md`) and inspect the status, QC state, video, SHA256, and errors for each item.
- Resolve `validation_failed`, `render_failed`, and `qc_failed` items by `itemId` and rerun those rows. Keep `runQc: true`, confirm the accepted video hashes and `passed` states, and inspect the corresponding 3×2 contact sheets before reporting acceptance.
- Keep final files, summaries and QC evidence before reclaiming build storage. Check the connected MCP tool list before using `cleanup_project_build` or `clear_cache` because the current server leaves both policy entries unregistered.
