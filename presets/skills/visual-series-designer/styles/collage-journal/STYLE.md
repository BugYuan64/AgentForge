# Collage Journal

Warm paper, kraft notes, pins and stamps, and overlapping photo spreads create a tactile nine-page scrapbook sequence.

Read the page plan and quality rules with `read_skill({ skillId: "visual-series-designer", relativePath: "styles/collage-journal/references/layout-and-content.md" })` and `read_skill({ skillId: "visual-series-designer", relativePath: "styles/collage-journal/references/generation-and-quality.md" })`. File-relative links: [layout-and-content](references/layout-and-content.md) and [generation-and-quality](references/generation-and-quality.md).

## Visual anchor tokens

- `ground`: warm paper `#E9DFCE` or soft kraft `#C5A27B`; visible fiber and gentle age, never heavy grunge or noise.
- `ink`: dark sepia `#2C2520` for main copy, faded umber `#756655` for notes; one faded accent such as brick red or forest green.
- `material`: photo prints with narrow white borders, masking tape, pushpins, postmarks, and paper scraps; all marks are brand-free and factual.
- `type`: readable serif for headlines, humanist sans for labels, and restrained handwritten-style marks only when a real font supports them.
- `layers`: photos and notes overlap with visible edges and soft contact shadows from one consistent light direction.
- `tilt`: slight, deliberate tilts (about 2–4 degrees) with varied lengths and offsets; flatten any block that carries critical copy.
- `space`: keep an 8% safe margin around stage edges and leave 12px-equivalent clear space around text; pins never cover words or faces.
- `subject`: one `identity_truth` subject across every spread; do not import people, plants, or props from sample references.

## Anti-collapse rules

- Never turn a page into equal-width cards or a tidy dashboard; cropping, overlap, and paper scale must vary by page.
- P7 is the four-strip canary: four slightly tilted strips alternate left and right with varied lengths and overlaps. If it collapses into an equal-width table, reject and regenerate.
- Do not fake receipts, tickets, banknotes, coupons, postmarks with real dates, addresses, brands, or prices. Stamps and labels must be decorative-free of false facts.
- Keep paper texture behind copy low-contrast; never let stains, grain, or tape obscure a glyph or face.
- Use the same paper palette, accent, and tilt language across all nine pages; do not switch to glossy neon or flat corporate shapes.
- Never slice the 3×3 overview or upscale a thumbnail; every page is an independent 3:4 render.

## Six-step execution flow

1. Lock facts, exact copy, language, 3:4 aspect, and one `identity_truth`; note any real photo sources and permissions.
2. Choose a paper/journal template with `search_resource_library` when headlines or notes need crisp typography; record its `[data-fit]` safe zones.
3. Map selected gallery items to `style_reference`, approved cells to `layout_skeleton` plus `gridCell`, and plan P1–P9 with P7 as the strip canary.
4. Show the 3×3 overview and page-by-page copy draft together; pass the hard gate before any high-resolution batch.
5. For each page call `compile_prompt_blueprint({ track: "static_visual", ... })`, render paper/photo art with `generate_reference`, and place approved copy with `render_image_template`.
6. Verify `3 * height == 4 * width` for 3:4, the P7 strip canary, text legibility, overlap order, and reference isolation with `compare_with_reference`, `render_shot_still`, and `verify_qc` as available.