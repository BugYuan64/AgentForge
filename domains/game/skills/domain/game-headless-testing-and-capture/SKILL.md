---
name: game-headless-testing-and-capture
description: Verify Godot 4 and Web/H5 import, parsing, and gameplay logic, then collect reproducible graphical and telemetry evidence for state changes, multi-key chords, and hitboxes.
domain: game
kind: workflow
targetRoles: [worker:game_world_architect, worker:game_script_coder, worker:game_scene_coder, worker:game_playtest_coder, visual_reviewer:game_playability_critic]
loadPolicy: on_demand
---

# Game Headless Testing and Capture

Derive test cases, viewport sizes, and expected states from the game manifest and the user's brief. Use the project's camera, controls, and art direction in the graphical run.

## Headless checks & playtest invariants

1. Run `game_verify(check="workspace_lint")` and `headless_check` (Godot 4) or `playtest_verify` (Web/H5 & Godot 4). Give `headless_check` a `testScript` to exercise logic (leaving `quitAfter` unset or `0` lets the test script run to completion within `timeoutMs` instead of truncating at 60 frames), or use `batch_check` with `testScripts` and `scenes`.
2. Use fixed seeds and explicit physics ticks. Assert SOCD input semantics, steering/movement delta without unrequested auto-assist, level curvature/reachability bounds, anti-stuck wall sliding, and full boot -> play -> win/fail -> retry reset behavior.
3. After a failed test, retain the diagnostic and rerun on the corrected revision. Distinguish a 1-frame engine boot from genuine gameplay assertions.

## Interactive graphical evidence

- Run `game_verify(check="capture_sheet")` with real graphics (real GPU display for Godot 4; headless Chromium for Web/H5). Each `states` entry provides a unique `label` and can set `scene`, `waitFrames`, `callMethod`, `actions`, simultaneous chorded `timeline` steps (`press`, `release`, `holdFrames`, `waitAfterFrames`), `mouseClick`, and `debugCollisions`.
- Pair a clean state with the same scene, sequence, and timing under `debugCollisions: true` (or `includeHitboxOverlay: true`) to expose collision bounds. Inspect the individual PNGs and contact sheet (auto-sized portrait `360×640` or landscape `640×360`).
- For timing or motion evidence on Godot 4.x, use `game_verify(check="record_movie")`, which invokes `--write-movie` with fixed FPS and a frame limit (`fps`, `frames`, `format`: `avi`/`png`/`mp4`, optional `extractMotionStrip: true` to stitch `motion-strip.png`). For Web/H5, `playtest_verify` automatically emits `motion-strip.png` and `playtest-telemetry.json`.
- Record graphics as `unavailable` if a real session cannot run. Preserve headless results and give the reviewer the missing capture states.

## Review machine QC

- Run `game_verify(check="game_qc")` on current captures. Inspect `isNearBlack`, `isNearWhite`, `isDefaultGodotGrey`, `borderEdgeDensity`, `forbidden_literal_copy`, `audio_asset_health`, and cross-file InputMap/AudioBus checks.
- For a frozen-frame alert (`frozenPairs` / `multi_state_motion_delta`), compare distinct states meant to change; set `failOnFrozen: true` (default enabled on multi-state captures) when states must visibly advance.
- Hand off current captures, `motion-strip.png`, `playtest-telemetry.json`, and material QC findings using the [game visual review rubric](../game-visual-review-rubric/SKILL.md).
