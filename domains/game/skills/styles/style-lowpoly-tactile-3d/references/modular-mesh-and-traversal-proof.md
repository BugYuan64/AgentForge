# Low-Poly Tactile 3D Modular Mesh, Flat-Facet Shading & Traversal Proof

## 1. Faceted Craft & Color-Coded Silhouettes
- Use crisp flat-shaded or bevel-creased modular silhouettes with deliberate proportion exaggeration (chunky wheels, oversized landmarks, clear bevel catchlights)—never bare unstyled cubes/cylinders.
- Keep roughness matte-to-satin (`0.55–0.85`), light with a clear warm key directional light (`-35°` to `-50°` pitch) plus cool sky ambient bounce, and add a grounded blob shadow under every dynamic actor.
- Reserve high-chroma accent colors strictly for player vehicles/actors, pickups, boost pads, and hazards; keep terrain/road surfaces lower saturation for rapid figure-ground reads.

## 2. Modular Kit & Instanced Performance
- Batch repeated roadside props, trees, arches, and crowd landmarks via `MultiMeshInstance3D` (Godot 4) or `THREE.InstancedMesh` (Web/H5) to keep draw calls low (`<= 80` on mobile WebGL2).
- Align collision shapes cleanly to visual bounds and verify wall-slide traversal along tightest corners so actors never snag on modular seam edges.

## 3. Verification
- Verify traversal along tightest turns/jumps with `game_verify(check="playtest_verify")` + `capture_sheet` (with `includeHitboxOverlay: true`) + `motion-strip.png`.
