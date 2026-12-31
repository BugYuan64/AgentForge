# Underwater Extinction & Bioluminescence Reference (Clean-Room)

Optical shaders and spatial-grid synchronization recipes for `style-bioluminescent-aquatic-diorama`.

## 1. Per-Channel Beer-Lambert Water Attenuation

```glsl
// Red attenuates fastest; blue penetrates deepest.
vec3 extinction = vec3(0.42, 0.12, 0.055) * uTurbidity;
vec3 transmittance = exp(-extinction * max(waterDistance, 0.0));
vec3 finalColor = mix(uDeepScatterColor, surfaceColor, transmittance);
```

Keep `uDeepScatterColor` calibrated to the depth zone (bright turquoise in shallow reefs → deep indigo-teal in twilight → near-abyssal slate-blue `#030811` near deep vents picked out by warm/cool practical lamps).

## 2. Shared Waterline Meniscus Blend

```glsl
// signedDist > 0 above surface, < 0 submerged
float airMix = smoothstep(-0.075, 0.075, signedWaterDistance);
float meniscus = exp(-26.0 * abs(signedWaterDistance));
vec3 viewRgb = mix(underwaterRgb, aboveWaterRgb, airMix);
viewRgb = mix(viewRgb, uMeniscusTint, meniscus * 0.55);
```

Always sample `signedWaterDistance` from the exact same wave-height function used by the water vertex shader so mesh crests and lens meniscus never separate.

## 3. Dual-Layer Caustics (Shimmer-Free)

- Project two copies of a seamless tileable Voronoi/wave caustic texture onto world `(xz)` at rotated angles (e.g., `0°` and `37°`) and differing scales (`1.0` and `0.63`), scrolling slowly in non-parallel directions.
- Combine via `min(c1, c2) * 1.4` or `c1 * c2 * 2.2` to form sharp bright web filaments.
- Attenuate intensity exponentially with depth below surface and bias mip level from screen derivative (`fwidth` / pixel footprint) to avoid distant aliasing sparkle.

## 4. Spatial-Grid Coupled Firefly / Plankton Oscillators

Avoid `O(N²)` all-pairs comparisons for `500–1600` glowing particles:

1. Bucket each particle into a uniform grid cell (`cellSize ≈ 1.3` world units).
2. Accumulate `(sumSin, sumCos)` per cell and once globally.
3. For each particle, steer phase velocity `dθ/dt = omega_i + K * (0.72 * localPull + 0.28 * globalPull)`, yielding traveling organic wave pulses across branches without stalling frame time.
4. Mirror additive glow sprites into the water plane at `y' = 2 * tideY - y`, clipping strictly against the cutaway water bounds so reflections never bleed over dry soil cross-sections.

## 5. Ripple Solver Fallback Discipline

When initializing a `256×256` ping-pong float ripple target, probe `EXT_color_buffer_float` / WebGL2 capability first; automatically fall back to a sum of 4–6 analytic damped radial ripples (`amp * sin(k*r - w*t) * exp(-d*r)`) so software WebGL2 captures always succeed cleanly.
