# Isometric Cell Picking, Elevation & Occlusion Layering

## 1. Deterministic Grid Math & Picking
- Lock one canonical projection basis (2:1 dimetric `isoX = (gx - gy) * tileW/2`, `isoY = (gx + gy) * tileH/2 - gz * elevH`, or orthographic `35.264°` pitch / `45°` yaw 3D camera).
- Test inverse screen-to-tile picking across tile centers, shared diamond borders, and elevated tiles so cursor hover highlights match click/tap placement with zero off-by-one drift.

## 2. Depth Sorting & Tall-Structure Occlusion
- Sort dynamic entities by `(gx + gy, gz, screenY)` (Godot `y_sort_enabled = true` or deterministic painter/Z-buffer ordering in Web/H5).
- Fade or silhouette-outline actors occluded behind tall structures (`alpha = 0.45` cutaway or crisp rim-silhouette shader) so players never lose track of units or hazards.

## 3. Tactile Placement Feedback
- Pair valid vs invalid cell previews with distinct shape/border patterns (solid emerald bevel vs dashed crimson X) plus soft grounded drop shadows and `40–80 ms` spring-settle bounce on placement.
- Verify dense grid, elevated occlusion, and invalid placement states via `game_verify(check="capture_sheet")`.
