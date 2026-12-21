# Track B - Cinematic Motion Checks

Use this reference for rendered cinematic sequences and generated video segments. Inspect real frames and playback, not only prompts or a storyboard.

## Motion integrity

- **Freeze check:** find whether the camera, subject, environment, and light all stop for the opening, a mid segment, or a boundary. A 0-frame freeze or dead static camera with no compositional intent is a blocking defect; a deliberate held silhouette must still have breathing motion, light drift, or an editorial reason.
- **Foot sliding:** compare heel/sole contact with the ground across 3-5 frames. Contact points must stay anchored while the body travels; if feet skate, change stride timing, ground contact, or camera move rather than hiding it with speed blur.
- **Unanchored VFX:** verify spell, particle, smoke, debris, and energy effects originate from a named object, hand, surface, or impact location. A fullscreen effect that obscures the face, hands, or target action fails even if its texture is attractive.
- **Irreversible environment damage:** compare the start and end of adjacent segments. A cracked wall, burned prop, broken floor, or knocked object must remain changed after its cause. If the damage resets, identify the scene-lock or continuity fix.

## Timing and seam checks

- Check the final second separately. A premature held pose, abrupt stop, or missing follow-through in the last 24 frames at 24 fps (or the equivalent final beat at the project fps) is a delivery defect.
- Inspect every cut and generated-segment seam for color, exposure, white balance, grain, camera direction, and subject continuity. A small frame difference is not a continuity pass; compare the last frame of the prior beat with the first frame of the next.
- Review action beats for anticipation, impact, and recovery. If a rapid series becomes mechanical, vary the impact macro, camera rule, or sound recipe instead of duplicating one cadence.
- Once the footage is clean, check that UI and subtitle overlays leave faces, actions and contact points visible.

## Narrative pacing & subtitle legibility

- **6s Cold Open.** Play the first six seconds without sound. Identify the mystery or conflict established before the title or setup. Flag an opening that needs later exposition to make the stakes clear.
- **Static scale.** Flag any unchanged `shotScale` held for >6s, including across similar cuts. Record the time range and check whether a deliberate pause or reveal justifies the hold.
- **Prop continuity.** Compare `continuityProps` across `sceneGroup` boundaries in story order. Check the holder, orientation and damage against the last cause of change, including returns from flashbacks.
- **Clean captions.** Inspect `cinema_clean` at the brightest and darkest frames and on both sides of cuts. Require readable emphasis colors, no black box behind the text, no occlusion of faces or clues and no residual overlay during gaps.

## Motion-specific defect notes

Tag defects with `freeze`, `foot-slide`, `vfx-obscures-subject`, `damage-reset`, `premature-stop`, or `seam-jump`, plus the affected time range and the evidence frame. If playback is unavailable, report motion as `unavailable` even when stills look acceptable.