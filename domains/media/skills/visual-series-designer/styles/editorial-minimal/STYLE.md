# Editorial Minimal

Clean white ground and one unifying subject across all nine pages; rhythm comes from scale, crop, and repetition, not decoration.

Read the page plan and quality rules with `read_skill({ skillId: "visual-series-designer", relativePath: "styles/editorial-minimal/references/layout-and-content.md" })` and `read_skill({ skillId: "visual-series-designer", relativePath: "styles/editorial-minimal/references/generation-and-quality.md" })`. File-relative links: [layout-and-content](references/layout-and-content.md) and [generation-and-quality](references/generation-and-quality.md).

## Visual anchor tokens

- `ground`: warm clean white `#F7F6F2`; at most one faint baseline or hairline grid, with generous empty space.
- `ink`: near-black `#151515` for headlines; muted gray `#737373` only for secondary copy.
- `accent`: one restrained accent from the user's brand or selected gallery item; never introduce a second decorative color.
- `type`: editorial sans or serif pair with one dominant headline scale, short supporting lines, and generous leading.
- `subject`: the exact `identity_truth` repeated across P1–P9; no substitute people, props, products, or sample produce.
- `rhythm`: deliberately vary subject scale and crop direction from page to page; repeated crops are a failure.
- `space`: keep copy and key subject edges inside an 8% safe margin; text never crosses eyes, faces, or essential product details.
- `finish`: flat matte surfaces, fine rules, controlled negative space; no glow, heavy shadows, or decorative gradients.

## Anti-collapse rules

- Never let a page become a generic centered quote card. Follow the designated scale/crop order and prove at least three distinct subject scales in the series.
- Do not substitute the reference's plants, flowers, strawberries, packaging, brand marks, or typography. Transfer only editorial spacing and material mood.
- Keep the white ground continuous across all nine pages; a dark page, loud texture, or unrelated accent breaks the series.
- P6 is the diagonal-ribbon canary: the ribbon must read as one clean diagonal over negative space, with no collision against the subject or cut-off text.
- P7 is the vertical-triple-mini canary: three stacked, varied mini-frames must read as a vertical editorial sequence, never a generic three-column table.
- Render every page independently at the same 3:4 pixel size. Never slice the contact sheet or stretch a crop to fill space.

## Six-step execution flow

1. Lock facts, language, 3:4 aspect, exact copy, and one `identity_truth`; mark missing facts instead of inventing them.
2. Choose a clean image template with `search_resource_library` when copy is needed; record its `imageTemplateId` and `[data-fit]` safe zones.
3. Map selected gallery items to `style_reference` and the approved layout cell to `layout_skeleton` plus `gridCell`; plan P1–P9 with P6 and P7 as canaries.
4. Produce the 3×3 overview and page-by-page copy draft, then pass the hard gate with both approved.
5. For each page call `compile_prompt_blueprint({ track: "static_visual", ... })`, render the art with `generate_reference`, and put crisp approved copy on it with `render_image_template`.
6. Verify pixels (`3 * height == 4 * width` for 3:4), canaries, exact copy, and reference isolation with `compare_with_reference`, `render_shot_still`, and `verify_qc` as available; report applied and dropped references.