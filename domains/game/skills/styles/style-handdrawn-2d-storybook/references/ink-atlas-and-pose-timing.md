# Ink atlas and pose timing

1. Author poses on a shared frame box with a consistent foot and grip anchor. Leave padding around each atlas region and use edge bleed where filtering could pull in the adjacent frame. Keep paper grain in a shared backdrop so it stays stable while a character animates.
2. In Godot, build the actor with AnimatedSprite2D and a separate collision shape. Start a short action test with two anticipation drawings, one contact drawing, and two recovery drawings. Hold each drawing deliberately. Tie the active hit window to the gameplay state and test it against the visible contact pose.
3. Use a quiet wash behind moving characters. Give interactables a readable contour and a small pose or shape response on focus. Put dialogue text on a responsive Control layer with a local backing. Test the longest approved line over the busiest illustration at the smallest viewport.
4. Capture anticipation, contact, recovery, and dialogue with `godot_verify(check="capture_sheet")`. Inspect collision alignment, repeated seam or ink flicker, and the readability of the character against the heaviest brush area.
