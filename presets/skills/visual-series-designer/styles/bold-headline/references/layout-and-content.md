# Bold Headline — Layout and Content

Nine high-contrast pages move from a strong cover to a truthful CTA using one subject, color blocks, diagonal cuts, and stepped accent lines. Load with `read_skill({ skillId: "visual-series-designer", relativePath: "styles/bold-headline/references/layout-and-content.md" })`.

| Page | Composition | Visual action | Copy role |
| --- | --- | --- | --- |
| P1 | High-contrast cover | Full-bleed one color block; large subject offset from the display headline | Big title, small eyebrow, one real subtitle |
| P2 | Split color field | Paper and ink fields meet at a diagonal; subject crosses the boundary | One bold statement and one supporting line |
| P3 | Giant number or headline | One huge typographic fact from supplied copy, subject cropped at the edge | Only a real number or approved word; no invented metric |
| P4 | Diagonal subject crop | Enlarged subject cut by a diagonal; stepped lines step toward the headline | Short headline plus one factual subline |
| P5 | Two-beat split | Subject on one half, headline stack on the other; alternate from P2 | Headline and optional short CTA only if supplied |
| P6 | Stepped accent lines | Subject in a large color field; three-step lines point to one key phrase | One approved phrase and one short detail |
| P7 | Diagonal-cut canary | A hard diagonal cut separates fields while copy stays on one flat baseline | Headline crossing whitespace, not the cut |
| P8 | Color-block stack | Three unequal blocks with one dominant subject; small facts align to a grid | One headline, at most two factual labels |
| P9 | CTA card | Calm high-contrast close, subject small, one clear action area | User-supplied CTA and one true next step; no fake offer |

## Content rules

- Keep one accent family and one diagonal angle across P1–P9. Alternate which field dominates; do not repeat the same split composition.
- Display copy is intentionally short. Use only supplied facts: never invent a sale, coupon, discount, countdown, price, testimonial, ranking, or urgency. If no real offer exists, use a non-promotional CTA card.
- The CTA must correspond to an actual user-provided next step (visit, read, contact, preorder) and any real URL or date, or omit the action entirely.
- Keep text off faces, key product edges, and diagonal intersections; do not rotate reading baselines for effect. Use `render_image_template` for exact Chinese/English words and stay inside `[data-fit]` safe zones.
- Supply `exactCopy` only with approved strings. No text may remain as a baked placeholder or scribble from the image model.