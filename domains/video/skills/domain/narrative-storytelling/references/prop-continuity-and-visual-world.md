# Prop continuity and visual world

## Lock the world before the first shot

Use `reference_manage({ action: "import", scope: "project" })` with the project and source inputs for each reusable anchor. Pick one wide view for light and depth, then one detail for material and silhouette.
Record the choices in `storyboard.styleBible`. If the two references disagree, decide which one governs each visible feature before generating coverage.

For the fictional floodgate story, keep these rules through the museum and the flashback.

| Feature | Rule to carry across cuts |
| --- | --- |
| Medium | Ink wash on cold-pressed paper, with dry edges on near objects |
| Palette | Slate water, chalk highlights, aged brass reserved for the token |
| Light | Cool key from the gate window on the left, shadows falling right in the master view |
| Scale | The token spans two fingertips and has a square center hole |

Render a wide and a close view side by side. The square hole, direction of light and brass highlight should survive the change in scale.

## Track the object in story time

Give the token one stable identity in `continuityProps`. Carry its location, holder, orientation and damage into every relevant shot. Group related shots with `sceneGroup`.
Use the table as planning notes. Record the cause of each change once, then inherit the result wherever the object returns.

| `sceneGroup` in edit order | Visible state | Reason |
| --- | --- | --- |
| Museum opening | Under glass, square hole, triangular notch beside the stamp | The opening shows the aftermath. |
| Gate flashback | Intact rim, stamp facing up in the keeper’s left hand | The gate has yet to move. |
| Wheel impact | Gear bites the rim beside the stamp and shears off a wedge | Show the contact that creates the notch. |
| Gate release | Wet, notched token falls onto the sill | Its holder changes and the missing wedge persists. |
| Museum payoff | Dry token, same notch and stamp beneath the glass | Time explains the dry surface. |

Check both timelines. Compare adjacent frames for screen direction, then compare appearances in story order for irreversible damage. Signal a flashback clearly enough to explain the intact rim.

## Unify the frame

- Match perspective, contact shadows and edge softness before applying `TextureOverlay`. Use the same paper grain scale and strength across foreground and background.
- Keep the key light tied to the window. On a reverse angle, work out where the window projects before placing highlights.
- Move `CameraKeyframeRig` toward the stamped edge. Use `MicroBreath` on a waiting figure while keeping the gripping fingers and token in contact.
- Place a borderless `DiegeticLabel` along the museum shelf or gate beam. Match its perspective and motion to the surface. Leave the notch and subtitle area clear.

## Inspect the handoff

Compare the outgoing frame, incoming frame and first clear view after any occlusion. Check the hand, hole, stamp, notch and shadow against the reference.
If a layer looks pasted on, inspect its edge, light and contact at full size before increasing texture. If a state resets, correct the first wrong shot and review later appearances.
