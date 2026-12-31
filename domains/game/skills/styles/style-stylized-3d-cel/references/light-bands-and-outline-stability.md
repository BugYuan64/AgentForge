# Light bands and outline stability

1. Prototype the Godot spatial material on a sphere and the actual hero mesh under the same directional key. Start with two or three diffuse values and soften each transition slightly. Check slow turns for crawling thresholds and compare the shadow band against nearby navigable ground.
2. Try an inverted hull on a closed mesh with coherent normals. Extrude along those normals and cull front faces in the outline material. Check thin fingers, overlapping accessories, and the far camera limit. Use a contour-free material on small parts where the shell collapses or obscures their shape.
3. Keep contact shadow and HUD cues independent of the toon bands. Test the main action against a crowded background in both light and shade. Compare the contact pose and collision overlay at the impact frame.
4. Capture near and far positions, overlap, and impact with `godot_verify(check="capture_sheet")`. Use a slow camera sweep in a real graphical session to check temporal stability on the target renderer, including whether any band or outline flicker obscures an action cue.
