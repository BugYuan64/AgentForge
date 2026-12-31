# Sprite-Stack Sheet & Atlas Spec (Clean-Room Reference)

Strip format, carving logic, and downstream Godot/Remotion contract for `style-sprite-stack-isometric`.

## 1. Canonical Horizontal Strip Specification

- **Filename convention**:
  - Color albedo strip: `<asset>_stack_color.png` — dimensions `(N * W) × W`, RGBA PNG, `alpha` strictly `0` or `255`.
  - Optional normal strip: `<asset>_stack_normal.png` — exact same `(N * W) × W`, tangent/world XYZ encoded as `(n * 0.5 + 0.5) * 255`.
  - Optional emissive strip: `<asset>_stack_emissive.png` — exact same `(N * W) × W`, black background with glowing masks only.
- **Slice order**: left-to-right from `layer = 0` (bottom/ground contact) to `layer = N - 1` (highest voxel).
- **Safe margin**: leave at least `1–2 px` transparent padding inside every `W × W` cell so rotation never clips outer corners when offset by `1 px` per layer.

## 2. Four-View Silhouette Carving Rule

For integer voxel `(x, y, z)` where `x in [0, W-1]`, `z in [0, W-1]`, `y in [0, N-1]`:

```ts
const occupied =
  topMask[z][x] &&
  frontMask[y][x] &&
  backMask[y][W - 1 - x] &&
  sideMask[y][z];
```

After carving:
1. Run a quick 6-neighbor connectivity pass from ground layer `y = 0` to flag unintended floating voxels.
2. Derive subtle vertical height shading (`0.84 + 0.16 * (y / Math.max(1, N - 1))`) and optional exposed-top highlight.
3. Compute approximate surface normals from the 3D occupancy gradient (`gx, gy, gz` over `[-1, 0, +1]` neighbors) and normalize into `(r, g, b)` for `<asset>_stack_normal.png`.

## 3. Software Preview / Proof-Sheet Renderer (Canvas 2D)

```js
ctx.imageSmoothingEnabled = false;
for (let layer = 0; layer < N; layer++) {
  ctx.save();
  ctx.translate(cx, Math.round(cy - layer * layerStepPx));
  ctx.rotate(angleRad);
  ctx.drawImage(stripImg, layer * W, 0, W, W, -W / 2, -W / 2, W, W);
  ctx.restore();
}
```

Render an 8-angle (`0°..315°` step `45°`) or 16-angle (`step 22.5°`) proof sheet onto one clean neutral card for `image_qc_and_handoff(action="visual_review")`, verifying silhouette continuity before calling `image_qc_and_handoff(action="export_handoff")`.

## 4. Downstream Integration Notes

- **Godot 4 (`game`)**: set texture filter to `Nearest` (never `Linear`), draw stacked `Sprite2D` nodes (or a custom shader loop) rotated identically with vertical offset `-layer * layer_step_px`, sampling normal/emissive strips synchronously.
- **Remotion (`video`)**: draw onto a low-res offscreen logical buffer with `imageSmoothingEnabled = false`, then integer-blit onto the 1080p frame.
