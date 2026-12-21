# Material profiles and static sheets

Choose the material by how the object should yield under a force. Capture its surface in still images. Code selects poses, moves parts around fixed pivots and times the contact shadows. A recognizable mark should travel with the same part through every exposure.

## Eight material profiles

| Material | Detail to preserve on the sheet | How to animate contact |
| --- | --- | --- |
| Clay | A thumb ridge beside a shallow dent in matte clay | Swap between round, compressed and recovered poses. Widen the base on impact and leave a small dent. |
| Cardstock diorama | A pale cut edge, scored fold and narrow shadow between planes | Pivot a flap along the score. Widen its shadow as it lifts and keep the panel flat. |
| Tinplate toy | A rolled rim, chipped enamel and a rivet catching the key light | Rotate rigid pieces about the rivet. Let the ratchet catch, then recoil one tooth. |
| Needle-felted wool | Stray fibers at the silhouette and dense needle marks near a joint | Swap in a packed tuft at contact. Let the fuzzy outline recover a pose after the core. |
| Corrugated cardboard | Open flutes between two liners and a torn corner | Buckle along one flute. Carry the crushed edge into the next pose and shot. |
| Carved wood | Grain running across a chisel facet and a dark knot | Rock the block on one beveled edge. Shift the lit facet as the face turns and keep the knot fixed. |
| Crochet yarn | Countable loops, twisted strands and a loose tail | Open the gaps between stitches under tension. Let the tail drop after the loop closes. |
| Patchwork fabric | A mismatched print across a raised seam and visible topstitching | Fold at the seam. Bend the print with its panel and let the hem settle last. |

## Build a reusable sheet

1. **Set scale and light.** Choose a visible unit such as a stitch width or rivet diameter. Keep it consistent across neutral, loaded, contact and release poses for one viewpoint. Use a low side light to expose relief. Give each new viewpoint its own sheet.
2. **Separate the artwork.** Capture a clean background, movable pieces with clear edges and any foreground occluders. Leave space around fibers and extended limbs. Keep moving cast shadows on their own layer. Check the cutouts against both light and dark backgrounds.
3. **Register the cells.** Record each crop, pivot and floor contact in pixels alongside the shot code. For a strip of four 256 × 256 arm poses, crop cell `0` through `3` at `x = 256 * cell`. Place the rivet at `(48, 96)` within each cell. Flip through the poses over the body and correct any sliding at the joint.

## Bind the artwork in VideoCreator

Use `import_reference` for supplied stills or `compile_prompt_blueprint` with `track: "static_visual"` followed by `generate_reference` with an enabled image provider. Assign `texture_anchor` to a surface sample and `prop_sheet` to the component sheet. Check `appliedReferences` and `droppedReferences` before accepting generated poses.

Inspect the input plates together with `render_reference_sheet({ projectId })`. Compare scale, grain direction, light and prop damage. Set `shot.referenceId` to the approved scene plate's ID and `shot.visualDriver` to `"plate_animated"` for compositing.

Use `promote_reference_to_asset({ projectId, referenceId, targetShotId })` for each sheet used as pixels. Check `boundShotProp` and use `set_shot_props` to bind the returned asset ID where needed. Pass the crop and pivot data to the [frame-by-frame animation](stopmotion-directing-and-qc.md).
