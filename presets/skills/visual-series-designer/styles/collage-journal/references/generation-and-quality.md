# Collage Journal — Generation and Quality

Protect the tactile paper look without letting texture, props, or reference clutter break truth and legibility. Load with `read_skill({ skillId: "visual-series-designer", relativePath: "styles/collage-journal/references/generation-and-quality.md" })`.

## Reference role isolation

- `identity_truth`: the user's real subject, product, place, or approved photos; determines identity, genuine details, and materials. It does not supply the journal layout.
- `style_reference`: selected gallery item or `styleAnchorId`; supplies warm paper, kraft tone, print borders, pins/stamps language, small tilts, and soft shadow direction—not its sample objects or text.
- `layout_skeleton`: approved wireframe or page structure; controls placement and layering only.
- `gridCell`: exactly one approved overview cell (for example `row2_col3` for P6); use only that page's layout and explicitly ignore neighboring cells, numbers, and cell copy.

Never tag the whole sheet as `identity_truth`. Omit any reference lacking a trustworthy role and record it as dropped rather than silently using it.

## Anti-leakage

Forbid copying sample plants, flowers, strawberries, food, packaging, people, brand marks, logos, postmarks, prices, labels, or wording from references or unrelated contact-sheet cells. Put concrete negatives in `customNegatives`: `no sample produce`, `no borrowed brand mark`, `no fake receipt`, `no extra text`, `no adjacent grid cell`. Describe approved objects and paper materials directly; avoid "match the reference."

## Pixel ratio

For 3:4 pages, measure actual dimensions and require exactly `3 * height == 4 * width` (1200×1600, 1800×2400, or 2400×3200). Do not trust labels, previews, or metadata. Each page must be independently rendered at its target size; never upscale or slice a contact-sheet cell to stand in for HD.

## Canary and tactile checks

- **P7 four-strip canary:** four slightly tilted strips alternate left/right, differ in length and overlap, and show paper between them. Reject an equal-width table, four identical rectangles, a straight four-column grid, or any strip hiding a face/glyph.
- Check the full series for one warm paper palette, one accent, consistent light direction, soft controlled shadows, and real overlapping edges—not flat digital cards or heavy grunge.
- Check each page's assigned composition, subject identity, photo borders, pin/stamp placement, and that no tape, pin, grain, or scrap obscures copy, faces, or product details.
- Verify exact approved copy and glyph coverage, an 8% stage safe margin with clear text spacing, no invented stamps/receipts/prices/offers, and no mention of tools or packages in the artwork.

## Reporting and recovery

Read `compile_prompt_blueprint({ track: "static_visual", ... })` `lintIssues`, `appliedReferences`, and `droppedReferences`; report which references actually conditioned each page and why any were dropped. Use `compare_with_reference` for visual evidence, `render_shot_still` for project stills where relevant, and `verify_qc` where available. On a failed canary or ratio, fix only that page's blueprint or references and rerender it; never promote the 3×3 overview as final.