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
- Set `productionTrack` to `"code_motion"` by default for pure procedural code rendering (zero task reference PNGs, zero 2.5D slideshows) and define `storyBlueprint`, `worldEngineSpec`, and `motionDesignBible` with design language, color roles, type, motion physics, motifs, and transitions. For `"diffusion_cinema"`, use a locked `VisualBibleLock` with first/last frame anchors.
- Define `storyBlueprint.scenePalette` with at least two scenes for runtimes over 15s. Use `storyBlueprint.scriptBeats` to turn lyric clauses or narrative turns into diegetic action. Put optional platform captions, meme hooks, or packaging copy in `externalHookNote`.
- For `code_motion`, specify the scene renderers in `worldEngineSpec.sceneModules` and the planned perspectives in `worldEngineSpec.cameraPerspectiveRigs`.
- Build a per-segment `pacingBlueprint` with target durations, internal motion beats, and cut rationale. Make segment targets sum to the total. For pieces longer than 15s, keep `contrastRatio` (longest shot divided by shortest) at least 2.2. Pair 0.8–2.2s bursts with roughly 5–10s multi-phase holds and give each hold of 4.5s or longer at least two internal beats. For high-impact edits of 15s or less, such as a 13s action piece, use 0.7–2.0s bursts and micro-pauses. Aim for a longest-to-shortest ratio of at least 2.0.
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

### Director Script & Shot-Variety Engineering Spec

1. Read staged `context/locked-proposal.json`, the full `context/lyrics-compact.json`, `context/audio-analysis-compact.json`, and `context/storyboard-schema-hints.json`. Write `output/storyboard.json` against the staged schema. Round cumulative segment boundaries at the target fps to preserve the requested total frame count. Carry forward the locked track, handoff continuity, and final hold.
2. Populate shot-level `sceneGroup`, `place`, `view`, `shotScale`, `cameraAngle`, `cameraMove`, `cameraDirection`, `shotRole`, `framingDevice`, `matchCutAxis`, `narrativeSpec`, and `internalPhases`. Draw from the full 10-angle palette in the schema hints, including `first_person_pov`, `back_silhouette`, `worms_eye`, and `top_down`. Specify the story change and bridge from the previous shot in `narrativeSpec`. For pieces longer than 15s, give holds of 4.5s or longer at least two visibly distinct `internalPhases`. Where high-contrast light and deep shadow are part of the selected look, set `lightingKey: "chiaroscuro"`.
3. **Blocking shot-variety and intercut gate for runtimes over 15s.** A failure triggers automatic self-repair unless `singleViewStyle: true`. Include at least one CU/ECU detail insert through 30s and at least two above 30s. Shift away from eye level and use at least two distinct camera angles through 30s and at least three above 30s, with the dominant angle accounting for less than 75% of shots. Alternate long holds (at least 4.0s) with short inserts (0.6–2.5s) and intercut at least two scenes, rising to three above 45s.
4. **Script-motivated HUD, structural reveals, and transitions.** Proactively cue `DiegeticStoryHud` for internal emotion gauges, counters or milestones, hesitation or choices, weather or status shifts, and lyric metaphors or puns. Cue `scroll_wipe` or `pixel_blinds` for scene-to-map cuts, seamless loop closures, or a script beat that motivates a wipe. When replicating or directing selective-color / composition-locked layered reveals (e.g. `split_half`, `center_out`, `perimeter_then_core`, `bottom_up_tiers`, `element_stagger`, `sweep_axis`), populate `revealChoreography` (`>= 3` staggered non-trivial masks with crisp `edgeFeatherPx` and optional `ignitionPulse`) using `LayeredRevealStage` instead of collapsing the shot into a single flat fade or wide feather wash; keep source plates high-resolution and discover enabled image providers via `image_catalog(action="list_providers")` before host fallbacks. Choose `editorial_minimal`, `cinema_hud`, `handwritten_note`, or `pixel_rpg` according to the project's aesthetic. Stage shared-world motion in `code_motion` and composite HUD and wipes over text-free `diffusion_cinema` footage in Remotion.
