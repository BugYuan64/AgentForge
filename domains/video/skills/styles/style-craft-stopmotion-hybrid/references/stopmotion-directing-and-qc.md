# Directing and checking stop motion

## Plan the cut

In `storyboard_manage(action="replace")`, record the physical set in `shot.place` and the camera position and sightline in `shot.view`. Default to a locked tabletop view with a 45–60 mm equivalent lens. Allow only `static` and `truck` moves and preserve scale within each view. Use low front for character silhouettes, three-quarter for depth and overhead for mechanism reveals. Frame the moving silhouette across at least one third of the width and leave roughly one quarter of the frame open toward the next action.

**No zoom cuts.** Cut only on a physical change in set or sightline. When both match, stage the next action in the same shot, including when only the crop, scale (`shot.shotScale`) or label changes.

### Match the pivot across viewpoints (`pivot-match`)

Use this cut when a moving part hides the joint whose action needs to be seen.

1. Finish the current exposure and record the joint angle and load.
2. Cut from the front to the registered overhead sheet at the same mechanical state. In the toy-box example, reveal the spring and match its tension, the chipped rim and screen direction.
3. Continue the next pose on the exposure grid and carry the same wear marks into the new view.

Continue the beat in the current view if only the scale changes or the second view lacks a registered sheet.

## Animate at 24 fps

Use `shot_code(action="write_shot")` to pose the [registered sheet parts](material-profiles-and-sheets.md). Keep the output at 24 fps. Use twos by default to hold each pose for two output frames (12 poses/s), or threes for 8 poses/s. Typical shots run 1–4 s. Limit static holds to 1 s and align each change of step to the first frame of the new beat.

Each motion layer can use its own exposure grid. For shot-local frame `f` within a beat, sample the layer at `start + Math.floor((f - start) / step) * step`, where `start` is the beat's first local frame and `step` is the layer's exposure length in frames, either 2 or 3. Use the same stepped sample for each part's pose, crop, transform, mask and contact shadow. Reject per-frame regeneration, which breaks surface identity, and reuse the approved cells. Disable interpolation and motion blur between exposures. Keep planted feet and joints registered to their contacts and remove independent jitter.

For each shot, record the place, view and a three-layer motion table. Give the subject, follow-through and environmental response a cause, pivot and landing frame so each beat has at least three active layers. Stagger their timing unless a physical cause makes them move together. Mark each exposure change, the last frame of silence and the first impact frame.

### Release inside a locked view (`ratchet-release`)

A wound key slips one tooth and releases the lid. In this one-second shot, lift the lid against its spring on twos, then tighten the gap silently on threes. Expose the bird on the click at frame 12 and delay the key recoil by two frames. Settle the bird as a loose washer finishes rolling. Frame ranges include both endpoints.

| Motion layer and pivot | Wind up, 0–5 | Silent anticipation, 6–11 | Release and settle, 12–23 |
| --- | --- | --- | --- |
| Subject, lid hinge and bird spring | Spring strains as the lid lifts at 0, 2, 4 | Spring tension pulls the lid back at 6 and 9 | Bird rises at 12, 14, 16, overshoots at 18 and settles at 20, 22 |
| Follow-through, key axle | Winding key turns at 0 and 3 | Ratchet catches at 6. Key flexes against it at 9 | Lid releases on the click at 12. Hold the key through 13, let it recoil at 14, reverse at 16 and settle at 18, 20, 22 |
| Environment, tabletop contact | Lid widens the bench shadow at 0, 2, 4 | The closing gap tightens the shadow at 6 and 9 | The release jolts a loose washer at 12. It lands at 15, rolls at 18 and stops at 21 |

If the prop lacks a hinge or spring, replace the recoil with a response specific to its material.

## Time the sound

Run `audio_manage(action="sync_timeline")` before locking effects. Measure the union of spoken intervals after sync and divide it by the full running time. Keep that share **≤60%** (at most 18 s of voice in 30 s). End voice, music and effect tails **0.25–0.5 s** before the twist, leaving 6–12 silent frames at 24 fps. Strike the reveal sound at the visible release and bring music back on physical contact. In the example, leave frames 6–11 silent and place the ratchet click on frame 12. Choose [foley for the material](material-profiles-and-sheets.md#eight-material-profiles) and listen to the mix across the cut.

## Review every frame

1. Call `render_media({ action: "still", projectId, shotId, frame })` once per local frame from 0 through the end of each shot. The one-second example covers frames 0–23.
2. Open every returned image path, including exposures beyond the primary preview. Arrange every output frame in order on contact sheets labeled with shot ID and local frame. Count the duplicate frames in each hold. Inspect crops, pivots, shadows and texture registration at full size.
3. Compare the last pose before each cut with the first after it. Verify consecutive `shot.place` and `shot.view` values against the actual camera and merge crop-only cuts. Check the narration share against the 60% cap and count 6–12 silent frames before the reveal in the synced timeline.
4. Flag the first frame of any texture crawl, pivot slip, shadow gap, mismatched hold or one-frame flash. Correct the source cell, registration or timing. Re-render each corrected interval and both neighboring intervals where present, then recheck the seam at full speed.
5. After `render_media(action="final")`, run `qc_and_report({ action: "verify_qc", projectId, sampleMode: "even" })` and inspect the 3×2 `contact-sheet.png`. Use `sampleMode: "per_shot"` for shot coverage. Both modes sample the final output sparsely. Keep the complete frame review alongside the final QC result.
