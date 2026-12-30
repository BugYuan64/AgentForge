---
name: style-isometric-tactile-grid
description: Craft tactile isometric grid play with legible cells, grounded pieces, and clear placement feedback.
domain: game
kind: style
targetRoles: [director, worker, visual_reviewer]
loadPolicy: on_demand
styleKeywords: ["isometric tactile grid", "isometric board game", "tactile isometric tiles", "等距触感网格", "等距棋盘", "等距拼块"]
---

# Isometric Tactile Grid

Use this style when the user asks for it or the brief matches. Follow the user's palette, camera, and accessibility directives.

## Board and pieces

- Establish a consistent isometric projection and cell pitch. Keep cell boundaries readable in routine play and group tile values so elevation and traversability are discernible.
- Give pieces distinct footprints and silhouettes from the game camera. Use contact shadows and restrained material detail to suggest weight. Keep silhouettes and selection markers visible when tall objects overlap.
- Keep hover, selection, and legal placement markers attached to the target cell. Distinguish legal, blocked, and occupied states with shape or pattern alongside color.

## Interaction and review

- Resolve picking through the board transform and the mechanic's occupancy rules. Test shared edges, elevated cells, occluded targets, and any supported camera rotation or zoom.
- Make lift, slide, and settle cues follow the chosen path. Keep the destination readable during animation and show when the action is committed.
- Capture idle, selection, valid placement, and rejected placement at the supported viewports. Verify that rendered cells, click targets, and collision or occupancy feedback agree, including under tall foreground pieces.
