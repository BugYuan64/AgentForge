# Jelly Transmission & Volume Squash Reference (Clean-Room)

Optical shaders and soft-body deformation formulas for `style-translucent-jelly-diorama`.

## 1. Volume-Preserving Deformation Formulas

### Vertical Squash & Stretch (Bouncing / Poking)

```ts
// s > 0 is vertical scale; s = 0.72 compresses vertically while expanding sides to preserve volume.
export function verticalSquashScale(s: number): [number, number, number] {
  const clamped = Math.max(0.45, Math.min(1.65, s));
  const radial = 1 / Math.sqrt(clamped);
  return [radial, clamped, radial];
}
```

### Anisotropic Stretch (Dragging / Lateral Skew)

```ts
// Product exp(q) * exp(-q/2 + o) * exp(-q/2 - o) === exp(0) === 1.0 exactly.
export function expVolumeScale(q: number, o = 0): [number, number, number] {
  return [Math.exp(-q * 0.5 + o), Math.exp(q), Math.exp(-q * 0.5 - o)];
}
```

### Plastic Press Dent Redistribution

For deformable squishy shells, estimate weighted displaced volume `dV` inside the touch kernel, redistribute a clamped fraction into an outer collar ring, and scale radial vertex displacements by `Math.cbrt(1 + localVolumeDelta)`. Decay transient drag lag by `Math.exp(-dt / 0.088)` toward the stored resting dent state.

## 2. Depth-Based Thickness & Beer-Lambert Absorption (WebGL2)

1. Pass A: render opaque interior props + cyclorama into `opaqueTex` + `opaqueDepth`.
2. Pass B: render jelly shell back faces (`THREE.BackSide`) to obtain `backDist`.
3. Pass C: render jelly shell front faces:
   ```glsl
   float minFar = min(backDist, opaqueDist);
   float thickness = max(0.0, minFar - frontDist);
   vec2 refrUv = clamp(screenUv + normalView.xy * (0.018 + 0.03 * thickness), 0.002, 0.998);
   vec3 behind = texture2D(uOpaqueColor, refrUv).rgb;
   vec3 transmit = exp(-uAbsorptionRgb * thickness); // e.g. citrus/mint/berry extinction
   float fresnel = pow(1.0 - max(dot(N, V), 0.0), 4.0);
   vec3 color = behind * transmit + uRimColor * fresnel * 0.35 + specularHighlight;
   ```
Keep `uAbsorptionRgb` strong on complementary channels (e.g., for warm amber jelly absorb blue strongly, slightly absorb green, minimally absorb red).

## 3. Fixed-Step 1/120 s Damped Spring Accumulator

```ts
const FIXED_DT = 1 / 120;
// Clamp frame dt <= 0.05s to prevent spiral instability on tab resume
let acc = Math.min(0.05, dt);
while (acc >= FIXED_DT) {
  const force = k * (target - q) - c * vel;
  vel += force * FIXED_DT;
  q += vel * FIXED_DT;
  acc -= FIXED_DT;
}
```

## 4. Height-Attenuated Three-Shadow Stack

| Shadow Layer | Vertical Falloff | Tint & Purpose |
| --- | --- | --- |
| Tight contact AO | `exp(-height * 9.0)` | Anchors object solidly on floor plane |
| Soft directional shadow | `1.0 / (1.0 + height * 0.7)` | Expands slightly & softens with elevation |
| Tinted transmission glow | `exp(-height * 2.2)` | Projects subtle complementary gel color onto sweep |
