# HUD Safe Zones and Hitbox Craft

Derive composition, control scheme, and feedback timing from the game manifest. Apply the user's viewport and platform requirements throughout placement and review.

## Define the playable frame

1. Write down the smallest supported viewport, supported aspect ratios, project stretch mode, and any device safe-area insets. Test the actual viewport and content scale rather than relying on the design mockup.
2. Start with HUD margins of at least 5% of each visible viewport dimension unless the brief sets a different specification. Incorporate any device safe-area inset and check the actual rendered edge, including padded backgrounds or icons.
3. Identify the player's action area from the camera and loop. Check that HUD panels, touch controls, and overlays leave upcoming threats and interactables visible during gameplay.
4. Put persistent HUD widgets in a `CanvasLayer` with `Control` containers and appropriate anchors. Test growth from longer labels, larger accessibility text, and multi-digit values. Use explicit focus and mouse-filter settings for pointer and controller input.
5. Verify legibility against the brightest, darkest, and busiest supported states. Use backing or value separation as needed and pair color cues with shape, text, or placement where appropriate.

## Match visible and physical behavior

| Interaction | Geometry and timing | Evidence |
| --- | --- | --- |
| Character and terrain | Match the movement collider to the load-bearing silhouette and ground contact. Review slopes, corners, and transitions. | Capture the first contact and the stopped position. |
| Hurtbox | Align vulnerable areas to the readable pose and keep intentional leniency consistent across animations. | Compare a valid hit and a near miss at the same facing and distance. |
| Attack or hazard | Align the active zone to its visible cue and activation window. Expose anticipation and recovery where the mechanic uses them. | Capture windup, first active frame, and first inactive frame. |
| Pickup or interactable | Combine the visible marker with predictable reach, occlusion, and interaction priorities. | Test edge of reach, overlapping prompts, and another nearby target. |
| Pointer or touch | Verify the control's actual click rectangle, viewport scaling, and input routing. | Click near both sides of a button edge at supported viewports. |

- Inspect parent scale, origins, and offsets under animation. Prefer changing the shape resource's dimensions to applying non-uniform scale to a collision shape.
- Give ordered attack states explicit active windows. Gate damage by the mechanic's target and repeat rules. Test visually close targets that should sit on opposite sides of the damage threshold.
- Review 3D collision from the gameplay camera and use a secondary angle if depth is ambiguous. In 2D, inspect frame-to-frame offsets, sprite pivot, and animation flip behavior.
- Keep zoom, camera shake, and occlusion cues consistent with player control. Compare clean captures with overlays to distinguish a presentation offset from a shape or mask issue.

## Capture a repeatable pair

Call `godot_verify(check="capture_sheet")` with two states that differ only in label and overlay settings. Change the example to use an existing action and a known scenario from the project.

```json
{
  "projectId": "slice",
  "check": "capture_sheet",
  "states": [
    { "label": "contact", "actions": [{ "action": "attack", "holdFrames": 3 }], "waitFrames": 1 },
    { "label": "contact_hitbox", "actions": [{ "action": "attack", "holdFrames": 3 }], "waitFrames": 1, "debugCollisions": true }
  ]
}
```

Set up a deterministic starting position and confirm the expected state visually. When a moment shifts between runs, use a stable setup method and verify timing in `record_movie`. Keep a clean capture for play clarity and the paired overlay as alignment evidence.

## Give the reviewer actionable evidence

- Include target ID, viewport, state, capture path, and whether the overlay shows the relevant collision shape. Verify runtime hits and misses independently of the displayed debug geometry.
- Describe the observed error and requested retest, such as a damage zone that remains active during recovery or a retry button cropped at the smallest supported viewport.
- After a layout fix, repeat the click or focus path at the affected viewport. After a collision fix, repeat both the boundary contact and the adjacent near miss.
- Cite the affected scorecard axis using the [game visual review rubric](../../game-visual-review-rubric/SKILL.md).
