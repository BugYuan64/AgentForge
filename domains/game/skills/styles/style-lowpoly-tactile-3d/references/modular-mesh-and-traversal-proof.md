# Modular mesh and traversal proof

1. Start with one Godot test room containing a floor corner, one ledge, a ramp, and a pickup. Build meshes on a shared module grid and set pivots at their placement faces. Use deliberate flat normals on large facets and reserve bevels for edges that need a highlight from the gameplay camera.
2. Pair the render mesh with simple static collision shapes. Line up the tops of adjoining walkable modules and run the player across seams, corners, and the ramp in both directions. Offset overlays from support surfaces where depth precision makes them flicker.
3. Use one DirectionalLight3D with sky fill. Capture the player in direct light and in shadow. Keep route types distinct by both shape and value, then test a short dust or squash cue that preserves the contact point and clears before the next action.
4. Run `godot_verify(check="headless_check")` for parsing and behavior, then capture a ledge crossing, dark corner, and pickup with `godot_verify(check="capture_sheet")`. Check contact shadows, z-fighting, collision alignment, and scene timing in the target renderer.
