---
name: game-headless-testing-and-capture
description: Verify Godot import, parsing, and gameplay logic, then collect reproducible graphical evidence for state changes and hitboxes.
domain: game
kind: workflow
targetRoles: [worker:game_world_architect, worker:game_script_coder, worker:game_scene_coder, visual_reviewer:game_playability_critic]
loadPolicy: on_demand
---

# Game Headless Testing and Capture

Derive test cases, viewport sizes, and expected states from the game manifest and the user's brief. Use the project's camera, controls, and art direction in the graphical run.

## Headless checks

1. Run `godot_verify(check="workspace_lint")` and `headless_check`. Record import/boot and script parsing outcomes. Give `headless_check` a `testScript` to exercise logic, or use `batch_check` with `testScripts` and `scenes` for multiple cases.
2. Use fixed seeds and explicit physics ticks where relevant. Assert state transitions, input-driven movement, damage/pickup counts, and reset behavior against the manifest. Record the scenarios each script actually exercised.
3. After a failed test, retain the diagnostic and rerun it on the corrected revision. Run dependent cases when a shared script, scene, or asset changes. Distinguish a successful engine boot from gameplay assertions.

## Interactive graphical evidence

- Run `godot_verify(check="capture_sheet")` with real graphics. Each `states` entry provides a unique `label` and can set `scene`, `waitFrames`, `callMethod`, `actions`, `mouseClick`, and `debugCollisions`.
- A state starts from a fresh scene. The driver first uses `callMethod` (`nodePath`, `method`, `args`), then `actions` (`action`, `holdFrames`, `waitAfterFrames`), then `mouseClick` (`x`, `y`, optional `buttonIndex` and `waitAfterFrames`). Use project-defined setup hooks and InputMap names. Verify natural player-input paths where controls are under review.
- Pair a clean state with the same scene, sequence, and timing under `debugCollisions: true` to expose collision bounds. Inspect the individual PNGs, using the contact sheet to compare states. Save state labels, capture path or ID, and workspace revision.
- For timing or motion evidence on Godot 4.8, use `godot_verify(check="record_movie")`, which invokes `--write-movie` with fixed FPS and a frame limit. Set `captureOptions.fps`, `frames`, and `format` (`avi`, `png`, or `mp4`). An optional `captureOptions.capturePlan` drives setup and input. MP4 output needs FFmpeg. Verify the actual recording and state coverage.
- Record graphics as `unavailable` if a real session cannot run. Preserve headless results and give the reviewer the missing capture states.

## Review machine QC

- Run `godot_verify(check="game_qc")` on current captures. Inspect `isNearBlack`, `isNearWhite`, `isDefaultGodotGrey`, and cross-file InputMap/AudioBus checks. `captureOptions.strictInputMap: true` promotes missing action references to errors.
- For a frozen-frame alert (`frozenFrameAlert` in the capability brief), the current Game report exposes `frozenPairs` and the `multi_state_motion_delta` check. Compare distinct states meant to change. Set `captureOptions.failOnFrozen: true` when those captures must differ.
- Hand off current captures, coverage, and material QC findings using the [game visual review rubric](../game-visual-review-rubric/SKILL.md).
