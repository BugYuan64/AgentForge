---
name: visual-series-designer
description: >-
  Design coherent static visual series, covers, editorial cards, and social carousels from raw text or photos. Triggers: "做一套系列海报", "九宫格视觉", "social carousel", "cover series". Do not use for multi-shot video timelines or high-motion action storyboards; does not publish to social platforms.
---

# Visual Series Designer

Turn raw facts, copy, and optional photos into a cohesive static series with a gated contact-sheet plan and independently rendered high-resolution pages.

## Language / 语言

> Follow the user's explicitly requested language for conversation and generated text; otherwise use the conversation language. Preserve exact user-provided wording, titles, names, and brands unless asked to translate them. Respect a request for no text. Check generated image/video text rather than promising accuracy.

## Route and read

Load every linked file through `read_skill({ skillId: "visual-series-designer", relativePath })`; the paths below are file-relative links and skill-root `relativePath` values.

| Trigger | Route | `relativePath` |
| --- | --- | --- |
| Full workflow, intake, approval gate, render QC | [contact-sheet gate](references/contact-sheet-gate.md) | `references/contact-sheet-gate.md` |
| Clean white, one subject, crop/scale rhythm | [editorial-minimal](styles/editorial-minimal/STYLE.md) | `styles/editorial-minimal/STYLE.md` |
| Color blocks, big sans type, diagonals | [bold-headline](styles/bold-headline/STYLE.md) | `styles/bold-headline/STYLE.md` |
| Warm paper, pins/stamps, overlapping spreads | [collage-journal](styles/collage-journal/STYLE.md) | `styles/collage-journal/STYLE.md` |

If the user requests an unbundled style, follow their direction explicitly and label it custom; never pretend it is a bundled pack or force-fit one of the three styles.

## Red lines

- **Truth before layout.** Never fabricate facts, prices, offers, dates, proof, quotes, or claims to fill a card. Ask for missing copy or mark a placeholder only when the user explicitly accepts it. A CTA card must use a real next step.
- **No fake HD from a contact sheet.** A 3×3 overview is a planning/review artifact only. Never slice, upscale, or crop it to claim final pages.
- **Exact typography.** When crisp Chinese/English copy is required, use `render_image_template` after `search_resource_library` to choose a suitable template; pass approved copy through `exactCopy` and keep it inside `[data-fit]` safe zones. Image generation is for art, not authoritative text.
- **One series truth.** Lock subject identity, facts, palette, and page roles across all nine pages; do not invent new subjects or offers on later pages.
- **Gallery choice is binding.** If the user explicitly opts into items from `examples/style-packs/static-visual/galleries/` or supplies their own style pack/references, inspect and honor that selection; do not silently substitute another style or sample content.
- **No social publishing.** Deliver files and prompts only; do not post, schedule, or message on any platform.

## Workflow

1. **Creation Mode & kickoff gate.** If `creationMode` is unspecified, ask the user whether to run `direct_generate` (autonomously choose style/provider from `enabled: true` resources and deliver verified pages) or `guided_debug` (pause at controllable gates). Collect raw text/topic, optional photos, language, target aspect (default 3:4), 9-page intent, and real CTA. In `guided_debug`, present **at least 3 distinct creative proposals** differing in visual style (e.g., `editorial-minimal` vs `bold-headline` vs `collage-journal` or custom) and page-flow structure—alongside 1–3 clarifying questions—before Stage 1 generation.
2. **Stage 1 overview.** Generate one 3×3 contact-sheet overview plus a page-by-page copy draft. Use `compile_prompt_blueprint({ track: "static_visual", ... })` for the overview prompt and `generate_reference` to produce it.
3. **Hard gate.** Present the overview and copy table together. Proceed only after the user confirms both layout and copy; record any requested changes and re-confirm them.
4. **Stage 2 pages.** For each page, call `compile_prompt_blueprint({ track: "static_visual", ... })`, then render an independent high-resolution page. Keep `identity_truth` separate from `style_reference`, `layout_skeleton`, and the contact-sheet `gridCell`.
5. **Composite and verify.** Prefer an art-only page plus `render_image_template` for exact copy. Use `compare_with_reference`, `render_shot_still`, and `verify_qc` where available; check pixel ratio, canary pages, safe zones, and report applied/dropped references honestly.

Use the selected style pack's `references/` files for page blueprints, anti-collapse rules, and quality gates. When generation is unavailable, still deliver approved prompts, exact copy, and the contact-sheet plan without claiming rendered pages.