# Editorial Minimal — Generation and Quality

Operate the series from approved facts, references, and copy. Load with `read_skill({ skillId: "visual-series-designer", relativePath: "styles/editorial-minimal/references/generation-and-quality.md" })`.

## Reference role isolation

Use separate roles; never let one image do every job:

- `identity_truth`: the user's real subject or product only. It controls shape, materials, real colors, and identifiable details. It never supplies layout or copy.
- `style_reference`: a selected gallery item or `styleAnchorId`. It controls white space, scale rhythm, material finish, and type mood—not subject identity or sample props.
- `layout_skeleton`: the approved wireframe or page structure. It controls composition only and never textures, subject pixels, or text.
- `gridCell`: one named cell from the approved 3×3 overview (for example `row1_col1` for P1, `row2_col3` for P6). It controls only that page's composition; explicitly ignore neighboring cells and cell numbers.

If a role has no trustworthy source, omit it. Keep at most eight reference entries and never tag a whole contact sheet as `identity_truth`.

## Anti-leakage

Forbid copying sample content from any reference: plants, flowers, strawberries, food, packaging, branded props, logos, watermark, sample typography, prices, or unapproved wording. Add concrete negatives in `customNegatives`, such as `no sample produce`, `no borrowed brand mark`, `no extra text`, `no neighboring contact-sheet cells`. Describe the approved subject and layout with concrete nouns instead of saying "like the reference".

## Pixel ratio

The default series is 3:4. Before delivery, measure actual file dimensions and require exactly `3 * height == 4 * width` (for example 1200×1600, 1800×2400, or 2400×3200). A ratio label in metadata is not evidence. Reject distorted or mismatched pages. Render every page independently; never upscale or crop a cell from the 3×3 overview to claim HD.

## Canary Page audit

- **P6 Diagonal ribbon:** one continuous diagonal band over negative space, one short readable phrase, no text clipping, no ribbon crossing the subject, no neighboring-cell artifacts.
- **P7 Vertical triple-mini:** three distinct stacked mini-frames of the same subject, varied crop/scale, clearly vertical; reject an equal-width UI table or three identical tiles.
- Audit all other pages for the assigned crop rhythm: P1 centered full subject, P2 large bottom crop, P3 side crop with three-line headline, P4 dual scale, P5 left crop/right copy, P8 bottom overlap, P9 macro top plus summary.
- Check one subject, white ground continuity, single accent, exact approved copy, readable glyphs, and safe zones at full resolution; inspect the smallest delivered size as well.

## Reporting and recovery

Read `compile_prompt_blueprint({ track: "static_visual", ... })` output, including `lintIssues`, `appliedReferences`, and `droppedReferences`; report what was actually applied and why each dropped entry was excluded. Do not claim a reference conditioned a page if it was dropped. Use `compare_with_reference` for visual evidence and `render_shot_still` / `verify_qc` where available. On a failure, fix only the affected page's blueprint or references and rerender it; do not promote the overview or rerender the whole series first.