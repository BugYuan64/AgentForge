---
name: style-bold-headline
description: Use hard color fields, oversized headlines, and diagonal cuts for a high-contrast image series.
domain: image
kind: style
targetRoles: [director, worker, visual_reviewer]
loadPolicy: on_demand
styleKeywords: ["bold headline", "diagonal cut poster", "bold headline style", "大字报海报", "斜切海报", "强对比大字报"]
---

# Bold Headline

## Visual anchors

- Alternate flat near-black `#0D0D0D` and warm paper `#F4F0E6` fields. Choose one saturated accent family and carry it through the series.
- Set display copy in a heavy grotesk or geometric sans with tight, readable leading. Use a simpler sans for supporting copy and maintain high contrast.
- Pick a consistent diagonal angle around 12–18 degrees and use hard cuts with thick stepped accent lines. Keep baselines horizontal. Let stepped accents direct attention to real information or the CTA.
- Scale and crop the same `identity_truth` subject boldly while keeping essential features intact. Reserve an 8% copy and CTA margin. Keep faces and words clear of diagonal cuts. Use matte, flat fields.

## Sequence and checks

- Vary the dominant field and placement of the subject from page to page. Reject soft gradients, glass effects, glow, rounded dashboard cards, and repeated motivational-card compositions.
- In the nine-page format, give P7 the strongest diagonal. Check that it passes behind readable copy and preserves the subject. Make P9 a truthful CTA using approved language and facts. Exclude fabricated prices, urgency, testimonials, or offers.
- Use gallery input as `style_reference` and the approved overview cell as `layout_skeleton` with `gridCell`. Keep reference identities separate from the locked subject.
- When using the nine-page workflow, review the 3×3 overview together with exact page copy before batch production. Render pages independently at 3:4 and set approved copy in crisp type. Check exact pixels with `3 * height == 4 * width`, CTA safe zones, and P7 in the rendered result.

- When laying out approved copy, test the longest line against the template’s text-safe zones before rendering the series.
