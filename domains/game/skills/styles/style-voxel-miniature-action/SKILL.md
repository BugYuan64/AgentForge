---
name: style-voxel-miniature-action
description: Build high-density voxel miniature action and tactical battlefield games in Godot 4 using MultiMeshInstance3D crowd batching, synchronized 60 Hz frame timelines, attack-telegraph glints, combat-weighted cameras, and tilt-shift depth mist.
domain: game
kind: style
targetRoles: [director, worker, visual_reviewer]
loadPolicy: on_demand
styleKeywords: ["voxel miniature action", "voxel musou", "tilt-shift voxel 3d", "体素微缩动作", "体素无双", "移轴微缩战场", "体素动作游戏"]
---

# Voxel Miniature Action · 体素微缩战场动作

Deliver crisp crowd-scale voxel combat and miniature diorama battlefields in Godot 4. Distinct from `style-lowpoly-tactile-3d` (calm matte platformers) and `style-isometric-tactile-grid` (turn-based board puzzles), this style unites **`MultiMeshInstance3D` crowd batching**, **60 Hz unified attack/SFX/camera beats**, and **tilt-shift miniature optics**.

Read [Godot 4 voxel crowd and tilt-shift](references/godot4-voxel-crowd-and-tiltshift.md) via `game_skills(action="read", skillId="style-voxel-miniature-action", subPath="references/godot4-voxel-crowd-and-tiltshift.md")` for `INSTANCE_CUSTOM` telegraph encoding, combat-weighted camera smoothing, and pixel-aligned orthographic snapping.

## 1. Stage 1 & Stage 2 Pipeline Wiring

- **`game_world_architect` (Stage 1)**: lock `physics/common/physics_ticks_per_second=60`, collision layers separating player/crowd/projectiles/terrain, `AudioManager` + `EventBus` autoloads (`builtin-game-presets`), and deterministic RNG seed reset on every run restart.
- **`game_script_coder` (Stage 2)**: author attack clips, active hitbox frames, hitstop ticks, camera punches, VFX spawns, and SFX cues on one shared `60 Hz` tick table so gameplay feedback never drifts with frame rate.
- **`game_scene_coder` (Stage 2)**: batch large soldier/prop/dust crowds using `MultiMeshInstance3D` (separate shared body vs weapon/accessory meshes), configure `WorldEnvironment` height mist + highlight-tinted glow + restrained tilt-shift DoF keeping the combat focus razor sharp.

## 2. Crowd Legibility, Game Feel & Miniature Optics

- **Per-Instance Palette & Telegraph Encoding**: pass faction hue, animation pose phase, and **bright attack wind-up glint** through `INSTANCE_CUSTOM` so dozens of moving voxel actors stay readable from zoomed-out miniature views without expensive per-unit shader clones.
- **Weight & Grounded Impacts**: tie footstep/slam dust rings, hit-flash pulses, and crisp micro-shake directly to exact contact frames. For heavy bipedal rigs, lock planted foot anchors in world space during stance phase before solving swing leg arc.
- **Combat-Weighted Camera**: steer camera focus smoothly toward a weighted average of player/enemy pressure/boss presence (double-smoothed so tracking feels directorial), widening automatically during wave transitions or dramatic slams.
- **Miniature Finish**: pair crisp depth-based low mist, subtle ordered screen-grid dither, and highlight-tinted bloom (never blowing out white across the whole arena). When using orthographic zoom, snap camera target to whole render-pixel multiples to prevent edge shimmer during slow pans.
- **HUD Safe Zones**: keep combo/HP/minimap widgets compact, sharp, and anchored inside `>= 5%` safe zones so active crowd silhouettes stay unobstructed.

## 3. Verification & `gameScorecard`

- Record headless `--check-only` / logic checks separately from graphical `capture_sheet` / `record_movie` evidence.
- `figureGroundReadability`: inspect peak-crowd action frames—verify player silhouette, enemy attack-telegraph glints, and grounded contact shadows remain unmistakable.
- `hitboxAlignment` & `stateClarity`: pair clean + `debugCollisions` captures at attack anticipation, active hit, and recovery frames; confirm combo/damage cues match visible weapon arcs.
- `visualCohesion`: verify tilt-shift blur stays strictly peripheral and never blurs the active hero or urgent HUD.
