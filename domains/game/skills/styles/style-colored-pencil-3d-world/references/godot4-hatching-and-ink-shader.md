# Godot 4 Hatching & Anti-Crawl Ink Shader Reference (Clean-Room)

Compact Godot 4 `.gdshader` patterns for `style-colored-pencil-3d-world`.

## 1. Alternating-Stroke LOD Hatching (`spatial`)

```glsl
shader_type spatial;
render_mode diffuse_toon, specular_disabled;

uniform vec4 albedo_tint : source_color = vec4(0.86, 0.80, 0.68, 1.0);
uniform vec4 ink_tint : source_color = vec4(0.20, 0.16, 0.14, 1.0);
uniform float hatch_freq = 28.0;
uniform float lod_start = 18.0;
uniform float lod_end = 75.0;

void light() {
    float ndl = max(dot(NORMAL, LIGHT), 0.0) * ATTENUATION;
    float q = floor(ndl * 3.0 + 0.5) / 3.0;
    float cam_dist = length(VERTEX);
    float lod_fade = clamp((cam_dist - lod_start) / max(1.0, lod_end - lod_start), 0.0, 1.0);

    float coord = (SCREEN_UV.x * 1.1 + SCREEN_UV.y) * hatch_freq;
    float stroke_idx = floor(coord);
    float frac = fract(coord);
    float keep_stroke = 1.0 - mod(stroke_idx, 2.0) * smoothstep(0.2, 0.95, lod_fade);
    float line = step(frac, 0.38) * keep_stroke;

    float shadow_mask = clamp((0.68 - q) * 1.8, 0.0, 1.0);
    vec3 lit = mix(albedo_tint.rgb, ink_tint.rgb, line * shadow_mask * 0.55);
    DIFFUSE_LIGHT += lit * LIGHT_COLOR * max(q, 0.22);
}
```

For moving close-up props, swap `SCREEN_UV` for triplanar world coordinates or mesh UVs so strokes stay pinned to the painted object.

## 2. World-Space Wobble & Relative Depth Crease Rule

In a screen-space post-pass reading `depth_texture` (with `hint_depth_texture`):

1. Linearize center depth `d0` and 4-neighbor depths `dN, dS, dE, dW` using `INV_PROJECTION_MATRIX`.
2. Compute relative crease delta: `float crease = abs(d0 - 0.25 * (dN + dS + dE + dW)) / max(d0, 0.001);`
3. Perturb lookup coordinates gently using world-space position hash/noise (`world_pos * 2.5`) rather than raw `SCREEN_UV` so inked wobbles remain anchored on edges as the camera orbits.
4. Assign stable per-object `ink_id` via `INSTANCE_CUSTOM.x` (mapped to small depth offset `±0.0005 * ink_id`) so overlapping beams and rooftops never z-fight or shimmer.

## 3. Slope / Elevation / Path Terrain Mask Helper

```glsl
float slope = 1.0 - clamp(world_normal.y, 0.0, 1.0);
float road_mask = (1.0 - smoothstep(road_half_width, road_half_width + 1.2, road_dist))
                * (1.0 - smoothstep(0.55, 0.80, slope));
float cliff_mask = smoothstep(0.35, 0.62, slope);
float snow_mask = smoothstep(snow_line - 2.0, snow_line + 3.0, world_height)
                * (1.0 - smoothstep(0.50, 0.72, slope));
```

## 4. Paper-Tooth Readability Floor

Multiply subtle matte paper grain (`±4–7%` value variation) strictly across low-frequency world surfaces; keep HUD labels, enemy telegraphs, and interaction prompts on clean local contrast plates.
