# Gameplay loop and scene craft

## Propose three playable slices

Use `CreativeProposalBundle` with `domain: "game"` for a new direction. Give each option a `thematicLens`, a `styleDirection`, a distinct `flowStructure`, concrete `toolingAndAssets` and `tradeoffs`.

| Thematic lens | Core loop and finish | Camera and control feel | Asset and tuning cost |
| --- | --- | --- | --- |
| Tidepool field research | Survey three pools → identify creatures by tide state → return with a complete log. | Orthographic top-down, immediate walking, deliberate hold-to-sample. | Small 2D tile set and field UI. Tune legibility at changing water levels. |
| Art Deco mail depot | Collect a parcel → route across moving conveyors → deliver before the dispatch bell. | Fixed isometric camera, buffered turns and short acceleration ramps. | Modular 3D props and collision proxies. Tune occlusion and turn anticipation. |
| Kite repair on coastal cliffs | Catch drifting fabric → land on a ledge → repair and relaunch the kite. | Side view with directional look-ahead, forgiving coyote time and responsive glide. | Simple 2D silhouettes and wind cues. Tune jump and landing cadence. |

- Define what the player can do in the first five seconds, the repeatable decision, the feedback signal, the win condition and the reset path.
- Use `visualWorld` for `medium`, `semanticColorPairs`, `typographyVoice`, and `recurringSymbols` where they affect play. Set `authoringMode` to `preset_accelerated`, `hybrid_ai_plus_code`, or `bespoke_custom_world` as appropriate.
- Recommend a slice with `recommendedProposalId` and summarize input, art and platform trade-offs in `comparisonSummary`. Use `openQuestions` for decisions about controls, platform or the finish condition.
- Lock one room or route, one primary action, one escalating constraint, and a fast restart before planning extra levels.

Compile the selected proposal’s design spec with `game_prompt(action="compile")`. Pass `proposalBundleId` and `proposalOptionId` to carry the selected proposal’s lineage into `game-design-manifest.json`, which captures `dimension`, `playerControls`, `winConditions`, `cameraViewportSpec`, `figureGroundReadability`, `audioCues`, and `verificationCriteria`.

## Godot 4.x scene boundaries

Extend the scaffold’s `res://scenes/main.tscn` or register the chosen `Main.tscn` as `mainScene`. Match the exact case in `res://` paths on every platform.

```text
Main
├── World          Node2D/Node3D with level geometry and collision
├── Player         CharacterBody2D/CharacterBody3D with camera and controller
└── UI             CanvasLayer with HUD, pause and result controls
```

- Keep input actions in `project.godot` (`config_version=5`). Read continuous movement in `_physics_process`, apply velocity there, and handle discrete actions with a deliberate buffer when timing benefits.
- Put success, failure and reset in a small explicit state machine. Let World report objectives, Player report actions, and UI subscribe to state signals.
- Separate visible meshes and collision shapes. Check grounding, slopes, camera framing and control recovery after collisions or resets.
- Add short hit-stop at meaningful impacts. Preserve input sampling and let pause/menu recovery run. Limit camera shake by amplitude and duration, and give it a clear option to reduce or disable it.
- Pair impact and confirmation sounds with visible world feedback. Reserve HUD space for current objective, state and the next input. Support readable focus, contrast and text at the target viewport size.
- With `roles.workers.enabled`, optionally run `game_script_coder` and `game_scene_coder` in parallel. `gdscriptSandbox.ts` validates their patches before authoring applies them.

## Immutable 3D asset intake

1. Use a modeled or imported `.glb` artifact with a recorded digest. Supply `inputArtifacts` with `artifactId` and `sha256` for an existing output. In a single plan, depend on the producer and use its task ID as the artifact reference.
2. Use the `node.game.import_glb` workflow node in a DAG and set `parameters.inputKey` when selecting an aliased input. For a standalone workspace, call `godot_import_asset` with `handoffBundlePath`. The DAG import verifies SHA-256 and GLB magic, stages `assets/models/` and a wrapper `.tscn` under `scenes/`, and records the source artifact in a `godot_project_patch`.
3. Instance the wrapper in World. Put collision and behavior in your scene, and import a new immutable artifact when the source model changes.
4. Inspect scale, orientation, UVs, animation and collision in-engine. Keep the wrapper’s resource references resolvable after reruns and export.

For multi-asset intake, `godot_import_asset` supports `.glb`, `.gltf`, `.png`, `.jpg`, `.webp`, `.svg`, `.wav`, `.ogg`, `.mp3`, `.ttf`, `.otf`, `.woff2`, `.gdshader`, `.tres`, `.res`, `.hdr`, and `.exr`. It records source SHA-256 lineage, reuses identical files at the same destination, and rejects collisions with a different digest.

## Logic, graphics and packaging evidence

Run `game.godot.headless_check` with `parameters.testScript: "res://scripts/slice_test.gd"` to exercise behavior after import. For local reproduction:

```sh
godot --headless --path <project-root> --import
godot --headless --path <project-root> --script res://scripts/slice_test.gd
```

A minimal test script can `extends SceneTree`, load the main scene in `_initialize()`, add it to `root`, then use `call_deferred` or await physics frames before asserting behavior. On failure, emit a specific diagnostic and `quit(1)`; finish with `quit(0)` on success.

Exercise spawn, action acceptance, objective advancement, win/fail and reset. Check state after restart and cover each of the slice’s critical controls. Record headless import and test-script results independently.

| Check | Evidence and verdict |
| --- | --- |
| `godot_verify(check="batch_check")` | Run headless checks across scenes and test scripts. Set `retryFailedOnly: true` to reuse matching cached passes and rerun the remaining targets. |
| `game.godot.visual_capture` | Inspect a PNG from a real Godot 4.x graphics session. Display or driver-init issues are `unavailable`; scene/runtime errors are `failed`. Play through the full loop for control feel. |
| `godot_verify(check="capture_sheet")` | Capture multiple game states as PNGs with an optional FFmpeg contact sheet. Persist the captures under `.vc-game/captures/<jobId>/`. |
| `godot_verify(check="approve_slice")` | Record an explicit `"approved"` or `"rejected"` verdict bound to the live `contentHash` and verified SHA-256 evidence digests. Writes `.vc-game/receipts/latest-verified-slice.json`. |
| `game.godot.export` | Verify a named `preset` and output `filename` with `--export-release`. Exact Godot binary version/channel and export template match are required. Missing prerequisites make export verification `unavailable`; execution errors or an invalid/missing package after an attempted export are `failed`. |
| `godot_export(action="export_preset_upsert"\|"export_release"\|"export_debug")` | Configure presets and package the approved slice. |
| `godot_export(action="build_report")` or `godot_export(action="show_report")` | Build or read the SHA-256-verified report. `godot_export(action="cleanup")` defaults to `dryRun: true`. |
| Built-in DAG templates | Use `dag-godot-4-playable-slice` to author and verify the slice, then `dag-godot-4-release-export` to package the approved slice and build its report. |

Confirm the exported build launches on the target when that platform is part of acceptance. Link the capture, headless report and package evidence independently.
