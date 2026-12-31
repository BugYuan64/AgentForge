# Material profiles and static sheets

Choose the material by how the object should yield under a force. Preserve a fingerprint, fold, enamel chip, tuft, flute, knot, stitch or seam in every pose. Bind each mark to the same part across exposures and preserve the material's characteristic silhouette.

## Eight material profiles

| Material | Detail to preserve on the sheet | How to animate contact | Foley |
| --- | --- | --- | --- |
| Clay | A thumb ridge beside a shallow dent in matte clay | Swap between round, compressed and recovered poses. Widen the base on impact and leave a small dent. | Clay pat |
| Cardstock diorama | A pale cut edge, scored fold and narrow shadow between planes | Pivot a flap along the score. Widen its shadow as it lifts and keep the panel flat. | Dry hinge crease |
| Tinplate toy | A rolled rim, chipped enamel and a rivet catching the key light | Rotate rigid pieces about the rivet. Let the ratchet catch, then recoil one tooth. | Ratchet click |
| Needle-felted wool | Stray fibers at the silhouette and dense needle marks near a joint | Swap in a packed tuft at contact. Let the fuzzy outline recover a pose after the core. | Wool brush |
| Corrugated cardboard | Open flutes between two liners and a torn corner | Buckle along one flute. Carry the crushed edge into the next pose and shot. | Flute crush |
| Carved wood | Grain running across a chisel facet and a dark knot | Rock the block on one beveled edge. Shift the lit facet as the face turns and keep the knot fixed. | Block knock |
| Crochet yarn | Countable loops, twisted strands and a loose tail | Open the gaps between stitches under tension. Let the tail drop after the loop closes. | Loop pluck |
| Patchwork fabric | A mismatched print across a raised seam and visible topstitching | Fold at the seam. Bend the print with its panel and let the hem settle last. | Cloth snap |

## Build a reusable sheet

1. **Set scale and light.** Choose a visible unit such as a stitch width or rivet diameter. Keep it consistent across neutral, loaded, contact and release poses for one viewpoint. Use one low side key to expose surface relief. Preserve the key's axis and size relative to the subject across sheets, and give each viewpoint its own registered sheet.
2. **Sample the palette.** Take base, shadow and accent colors from the hero sheet. Keep the environment lower in contrast than the contact area and carry wear and repairs across views.
3. **Separate the artwork.** Capture a clean background, movable pieces with clear edges and any foreground occluders. Leave clearance around loose threads, bent limbs and moving keys in every crop, and test the framing at the extreme pose. Put the moving ground shadow on a separate layer tied to the contact pose. Check the cutouts against both light and dark backgrounds.
4. **Register the cells.** Record each cell rectangle, pivot and floor contact in pixels along with its view beside the shot code. For a strip of four 256 × 256 arm poses, crop cell `0` through `3` at `x = 256 * cell`. Place the rivet at `(48, 96)` within each cell. Flip through the poses over the body and correct any sliding at the joint.

## Bind the artwork in VideoCreator

Use `reference_manage(action="import")` for supplied stills or `prompt_manage(action="compile_blueprint")` with `track: "static_visual"` followed by `reference_manage(action="generate")` with an enabled image provider. Request a static `prop_sheet` with the separated parts and registered poses described above. Use `texture_anchor` for a material sample. Check `appliedReferences` and `droppedReferences` before accepting generated poses.

Inspect reference sheets together with `reference_manage({ action: "sheet", projectId })`. Compare scale, grain direction, light and prop damage. For `diffusion_cinema`, bind `shot.referenceId` with `diffusion_i2v`/`diffusion_first_last`; for `code_motion`, translate the material palette and grain into pure procedural textures (`createProceduralTexturePattern`, `LayeredDepthCanvas`) with `visualDriver: "code_motion"` or `"reference_guided_code"`.

Use `reference_manage({ action: "promote", projectId, referenceId, targetShotId })` for each sheet used as pixels. Check `boundShotProp` and use `storyboard_manage(action="set_props")` to bind the returned asset ID where needed. Reference that approved asset ID in the shot code and pass the crop and pivot data to the [frame-by-frame animation](stopmotion-directing-and-qc.md).
