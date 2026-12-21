# Camera, motion and checks

## Frame a miniature

Start 25–40° above the board with a 50–70 mm equivalent view. Leave room for the tip at full extension. For a Three.js perspective camera, `fov` is the vertical angle in degrees. For a 36 mm wide sensor, use `2 * Math.atan(18 / (aspect * focalLengthMm)) * 180 / Math.PI`. Keep near and far planes close to the set's depth range to preserve precision between thin sheets.

Pass composition `width` and `height` to `ThreeCanvas` and enable `shadows`. Fit the directional light's shadow camera to the open spread. Set `castShadow` on the key and moving parts, `receiveShadow` on the board and any panel under a flap. Add weak hemisphere fill. If the hinge appears to float, inspect its height and the shadow bias together.

Hold the camera until the first crease reads. A small lateral move can then reveal gaps between layers. For a tilt-shift look keep the score and landing sharp, softening only distant layers. Check the active edge at the final output size.

## Drive the fold from the shot frame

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

The panel travels from flat toward −Z to upright along +Y. Insert the [base and supports](material-and-structure-laws.md) under the same light. Drive a child's angle from its own delayed spring in the parent's group. Limit each joint to its physical stops. Use the first frame where the tab meets the slot for the click in `sfxCues`.

## Review a two-second fold at 24 fps

1. Request `render_shot_still({ projectId, shotId, frames: [0, 6, 12, 18, 24, 47] })`. Inspect every returned path. Check the closed silhouette, anchored axis, moving shadow, rim and final clearance. Add samples where the edge passes closest to a neighbor.
2. Seek backward and render frame 12 again with `force: true`. Compare its geometry, fiber and shadow against the earlier image. Use only frame-derived transforms and seeded detail so out-of-order renders agree.
3. Play the fold and adjoining cut at full speed. Listen for one crease at the bend and one tap at the stop. On a page turn, cut while the moving leaf covers the frame and match the leading edge's direction on exit.
