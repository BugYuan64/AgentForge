# Directing and checking stop motion

## Plan the cut

In `update_storyboard`, record the physical set in `shot.place` and the camera position and sightline in `shot.view`. **No zoom cuts.** Cut only when the actual place or viewpoint changes. A front view of a toy on a bench can cut to an overhead view revealing its spring. If only the crop or `shot.shotScale` changes, keep one shot. Match the spring tension, chipped rim and screen direction across the cut.

## Animate at 24 fps

Use `write_custom_shot` to pose the [registered sheet parts](material-profiles-and-sheets.md). On twos, hold each pose for two output frames (12 poses/s). On threes, hold for three (8 poses/s). For shot-local frame `f` within a beat, sample at `start + Math.floor((f - start) / step) * step`, where `start` is the beat's first local frame and `step` is 2 or 3. Derive the crop, transform, mask and shadow from that sample so repeated renders agree. Keep texture fixed to the part and disable tweening between exposures.

### One second on the bench

A tin bird bursts from a toy box at frame 12. Frame ranges include both endpoints. Each layer has a cause and its own timing.

| Motion layer | Wind up, 0–5 | Silent anticipation, 6–11 | Release and settle, 12–23 |
| --- | --- | --- | --- |
| Subject | Lid strains open at 0, 2, 4 | Narrow the gap at 6 and 9 | Bird rises at 12, 14, 16, overshoots at 18 and settles at 20, 22 |
| Follow-through | Winding key turns at 0 and 3 | Key catches at 6 and slips back at 9 | Hold through 13, kick at 14, reverse at 16 and settle at 18, 20, 22 |
| Environment | Bench shadow widens at 0, 2, 4 | Shadow tightens at 6 and 9 | A loose washer hops at 12, lands at 15 and rolls at 18, 21 |

## Time the sound

Run `sync_audio_timeline` before locking effects. Merge overlapping narration intervals and divide their total length by story duration. Keep that share **≤60%** (at most 18 s of voice in 30 s). Reserve **0.25–0.5 s** of silence immediately before the twist, or 6–12 frames at 24 fps. In the example, end voice, music and effect tails before frame 6, then place the spring click on 12. Listen to the mix across the cut.

## Review every frame

1. Call `render_shot_still({ projectId, shotId, frames })` with up to eight consecutive local frame numbers per call. The one-second example takes three calls covering 0–7, 8–15 and 16–23. Continue through the last frame of each shot.
2. Open every returned image path, including exposures beyond the primary preview. Arrange the images in order on contact sheets labeled with shot ID and local frame. Keep duplicate exposures. Inspect each frame at full size and compare the last pose before each cut with the first pose after it.
3. Flag the first frame of any texture crawl, pivot slip, shadow gap, mismatched hold or one-frame flash. Correct the source cell, registration or timing, render the affected range plus its neighbors again and recheck the seam at playback speed.
4. After `render_final`, run `verify_qc({ projectId, sampleMode: "even" })` and inspect the 3×2 `contact-sheet.png`. Use `sampleMode: "per_shot"` for shot coverage. Both modes sample the final output sparsely. Keep the complete frame review alongside the final QC result.
