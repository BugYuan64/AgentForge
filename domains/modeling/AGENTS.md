# AgentForge 3D Modeling Project (`domains/modeling`)

Standalone 3D modeling domain for watertight GLB geometry, PBR material embedding, headless Blender Cycles/bpy, and internalized `sculta-mcp` parametric CAD.

## Zero-Global-Token Usage
- **CLI-First (0 persistent MCP tokens)**: `npm run vc:modeling -- <tool> --json '{...}'` (or `--file args.json`).
- **Project-Scoped MCP**: Open `domains/modeling/` (uses `.mcp.json`) or invoke via the thin 3-tool Gateway (`domain_call("modeling", ...)`).
- **Internalized Companions**: `blender-3d` and `sculta-mcp` are governed locally in `modeling.plugins.json` (+ gitignored `modeling.plugins.local.json`) with Option B approval lock. Never add `sculta` to external Agent global MCP config; `sculta-mcp` runs strictly across an OS process boundary (GPLv3 clean).

## Workflow
0. **User Working Directory (`projectDir`) — Mandatory**: Always pass the user's absolute project working directory as `projectDir` (or CLI `--project-dir <user-dir>`, or explicit `outputDir`) on `generate_glb`, `apply_material`, `render_studio_still`, and `handoff_bundle(action="export")`. Never build or write deliverables into the platform repository.
1. **Proposal Exploration**: `modeling_ideation` (`save` >= 3 distinct proposals -> `select`).
2. **Enrichment (`再次加工`)**: `modeling_prompt` (`expand_contract` -> `evaluate` -> `compile` -> `save`) with user-supplied `UserStylePack` (`subdomain: "modeling"`).
3. **Production & Verification**: `generate_glb` / `sculta_session` -> `apply_material` -> `inspect_glb` -> `render_studio_still` -> `handoff_bundle` (`export` for `media` or `game`).
