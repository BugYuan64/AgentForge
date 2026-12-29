---
name: visual-series-designer
description: >-
  Design coherent static visual series, covers, editorial cards, and social carousels from raw text or photos. Triggers: "做一套系列海报", "九宫格视觉", "social carousel", "cover series". Do not use for multi-shot video timelines or high-motion action storyboards; does not publish to social platforms.
domain: image
kind: workflow
targetRoles: [director, worker, brain]
loadPolicy: on_demand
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

When no style skill is loaded, keep the visual direction strictly style-neutral. Follow the user's concrete prompt verbatim through both stages, from the contact sheet to the high-resolution pages. Load an on-demand style skill from `domains/image/skills/styles/*` only when explicitly requested or clearly matched by the user's brief. Use a preset only if it fits the brief. The user's directives take precedence over all optional style skills, example packs, and templates.

## Red lines

- **Truth before layout.** Never fabricate facts, prices, offers, dates, proof, quotes, or claims to fill a card. Ask for missing copy or mark a placeholder only when the user explicitly accepts it. A CTA card must use a real next step.
- **No fake HD from a contact sheet.** A 3×3 overview is a planning/review artifact only. Never slice, upscale, or crop it to claim final pages.
- **Exact typography.** For crisp Chinese/English copy, typeset approved `exactCopy` programmatically. Use `image_catalog(action="list_templates")` and `image_generate(action="render_template")` when a template fits the brief, and keep its text inside `[data-fit]` safe zones.
- **One series truth.** Lock subject identity, facts, any specified palette, and page roles across all nine pages. Use the same approved subjects and offers on later pages.
- **Gallery opt-in.** If the user selects items from `examples/style-packs/static-visual/galleries/` or supplies their own style pack or references, inspect them and apply them within the user's prompt directives.
- **No social publishing.** Deliver files and prompts only; do not post, schedule, or message on any platform.

## Workflow

1. **Creation Mode & kickoff gate.** If `creationMode` is unspecified, ask whether to run `direct_generate` (choose an enabled provider and carry the brief through delivery) or `guided_debug` (pause at controllable gates). Collect raw text/topic, optional photos, language, target aspect (default 3:4), 9-page intent, and real CTA. In `guided_debug`, present **at least 3 distinct creative proposals** that vary page flow and other decisions the brief leaves open. Preserve all specified visual directions and ask only about unresolved constraints before Stage 1.
2. **Stage 1 overview.** Generate one 3×3 contact-sheet overview plus a page-by-page copy draft. Use `image_prompt` to compile the overview prompt and `image_generate(action="generate")` to produce it.
3. **Hard gate.** Present the overview and copy table together. Proceed only after the user confirms both layout and copy. A complete fixed plan and exact copy with explicit instruction to proceed already satisfy this gate. Record and re-confirm requested changes.
4. **Stage 2 pages.** For each page, refine the prompt via `image_prompt`, then render an independent high-resolution page via `image_generate`. Keep `identity_truth` separate from `style_reference`, `layout_skeleton`, and the contact-sheet `gridCell`.
5. **Composite and verify.** Prefer art-only generation plus programmatic typesetting for exact copy. Use `image_edit(action="compare")`, `image_edit(action="contact_sheet")`, and `image_qc_and_handoff(action="verify_qc")` where available. Check the rendered pages against the prompt, pixel ratio, canary pages, and safe zones, and report applied and dropped references.

Use supporting `references/` from an explicitly selected style only when they apply. When generation is unavailable, deliver the approved prompts, exact copy, and contact-sheet plan.
