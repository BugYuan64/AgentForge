# Pixel viewport and hit feedback

1. Prototype at a base viewport such as 320 × 180. For pixel art, use nearest texture filtering and set the viewport stretch scale mode to integer where the target Godot version supports it. Test the smallest supported window and a non-integer monitor size for clean letterboxing and steady sprite edges.
2. Keep sprites and their display positions pixel-aligned at the base viewport. Preserve the physics positions used by CharacterBody2D and collision queries. Assign the player, pickups, and hazards unique shape cues that survive a grayscale screenshot.
3. On confirmed contact, start with two or three 60 Hz ticks of local hitstop. Buffer eligible actions during that window and leave pause and menus responsive. Put the flash or recoil on the contact frame and cap effect duration so repeated hits leave the next active hazard visible.
4. Use `godot_verify(check="capture_sheet")` for the idle HUD, first contact, and a crowded state. Enable the hitbox overlay in the evidence capture. Play a dense sequence at the smallest supported viewport and check cue timing, buffered inputs, and timer or health visibility.
