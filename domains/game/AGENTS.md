# AgentForge Game Project (`domains/game`)

Standalone Godot 4.x / GDScript game development domain with optimistic-locked workspace patches, GLB handoff import, honest verification separation, game prompt enrichment, and proposal ideation.

## Zero-Global-Token Usage
- **CLI-First (0 persistent MCP tokens)**: `npm run vc:game -- <tool> --json '{...}'` (or `--file args.json`).
- **Project-Scoped MCP**: Open `domains/game/` (uses `.mcp.json`) or invoke via the thin 3-tool Gateway (`domain_call("game", ...)`).
- **Local Config**: `godot` and `godot-export-templates` live in `game.plugins.json` (+ gitignored `game.plugins.local.json`) with Option B approval lock.

## Workflow
0. **User Working Directory (`projectDir`) — Mandatory**: Always pass the user's absolute project working directory as `projectDir` (or CLI `--project-dir <user-dir>`) on `godot_scaffold` (and `handoff_bundle(action="export")`). Subsequent `godot_author` / `godot_import_asset` / `godot_verify` calls automatically reuse the registered `projectDir`. Never write Godot projects inside the platform repository.
1. **Proposal Exploration**: `game_ideation` (`save` >= 3 distinct gameplay/aesthetic proposals -> `select`).
2. **Enrichment (`再次加工`)**: `game_prompt` (`expand_contract` -> `evaluate` -> `compile` -> `save`) with user-supplied `UserStylePack` (`subdomain: "game"`).
3. **Authoring & Verification**: `godot_scaffold` -> `godot_import_asset` (supports `agentforge.handoff.v1`) -> `godot_author` -> `godot_verify` (`workspace_lint`, `headless_check`, `visual_capture`, `export_readiness`). Never count `unavailable` graphics sessions as `passed`.
