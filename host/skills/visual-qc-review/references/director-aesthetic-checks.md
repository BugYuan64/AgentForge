# Director aesthetic checks

## Triage before final render

1. Call `storyboard_manage(action="validate", projectId=...)` or pass a candidate as `storyboard`. Fix `ok: false` schema issues first.
2. Review `directorAdvisories` when returned. Use each `code`, `shotIds` and `suggestedFix` to identify a specific still or sequence to inspect. Apply the same review manually on builds that omit the field.
3. Call `render_media(action="preview_sheet", projectId=..., sampleMode="mid")` and open the PNG. Confirm its shot IDs and sample coordinates cover the sequence. Use `"tri"` for opening, middle and end comparisons.
4. Call `render_media(action="still", shotId=..., scale=1)` for any focal image, darkest subtitle background or effect extreme the sheet shrinks. Use `render_media(action="shot")` for suspect motion and `render_media(action="preview_sheet", sampleMode="seam")` for seams.
5. After revisions, inspect the affected frames and neighbors before running `render_media(action="final")`.

### Read storyboard advisories against the cut

| Advisory code | Review action |
| --- | --- |
| `monotonous_shot_scale` | Compare adjacent frames. Change scale where it advances the beat and record intentional repetition. |
| `long_static_hold` | Inspect the hold in motion and listen through it. Add an internal beat or shorten when the viewer’s attention stalls. |
| `long_cinema_subtitle` | Inspect the longest rendered phrase at delivery size. Split on the spoken boundary if it wraps or crowds the image. |
| `missing_opening_hook` | Check that the opening introduces an action, tension or central question and mark its `beatIntent` as `"hook"`. |
| `robotic_uniform_durations` | Listen for pacing across adjacent cuts. Vary timing around setup, escalation and payoff where the delivery benefits. |
| `missing_visual_world_bible` | Confirm a `styleBible` carries the medium, lighting, semantic palette and recurring symbols through the sequence. |

## 1. Anti-template-gravity

- Compare the sheet with the locked thematic lens and `styleBible`. Identify which materials, light, shapes and scene props make the chosen world recognizable.
- For a cultural or narrative topic, flag a generic SaaS dark-card treatment where it obscures the setting or changes the story’s point of view. Check chrome, card geometry, default gradients and reused typography as separate causes.
- Fix the composition around the subject and setting first. Apply project `themeOverrides` and rebuild the affected shot with custom or hybrid layers. Preserve any template technique that earns its place in the approved world.

## 2. 2D-to-cinema depth

- Trace the intended `layerPlan` through the frame. Look for an anchored foreground, a readable primary subject in the midground and a background with distinct depth or softening.
- Scrub camera extremes for parallax, contact anchors, coherent occlusion and stable light direction. View the texture close enough to distinguish medium detail from compression.
- Verify any `VolumetricLightBloom` has a plausible source and falloff. Look for light interaction with surfaces or air. Reduce haze or bloom if it erases the silhouette, important hands or the subtitle plate.

## 3. Visual metaphor

- Read the shot’s `visualMetaphor`, then view it with the narration muted. Identify the visual relationship or action that carries the subtext.
- Flag a shot that merely repeats the spoken sentence when the storyboard calls for a visual idea. For example, a seal cracking as conflicting evidence piles up can convey institutional doubt through action.
- Verify recurrence and change of the motif across cuts. Simplify the composition if unrelated symbols compete with the payoff.

## 4. Subtitle and semantic color-pair legibility

- At 1080p check `y = 855..1080` for bottom subtitles. Inspect the longest cue and the most active background. Check stroke, gradient endpoints, line count, glyphs and contrast at delivery scale.
- Match semantic terms to the agreed palette across shots. Check that opposing categories such as truth and lie still read through their text or another cue in grayscale.
- Scrub entry, exit and cut frames for cropped glyphs, overlapping phrases, unstripped tags and early emphasis. Verify timing against the voice in playback.

## Record evidence and verdict

- For each defect, name `shotId`, timestamp or frame, `severity`, `category` and a concrete `suggestedFix`. Include the actual sample that supports it.
- Run `qc_and_report(action="verify_qc")` against the final and inspect the current 3×2 `contact-sheet.png` from `qc_and_report(action="keyframes")`. A blocking machine defect requires `revise`. Use `unavailable` for a check whose evidence cannot be obtained.
- Report what the preview sheet, full-resolution stills, playback and machine QC actually establish. Use playback and audio for temporal and mix judgments.

### Review record

| Evidence | Record alongside the verdict |
| --- | --- |
| Storyboard validation | Revision and advisory codes addressed. |
| Sheet and stills | Shot IDs, sampled frames and affected visual gates. |
| Playback | Time range and observed pacing, seam, subtitle or mix issue. |
| Final QC | Render ID and any blocking machine defects. |

Use `severity: "blocking"` for unreadable essential subtitles, lost subject information or broken continuity. Use `severity: "suggestion"` for refinements the brief can accept as delivered.
