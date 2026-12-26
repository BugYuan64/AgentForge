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
- Apply `executionTokens.forVisualReviewer` and any staged fidelity checks. Compare exact approved copy and subtitle safe zones. Use playback or time-resolved evidence when sheets alone cannot prove a motion or sync claim. Request missing required evidence through the review report.

## Procedural motion & Story Audit

For `code_motion`, check both visual craft density AND story progression against `context/story-review-brief.json`:
- Typography, geometry, shared world entities, lighting, or procedural shaders must evolve meaningfully across frames and shots. A 2.5D static-image slideshow or bare gradient text card is an automatic blocking fail.
- Check shot-to-shot causal bridges, motif evolution, and bookend callback against `storyBlueprint` and per-shot `narrativeSpec`.

## Score and report

Score all **seven** `aestheticScorecard` axes from 0 to 10 using rendered evidence and staged story context:

- `openingHook` rates immediate focal clarity and the first three seconds.
- `compositionDepth` rates hierarchy, layering, and framing.
- `identityCohesion` rates continuity of subject, shared world palette, and materials.
- `motionBeatEnergy` rates internal movement and pacing across accents and holds.
- `typographyIntegration` rates legibility and integration, including compliance with intentional no-text briefs.
- `lightingFinish` rates exposure, material response, and deliberate optical finish.
- `narrativeArc` rates story design coherence: clear emotional progression, carrier/motif transformation, causal handoffs between shots, turning point impact, and bookend callback.

Every axis must reach 6 for approval. An evidenced score below 6 requires `revise` and a targeted fix. If required evidence prevents scoring, report the gap under the role-core verdict rules. Keep machine QC and the visual verdict distinct.
