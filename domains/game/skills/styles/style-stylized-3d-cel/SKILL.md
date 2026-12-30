---
name: style-stylized-3d-cel
description: Craft stylized 3D cel shading with controlled light bands, stable contours, and readable play-space depth.
domain: game
kind: style
targetRoles: [director, worker, visual_reviewer]
loadPolicy: on_demand
styleKeywords: ["stylized 3d cel", "3d cel shading", "toon shaded 3d", "风格化三维赛璐璐", "三维卡通渲染", "三维卡通分层着色"]
---

# Stylized 3D Cel

Use the user's requested palette, contour treatment, and target renderer to guide material and lighting choices.

## Shading and depth

- Start with a small set of diffuse value bands and tune transition softness for moving characters. Use consistent key-light direction so band placement conveys form across gameplay views.
- Keep contours stable across distance and camera motion. Verify the chosen outline technique on the target renderer and check thin parts, intersections, and distant silhouettes for flicker.
- Separate navigable ground, obstacles, and hazards through shape and value. Ground visible contacts with shadow or local shading, and keep emissive cues within the scene's readable value range.

## Interaction and review

- Compose actions from the gameplay camera so anticipation and impact shapes remain legible in front of overlapping geometry. Keep active hit regions consistent with their visual cues.
- Check HUD and world markers over both light and shadow bands. Give actionable markers a stable silhouette during lighting changes.
- Capture camera motion, near and distant subjects, overlap, and an impact state. Inspect band crawling, broken outlines, shadow continuity, and overlay alignment on the target renderer.
