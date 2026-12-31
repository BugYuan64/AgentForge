---
name: narrative-storytelling
description: >-
  Plan 60–180s fast-cut micro-narratives, myths, historical shorts and documentaries with a cold open, recurring props, multicolor captions and a silence-before-drop climax.
domain: video
domains: [video, media]
kind: workflow
targetRoles: [director, brain]
loadPolicy: on_demand
---

# Narrative Storytelling

Use for a short film driven by a question, a visible change and a payoff. Design **intentional duration contrast** right inside the Phase-1 `pacingBlueprint` (combining 0.8–2.2s punctuation bursts, 3.5–5.5s connectors, and 6–10s multi-phase breathing/narrative holds rather than uniform ~3s cuts).
Route individual 2–3s high-tension I2V action shots and six-level impact macros to `cinematic-action-prompt`. Route commercial launch promos to `product-promo`.

## Language / 语言

Follow the requested language or the conversation language. Preserve approved names, quotations and titles. Honor requests for no text. Keep documented facts distinct from dramatized events.

## Read by task

Use `media_catalog({ action: "read_skill", skillId: "narrative-storytelling", relativePath })` with the linked path for the decision at hand.

| Decision | Reference |
| --- | --- |
| Opening question, narration and cut density | [Hook and pacing](references/hook-and-pacing-formula.md) |
| Recurring objects, light and labels | [Prop continuity and visual world](references/prop-continuity-and-visual-world.md) |
| Freeze, music cutout and final callback | [Silence and climax rhythm](references/silence-and-climax-rhythm.md) |

## MCP workflow

1. **Respect `creationMode` (`direct_generate` vs `guided_debug`), then lock references and sound.** If the user has not chosen a creation mode, ask first. In `guided_debug`, pause at each controllable workflow node—presenting **at least 3 distinct narrative proposals** differing in visual medium/aesthetic, narrative arc & cold-open structure, and narration vs music-only cadence, plus enabled image/TTS choices and 1–3 concise clarifying questions—before locking `storyboard.styleBible`. In `direct_generate`, autonomously pick the strongest route strictly within `enabled: true` resources and run end-to-end through QC. Pre-import visual anchors with `reference_manage(action="import")` (`scope: "project"`) and music with `asset_manage(action="import")`, then run `audio_manage(action="analyze")` and audition `beatFrames`, `dropFrames` and `silenceRanges`.

2. **Medium-Appropriate Visual Anchor Gate (`diffusion_cinema` vs `code_motion`).**
   - For **`diffusion_cinema`** projects: generate or import one clean keyframe reference plate per `sceneGroup` (or key beat) using only `enabled: true` `imageProviders`, then inspect `reference_manage({ action: "sheet", projectId })` before generating clips.
   - For **`code_motion` (`video-code`)** projects: **do NOT force per-scene task reference PNGs**; instead lock `storyboard.motionDesignBible` (`designLanguage`, `colorRoles`, `typographySystem`, `motionPhysics`, `signatureMotifs`, `transitionGrammar`) and author genuine procedural motion design (`code_motion` / `code_only`) with multi-phase shot evolution (`internalPhases` + `useShotPhases`).

3. **Build & Enrich the cut.** Enrich the user's raw scene meta-prompt with `prompt_manage(action="evaluate")`, `prompt_manage(action="compile_spec")`, and `prompt_manage(action="save")`, keeping the platform strictly style-neutral by default so concrete user prompt content drives visual styling directly unless an on-demand style skill under `domains/video/skills/styles/` is loaded. Plan `shots` around a six-second cold open, escalation, reversal and payoff, then save the full storyboard with `storyboard_manage(action="replace")`.
   Choose `timingMode: "music_beats" | "narration" | "manual"`. Give each shot a `sceneGroup`, `place`, `view`, `shotScale`, `beatIntent`, `continuityProps`, `narrativeSpec` (`narrativeFunction`, `storyDelta`, `causalBridgeFromPrev`, `entryVisualState`, `exitVisualState`), plus `referenceId` (for diffusion/reference-guided) and `visualDriver` (`"auto" | "diffusion_t2v" | "diffusion_i2v" | "diffusion_first_last" | "reference_guided_code" | "code_motion" | "code_only"`). **No zoom cuts:** inside the same `place` and `view`, cut only to a true closeup or a real camera-angle change; otherwise hold one shot with smooth in-shot motion. Keep ≥3 active motion layers (subject, secondary follow-through, environment/camera) and keep narration ≤60% of story time with ≥1 silent breathing beat before the turn. Default to `transition: "cut"` (avoid 3+ consecutive `fade` transitions). Check `directorAdvisories` for `missing_story_blueprint`, `missing_causal_handoff`, `missing_scene_reference`, `zoom_cut_same_place_view`, `continuity_prop_drift`, `repeated_transition_in_narrative`, and `narration_rate_exceeds_budget`.

4. **Time the words.** Set `subtitleStyle: { mode: "cinema_clean", baseColor, emphasisPalette }` and emphasize a clue with `[gold:...]`, `[danger:...]` or `[#HEX:...]`.
   For music alone, time `subtitleCues` to the reveal and use `kicker` for a short location or date. For narration, set per-shot `voiceConfig` and run `audio_manage(action="sync_timeline")` before pinning effects.

5. **Stage the reveal.** For `code_motion`, build a continuous procedural world (`shots/_shared/<world>.tsx`) with `LayeredDepthCanvas`, `ProceduralCamera2D`, `MorphPath2D`, and `GenerativeWorldShader` (or `reference_guided_code` verified via `reference_manage(action="compare")`). For `diffusion_cinema`, generate anchor-locked clips via enabled `videoProviders`. Use `TextureOverlay` for a shared surface, `MicroBreath` for held figures, and `CameraKeyframeRig` to lead the eye.
   Anchor `DiegeticLabel` to the evidence. Pair `SpotlightFreeze` with a brief pre-drop reduction in `musicTracks` via `audioDuckingCues`. Align `sfxCues` to the impact frame.

6. **Review the film.** Run `qc_and_report({ action: "verify_qc", projectId, sampleMode: "per_shot" })` and inspect every page. Sampling auto-paginates above 18 shots.
   Watch the opening, peaks and closing callback at playback speed. Record the shot and frame of each missed cue, revise and recheck the adjoining cuts.

## Pacing rubric

- Can a viewer name the mystery or conflict by 6s, before the title or setup?
- Does each cut reveal something new, and do shot lengths vary intentionally (`contrastRatio >= 2.2x`) between 0.8–2.2s bursts and 5–10s multi-phase holds? Ensure any hold `> 6s` has ≥2 `internalPhases` or motivated camera/motion evolution rather than freezing statically.
- Does the same prop carry its latest damage across scene changes? Can the viewer read each caption without losing sight of the clue?
- Does the quiet interval end on the visible impact? Does the last image answer the opening question?
