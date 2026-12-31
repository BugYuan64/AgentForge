# Kinetic type rhythm and grid

## Grid and reading order

- In `motionDesignBible`, record the 12-column grid, approved line breaks, reading order, and alignment shared across cuts. Put the ink, warm paper or charcoal, and single accent in `themeOverrides`.
- Set the horizontal inset to at least `ceil(0.08 * width)` and the vertical inset to at least `ceil(0.08 * height)`. For gutter width `g`, each column is `(width - 2 * insetX - 11 * g) / 12`. Derive every column edge from the same origin and snap 1 px rules to output-pixel boundaries.
- Use one dominant display face with a grotesque/serif contrast where it clarifies hierarchy. Align the headline, subline, and index numerals on a common baseline step. Measure the loaded delivery font in the actual render, including descenders, diacritics, and fallback glyphs. Recompute spans and wrapping for each aspect ratio.

## Mask and camera choreography

- Use `EditorialKineticStage` in `split_mask` mode for the headline and optional subline. Set `enterFrame`, the font and palette props explicitly. For line-by-line motion, size each overflow clip to the full line box plus overshoot clearance for the glyphs. Translate the text within a stationary clip and stagger lines by 2–4 frames at 30 fps as a starting point. Keep the complete headline readable once the final line lands.
- Use `useShotPhases` to drive local progress from the Remotion frame. Use clamped interpolation with `Easing.out(Easing.cubic)` or a critically damped spring for deliberate motion. Treat a push as a small scale change around the headline alignment edge. During a grid realignment, move the supporting type or rules while the focal line stays readable. Carry a shared baseline or rule across the cut.
- If `MorphingVectorStage` supplies a rule or geometric accent, keep it behind the type. Set `echoRings={0}` and `glowColor="#00000000"` for a crisp outline, and set `beatReactive={false}` when phase timing already controls the accent. Tie the accent peak to a measured transient or a specified narrative beat.

## Sample timing at 30 fps

| Shot | Local frames | Choreography |
| --- | --- | --- |
| 1.2 s accent | 0–9, 10–19, 20–35 | Reveal the lines, land the hairline on frame 10, then hold the full phrase through the cut. |
| 6 s reading hold | 0–23, 24–131, 132–179 | Establish the title, keep the complete phrase readable through a small scale shift, then sweep the rule along the destination grid while the text holds. |

Convert phase boundaries from seconds to cumulative frames at the delivery fps. Give the reading window to the longest approved line, including when it wraps in a portrait cut. Use `render_media(action="still")` at the first fully readable frame, the largest scale, and both sides of each cut. Play the shot at delivery speed to check masking, the 8% safe zone, copy, contrast, and the time available to read.
