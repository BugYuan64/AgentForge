# AgentForge 3D Modeling Project (`domains/modeling`)

Standalone 3D modeling domain for watertight GLB geometry, PBR material embedding, headless Blender Cycles/bpy, and internalized `sculta-mcp` parametric CAD.

## Zero-Global-Token Usage
- **CLI-First (0 persistent MCP tokens)**: `npm run vc:modeling -- <tool> --json '{...}'` (or `--file args.json`).
- **Project-Scoped MCP**: Open `domains/modeling/` (uses `.mcp.json`, 11 tools) or invoke via the thin 4-tool Gateway (`domain_call("modeling", ...)`).
- **Single-Source Registry & Internalized Companions**: `blender-3d` and `sculta-mcp` are governed through the root single-source registry (`agentforge.plugins.json` + gitignored `agentforge.plugins.local.json`, with `modeling.plugins.json` as standalone fallback) under Option B approval lock; `modeling_catalog` honors active `assetPacks` by priority. Never add `sculta` to external Agent global MCP config; `sculta-mcp` runs strictly across an OS process boundary (GPLv3 clean).

## Workflow
0. **User Working Directory (`projectDir`) — Mandatory**: Always pass the user's absolute project working directory as `projectDir` (or CLI `--project-dir <user-dir>`, or explicit `outputDir`) on `generate_glb`, `apply_material`, `render_studio_still`, and `handoff_bundle(action="export")`. Never build or write deliverables into the platform repository.
1. **Proposal Exploration**: `modeling_ideation` (`save` >= 3 distinct proposals -> `select`, or `dispatch_director`).
2. **Enrichment (`再次加工`)**: `modeling_prompt` (`expand_contract` -> `evaluate` -> `compile` -> `save`) using explicit user/skill style notes in the prompt spec (style-neutral by default).
3. **Production & Verification**: `generate_glb` / `sculta_session` -> `apply_material` -> `inspect_glb` (`glb` | `verify_blender_script` | `visual_review`) -> `render_studio_still` (`still` | `author_scene` | `author_batch` | `render_scene` behind `gpu_render` lock) -> `handoff_bundle` (`export` for `media` or `game`).
