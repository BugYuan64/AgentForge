# Impact Frame & VFX Timing Reference (Clean-Room)

Timing, particle lifecycle, and smear specifications for `style-anime-sakuga-vfx` in Remotion `video-code`.

## 1. Stateless Normalized Particle Clock

Never mutate particle arrays between frames (breaks parallel Remotion seeking). Define every emitter deterministically:

```ts
export interface SakugaParticleSpec {
  spawnFrame: number;
  lifeFrames: number;
  angleRad: number;
  speedPx: number;
  sizePx: number;
  layer: "back" | "front";
  kind: "streak" | "puff" | "spark" | "ring";
  seed: number;
}

export function evalParticle(p: SakugaParticleSpec, frame: number) {
  const age = (frame - p.spawnFrame) / p.lifeFrames;
  if (age < 0 || age > 1) return null;
  const easeOut = 1 - Math.pow(1 - age, 3);
  const travel = p.speedPx * easeOut;
  const fade = p.kind === "spark" ? Math.sin(Math.PI * age) : 1 - Math.pow(age, 1.8);
  return {
    age,
    x: Math.cos(p.angleRad) * travel,
    y: Math.sin(p.angleRad) * travel,
    scale: p.kind === "ring" ? 0.35 + easeOut * 1.45 : 1 - age * 0.45,
    alpha: Math.max(0, fade),
  };
}
```

## 2. Frame-Budget Table (24 fps / 30 fps)

| Beat Phase | 24 fps | 30 fps | Squash / Scale | Background Contrast |
| --- | ---: | ---: | --- | --- |
| Anticipation | `2–4 f` | `3–5 f` | Compress `0.78×` on travel axis, `1.28×` transverse | Dim `10–20%`, inward lines |
| Impact / Hitstop | `1–2 f` | `1–2 f` | Hold contact pose; sharp flash/invert | Binary ink/cream or accent clash |
| Overshoot Peak | `3–5 f` | `4–6 f` | Stretch `1.22×` along travel axis, smear arc | Radial speedlines peak |
| Damped Rebound | `6–12 f` | `8–15 f` | Damped spring settle to `1.0×` | Smoke puffs expand & clear |
| Calm Recovery Hold | `12+ f` | `15+ f` | Micro-breath `±1.5%` | Clean figure-ground polarity |

## 3. Tapered Ink Smear & Speedline Construction

- Draw slash/motion smears as closed polygons swept along a quadratic Bezier spine: thick mid-body tapering to razor points at head and tail, filled with flat high-contrast accent plus a crisp inner core highlight.
- Radiate speedlines from the focal impact point `(cx, cy)` with an explicit clear inner radius (`>= 18–26%` of frame width) so hero silhouettes and faces remain unobstructed.
- Keep `CameraKeyframeRig` shake amplitudes short (`4–7 frames`, decaying as `amp * (1 - t)^2`) and never obscure subtitle safe space (`y = 855..1080`).

## 4. Dual-Pass Atlas / Cell Option

When a UI control or icon plays a complex multi-frame burst inside a shot, arrange hand-authored SVG/Canvas pose frames on a fixed integer grid (e.g., 8 columns) and step frame index deterministically via `Math.min(frames.length - 1, Math.floor((frame - startFrame) * (stepFps / fps)))`.
