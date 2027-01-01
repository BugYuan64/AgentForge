---
name: game-domain-orchestration
description: Position the multi-engine Game domain (Godot 4.x & Web/H5 Three.js/Canvas 2D) and orchestrate Brain, Director, 6 Worker slots, and Visual Reviewer roles across scaffolding, cross-domain asset handoff, playtest/visual verification, and offline export workflows.
domain: game
kind: workflow
targetRoles: [brain, director]
loadPolicy: auto_on_domain_task
---

# Game Domain Orchestration

The Game domain owns **multi-engine** playable vertical slices and full lightweight games across **Godot 4.x (`godot4`)** and **Web/H5 (`web_h5`: Three.js / Canvas 2D / WebGL2 for vertical mobile, landscape PC, and dual-platform offline delivery)**, cross-domain asset ingestion (`agentforge.handoff.v1` from `modeling` and `image`), deterministic SOCD/physics/curvature playtests, 7-axis heterogeneous visual review, and release packaging.

## Prompt and scope

- Carry the user's genre, engine/platform target, controls/SOCD semantics, level curvature/kinematics, symbolic motifs, forbidden literal copy, camera, audio, and visual constraints into `game-design-manifest.json` and through acceptance. Style is prompt-driven by default.
- The Brain inspects engines & role rosters via `game_env`, manages project status via `game_project`, imports verified cross-domain assets via `game_import_asset`, and gates delivery. Always pass the user's absolute `projectDir` to `game_scaffold`.
- External publishing CLIs (e.g. Douyin Interact Bridge, MiniTool, Toy) ONLY package and upload AgentForge's verified offline build; never bypass AgentForge ideation, workers, playtests, and review.
- The Director (`director:game_concept_designer` for `ideation`; `director:game_systems_architect` for `refine`/`plan`) uses `game_ideation(dispatch_director)` and `game_prompt` to lock `gameplayFeelContract`, `assetRequirements[]`, `architectureContract.modules`, and `captureStates`.

## Worker stages (6 specialized slots + async sharding)

1. **Stage 1 (`worker:game_world_architect`, concurrency 1)**: Own workspace foundation (`project.godot` InputMap/autoloads/audio buses for `godot4`, or `index.html` + `src/core/{config,input}` + event bus for `web_h5`).
2. **Stage 2 (parallel, `game_author(action="author_batch", async=true)`)**: Shard disjoint paths across specialized slots (using `roles.workers.slotPreferences` for heterogeneous executor allocation when configured):
   - `worker:game_gameplay_coder` (or legacy `game_script_coder`): physics, SOCD input stack, drift/action state machines.
   - `worker:game_level_math_coder`: spline/track curvature math, reachability bounds, progression & difficulty curves.
   - `worker:game_scene_ui_coder` (or legacy `game_scene_coder`): scenes, toon/cel shaders, follow camera, speed/juice VFX, portrait+PC safe-area HUD.
   - `worker:game_audio_feel_coder`: polyphonic procedural audio or pre-rendered SFX/BGM bus wiring.
   - `worker:game_playtest_coder`: deterministic Node/Godot invariant tests and simultaneous multi-key chord timelines.
3. Wait for persisted per-task jobs via `game_verify(check="role_job_wait", batchId=...)` (or `game_project(action="role_jobs")`). On `needs_input`, collect answers and resume with `resumeFromWorkDir` + `resolvedAnswers`.

## Acceptance and delivery

- Run `game_verify(check="workspace_lint")`, `playtest_verify` (SOCD + physics/curvature + full state machine + dual-viewport Chromium for `web_h5` or headless `testScript` for `godot4`), `capture_sheet` (with simultaneous `timeline` chords & `includeHitboxOverlay: true`), and `game_qc` (pixel health, frozen-frame check, forbidden copy, audio integrity, offline cleanliness).
- Dispatch `game_verify(check="visual_review")` (`visual_reviewer:game_asset_lookdev_critic` for early hero assets, `visual_reviewer:game_playability_critic` for full slice) with `motion-strip.png` and `playtest-telemetry.json`, enforcing the 7-axis `gameScorecard` (`>= 6/10`) and heterogeneous model review (`prefer_heterogeneous`).
- Approve the content-hashed slice via `game_verify(check="approve_slice")`, export via `game_export(action="export_release"|"export_bundle")`, and build the SHA-256 verified report (`game_export(action="build_report")`).

## Resources and neutral presets

- Game subscribes to `category:game_tool` (`godot`, `godot-export-templates`, `web-h5-runtime`), `category:browser_capture` (`chromium`), `category:media_tool` (`ffmpeg`, `ffprobe`), and game-scoped `category:asset_pack`.
- Browse engine-filtered neutral presets via `game_skills(action="list_presets", engineId="godot4"|"web_h5")`.
