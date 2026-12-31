# Godot 4 Voxel Crowd & Tilt-Shift Reference (Clean-Room)

Implementation patterns for `style-voxel-miniature-action` in Godot 4.x.

## 1. `MultiMeshInstance3D` Crowd Telegraph Layout

Allocate `use_custom_data = true` and `use_colors = true` on shared voxel body/weapon `MultiMesh` resources:

| Channel | Meaning | Shader Usage |
| --- | --- | --- |
| `INSTANCE_COLOR.rgb` | Faction / squad tint | Palette remap in `fragment()` |
| `INSTANCE_CUSTOM.r` | Animation phase (`0..1`) | Subtle bob/march stride in `vertex()` |
| `INSTANCE_CUSTOM.g` | Telegraph wind-up (`0..1`) | Bright amber/crimson rim + emissive glint |
| `INSTANCE_CUSTOM.b` | Hit-flash (`0..1`) | Crisp white/warm flash decay over `4–6` ticks |
| `INSTANCE_CUSTOM.a` | Alive/spawn scale (`0..1`) | Zero-cost pop-in / knockback fade |

Keep one `MultiMesh` for bodies and a paired one for weapons/props so a single draw batch drives `100+` animated crowd units effortlessly.

## 2. Unified 60 Hz Action Event Table

```gdscript
const ATTACK_EVENTS := {
    "slash_heavy": [
        {"tick": 0,  "kind": "telegraph", "sfx": "windup"},
        {"tick": 14, "kind": "hitbox_on", "radius": 2.4},
        {"tick": 15, "kind": "cam_punch", "amp": 0.25, "hitstop": 3},
        {"tick": 15, "kind": "sfx",       "sfx": "slash_impact"},
        {"tick": 21, "kind": "hitbox_off"},
        {"tick": 34, "kind": "recover_end"},
    ],
}
```

Increment `attack_tick` strictly inside `_physics_process` (`60 Hz`), and reset deterministic RNG seed when starting a new run or test capture so replay verification is repeatable.

## 3. Combat-Weighted Director Camera

```gdscript
var desired := player.global_position * 0.55 + threat_centroid * 0.45
if boss_active:
    desired = desired.lerp(boss.global_position, 0.22)
_smooth_a = _smooth_a.lerp(desired, 1.0 - exp(-5.0 * delta))
_smooth_b = _smooth_b.lerp(_smooth_a, 1.0 - exp(-3.5 * delta))
```

For orthographic miniature views, snap `_smooth_b` along the camera right/up basis to `units_per_pixel = ortho_size / float(viewport_height)` before assigning `camera.global_position`, carrying the fractional remainder out of edge pixel crawls.

## 4. Tilt-Shift & Highlight-Tinted Bloom Balance

- Keep `CameraAttributesPractical.dof_blur_near_distance` and `dof_blur_far_distance` wide enough (`>= 40–60%` of combat arena depth sharp) so only top/bottom miniature borders soften.
- Keep `WorldEnvironment` `glow_bloom <= 0.18` and `glow_hdr_threshold >= 1.05` so bright voxel sparks tint locally without washing out dark armor silhouettes.
- Optional subtle screen-space `4×4` Bayer ordered dither (`±1/64` amplitude) reinforces crisp retro-miniature grit while preventing gradient banding in ground mist.
