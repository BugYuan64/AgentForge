# Bold Headline

High-contrast color blocks, strong sans display type, diagonal cuts, and stepped accent lines carry a confident nine-page sequence from cover to CTA.

Read the page plan and quality rules with `read_skill({ skillId: "visual-series-designer", relativePath: "styles/bold-headline/references/layout-and-content.md" })` and `read_skill({ skillId: "visual-series-designer", relativePath: "styles/bold-headline/references/generation-and-quality.md" })`. File-relative links: [layout-and-content](references/layout-and-content.md) and [generation-and-quality](references/generation-and-quality.md).

## Visual anchor tokens

- `ground`: flat near-black `#0D0D0D` and warm paper `#F4F0E6`; alternate as full fields, never muddy blends.
- `signal`: one saturated accent per series, such as signal red, electric cobalt, or acid yellow; keep the same accent family from P1 to P9.
- `type`: heavy grotesk or strong geometric sans for display, tightly led but never clipped; simple sans for supporting copy.
- `geometry`: one consistent diagonal angle (about 12–18 degrees), hard-edged cuts, and thick stepped accent lines.
- `subject`: one `identity_truth` subject, boldly scaled or cropped; do not substitute stock objects or add decorative characters.
- `contrast`: flat blocks and crisp figure-ground separation; body copy uses high contrast, never low-contrast gray on color.
- `space`: reserve an 8% safe margin for copy and CTA; diagonal edges may bleed, but words and faces may not.
- `finish`: matte vector-like fields, no soft gradients, glassmorphism, shadows, or glow.

## Anti-collapse rules

- Never repeat the same block layout across pages. Alternate which color field dominates and whether the subject sits top, side, or edge-cropped.
- Avoid soft pastel mood boards, rounded SaaS cards, thin trendy fonts, decorative stickers, or a generic motivational-quote carousel.
- Do not bisect a headline, face, or hero product with a diagonal cut; keep horizontal reading baselines on a stable inner grid.
- Stepped accent lines must point to a headline, fact, or CTA, not imitate a data chart without real values.
- Never fake coupons, discount badges, prices, countdowns, scarcity, testimonials, or urgency to make the story punchier. P9 is a truthful CTA card.
- P7 is the diagonal-cut canary: the strongest cut must stay behind readable copy and preserve subject identity without reference leakage.

## Six-step execution flow

1. Lock facts, exact copy, real CTA, language, 3:4 aspect, and one `identity_truth`; remove any invented promotion.
2. Choose a high-contrast template with `search_resource_library`; record its text blocks and `[data-fit]` safe zones.
3. Assign gallery/style input to `style_reference`, approved overview cells to `layout_skeleton` plus `gridCell`, and plan P1–P9 with P7 as the canary.
4. Present the 3×3 overview and page copy together; pass the hard gate before any high-resolution batch.
5. For each page call `compile_prompt_blueprint({ track: "static_visual", ... })`, generate the cutout or flat-field art with `generate_reference`, then set crisp display copy with `render_image_template`.
6. Check exact ratio (`3 * height == 4 * width` for 3:4), contrast, diagonal canary, copy, and references with `compare_with_reference`, `render_shot_still`, and `verify_qc` as available.