# Four-Gates Visual Rubric

Use this rubric after opening the actual rendered evidence. Divide the judgment into four independent gates; do not let a polished frame hide a failure in another gate.

## Gate 1 - Recognition and readability

- At thumbnail size, identify the subject, action, and primary message without reading fine print.
- In dark scenes, check that the subject separates from the background through local contrast, edge light, or a controlled key-light shape. A uniformly bright background is not the goal; local separation is.
- Check every displayed word at delivery size. Effective pixel height must survive 3D scale, perspective, camera distance, and transitions. If a projected glyph is too small or soft, enlarge it, reduce depth skew, or move copy to a flat layer.
- Respect no-text requests and verify exact copy, punctuation, and glyph coverage rather than trusting component props.

## Gate 2 - Material craft

- Point to 2-3 object-attached evidences of structure, edge, or light: a bevel catching light, a material seam, a cast shadow, a surface reflection, a layered silhouette, or a contact highlight.
- A fullscreen grain, paper texture, glow, bloom, or overlay does not count as material evidence. If the effect would remain after hiding the object, it is ambient decoration, not craft.
- A product, character, or prop must read as physically present: contact anchors meet the ground or surface, components sit in their supports, and ambient effects do not erase the object boundary.

## Gate 3 - Shot variation

- Compare each shot with the previous and next shot. Require at least one meaningful delta in scale, camera angle, subject action, composition, or lighting.
- A prop swap, color swap, or new background label inside the same framing and pose is not a new shot.
- Adjacent thumbnails should feel like a sequence with rhythm, not one frame repeated with minor decoration changes.

## Gate 4 - Evidence separation and comparison

- Label what each artifact proves: storyboard hypothesis, generated reference still, programmatic still, rendered motion, or engineering QC. Do not present one as evidence for another.
- For an A/B comparison, place the reference and current render side by side at equal crop and scale, state the intended target, and judge palette, focal weight, contrast, and structure separately.
- A green machine check proves only the measured engineering constraints; a good still does not prove motion or audio.

## Privacy and delivery checks

- Inspect UI captures, contact sheets, logs, and every text layer for real PII, credentials, private URLs, account names, or secrets. Replace them with approved fixtures; do not merely blur and assume safety.
- Confirm the exact aspect ratio in pixels and that no important text, CTA, action, or subject contact anchor falls outside the delivery safe area.

## Fix priority

1. Blocking breakdowns: missing/blank frames, broken media, clipped or inaccurate copy, PII/secrets, wrong duration or aspect, unreadable critical content.
2. Structural failures: recognition, contact anchors, dead camera, sliding feet, timeline damage continuity.
3. Craft failures: weak material evidence, repeated shots, flat lighting, muddy contrast.
4. Polish: micro-spacing, secondary ornament, optional grain or glow.

Report the highest-priority cause first and name the exact shot or frame to rerender.