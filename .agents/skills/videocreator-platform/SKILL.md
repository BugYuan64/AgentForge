---
name: videocreator-platform
description: Route external-agent creation across 3D modeling, precision and diffusion imaging, programmatic video, and Godot 4.x games with direct operations or planned DAGs.
---

# VideoCreator Platform

Use this skill as the entry point for an external AI Brain. The Brain selects assets, directs creation, and accepts deliverables. VideoCreator executes tasks and records artifacts and check evidence through MCP. A single `CreationProject` can span multiple domain workspaces and deliverables.

## Start the session

1. On the control surface, call `platform_capabilities` or read `videocreator://platform-capabilities` to discover domains, adapter capabilities, required tools, and probes. On the direct surface, call `get_server_info` and check `role`, `version`, `registeredToolCount`, and `staleSourceDetected`. Confirm the live tool schemas and resource list before relying on version-dependent options.
2. Call `get_plugin_registry`. Inspect `config.tools`, `config.mcps`, `config.assetPacks`, `config.diffusionProviders`, `config.skills`, and the matching `probes`. If workers are enabled, inspect `workerRuntimes` and `modelRoutingAdvisory` before planning dispatch.
3. Discover and read skills directly over MCP with `videocreator://skills` and `read_skill({ skillId })` (start here, then load the track-specific skill as needed). You can also inspect `config.skills` paths directly in the repository.
4. Read `videocreator://production-presets` for inventory and call `search_resource_library({ source: "all", query })` or search one source with `itemId`. Check dimensions, supported props, and licensing. Use `includeSource: true` to inspect supported recipes, and use returned `asset.id` values to bind imported or rendered media.
5. For video work, set the target aspect, fps, theme, and duration in the project plan. Create or reuse a project, read its current state, and use `expectedRevision` on storyboard writes that accept it. Allocate frame counts to match the requested runtime.

## Dual-speed MCP control

Check `tools/list` and the advertised resources before starting a plan. If the host exposes only legacy video tools, use the direct video workflow below and treat platform DAG orchestration as unavailable in that session.

- **Direct speed (`direct`).** Use `create_project`, `render_shot_still`, `render_blender_preset`, `render_image_template`, or `import_library_asset` for single-step authoring and fast iteration. When a call is linked to a `CreationProject`, returned outputs become immutable `recorded` artifacts with `sourceMode: "direct"` and `verified: false`, advancing `CreationProject.revision`. The video host resolves the link by matching the video project ID to a `CreationProject` ID or to its video workspace reference.
- **Planned DAGs (`control`).** Use this surface for multi-step, parallel, or cross-domain work. Inspect `platform_capabilities`, create or reopen a project with `creation_project`, and use `plan_manage` to define the DAG and reuse plans from `videocreator://plan-templates`. For each task declare its capability, workspace, dependencies, artifact inputs, outputs, and required checks. The platform derives mandatory workspace, shot, and scene write claims automatically. Start with `run_control({ action: "start" })`. MCP defaults to a detached coordinator and waits for an active SQLite `coordinator_leases` handshake before returning. Studio defaults to its in-process loop and reuses any healthy external lease. Follow progress through `run_control`. Use `artifact_manage` to inspect checks and accept deliverables.
- **Task-scoped execution (`worker`).** Use `--toolset worker` for one assigned attempt with its `--plan`, `--task`, and `--attempt` IDs. Read its contract and allowed inputs through `worker_get_task_contract` and `worker_read_input_artifact`. Stage outputs with `worker_stage_output` and submit with `worker_submit_result`. Adapters and workers write only to staging during planned execution, including video showcase and still attachments in shadow workspaces. The coordinator checks artifacts, applies patch batches for `video`, `modeling`, `game`, and `custom` under `workspace-candidates/<commitId>/`, and runs workspace checkers against `workspaceRootOverride` before touching formal workspace directories. After checks and SQLite fencing succeed, it atomically swaps the candidates into place.

`platform_capabilities` reports `enforced: ["timeoutSec", "maxAttempts", "maxOutputBytes"]` and `advisory: ["maxMemoryMb"]`. The memory budget is reserved for future OS enforcement and remains advisory in v1.

## Replan and share artifacts

- `cancelTask` and `cancelPlan` directly terminate same-host worker process trees using persisted `workerPid` and `ownerHostname`. Heartbeat polling is the fallback. If polling cannot reach a cross-host worker, cancellation falls back to lease expiry.

- Read the current plan and checks before revising it. Use `plan_manage` with `append_tasks` to extend the DAG or `replace_pending` to replace unfinished work while preserving successful tasks. Use a fresh task ID when replacing a running task. `blocked` readiness follows dependencies. A plan that cannot progress enters recoverable `stalled` status. Replacing unfinished work marks unaccepted outputs from invalidated tasks `superseded`, making them ineligible for acceptance. Acceptance rechecks the producer `planRevision` and `inputArtifactHashes`.
- Review `verified` outputs (`verified: true`) and their evidence before accepting deliverables. `recorded` direct outputs remain unverified. A patch conflict leaves the planned output in CAS with `conflict` status so the patch can be rebased.
- Submit structured patches through `patch_submit` with the workspace kind, ID, patch kind, payload, and current workspace `baseRevision`. On `revision_conflict`, read the current revision and affected domain state, reconcile the intended change, and submit the updated patch.
- Hand off assets by artifact ID and SHA-256 when known. Keep CAS bytes immutable and work from staged copies. For example, let `modeling.generate_glb` produce one GLB and declare both `video.import_model_showcase` and `game.godot.import_asset` as dependents. Each consumes the same payload in its own workspace and can run in parallel when resources permit.

## Track 1 · 3D modeling, materials, and studio stills

- Route parametric hard-surface modeling and blueprint exports to `3d-sculta-showcase`. Probe `sculta-mcp` and keep the modeler an external companion. Import its `.glb` with `import_asset({ projectId, sourcePath, kind: "model_3d" })` and its `.svg` blueprint as `kind: "svg_blueprint"`.
- Search `models`, `materials`, `hdri`, and `blender-rigs` for curated assets. For a textured GLB, call `import_library_asset({ projectId, source: "models", itemId: "phone", materialId: "brushed-metal" })`. Use a `model_3d_showcase` shot with `modelAssetId` and optional `blueprintAssetId`, imported `hdriAssetId`, `screenAssetId`, and `screenMeshName`. For the curated phone use `screenMeshName: "Screen"` and the catalog's capture dimensions.
- Route custom modeling, conversion, lighting, and studio rendering to `3d-blender-modeling`. With `blender-3d` available, call `render_blender_preset({ projectId, presetId: "phone", materialId: "brushed-metal", hdriId: "photostudio-softbox", screenAssetId, placement: "right" })` for a transparent Cycles PNG. Supply a captured or imported image for a model with a screen mesh. Omit `screenAssetId` for products without one.
- Inspect the PNG for alpha edges, screen orientation, and readable detail. Pass its `asset.id` as `imageAssetId` to a precision image template, or composite it in a video shot.

## Track 2 · Precision and diffusion images

- Use `render_image_template({ projectId, presetId: "launch-orbit", props: { title }, imageAssetId })` for exact copy. The bundled catalog has 18 typographic layouts with auto-fit text. Use the preset's `defaultProps` keys, fixed canvas dimensions, and optional `fontId` from `fonts`. Check line breaks and glyphs in the PNG.
- Use `render_shader({ projectId, presetId: "film-halo", output: "image", timeSec: 1 })` for procedural stills. Use `capture_ui_page({ projectId, url, width, height, waitForSelector, actions })` for precise UI states, or supply `htmlContent` in place of `url`.
- Search `style-anchors`, then call `import_reference({ projectId, shotId, styleAnchorId })` and `compare_with_reference({ projectId, shotId, referenceId, frame })` to review composition, palette, and contrast. The imported reference supplies `referenceId` through its `id` field.
- Route optional generation to `diffusion-reference`. Call `generate_reference` with `projectId`, `shotId`, and `prompt`. The default external Brain provider hands generation back to the host, which then supplies a local `sourcePath` to `import_reference`. An enabled OpenAI-compatible Image API or ComfyUI MCP can generate through the same tool using its discovered `providerId`. Typeset final copy and composite captured UI through the precision workflow.

## Track 3 · Programmatic video, web recording, and audio

- Use `list_templates` and `get_component_catalog` to choose from the seven bundled project templates and eight components. Route by brief to `product-promo`, `ui-demo`, `tech-explainer`, `data-viz`, `motion-poster`, or `marketing-batch`.
- Search `source: "shots"` for the 16 bundled TSX recipes and inspect each recipe's defaults and supported props. Call `apply_shot_preset({ projectId, shotId, presetId, props, expectedRevision })` and check `ok` and `diagnostics`. Use `custom-shot-authoring` for sandboxed edits with `write_custom_shot({ projectId, shotId, tsxCode })` and project helpers with `write_shared_module({ projectId, moduleName, tsxCode })`.
- Use `render_shader({ projectId, presetId, output: "video", durationSec, fps })` for a procedural clip. Supply `fromAssetId` and `toAssetId` for transition recipes. Use `render_manim_scene({ projectId, presetId, quality: "preview" })` for math or algorithms and `record_web_scene({ projectId, url, durationSec, fps })` for motion or WebGL. If the page implements `window.renderAt(seconds)`, select `frameMode: "renderAt"` for frame-driven capture. Bind returned MP4 assets as `video_clip.props.videoAssetId`.
- Route narration, captions, music, and effects to `audio-tts-captions`. Lock narration copy, then run `sync_audio_timeline({ projectId, paddingSec: 0.25 })` with the selected `ttsToolId` when generating speech. Recheck shot and cue timing after audio alignment.
- For H.264 grading, find `lutId` in `luts`. Call `render_final({ projectId, lutId, normalizeLoudness: true, async: true })` when grading and normalizing a long or 3D render. Omit `lutId` for an ungraded render. Poll `get_render_status({ jobId })` until the artifact is ready.

## Track 4 · Interactive games (Godot 4.x / GDScript)

- Read `game-godot-4` through `read_skill` and use `platform_capabilities({ workspaceKind: "game" })` to check the available runtime. Scaffold the game workspace and import CAS GLBs with `game.godot.import_asset` and its revision-checked `godot_project_patch`.
- The audit verified headless checks, graphical context diagnostics, and version-matched export preflight. Run `game.godot.headless_check` for import, parsing, and logic. Live `game.godot.visual_capture` requires an installed Godot 4.x binary and a real graphics session. Display or graphics driver initialization failures yield `unavailable`. Scene or script runtime errors yield `failed`. For optional `game.godot.export`, verify packaging with a live `--export-release` run using the installed binary and exactly matching export templates.

## Video visual iteration, acceptance, and cleanup

1. Use `render_shot_still({ projectId, shotId, frames, imageFormat: "png" })` for a rapid PNG loop, often 1–2 seconds on a warm simple shot. Inspect opening, focal, and settled frames, and request `render_shot_preview` when timing or a transition needs playback.
2. Run `render_final`, then `verify_qc({ projectId, requireAudio })`. Call `get_keyframes({ projectId })` and inspect the 3×2 `contact-sheet.png`. Match the acceptance result to the current render and storyboard, check framing and text, and review playback for timing and audio.
3. Preserve the final deliverable, report, and QC evidence before clearing disposable build artifacts. Use `build_report({ projectId, cleanupBuild: true })` to finalize evidence and reclaim build artifacts in one step, or call `cleanup_project_build({ projectId, dryRun: true })` / `clear_cache({ dryRun: true })` to preview before cleaning.

## Pluggable resources and optional workers

- Use `configure_plugins` for the sections accepted by the live schema and verify the refreshed registry. Use `assetPacks` in the registry to mount an external catalog directory. Set `id`, `name`, `source: "external_pack"`, `rootPath`, `categories`, and `enabled`, with `<rootPath>/<category>/catalog.json` for production catalogs. Toggle `enabled` to include or exclude a pack, then check its probe and search for an item by source and ID. For an individual trusted media file outside a catalog, use `import_asset` with its resolved local path and media kind.
- Use `configure_plugins` to update `assetPacks`, `mcps`, `tools`, `skills`, `engines`, `diffusionProviders`, or `workers` (pass `target: "local"` to write machine-specific mounts, binaries, or worker profiles into gitignored `videocreator.plugins.local.json`, keeping `videocreator.plugins.json` clean and portable). Store credential values in `.env` and reference environment variable names in the registry.
- Codex defaults to an isolated, ephemeral worker session under the `videocreator_worker` MCP key to avoid collisions with user `config.toml`. It disables unrelated user MCP servers and explicitly approves only the four task-scoped tools listed above. Claude uses `--strict-mcp-config`, `--tools ""`, and `--permission-mode dontAsk`. Its `--allowedTools` list contains only the same four tools with the `mcp__videocreator__` prefix.
- When parallel fan-out is enabled, use `brain-worker-orchestration` for the mandatory live model audit, role-scoped tool access, disjoint shot assignments, and Brain-owned acceptance. With workers disabled, use direct tools and adapter-executed plan tasks as appropriate.
