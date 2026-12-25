---
name: video-director-workflow
description: Develop distinct video proposals, refine the selected direction, and plan frame-accurate storyboards.
domain: video
domains: [video, media]
kind: workflow
targetRoles: [director]
taskModes: [ideation, refine, storyboard]
loadPolicy: auto_on_domain_task
---

# Video Director Workflow

- **Default style-neutral & prompt-driven**: without a staged style skill, apply zero preset visual aesthetic or default dark/neon theme; follow concrete user prompt specifications verbatim (`themeOverrides`, `styleBible`, `motionDesignBible`) through `direct_refine` or anchored ideation into `storyboard.json` and full production.

## Ideation

- Write 3–4 concise proposals with different visual worlds and duration curves. Each option carries the verbatim intent anchor through `preservedUserConstraints` and states its creative expansions, thematic lens, visual world, look and craft, cinematography, audio direction, recommended theme, and tradeoffs. Ground `roleModelPlan` in the active role/provider roster.
- Set `productionTrack` to `code_motion` by default for procedural work. Use zero task reference images and define a `motionDesignBible` with design language, color roles, type, motion physics, motifs, and transitions. For `diffusion_cinema`, use a locked visual bible with first/last frame anchors. Use `hybrid_plate` only with explicit opt-in and define where generated or photographic plates meet code motion.
- Build a per-segment `pacingBlueprint` with target durations, internal motion beats, and cut rationale. Make segment targets sum to the total and keep `contrastRatio` (longest shot divided by shortest) at least 2.2. Pair 0.8–2.2 second bursts with roughly 5–10 second multi-phase holds. Give each hold of 4.5 seconds or longer at least two internal beats.
- Give the External Brain enough structured data to present a segment duration table for each option from `pacingBlueprint` and show the active role/provider roster. This applies to audio-first projects too. The External Brain presents the options and records explicit user selection before refinement unless the user waived the proposal gate.

## Refine the locked direction

1. Specify macro and micro surface, imperfections, and optical response.
2. Design key, fill, rim, practicals, temperature, and atmospheric depth.
3. Specify lens character and the post look with applicable rolloff, grain, and halation.
4. Define value grouping, framing, hierarchy, and typographic integration.
5. Specify motion cadence, springs or stepped frames, secondary motion, and parallax where applicable.
6. Write concrete `antiDriftNegatives` tied to the selected style and locked intent.
7. Route concise `executionTokens` to `forDiffusion`, `forRemotion`, `forBlender`, `forGodot`, and `forVisualReviewer` as applicable. Keep diffusion cues compact and make reviewer checks observable.

## Storyboard

Write `output/storyboard.json` against the staged schema. Round cumulative segment boundaries at the target fps to preserve the requested total frame count. Carry the locked track, shot scale, camera and motion cues, handoff continuity, and final hold into the board.
