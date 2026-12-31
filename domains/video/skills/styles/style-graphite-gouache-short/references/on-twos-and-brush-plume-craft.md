# On-Twos Timing & Brush Plume Craft (Clean-Room Reference)

Deterministic Canvas 2D recipes for `style-graphite-gouache-short` inside Remotion `video-code`.

## 1. Dual-Clock Helper (12 fps Acting × Smooth Camera)

```ts
export function getDualClocks(frame: number, fps: number, actFps = 12) {
  const tContinuous = frame / fps;
  const actStep = Math.floor(tContinuous * actFps);
  const tStepped = actStep / actFps;
  return { tContinuous, tStepped, actStep };
}
```

Use `tContinuous` for `ProceduralCamera2D` pans, zoom drifts, falling rain/snow, and parallax clouds. Use `tStepped` and `actStep` for character limb poses, facial expressions, and subtle boiling line seeds (`seed = partId * 97 + (actStep % 3)` creates a classic 3-drawing boil loop that never stutters chaotically).

## 2. Pressure-Varied Graphite Stroke

```ts
export function drawGraphiteLine(
  ctx: CanvasRenderingContext2D,
  x0: number, y0: number, x1: number, y1: number,
  options: { seed: number; baseWidth: number; color: string; segments?: number },
) {
  const n = options.segments ?? 10;
  const dx = x1 - x0;
  const dy = y1 - y0;
  const len = Math.max(1, Math.hypot(dx, dy));
  const nx = -dy / len;
  const ny = dx / len;
  ctx.strokeStyle = options.color;
  ctx.lineCap = "round";
  for (let i = 0; i < n; i++) {
    const u0 = i / n;
    const u1 = (i + 1) / n;
    const pressure = Math.sin(Math.PI * (u0 + 0.5 / n));
    const jit0 = (hash1(options.seed + i * 13) - 0.5) * 1.6;
    const jit1 = (hash1(options.seed + (i + 1) * 13) - 0.5) * 1.6;
    ctx.lineWidth = options.baseWidth * (0.6 + 0.65 * pressure);
    ctx.beginPath();
    ctx.moveTo(x0 + dx * u0 + nx * jit0, y0 + dy * u0 + ny * jit0);
    ctx.lineTo(x0 + dx * u1 + nx * jit1, y0 + dy * u1 + ny * jit1);
    ctx.stroke();
  }
}
```

## 3. Offscreen Gouache Backdrop Cache

Always cache static multi-layer wash painting per `(width, height, seed)`:

- Allocate an offscreen `<canvas>` once (guard with `typeof document !== "undefined"`).
- Layer base paper color, broad soft radial pigment blooms (`alpha 0.08–0.18`), dry-brush horizontal strokes, and subtle tooth speckles.
- Draw the cached bitmap onto `LayeredDepthCanvas` with a single `ctx.drawImage(...)` per frame.

## 4. Painterly Energy / Smoke Plume Along Curved Spine

1. Sample spine points `P(s)` for `s in [0, 1]` with local unit tangent `T(s)` and normal `N(s)`.
2. At seeded intervals, emit short tapered brush strokes oriented along `T(s)` perturbed by low-frequency angle noise `±0.22 rad`, widening with `s` and fading radially from the core.
3. Layer drifting embers/sparks parameterized by seeded `(lifeFrames, phaseOffset, driftX, driftY)` with opacity `Math.sin(Math.PI * normalizedLife)` so particles bloom smoothly and vanish completely before wrapping.

## 5. Coupled Locomotion Rule

Drive wheels, pedals, footsteps, scarf lag, and dust puffs from one exported `sampleTravelState(t)` function returning `{ x, y, speed, wheelAngle, stridePhase }`. When cutting from a wide tracking shot to a close-up insert, start the next shot's travel curve from the previous shot's exit state so physics feel continuous.
