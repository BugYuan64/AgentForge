# Image Studio Domain Charter (`domains/image`)

Standalone Image Studio (`@agentforge/image`, `npm run mcp:image`, `npm run vc:image`) for:
- Diffusion / CLI / MCP / HTTP API image generation (`external-brain-image-gen`, `agy-image`, `codex-image`, `comfyui-mcp`, `muse-image`, and the shared image/video providers `google-flow` and `comfyui-http`) with persistent job ledger (`jobs/image-jobs.json`), idempotent cache, circuit-breaker failover across enabled providers, role-isolated `references[]`, and `fitMode` resolution alignment
- Precision HTML/CSS/SVG & asset-pack template typesetting (`render_html`, `render_template`, `author_batch` via `image_template_coder` worker with self-contained HTML validation & bounded repair) with `[data-fit]` auto-fitting and `deviceScaleFactor` / `omitBackground`
- Non-destructive image editing with structured lineage (`crop`, `upscale`, `fit_aspect`, `trim_border`, `remove_background`, `composite`, `extract_parallax_layers`, `contact_sheet`, `compare`)
- First-class multi-page series management (`series_upsert`, `series_bind_page`), deterministic machine QC (`verify_qc`), multimodal visual review (`visual_review` via `image_critic` staging `context/image-review-brief.json` & scoring the 5-axis `imageScorecard` [`framingAspect`, `typographyAccuracy`, `materialLighting`, `seriesContinuity`, `cutoutCleanliness`; `< 6` blocks approval], `submit_review`, `approve_asset`), delivery-gated reports & cleanup (`build_report`, `show_report`, `cleanup`, `clear_cache`), and SHA-256-verified `agentforge.handoff.v1` export to `video`, `modeling`, and `game`.

The Image MCP exposes 8 tools and 3 resources. The v5 registry indexes all 14 Image skills (6 in `skills/domain/` and 8 in `skills/styles/`). Its role instances are `image_art_director`, `image_template_coder`, and `image_critic`.

## Invariants
- Zero direct imports or hardcoded paths to `domains/video`, `domains/modeling`, or `domains/game`.
- Always pass the user's absolute `projectDir` outside the platform repository when creating projects or exporting deliverables.
- Respect Option B `enabled: false` governance for all image providers and optional image tools.
