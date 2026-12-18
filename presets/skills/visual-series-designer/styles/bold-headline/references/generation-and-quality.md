# Bold Headline — Generation and Quality

Keep bold art graphic and factual. Load with `read_skill({ skillId: "visual-series-designer", relativePath: "styles/bold-headline/references/generation-and-quality.md" })`.

## Reference role isolation

- `identity_truth`: only the user's real subject or product; preserves identity, material, and genuine colors. It does not dictate poster style.
- `style_reference`: a selected gallery item or `styleAnchorId`; controls contrast, block colors, display-type mood, diagonal angle, and stepped-line language—never its sample object or wording.
- `layout_skeleton`: approved wireframe or page geometry; placement and rhythm only.
- `gridCell`: one exact cell from the approved 3×3 sheet (`row1_col2`, `P7`, etc.); use only that composition. Ignore siblings, numbers, captions, and sample content.

Never treat the whole overview as an identity source. If an input is missing or conflicting, omit it and record the drop; do not guess it into the role.

## Anti-leakage

Ban sample plants, strawberries, unrelated people, stock products, borrowed brand marks, reference logos, prices, coupons, labels, watermarks, and unapproved words. Add concrete negatives such as `no sample produce`, `no borrowed discount badge`, `no extra text`, and `no adjacent grid cell`. Describe the approved field colors and subject with concrete nouns rather than "copy the reference."

## Pixel ratio

For 3:4 pages, measure dimensions and require exactly `3 * height == 4 * width` (1200×1600, 1800×2400, or 2400×3200). A metadata ratio or stretched preview does not pass. Render each page independently at final resolution; do not crop the 3×3 overview or upscale a thumbnail into HD.

## Canary and visual checks

- **P7 diagonal cut:** one clean hard-edged diagonal that does not bisect the headline, face, or hero product; text retains a stable horizontal baseline; no soft blend or accidental fold.
- Check every page for distinct block layout rather than nine copies, one accent family, one diagonal language, strong figure-ground contrast, and no soft pastel/SaaS-card drift.
- Check P1 cover hierarchy, P9 truthful CTA (no fake coupon, price, countdown, or urgency), exact approved copy, readable glyphs, and all text inside the template safe zone.
- Check subject identity, matte finish, edge quality, no low-contrast type on blocks, and no decorative stepped line that looks like invented data.

## Reporting and recovery

Inspect `compile_prompt_blueprint({ track: "static_visual", ... })` `lintIssues`, `appliedReferences`, and `droppedReferences`; report actual application and every exclusion reason. Use `compare_with_reference` for visual evidence and `render_shot_still` / `verify_qc` where available. On failure, revise the affected page's blueprint or reference roles and rerender that page only; never promote the contact sheet to final art.