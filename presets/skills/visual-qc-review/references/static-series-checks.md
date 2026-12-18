# Track A - Static Series Checks

Use this reference for a defined series, gallery, contact-sheet delivery, or static visual set. Review the series as a system, then inspect representative full-resolution cells.

## Canary pages and exact geometry

- Check designated canary pages first for anti-collapse: subject count, anatomy or object structure, face/hand identity, text leakage, missing limbs, duplicated props, and unintended collage seams.
- Verify the delivered pixel dimensions against the requested aspect at more than one size where the series is distributed. A nominal `9:16` or `1:1` label is not enough when the generated cell or crop has different pixels.
- Confirm every cell in the gallery has the same crop contract. Do not silently mix landscape, portrait, or zoomed crops inside one contact sheet.

## Pose and scale deduplication

- Count similar poses across adjacent cells. Up to 2 similar poses may coexist; the third repeated pose is a defect.
- A prop swap, camera rotation, background swap, or mirrored image is not a new pose unless the body mechanics or action state actually changes.
- Compare subject height and eye-line across neighboring cells. Avoid accidental drifting scale or a shrinking hero caused by generation, cropping, or per-cell padding.

## Reference anti-leakage

- Inspect for copied reference furniture, logos, props, borders, captions, or composition when the brief asks for an original variation. A reference may guide palette, light, or material without leaving its identifying content behind.
- Check for accidental watermarks, input labels, editorial marks, or text fragments from a style reference; they are blocking when they could read as licensed or private content.

## Safe zone and series rhythm

- For HTML-template compositions, inspect the `[data-fit]` copy zones and verify generated artwork stays clear of them. Check at target aspect, not only in the source canvas.
- Verify text boxes, CTA, badges, and focal subject remain inside the delivery safe zone with margin for captions, platform UI, and thumbnails.
- Check the series rhythm: close/medium/wide or other planned distribution should be visible in the contact sheet. If every cell has the same distance, fix the sequence before polishing textures.

## Suggested handoff

Record each bad cell with its index, exact failure (`pose-repeat`, `subject-scale`, `reference-leak`, `safe-zone`, `blank`, `duplicate`), and whether the fix is regeneration, crop repair, or copy/layout adjustment. Do not call a series accepted from a single hero cell.