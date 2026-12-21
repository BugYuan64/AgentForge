# Contact-Sheet Gate

This is a two-stage workflow: approve one 3×3 overview and the exact page copy first, then render independent high-resolution pages. Read the selected style's `STYLE.md` and `references/generation-and-quality.md` before planning or rendering. Load this file with `read_skill({ skillId: "visual-series-designer", relativePath: "references/contact-sheet-gate.md" })`.

## 1. Minimal intake (one or two concise rounds)

- **Collect only what changes the series:** raw text/topic, source facts and real CTA; optional photos or URLs; language; target aspect (default 3:4) and final pixel size; style pack or gallery selection; 9-page intent; must-avoid content.
- **Ask once, then use safe defaults.** Group missing items into one short message. Skip every question already answered or authorized. Stop only for blocking facts such as a required price, date, claim, or CTA that cannot be invented.
- **Preserve truth.** Record exact titles, names, brand spellings, dates, numbers, prices, and offers verbatim. If a fact is missing, write `NEEDS CONFIRMATION`; never invent it. Do not render a final page containing an unresolved blocking fact unless the user explicitly approves omitting it.
- **Respect choices.** If the user picked a gallery item or a bundled style, honor it. `search_resource_library` may be used to inspect the selected asset and retrieve its exact ID.

## 2. Stage 1 — overview and copy draft

Produce both artifacts together; neither substitutes for the other.

### Artifact A: 3×3 contact sheet

- One PNG showing nine equal 3:4 cells in reading order P1–P9. Show the chosen style's scale/crop rhythm and canary pages, not nine copies of one layout.
- Keep one `identity_truth` subject across all cells. Use the selected `style_reference` and `layout_skeleton` only as style/layout references, never as a source of extra products, people, or claims.
- Plan the overview with `compile_prompt_blueprint({ track: "static_visual", textPolicy: "no_text_in_image", seriesQuota: { count: 9, canaryPages: [...] }, ... })`, then render it with `generate_reference`. Put cell numbers and copy slots in the sidecar table, not baked into the art.
- Treat the overview as a planning artifact. Keep a clean sidecar file; do not later crop cells from it.

### Artifact B: page-by-page copy draft

Use a table with one row per page:

| Page | Role | Visual action | Exact copy (headline / subcopy / CTA) | Facts and source |
| --- | --- | --- | --- | --- |

- Show the exact wording in the user's requested language, including punctuation and line breaks where they matter. Mark unknown copy as `NEEDS CONFIRMATION`.
- Keep copy lean and tied to page purpose: a short headline, optional supporting line, and a real CTA only where the page needs one. Do not add filler claims, fake quotes, fake proof, prices, coupons, or urgency.
- Name the canary pages and the specific risk each proves (for example a diagonal ribbon, vertical sequence, diagonal cut, or four-strip collage).

## 3. Hard confirmation gate

Present the contact sheet and full copy table together, then ask the user to confirm **both the visual layout and the copy** before any high-resolution batch.

- Silence, a thumbs-up on only one artifact, or approval of "the style" alone is not confirmation of both.
- If the user requests edits, update only the affected plan rows or overview cells, then show the changed layout and copy for confirmation again.
- If the user already supplied a complete fixed plan and exact copy and explicitly says to proceed, record that as approval of both parts; do not ask the same questions again.
- After approval, freeze the page order, subject identity, palette, exact copy, and canary pages. Any later change to a blocking fact or page structure requires re-confirmation.

## 4. Stage 2 — compile and render each page

### Compile the page blueprint

For every page call `compile_prompt_blueprint({ track: "static_visual", ... })` with `subjectTruth`, `styleSkin`, `styleAnchorId`, `layoutSkeletonId`, `aspectRatio`, `language`, `textPolicy`, `exactCopy`, `referenceImages`, `antiCollapseStyleIds`, `seriesQuota`, `customNegatives`, and `targetModelMode` as applicable.

Use role isolation on every reference (maximum 8), never one undifferentiated pile:

| Role | Allowed input | What it may control | What it must not control |
| --- | --- | --- | --- |
| `identity_truth` | User's real subject, product, place, or person | Identity, structure, colors/materials, recognizable details | Style, layout, sample props, or copy |
| `style_reference` | Selected gallery item or `styleAnchorId` | White space, surface treatment, palette, typographic mood | Subject identity, sample content, logos, prices, wording |
| `layout_skeleton` | Approved wireframe or overview | Placement, crop, rhythm, text-block geometry | Subject pixels, final-resolution claim, other pages |
| `gridCell` | Exact overview cell such as `row2_col3` or `P6` | Only that page's composition cue | Adjacent cells, cell labels, thumbnail text, other compositions |

- Never label the whole contact sheet as `identity_truth`; give the real subject its own reference. Pass one page's `gridCell` and add a note such as "use this cell only; ignore neighboring cells and text".
- Add explicit anti-leakage: no sample plants, strawberries, brand marks, prices, labels, watermarks, unrelated props, or text from any reference or contact-sheet cell. Describe approved content with concrete nouns, not "copy the reference".
- If a reference conflicts, is unreadable, or would leak content, leave it out; report the drop instead of pretending it was applied.

### Choose the text path

- **Preferred for crisp copy:** set `textPolicy: "no_text_in_image"` for the art, choose a preset with `search_resource_library`, pass `imageTemplateId` to the compiler, then render the approved words with `render_image_template`. Use its `[data-fit]` safe zone and never overflow it.
- **Direct copy generation:** set `textPolicy: "allow_exact_copy"`, supply approved `exactCopy` strings, and inspect every glyph, line break, and punctuation mark. Still switch to a template when Chinese/Latin typography must be exact.
- **No copy supplied:** use no visible text. Do not let the model fill empty labels, prices, badges, or signatures.

### Render independent high-resolution pages

- Use the compiled prompt with `generate_reference` for each page's art; never upscale or cut a cell from the overview.
- For template-composited pages, feed the approved art or cutout into `render_image_template` with exact approved copy; check that every text block sits inside its safe zone with breathing room.
- Use `compare_with_reference` against identity and style references to check likeness, palette, and composition. Use `promote_reference_to_asset` only for approved reusable art; `import_reference` only for approved inputs.

## 5. Pixel-ratio, Canary Page, and delivery QC

- Measure actual pixel dimensions of every final page. For 3:4 require exactly `3 * height == 4 * width` (for example 1200×1600, 1800×2400, or 2400×3200). A near-ratio label or embedded metadata is not proof; reject stretched or mismatched files and regenerate or recompose. Crop only with a checked safe area; never distort the subject.
- Audit each style's canary pages at full resolution, not from the contact sheet: the style file names the exact canaries and failure modes to reject. Also check all pages for one subject, coherent palette, exact approved copy, legible safe zones, no extra offers, and no reference leakage.
- Record compiler `lintIssues`, `appliedReferences`, and `droppedReferences`. Report which references actually conditioned each page and why any were dropped; do not claim all references were used if one was ignored. Use `compare_with_reference` for visual evidence, `render_shot_still` for rendered-frame evidence where a project exists, and `verify_qc` where available.
- On failure, fix the smallest cause on the affected page. Retry at most twice, then revise the blueprint or reference assignment; do not rerender the whole batch or promote a contact-sheet cell as HD.