# Editorial Minimal — Layout and Content

Use one subject across nine pages; rhythm comes from scale, crop, and repetition. Load with `read_skill({ skillId: "visual-series-designer", relativePath: "styles/editorial-minimal/references/layout-and-content.md" })`.

| Page | Composition | Subject scale and crop | Copy role |
| --- | --- | --- | --- |
| P1 | Cover: full centered subject, generous white field | Medium, entire form centered on the visual axis | Short title, optional eyebrow, one true subtitle |
| P2 | Large bottom crop | Enlarged subject cut by the bottom edge; top stays open | One headline line with a restrained subline |
| P3 | Side crop with three-line headline | Subject bleeds from one side; the opposite side holds type | Three short headline lines; no filler sentence |
| P4 | Dual scale | One small full subject plus one enlarged detail of the same subject | One headline, one small fact or caption |
| P5 | Left crop, right copy | Subject anchored left and cropped; copy is a right-aligned text block | Headline plus a short supporting line |
| P6 | Diagonal text ribbon (canary) | Small subject at a lower corner; broad white channel across the page | Ribbon carries one short phrase; no paragraph |
| P7 | Vertical triple-mini (canary) | Three stacked mini-frames of the subject, varied crop and scale | One headline beside the stack, one optional label |
| P8 | Bottom overlap | Title sits above or partly over a low, cropped subject edge | Headline, optional small CTA that is real if used |
| P9 | Macro top plus summary | Extreme detail crop at top; quiet summary block below | One summary line and one truthful next step, if provided |

## Content rules

- Each page needs one job: hook (P1), scale (P2), rhythm (P3), contrast (P4), structure (P5), motion (P6), sequence (P7), emphasis (P8), close (P9). Do not put full paragraphs or identical grids on every page.
- Keep at most one headline plus one short supporting line per page; move leftover facts to the copy draft discussion instead of shrinking type.
- Never add fake numbers, quotes, dates, offers, or badges. Missing copy is `NEEDS CONFIRMATION`; if omitted by the user, omit the slot rather than filling it.
- Use the user's brand colors only as the single accent; keep the white ground and type hierarchy constant. Copy must be approved in Stage 1 before rendering.
- For exact Chinese/English copy, keep the art text-free and use `render_image_template`; type must stay inside its `[data-fit]` safe zone with clear separation from the subject.
- P6 and P7 are non-negotiable canaries: the diagonal ribbon and the vertical triple-mini must each visibly satisfy their description before delivery.