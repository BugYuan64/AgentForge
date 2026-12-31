# Godot 4 Coastal Ocean & Caustics Reference (Clean-Room)

Shader and GDScript synchronization patterns for `style-spectral-ocean-coastal`.

## 1. Three-Cascade Wave Summation (Shared Shader + GDScript)

Mirror identical directional wave amplitudes/frequencies in a single `OceanParams` resource so buoyancy and mesh match:

| Cascade | Wavelength | Role | Foam Contribution |
| --- | ---: | --- | --- |
| Broad swell | `~180 m` (or scaled to world) | Silhouettes, buoyancy pitch/roll | Low |
| Mid chop | `~28 m` | Readable motion & glint breakup | Medium |
| Fine crests | `~4.5 m` | Specular detail & ripple sparkle | High on sharp crests |

Shoreline foam mask uses `signed_shore_dist = terrain_height - water_level` (blended with shared wave phase):
`float shore_foam = (1.0 - smoothstep(-2.4, 0.3, signed_shore_dist)) * (0.45 + 0.55 * wave_crest);`

## 2. Camera Waterline Meniscus Blend

```glsl
// signed_water_dist computed from camera world Y minus shared wave_height(cam_xz, TIME)
float above_mix = smoothstep(-0.075, 0.075, signed_water_dist);
float meniscus = exp(-26.0 * abs(signed_water_dist));
vec3 rgb = mix(submerged_col, surface_col, above_mix);
rgb = mix(rgb, meniscus_tint, meniscus * 0.5);
```

## 3. Per-Channel Extinction & Shimmer-Free Caustics

```glsl
vec3 ext = vec3(0.40, 0.11, 0.05) * turbidity;
vec3 transmittance = exp(-ext * max(view_depth, 0.0));
vec3 submerged = mix(deep_scatter_col, albedo_lit, transmittance);

vec2 uv_a = world_pos.xz * 0.09 + vec2(TIME * 0.04, -TIME * 0.025);
vec2 uv_b = (mat2(vec2(0.8, -0.6), vec2(0.6, 0.8)) * world_pos.xz) * 0.13 + vec2(-TIME * 0.03, TIME * 0.035);
float mip_bias = clamp(log2(max(1.0, view_depth * 0.15)), 0.0, 3.5);
float caustic = min(textureLod(caustic_tex, uv_a, mip_bias).r, textureLod(caustic_tex, uv_b, mip_bias).r);
submerged += caustic_color * caustic * exp(-water_depth * 0.08) * 0.65;
```

## 4. Per-Instance Staggered LOD Helper (GDScript)

```gdscript
var h := float(abs(hash(Vector2i(cell_x, cell_z) * 31 + instance_idx)) % 1000) / 1000.0
var jitter := 1.0 + (h * 2.0 - 1.0) * 0.13 # ±13%
node.visibility_range_begin = base_begin * jitter
node.visibility_range_end = base_end * jitter
node.visibility_range_fade_mode = GeometryInstance3D.VISIBILITY_RANGE_FADE_SELF
```

Note: keep collision shapes enabled strictly by gameplay proximity, never tied to visual LOD fade jitter.
