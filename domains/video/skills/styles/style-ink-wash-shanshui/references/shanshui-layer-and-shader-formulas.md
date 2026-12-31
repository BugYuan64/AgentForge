# Shanshui Layer & Shader Formulas (Clean-Room Reference)

Reference math for `shots/_shared/<world>.tsx` under `style-ink-wash-shanshui`.

## 1. Multi-Harmonic Ridge Generator

Never use single-sine hills or raw polygons. Sum 4–6 seeded harmonics with gentle ridge sharpening:

```ts
export function sampleRidgeY(u: number, seed: number, baseY: number, amp: number): number {
  const s = (n: number) => Math.sin(u * n * Math.PI * 2 + seededPhase(seed, n));
  const raw = 0.50 * s(1.0) + 0.24 * s(2.3) + 0.13 * s(4.7) + 0.08 * s(9.1) + 0.05 * s(17.3);
  const ridged = Math.sign(raw) * Math.pow(Math.abs(raw), 0.85);
  return baseY - (ridged * 0.5 + 0.5) * amp;
}
```

Apply an edge-darker wet-ink rim (`2–3 px` soft dark stroke along the upper crest) and fade the base alpha to `0` across the lower 30–45% of each layer to dissolve mountain feet into valley cloud.

## 2. World-Space Noise-Frayed Palette Front

Use a radial or directional world-space front so transitioning from monochrome ink to mineral blue-green (or twilight splashed gold) clings physically to terrain geometry during camera travel:

```ts
function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

export function samplePaletteMix(
  worldX: number,
  worldZ: number,
  frontRadius: number,
  edgeWidth: number,
  worldNoise: number,
): number {
  const dist = Math.hypot(worldX, worldZ);
  return smoothstep(-1, 1, (frontRadius - dist - worldNoise * edgeWidth) / edgeWidth);
}
```

Evaluate `worldNoise` from `(worldX, worldZ)`—never screen `(px, py)`—so the bleed border remains anchored as the camera pans.

## 3. Depth-Plane Speed & Atmospheric Schedule

| Layer | `depth` | Atmospheric Tint | Ink Opacity | Detail Density |
| --- | ---: | --- | ---: | --- |
| Distant sky & washed sun/moon | `0.10` | Paper base (`#F0EADF` or `#1A222B`) | `0.25–0.45` | Soft radial bleed only |
| Far horizon peaks (2 tiers) | `0.25–0.38` | Desaturated cool mist | `0.35–0.55` | Smooth crests, zero brush specks |
| Midground mineral peaks | `0.55–0.70` | Ink + malachite/azurite wash | `0.65–0.85` | Ridge strokes + altitude mist |
| Hero pavilion / bridge / boat | `1.00` | Warm focal contrast / deep soot ink | `0.95–1.00` | Crisp eaves, vertical water mirror |
| Foreground pine bough / drifting mist | `1.20–1.30` | Deep ink silhouette or translucent veil | `0.40–0.85` | Occasional frame-edge anchor |

## 4. Twist-Clamped Parallel-Transport Frame (Silk / Ribbon / Flowing Cloud)

To avoid sudden 180° flips on 3D or projected spline carriers (ribbons, dragons, cloud streams):

1. Compute unit tangent `T[i]` along uniform arc-length samples.
2. Propagate previous normal `N[i-1]` by projecting out `dot(N[i-1], T[i]) * T[i]` and normalizing.
3. Clamp per-step roll delta (e.g., `<= 0.08 rad`) around `T[i]`, then compute `B[i] = cross(T[i], N[i])`.
4. Taper cross-section width smoothly at head and tail; never use a fixed world-up vector when `|dot(T, up)| > 0.96`.

## 5. Arch Curve & Bridge Placement

For curved stone/jade bridges or sweeping architectural decks between endpoints `A` and `B`, add parabolic arch lift `4 * u * (1 - u) * archHeight` for `u in [0, 1]` and align balustrade posts along the local curve normal.
