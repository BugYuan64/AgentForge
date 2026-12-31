# Codex Ink-to-Solid Rig Reference (Clean-Room)

Shader, line-reveal, and deterministic kinematics patterns for `style-parchment-mechanical-codex`.

## 1. Shared Pose & Split-Plane Shader

Attach identical parent transforms to solid mesh and sibling ink-edge mesh (`THREE.LineSegments` built from `EdgesGeometry(geom, creaseAngleDeg)` with subtle `depthBias` / `renderOrder`). Clip or blend both in fragment space using a single uniform `uSplitX` in screen UV `[0..1]`:

```glsl
// Solid PBR material: discard or blend parchment tone left of split
float isSolid = smoothstep(uSplitX - 0.004, uSplitX + 0.004, vScreenUv.x);
gl_FragColor.rgb = mix(parchmentSketchColor, shadedPbrColor, isSolid);

// Optional crisp divider hairline
float lineDist = abs(vScreenUv.x - uSplitX);
if (lineDist < 0.0018) gl_FragColor.rgb = vec3(0.24, 0.16, 0.10);
```

Using one shared pose hierarchy guarantees zero parallax slip between sketch lines and solid hardware during orbit and crank rotation.

## 2. Progressive Line & Cross-Hatch Reveal Timing

For each part with reveal window `[t0, t1]` (`u = clamp((t - t0) / (t1 - t0), 0, 1)`):

- **Ink stroke trace (`u: 0.0 → 1.0`)**: grow visible line-segment arc length (`vArcDist <= u * totalLen`) with a subtle drafting-nib cursor dot at the active front.
- **Cross-hatch fill (`u: 0.45 → 1.0`)**: keep fills invisible until `u >= 0.45`, then ramp hatch opacity smoothly `smoothstep(0.45, 1.0, u)` so drawings read like a draftsperson finishing outline before shading.

## 3. Tabulated 1/120 s Mechanism Integration (Deterministic Scrubbing)

When speed varies over time (e.g., crank acceleration, spring escapement), pre-integrate angular phase once into a lookup table at `DT = 1 / 120`:

```ts
export function bakePhaseTable(durationSec: number, omegaAt: (t: number) => number, dt = 1 / 120) {
  const count = Math.ceil(durationSec / dt) + 1;
  const table = new Float32Array(count);
  for (let i = 1; i < count; i++) {
    const t = (i - 0.5) * dt;
    table[i] = table[i - 1]! + omegaAt(t) * dt;
  }
  return (tSec: number) => {
    const f = Math.max(0, Math.min(count - 1.001, tSec / dt));
    const idx = Math.floor(f);
    const frac = f - idx;
    return table[idx]! + (table[idx + 1]! - table[idx]!) * frac;
  };
}
```

This makes `window.__SHOWCASE__.setTime(t)` exact regardless of browser frame rate or seek order.

## 4. Recommended `palette` Tokens

| Role | Suggested Hex | Notes |
| --- | --- | --- |
| Aged parchment ground | `#EAE0C8` | Matte, low-contrast subtle paper grain |
| Sepia drafting ink | `#3A2A1D` | Warm dark umber, never harsh `#000000` |
| Construction guide lines | `#7A634C` | Thinner stroke, `0.45` alpha |
| Aged oiled walnut / oak | `#5E4028` | Roughness `0.58–0.72` |
| Burnished brass bushing | `#B88B44` | Metalness `0.9`, roughness `0.26–0.38` |
| Forged dark iron strap | `#2E3033` | Metalness `0.85`, roughness `0.48–0.62` |
