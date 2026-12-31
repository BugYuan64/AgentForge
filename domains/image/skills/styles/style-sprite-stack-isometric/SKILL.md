---
name: style-sprite-stack-isometric
description: Generate crisp pixel sprite-stacking fake-3D slice strips, synchronized normal and emissive strips, and isometric preview proof sheets in the Image domain ready for Godot 4 and Remotion handoff.
domain: image
kind: style
targetRoles: [director, worker, visual_reviewer]
loadPolicy: on_demand
styleKeywords: ["sprite stacking", "pixel voxel stack", "layered pixel sprite", "isometric sprite stack", "精灵堆栈", "伪3d像素切片", "像素堆栈图", "像素切片资产"]
---

# Sprite-Stack Isometric Asset · 伪 3D 像素堆栈切片

Produce downstream-ready fake-3D pixel-art sprite-stacking assets (horizontal bottom-to-top slice strips + synchronized normal/emissive maps + turntable proof sheets) inside the standalone Image domain for direct handoff to `game` (Godot 4) or `video` (Remotion HD-2D) via `agentforge.handoff.v1`.

Read [Sprite-stack sheet and atlas spec](references/sprite-stack-sheet-and-atlas-spec.md) via `image_catalog(action="read_skill", skillId="style-sprite-stack-isometric", subPath="references/sprite-stack-sheet-and-atlas-spec.md")` for strip geometry, orthographic carving rules, and normal/emissive channel alignment.

## 1. Precision Pipeline Contract (`image_template_coder`)

- **Nearest-Neighbor Crispness**: render slice strips exclusively via `image_generate(action="render_html" | "author_batch")` with `omitBackground: true`, `deviceScaleFactor: 1`, `imageSmoothingEnabled = false`, and integer pixel coordinates—**never** upscale pixel grids with bilinear blur or JPEG compression.
- **Exact Strip Contract**: pack `N` square `W × W` layer slices horizontally from **ground (index 0) to top (index N−1)** producing an exact `(N * W) × W` transparent PNG verified by `image_qc_and_handoff(action="verify_qc")`.
- **Synchronized Aux Strips**: whenever lighting or night glow is requested, emit matching `normal` (`(N * W) × W`) and `emissive` (`(N * W) × W`) strips using the **exact same cell width, slice count, crop, and pivot**.
- **Turntable Proof Sheet**: render an 8- or 16-angle isometric stacked preview contact sheet (`image_edit(action="contact_sheet")` or multi-angle HTML canvas render) so the Visual Reviewer confirms 3D silhouette integrity from all sides before exporting `handoff`.

## 2. Carving & Shading Discipline

- **Orthographic Four-View Carving**: intersect aligned same-scale top, front, back, and side silhouette masks slice by slice from bottom to top (`y = 0 .. N - 1`), preventing overhanging islands or disconnected floating voxels unless structurally supported.
- **Restrained Pixel Ramp**: cap each prop/vehicle/character to a disciplined `8–24` color ramp with subtle height-based AO (slightly darker bottom slices, crisp warm top edge highlights) so stacked silhouettes read clearly even without dynamic normal lighting.
- **Zero Anti-Aliased Fringe**: keep every occupied pixel at `alpha = 255` and background strictly `alpha = 0`—zero soft shadows or feathered borders baked into individual slices.

## 3. Diffusion Concept-Plate Track (Optional Pre-Production)

When starting from a user concept brief before pixel carving, generate clean **neutral orthographic turnaround plates** (top, side, front, back on flat solid backdrop, zero perspective distortion, zero text) via `image_generate(action="generate")`, review alignment, then carve exact integer strips in `render_html`.

## 4. Visual Reviewer Checks (`imageScorecard`)

- `framingAspect`: verify exact `(N * W) × W` strip dimensions and centered consistent pivot inside every cell.
- `cutoutCleanliness`: confirm razor-sharp nearest-neighbor alpha (`0` or `255`), zero anti-aliased fringe, and zero clipped edge voxels touching cell boundaries.
- `seriesContinuity`: verify color, normal, and emissive strips align pixel-for-pixel across every slice index and match the 8/16-angle isometric proof sheet.
- `materialLighting`: confirm readable top-vs-side value hierarchy and crisp lighting response across rotated turntable views.
