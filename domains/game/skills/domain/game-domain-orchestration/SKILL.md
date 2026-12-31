---
name: game-domain-orchestration
description: Position the Godot 4 Game domain and orchestrate Brain, Director, Worker, and Visual Reviewer roles across style-neutral scaffolding, GDScript authoring, headless/visual verification, and export workflows.
domain: game
kind: workflow
targetRoles: [brain, director]
loadPolicy: auto_on_domain_task
---

# Game Domain Orchestration

The Game domain owns Godot 4.x / GDScript playable vertical slices, scene architecture, cross-domain asset ingestion (`agentforge.handoff.v1`), deterministic headless verification, graphical capture, and release export packaging.

## Prompt and scope

- Carry the user's genre, controls, mechanics, camera, audio, and visual constraints into `game-design-manifest.json` and through acceptance. Style is prompt-driven by default. Load a style skill only by explicit request or brief match, and give the user's directives precedence.
- The Brain probes Godot through `game_env`, manages proposal selection and imports through `godot_import_asset`, and gates delivery. Pass the user's absolute `projectDir` to `godot_scaffold` and keep game outputs inside that directory.
- The Director uses `game_ideation(dispatch_director)` for 3–4 playable slice proposals and `game_prompt` for the selected or directly refined manifest. Define the playable loop, acceptance evidence and module ownership using the [vertical slice feasibility matrix](../game-director-workflow/references/vertical-slice-feasibility-matrix.md).

## Worker stages

1. Assign a single `worker:game_world_architect` in Stage 1 to own InputMap, collision layers, autoload wiring, `default_bus_layout.tres`, `event_bus.gd`, and `game_state_machine.gd`. Apply `project.godot` settings through the workspace patch and integrate the shared resources before dependent authoring.
2. Parallelize `worker:game_script_coder` and `worker:game_scene_coder` after the foundation. Give each path one writer and stage declared imports before use. See [GDScript pitfalls](../game-gdscript-logic/references/godot-4-pitfalls-and-patterns.md) and [HUD and hitbox craft](../game-scene-shader/references/hud-safe-zones-and-hitbox-craft.md).
3. Use `godot_author(action="author_batch")` with its default smoke repair enabled. When Godot is available, validation overlays staged files on a lightweight copy of the workspace config, scenes, scripts, and assets. It runs `--check-only` for staged scripts and headless `--import` plus boot for foundation and scene/resource/shader outputs. The overlay omits caches and large files. Apply validated outputs against the current revision and recheck the full integrated workspace.
4. If a decision blocks a worker, keep partial drafts in `output/` and emit `output/needs-input.json` with stable question IDs. On `needs_input`, collect answers, pass the returned `resumeWorkDir` as `resumeFromWorkDir`, and supply `resolvedAnswers` keyed by question ID. Revalidate restored drafts before applying.

## Acceptance and delivery

- Record workspace lint and headless import, parse, and logic checks. Use [headless testing and capture](../game-headless-testing-and-capture/SKILL.md) to stage interactive `capture_sheet` states, run `game_qc` for pixel health and cross-file references, and record timed evidence with `record_movie` when needed.
- The Visual Reviewer runs `godot_verify(check="visual_review")` against real captures and the staged manifest. Follow the [game visual review rubric](../game-visual-review-rubric/SKILL.md) for score floors, hitbox evidence, and prior finding closure. Keep unavailable graphics recorded as `unavailable`.
- Reuse [audio and game feel](../game-audio-feel-and-juice/SKILL.md) for feedback work. For requested exports, follow [release packaging](../game-release-packaging/SKILL.md) for templates, the approved slice receipt, and package verification.

## Resources and neutral presets

- Game subscribes to `category:game_tool` and `category:asset_pack` alongside shared Layer-1 `executors`.
- The `builtin-game-presets` catalog covers neutral `rigs`, `systems`, `ui`, `shaders`, and `test-harnesses`. Use `game_skills(action="list_presets")` to browse and `game_skills(action="read_preset")` with `category` and `presetId` to inspect an item. Use these actions when the server supports them and the pack is available. Check license, file readiness, and workspace integration before adopting a preset.
