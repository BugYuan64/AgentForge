# Typography and Safe Zones

## CJK and Latin rules

- Do not default every Chinese poster to calligraphy. Match the register first: Sans is clear and modern, Song/Ming is editorial, Hei is direct, display faces are for a short brand statement, and brush/calligraphy is a deliberate cultural or dramatic choice.
- Use `theme.fontDisplay`, `theme.fontSans`, or `theme.fontMono` only after checking the required glyph coverage. Test wide CJK, Latin spacing, currency, punctuation, dates, and mixed-script line breaks in the rendered PNG.
- Keep title lines short enough to scan. Aim for roughly 14 CJK/Latin characters per line only as a starting point; measure real glyph widths and cap size to the template's text zone.
- Keep labels, legal text, and metadata legible at delivery size; do not shrink them to make a decorative lockup fit.

## Safe-zone reservation

For static visual work, call `prompt_manage({ action: "compile_blueprint", blueprint: { track: "static_visual", imageTemplateId } })` before generation. The compiler extracts the template's `[data-fit]` copy zones so the generated artwork stays clear of the areas where the exact-copy overlay will land. Use the returned prompt/blueprint and safe-zone metadata; do not treat it as permission to draw text into the image.

Respect a no-text request with `textPolicy: "no_text_in_image"` and keep the artwork free of accidental wording. For approved copy, render the exact strings in the image template and inspect the final PNG. The compiled reservation is guidance for artwork; final typography, line breaks, and glyph coverage still need visual verification.

## Final checks

- Confirm the image's native aspect matches the project aspect and that important content is inside the delivery safe area.
- Inspect each `[data-fit]` block: the copy should not sit on a busy detail, product edge, or generated text fragment.
- Compare exact wording against the approved brief, including capitalization, numbers, claims, and punctuation.
- If the glyph, language, or safe-zone check fails, adjust the template, copy, font, or image before rendering the final lockup.