# AABB Explode & Callout Parity Reference (Clean-Room)

Implementation formulas for `style-exploded-engineering-cutaway` in Blender and Three.js WebGL2 (`window.__SHOWCASE__`).

## 1. Camera-Plane AABB Row-Packing (For 20–350 Part Assemblies)

When linear radial explosion leaves tiny screws buried behind large housings:

1. Compute each part mesh's world-space AABB (`min`, `max`, 8 corners) in the assembled state.
2. Transform all 8 corners into the camera's right/up basis `(u, v)` at the target `full_exploded` viewpoint.
3. Compute each part's 2D bounding rect `(w_i, h_i)` plus minimum margin pad (`max(0.06 * avgSize, minGap)`).
4. Sort rects by descending height and shelf/row-pack them into a balanced target aspect ratio (`~1.55:1` for 16:9 viewports).
5. Unproject each cell center back into world coordinates along the view plane to obtain `explodedOffset[partId]`.

## 2. Two-Stage Explode Curve & Pedestal Fade

```ts
function smoothstep(a: number, b: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
}

// p in [0..1]
export function computeExplodeWeights(p: number) {
  return {
    axialSeparation: smoothstep(0.0, 0.55, p),
    gridSpread: smoothstep(0.40, 1.0, p),
    pedestalOpacity: 1.0 - smoothstep(0.25, 0.50, p),
  };
}
```

Interpolate camera target, distance, and explode slider via frame-rate-independent exponential smoothing:
`state += (target - state) * (1 - Math.exp(-7 * dt))`.

## 3. Bounding-Box Scale Normalization

Always scale imported assemblies relative to their longest dimension before positioning studio lights or shadow cameras:

```ts
const size = box.getSize(new THREE.Vector3());
const maxDim = Math.max(size.x, size.y, size.z, 1e-4);
const scale = targetSize / maxDim; // e.g., targetSize = 3.45
root.scale.setScalar(scale);
```

## 4. 3D-Anchor to SVG Leader Callouts

1. Compute the live anchor point in local part coordinates → `part.localToWorld(v)` → `v.project(camera)`.
2. Cull labels behind the camera (`v.z < -1 || v.z > 1`) or clipped outside the viewport.
3. Route elbow polylines into left/right rail columns sorted by `screenY` with `>= 42 px` vertical spacing so text boxes never overlap even during active orbit or explode drags.
4. Bind a single `activePartId` across 3D highlight emissive, inspector note, legend pill, and SVG callout stroke so UI and viewport stay synchronized.

## 5. Required `window.__SHOWCASE__` Presets

- `assembled`: `explode = 0`, grounded hero ¾ angle, pedestal visible.
- `mid_explode`: `explode = 0.5`, cutaway/axial reveal showing internal interfaces.
- `full_exploded`: `explode = 1.0`, full packed grid or separated axial spread, zero part overlap.
