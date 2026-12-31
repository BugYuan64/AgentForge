# Camera, motion and checks

## Frame a miniature

Start 25–40° above the board with a 50–70 mm equivalent miniature macro view. Use overhead for the flat pattern. Leave 8% clearance at full extension and check the farthest corner throughout the sweep. Keep about a quarter of the page clear for motion or approved copy. The fully opened assembly must span at least half the frame width.

For a Three.js perspective camera, `fov` is the vertical angle in degrees. For a 36 mm wide sensor, use `2 * Math.atan(18 / (aspect * focalLengthMm)) * 180 / Math.PI`. Keep near and far planes close to the set's depth range to preserve precision between thin sheets.

Rake a broad, soft key across the folds from upper left. Pass composition `width` and `height` to `ThreeCanvas` and enable `shadows`. Fit the directional light's shadow camera to the open spread. Set `castShadow` on the key and moving parts, `receiveShadow` on the board and any panel under a flap. Keep hemisphere fill weak enough to read the cast shadow under the flap and the tight contact line at its foot. Avoid shadows painted onto the backdrop. If the hinge appears to float, inspect its height and the shadow bias together.

Use `static`, `dolly`, `truck`, `orbit` or `rack_focus`. **No zoom cuts.** Hold the camera until the first crease reads. A small lateral move can then reveal gaps between layers. For a subtle tilt-shift look keep the score and landing sharp, softening only distant layers. Check the active edge at the final output size.

## Drive the fold from the shot frame

Default to 24 fps and advance the motion on every output frame (`stepOnFrames: 1`). Typical shots run 2–5 s, with at least two active motion layers and a maximum static hold of 1.5 s. Start the parent fold first and delay each child until its path clears the carrier. Let the last tab settle before the camera moves to the next page.

Inside `CustomShot` import `spring`, `useCurrentFrame` and `useVideoConfig` from `remotion`. With the board at `y = 0` and camera on the positive Z side, put the hinge on X and extend the panel along local +Y. Use this fragment inside the component and place the group inside `ThreeCanvas`.

```tsx
const frame = useCurrentFrame();
const {fps, width, height} = useVideoConfig();
const thickness = 0.003;
const panelHeight = 0.68;
const lift = spring({
  frame,
  fps,
  delay: Math.round(0.25 * fps),
  durationInFrames: Math.round(0.75 * fps),
  config: {damping: 18, stiffness: 120, overshootClamping: true},
});
const angle = (lift - 1) * Math.PI / 2;

return (
  <ThreeCanvas width={width} height={height} shadows>
    <hemisphereLight intensity={0.6} />
    <directionalLight position={[-3, 5, 2]} intensity={3} castShadow />
    <group position-y={thickness / 2} rotation-x={angle}>
      <mesh position-y={panelHeight / 2} castShadow receiveShadow>
        <boxGeometry args={[0.9, panelHeight, thickness]} />
        <meshStandardMaterial color="#b44a31" roughness={0.9} metalness={0} />
      </mesh>
    </group>
  </ThreeCanvas>
);
```

The panel travels from flat toward −Z to upright along +Y. Insert the [base and supports](material-and-structure-laws.md) under the same light. Drive each hinge angle from the shot frame and fps. Give a child its own delayed spring in the parent's group and limit each joint to its physical stops. Avoid wall-clock animation, unseeded grain and accumulated frame deltas.

## Mechanical transitions

Finish the mechanical action before cutting or cut under full occlusion from a hinged leaf. Match the base orientation, seam and key-light direction across views.

### Tab lifts a second plane (`lift-tab`)

The page pulls a connected tab clear of the base.

1. Expose the score line and planted foot.
2. Rotate the carrier around its long edge.
3. Unfold the attached panel as the carrier clears it.
4. Seat the stop and let its shadow settle.

Skip this transition if the open panel would pass through an adjacent layer.

### Page turn behind a paper edge (`page-turn`)

A turning leaf fills the lens.

1. Collapse the raised pieces in reverse order.
2. Turn the closed leaf about the spine and cut under full cover.
3. Continue its edge in the same direction to uncover the next spread.

If the leaf cannot cover the full frame, cut on the settled fold.

## Time the paper foley

Use card creases, page brushes and the sound of a tab seating in its slot. Leave a gap in the music around each main fold. In `sfxCues`, sound the latch once on the first frame where the tab meets the slot.

## Review a two-second fold at 24 fps

1. Call `render_media({ action: "still", projectId, shotId, frame })` separately for frames 0, 6, 12, 18, 24, and 47. Inspect each still at delivery scale. Compare closed, half-open, maximum-travel and settled frames for planted hinges, moving shadows, a readable rim and final clearance. Check the full travel for clipping, coplanar flicker (z-fighting), missing backs, floating tabs and swimming fiber. Add samples where the edge passes closest to a neighbor.
2. Seek backward and render frame 12 again with `force: true`. Compare its geometry, fiber and shadow against the earlier image. Use only frame-derived transforms and seeded detail so out-of-order renders agree.
3. Check the silhouette at thumbnail size. Play the fold and page seam at full speed. Listen for one crease at the bend and one tap at the stop. On an occluded cut, check full cover and the leading edge's exit direction.
