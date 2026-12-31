# Terminal Timeline & Callout Spec (Clean-Room Reference)

Deterministic choreography math for `style-scifi-archive-terminal` inside Remotion `video-code`.

## 1. Monotone Cubic Hermite Curve (Zero Overshoot)

For precision sliding drawers, scanner lock-ons, and camera/explosion sweeps, clamp tangents where adjacent secant slopes reverse or go flat so curves never ring past their target values:

```ts
export interface Knot { t: number; v: number }

export function evalMonotoneHermite(knots: readonly Knot[], t: number): number {
  const n = knots.length;
  if (n === 0) return 0;
  if (t <= knots[0]!.t) return knots[0]!.v;
  if (t >= knots[n - 1]!.t) return knots[n - 1]!.v;
  const d: number[] = [];
  for (let i = 0; i < n - 1; i++) {
    d.push((knots[i + 1]!.v - knots[i]!.v) / Math.max(1e-6, knots[i + 1]!.t - knots[i]!.t));
  }
  const m = new Array<number>(n).fill(0);
  for (let i = 1; i < n - 1; i++) {
    if (d[i - 1]! * d[i]! > 0) m[i] = 0.5 * (d[i - 1]! + d[i]!);
  }
  let idx = 0;
  while (idx < n - 2 && t > knots[idx + 1]!.t) idx++;
  const h = Math.max(1e-6, knots[idx + 1]!.t - knots[idx]!.t);
  const s = (t - knots[idx]!.t) / h;
  const s2 = s * s;
  const s3 = s2 * s;
  return (
    (2 * s3 - 3 * s2 + 1) * knots[idx]!.v +
    (s3 - 2 * s2 + s) * h * m[idx]! +
    (-2 * s3 + 3 * s2) * knots[idx + 1]!.v +
    (s3 - s2) * h * m[idx + 1]!
  );
}
```

## 2. Two-End Closing Diagonal Scanner

Anchor start `A_world` and end `B_world` on the 3D bounding diagonal, project to screen `(ax, ay)` and `(bx, by)`, then draw two closing strokes during lock-on progress `g in [0, 1]`:

- Segment 1: `u in [0, g / 2]`
- Segment 2: `u in [1 - g / 2, 1]`

When `g === 1`, hold briefly (`4–6 frames`), trigger the top-down clarity wipe (`clarityY = mix(panelTop, panelBottom, ease)`), and slide off horizontal cover masks on each dossier row where `clarityY >= rowTop` with a `2–3 frame` stagger per field.

## 3. 3D-to-Screen SVG Leader Callout

1. Transform part anchor from local coordinates → world coordinates → normalized device coordinates via active camera matrix.
2. Convert NDC to pixel `(sx, sy)` inside the 1920×1080 canvas.
3. Place label shelf cleanly on the nearest uncluttered outer rail (`x = 120` left or `x = 1520` right), sorting labels vertically with minimum `56 px` spacing so boxes never collide.
4. Draw a `1.5 px` hairline SVG polyline: anchor dot → `45°` elbow → horizontal shelf under label.

## 4. Single-Oscillator Rim & Readout Coupling

```ts
export function sampleTelemetryOscillator(tSec: number, omega = 2.4) {
  const p = (Math.sin(omega * tSec) + 1) * 0.5; // 0..1
  return {
    p,
    rimIntensity: 1.4 + 1.1 * p,
    readoutValue: (48.2 + 1.3 * p).toFixed(1),
  };
}
```

Keep copy factual and approved verbatim; label synthetic demo readouts clearly as illustrative when no real sensor data is supplied.
