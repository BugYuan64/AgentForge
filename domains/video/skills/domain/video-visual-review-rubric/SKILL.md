---
name: video-visual-review-rubric
description: Inspect video review sheets and score the rendered opening, continuity, and motion craft.
domain: video
domains: [video, media]
kind: workflow
targetRoles: [visual_reviewer]
loadPolicy: auto_on_domain_task
---

# Video Visual Review Rubric

When no domain style skill is staged, judge visual style, palette, lighting, and tone strictly against the user's concrete prompt and staged spec—never penalize outputs for not matching an unrequested house style.

## Evidence to inspect

- `contact-sheet.png` (3×2) shows the overall arc and must include the tail hold frame. Check final framing, settled text, and unintended black or frozen frames. Use sequential evidence to distinguish a designed hold from a freeze.
- `opening-strip-0-3s.png` shows hook timing, opening legibility, and dead holds or flashes. `continuity-sheet.png` shows shot-to-shot identity, framing, palette, and material continuity.
- `drop-climax-strip.png` shows escalation, peak motion, and lyric or graphic integration. When the work has no musical drop, use the staged narrative or visual climax. Inspect any staged adjacent-shot seam evidence for shifts in exposure, color temperature, or movement.
- When `intraShotProgressionStrips` (`intra-shot-<id>.png`, 6 samples across `[0%, 15%, 35%, 55%, 75%, 95%]`) are staged for `internalPhases` or `revealChoreography` shots, inspect every strip for ordered structural reveal fidelity, crisp mask edges vs mushy radial blur, and mask cleanliness (no rectangular puddle/sky bleeds, no unmasked halo fringes, no missing shadowed subject patches).
- Apply `executionTokens.forVisualReviewer` and any staged fidelity checks. Compare exact approved copy and subtitle safe zones. Use playback or time-resolved evidence when sheets alone cannot prove a motion or sync claim. Request missing required evidence through the review report.

## Procedural motion & Story Audit

For `code_motion`, check both visual craft density AND story progression against `context/story-review-brief.json`:
- Typography, geometry, shared world entities, lighting, or procedural shaders must evolve meaningfully across frames and shots. A 2.5D static-image slideshow or bare gradient text card is an automatic blocking fail.
- For a moving opening, inspect the first 3s for a readable tracked subject and differential movement across foreground, midground, and background. Look for changing occlusion or a spatial reveal as the camera traverses. A uniform planar zoom under 8% preserves the flat layering and reads as pseudo-motion. Judge deliberate holds against the brief.
- Use the `camera_choreography` QC warning to locate weak camera coverage, including an opening without a dynamic move or a sequence made up entirely of `static` and `slow_push` shots. Confirm the warning against playback and the brief.
- Check shot-to-shot causal bridges, motif evolution, and bookend callback against `storyBlueprint` and per-shot `narrativeSpec`.
- At a planned `portal_push`, `lens_dive`, `tiny_planet`, `radial_rush`, or `reverse_ink_mask` seam, check that the spatial effect carries the focal anchor, direction, or motif into the incoming shot as intended.

## Score and report

Score all **seven** `aestheticScorecard` axes from 0 to 10 using rendered evidence and staged story context:

- `openingHook` rates immediate focal clarity and the first three seconds.
- `compositionDepth` rates hierarchy, layering, framing, and (for layered reveal pieces) ordered structural mask precision without halo/puddle/sky bleeds.
- `identityCohesion` rates continuity of subject, shared world palette, and materials.
- `motionBeatEnergy` rates internal movement, camera traversal, discrete reveal rhythm vs mushy fade washes, and pacing across accents, holds, and spatial handoffs.
- `typographyIntegration` rates legibility and integration, including compliance with intentional no-text briefs.
- `lightingFinish` rates exposure, material response, and deliberate optical finish.
- `narrativeArc` rates story design coherence: clear emotional progression, carrier/motif transformation, causal handoffs between shots, turning point impact, and bookend callback.

Every axis must reach 6 for approval. An evidenced score below 6 requires `revise` and a targeted fix. If required evidence prevents scoring, report the gap under the role-core verdict rules. Keep machine QC and the visual verdict distinct.
