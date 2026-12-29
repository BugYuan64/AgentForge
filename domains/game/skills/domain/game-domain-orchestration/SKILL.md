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

## Domain positioning (style-neutral default · prompt-driven execution)

- **Style-neutral default**: without a loaded style skill, impose zero preset art direction (no forced pixel/arcade, low-poly, or dark neon look); keep engineering focused on core loop mechanics, responsive controls, collision invariants, HUD safe zones, and export readiness.
- **Concrete prompt end-to-end execution**: when the user supplies concrete prompt content (genre, mechanics, visual aesthetic, camera, controls, audio, or constraints), carry it verbatim through the full Game pipeline (`game_ideation`/`direct_refine` → `game_prompt` → `godot_scaffold`/`godot_import_asset`/`godot_author` → `godot_verify` → `godot_export`) without imposing any unrequested style.
- **On-demand styles**: load `domains/game/skills/styles/*` strictly on demand when explicitly requested or matched by the job brief; explicit user prompt directives always take precedence over any style skill.

## Four-role orchestration

1. **Brain (`role-brain-core`)**: verifies Godot availability via `game_env`, initializes workspace in `projectDir` (`godot_scaffold`), manages proposal approval and asset imports (`godot_import_asset`), and gates `godot_export`.
2. **Director (`role-director-core` + `game-director-workflow`)**: runs `game_ideation(dispatch_director)` to produce 3–4 playable slice proposals, then compiles `game-design-manifest.json` via `game_prompt`.
3. **Worker (`role-worker-core` + `game-godot-4` / `game-gdscript-logic` / `game-scene-shader`)**: authors scenes and GDScript modules (`game_script_coder` / `game_scene_coder`) via `godot_author` and resolves headless lint/parse/logic findings.
4. **Visual Reviewer (`role-visual-reviewer-core` + `game-visual-review-rubric`)**: inspects real graphical gameplay captures via `godot_verify(visual_review)` while keeping headless verification strictly separate from graphical acceptance (`unavailable` never counts as `passed`).

## Subscribed resource categories

- `category:game_tool`, `category:asset_pack` (plus shared Layer-1 `executors` pool).
