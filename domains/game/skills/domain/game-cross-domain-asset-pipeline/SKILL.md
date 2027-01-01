---
name: game-cross-domain-asset-pipeline
description: Orchestrate cross-domain hero 3D models (modeling), 2D textures/covers/UI art (image), and audio assets into Godot 4 and Web/H5 games via SHA-256 agentforge.handoff.v1 bundles with uniform multi-option craft parity.
domain: game
kind: workflow
targetRoles: [director, worker:game_world_architect, worker:game_scene_ui_coder, worker:game_scene_coder]
loadPolicy: auto_on_domain_task
---

# Cross-Domain Game Asset Pipeline (`modeling` + `image` -> `game`)

Never let complex hero vehicles, characters, mascots, or iconic landmarks degrade into crude box/cylinder primitives when AgentForge's `modeling` and `image` domains can produce verified production assets in parallel.

## 1. Asset Triage Matrix

| Asset Type | Recommended Producer Domain | Handoff Format | When Procedural In-Game Code Is Allowed |
| --- | --- | --- | --- |
| Hero vehicles (karts, ships, mechs), stylized characters, iconic props | **`domains/modeling`** (Blender/Sculta + UV bake + Lookdev review) | `.glb` via `agentforge.handoff.v1` | Only for ultra-minimal abstract/geometric games or strict `<500 KB` micro-bundles where dedicated multi-part procedural shaders/geometry match the art direction |
| Cover art, key textures, skyboxes, UI badges, sprite sheets | **`domains/image`** (Precision HTML/SVG or enabled diffusion provider) | `.png` / `.webp` via `agentforge.handoff.v1` | Pure vector/shader HUDs and procedural tileable noise textures |
| Real 2D pixel sprite sheets (pivot/foot-contact checked) & 2.5D lit pixel stages | Optional **`wet-pixels`** Layer-2A tool (`enabled: false` by default, Option B approval; zero image-gen models) on user/artist pixel sheets or Aseprite exports | **Track A (`--no-godot`, `godot4` & `web_h5`)**: `sheet.png` + `actor.json` via `game_import_asset`<br>**Track B (Godot 4.8 Compatibility)**: `sync_godot_stage` (`addons/wet_pixels`) | Simple geometric pixel placeholders when `wet-pixels` is disabled |
| Track splines, terrain heightfields, instanced foliage/crowds, particles | **`domains/game`** (`game_level_math_coder` / `game_scene_ui_coder`) | Native `.tscn`/`.gd` or ES modules (`web_h5_procedural_vfx.js`, optional `@dgreenheck/ez-tree` when budget allows) | Default (always data-driven & instanced for high FPS) |

## 2. Multi-Option Craft Parity Rule

When a game offers selectable options (e.g., 5 karts, 4 tracks, 3 heroes):
- **Every selectable option MUST share the same silhouette complexity, material/toon shader standard, and budget tier**—never build 1 detailed hero option and 4 lazy palette swaps!
- Declare exact counts, polycount/byte budgets, and visual differentiators in `game-design-manifest.json` (`assetRequirements[]`) during Director Phase 2 (`refine`).
- Import all cross-domain bundles exclusively via `game_import_asset(handoffBundlePath=...)` so SHA-256 provenance, magic-byte validation, and license metadata stay recorded in `workspace.json`.
- For Web/H5 builds, enforce per-GLB byte budgets (e.g., `<= 120–250 KB` per hero kart after Draco/mesh optimization or cleanly compacted geometry) and validate total package size against `bundleBudgetKb`.
