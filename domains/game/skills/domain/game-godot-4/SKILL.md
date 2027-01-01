---
name: game-godot-4
description: Plan Godot 4.x games in GDScript, import immutable GLB assets, and verify logic, rendering, and optional exports.
domain: game
kind: workflow
targetRoles: [worker:game_world_architect, worker:game_script_coder, worker:game_scene_coder, director]
loadPolicy: auto_on_domain_task
---

# Godot 4.x / GDScript

Open [Gameplay loop and scene craft](references/gameplay-loop-and-scene-craft.md) via Gateway `domain_skill` or `game_skills({ action: "read", skillId: "game-godot-4", subPath: "references/gameplay-loop-and-scene-craft.md" })` when planning or reviewing this track.

## Standalone Game MCP (11 engine-neutral tools) & Control DAG
- **Standalone Game MCP (`npm run mcp:game` / `vc:game` / Gateway `domain_call("game", ...)`)**: `game_env` (`info|registry|preflight|probe_godot|probe_graphics_session|configure|list_models|switch_model|list_compute|switch_compute|describe_resource`), `game_skills` (`list|read|list_presets|read_preset`), `game_project` (`status|info|assets|provenance|role_jobs|cleanup`), `game_ideation` (`save|get|list|select|dispatch_director`), `game_prompt` (`expand_contract|evaluate|gate|compile|save|get|list`), `game_scaffold(engineId="godot4", projectDir=...)`, `game_import_asset` (multi-asset/multi-kind `handoffBundlePath` + SHA-256 lineage), `game_author` (`patch|author_batch` with strict revision lock + GDScript sandbox + lint rollback), `game_verify(check="workspace_lint"|"headless_check"|"playtest_verify"|"visual_capture"|"capture_sheet"|"game_qc"|"record_movie"|"batch_check"|"export_readiness"|"visual_review"|"submit_review"|"approve_slice"|"list_jobs"|"job_status"|"cancel_job"|"role_job_*")`, `game_export(action="export_preset_upsert"|"export_release"|"export_debug"|"export_pack"|"build_report"|"show_report"|"cleanup")`, and `handoff_bundle`. (Gateway & CLI retain transparent `godot_*` legacy aliases.)
- **Open Worker Role Slots**: 6 specialized slots (`game_world_architect`, `game_gameplay_coder`, `game_scene_ui_coder`, `game_level_math_coder`, `game_audio_feel_coder`, `game_playtest_coder`, plus legacy aliases `game_script_coder` and `game_scene_coder`) registered via `registerGameDomainExtensions()`.
- **Cross-Domain Control Plane DAG (`npm run mcp:control`)**: compose `game.godot.*` tasks below alongside `modeling.generate_glb`.

## Start and build

0. **Creation Mode & Single-Engine Selection Gate**: Check `creationMode` (`direct_generate` vs `guided_debug`; ask the user first if unspecified). Call `platform_capabilities({ workspaceKind: "game", includeTemplates: true, includeWorkflowNodes: true })` and inspect `gameEngines` (strictly `enabled: true` engines only). Because each game workspace locks a single engine, in `guided_debug` always confirm the selected engine (`godot4`) and propose **≥3 distinct game concepts** (plus 1–3 clarifying questions on controls, platform, or win condition) before resolving `node.game.select_engine` / `node.ideation.proposals` via `plan_manage({ action: "resolve_gate" })`; in `direct_generate`, auto-select the highest-priority enabled engine and run end-to-end through verification.
1. Inspect the `game-godot` adapter, its dedicated `game.godot.*` resource sets (`game.godot.scaffold`, `game.godot.write_script`, `game.godot.author_scene`, `game.godot.logic_check`, `game.godot.visual_capture`, `game.godot.visual_review`, `game.godot.export`, `game.godot.report`), and its `godot`, `godot-graphics-session`, and `godot-export-templates` (`game_engine_addon`) probes. Discover the GLB intake resource set through `node.game.import_glb` in `videocreator://workflow-nodes`. When `gameTools.godot.enabled === false`, all `game.godot.*` capabilities, including scaffolding and script writes, are blocked by `ResourceDisabledError` until explicitly approved.
2. Create or reopen a `CreationProject` with a `game` workspace. Include `modeling` in `workspaceKinds` if the plan generates its models. Use `game.godot.scaffold` for the starter project. Keep `config_version=5` in `project.godot`, `.tscn` scenes in `scenes/`, GDScript `.gd` files in `scripts/`, and `.glb` models in `assets/models/`. Reference game assets with workspace-relative `res://` paths.
3. Use `game.godot.write_script` to stage and register gameplay scripts. Declare the target workspace and task dependencies. The platform derives mandatory write claims for the workspace and affected scenes. Planned adapters and workers stage outputs and patches. The coordinator checks artifacts, applies patches to an isolated candidate under `workspace-candidates/<commitId>/`, and runs workspace checks against `workspaceRootOverride` before touching the formal game workspace. It atomically swaps the candidate into place after checks and SQLite fencing succeed. Run workspace lint for missing configuration or resources and use the engine checks below for runtime verification.

## Import a modeling artifact

1. Produce a `.glb` with `modeling.generate_glb`. For an existing output, supply its `artifactId` and `sha256` in the import task's `inputArtifacts`. In a single DAG, depend on the producer task and use its task ID as the `artifactId` reference. Use an alias such as `model` with `parameters.inputKey: "model"` to select that staged input.
2. Schedule the `node.game.import_glb` workflow node, or call `game_import_asset` with `handoffBundlePath` in a standalone workspace. The DAG import verifies the staged bytes against the SHA-256 digest and checks the GLB signature. The adapter stages the model under `assets/models/`, creates a corresponding `.tscn` under `scenes/`, and emits a `godot_project_patch` that records the source artifact and registers the scene. Use the scene in the game or update `mainScene` explicitly to launch it.
3. For manual workspace edits, submit the structured `godot_project_patch` through `patch_submit` with `workspaceKind: "game"`, the target `workspaceId`, and the current workspace `baseRevision`. If `revision_conflict` is returned, read the latest workspace revision and affected files, merge against current content, and submit the revised patch. A planned patch conflict preserves the immutable CAS output with `conflict` status. Use it when rebasing against the latest workspace revision.

## Verify and accept

The audit verified headless checks, graphical context diagnostics, and version-matched export preflight. Use a live run to verify graphical rendering or a release package.

| Capability | Evidence and requirements |
| --- | --- |
| `game.godot.headless_check` | Runs Godot with `--headless` and the Dummy renderer. Check project import, GDScript parsing, and logic only. Supply `testScript` when specific scripts or behavior must be exercised, then inspect the import and script results. |
| `game.godot.visual_capture` | Requires an installed Godot 4.x binary and a real graphics session. Inspect the captured PNG for the intended scene and framing. Display or graphics driver initialization failures yield `unavailable`. Scene or script runtime errors yield `failed`. |
| `game.godot.export` | Optional packaging. Preflight checks that `godot-export-templates` exactly matches the `godot` binary version, including its release channel. Verify packaging with a live `--export-release` run on Godot 4.x with those templates installed. Provide a configured export preset and target filename, then inspect the package. |

Start the plan with `run_control({ action: "start" })`. MCP defaults to a detached coordinator and waits for an active SQLite `coordinator_leases` handshake before returning (reusing any healthy active lease). If a plan becomes `stalled`, inspect failed tasks and blocked dependencies before replanning. Replacing pending work marks unaccepted outputs from invalidated tasks `superseded`.

Use `artifact_manage` to review `verified` outputs (`verified: true`) and accept deliverables. Direct outputs linked to the project are `recorded` with `verified: false`.

Start from built-in templates `dag-godot-4-playable-slice`, `dag-godot-4-release-export`, or `dag-cross-domain-3d-to-video-and-game` (discover via `videocreator://plan-templates` and instantiate with `plan_manage({ action: "instantiate_template" })`), or save reusable plans via `plan_manage({ action: "save_template", planId, templateName })`.
