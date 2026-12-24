# AgentForge Game Project (`domains/game`)

Standalone Godot 4.x / GDScript game development domain with optimistic-locked workspace patches, GLB handoff import, honest verification separation, game prompt enrichment, and proposal ideation.

## Zero-Global-Token Usage
- **CLI-First (0 persistent MCP tokens)**: `npm run vc:game -- <tool> --json '{...}'` (or `--file args.json`).
- **Project-Scoped MCP**: Open `domains/game/` (uses `.mcp.json`, 10 tools) or invoke via the thin 4-tool Gateway (`domain_call("game", ...)`).
- **Single-Source Registry**: `godot` and `godot-export-templates` are governed through the root single-source registry (`agentforge.plugins.json` + gitignored `agentforge.plugins.local.json`, with `game.plugins.json` as standalone fallback) under Option B approval lock. Direct MCP calls enforce `ResourceDisabledError` when `gameTools.godot.enabled === false`.
- **Open Worker Role Slots**: Registers `game_script_coder` and `game_scene_coder` dynamically with `defaultWorkerRoleSlotRegistry` via `registerGameDomainExtensions()`.

## Workflow
0. **User Working Directory (`projectDir`) — Mandatory**: Always pass the user's absolute project working directory as `projectDir` (or CLI `--project-dir <user-dir>`) on `godot_scaffold` (and `handoff_bundle(action="export")`). Subsequent `godot_author` / `godot_import_asset` / `godot_verify` / `godot_export` calls automatically reuse the registered `projectDir`. Never write Godot projects inside the platform repository.
1. **Proposal Exploration**: `game_ideation` (`save` >= 3 distinct gameplay/aesthetic proposals with richness audit -> `select`, or `dispatch_director`).
2. **Enrichment (`再次加工`)**: `game_prompt` (`expand_contract` -> `evaluate` -> `gate` -> `compile` -> `save`) producing `compiled-spec.json` and `game-design-manifest.json` (style-neutral by default).
3. **Authoring & Verification**: `godot_scaffold` (non-destructive) -> `godot_import_asset` (multi-asset/multi-kind `agentforge.handoff.v1` with SHA-256 lineage) -> `godot_author` (`patch` with strict optimistic lock, GDScript safety check, pre-commit rollback on lint failure; or `author_batch` to dispatch parallel `game_script_coder` / `game_scene_coder` workers) -> `godot_verify` (`workspace_lint`, `headless_check`, `visual_capture`, `capture_sheet`, `export_readiness`, `visual_review`, `approve_slice`, `list_jobs`, `job_status`, `cancel_job`). Never count `unavailable` graphics sessions as `passed`.
4. **Export, Report & Cleanup**: `godot_export` (`export_preset_upsert`, `export_release`, `export_debug`, `build_report`, `show_report`, `cleanup`). Release/debug exports enforce `export_presets.cfg`, version-matched templates, and an approved slice receipt (`latest-verified-slice.json`) unless explicitly overridden.
