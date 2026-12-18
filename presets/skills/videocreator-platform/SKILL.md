---
name: videocreator-platform
description: Route external-agent creation across 3D, precision and diffusion imaging, programmatic video, and Godot games through direct tools or planned DAGs.
---

# VideoCreator Platform

Use this as the external Brain's entry point. VideoCreator executes and records artifacts; the Brain directs, verifies, and accepts deliverables. The built-in skill pool is `presets/skills/` only: do not mount or instruct workers to import external skill directories.

## Start and intake

1. On control, call `platform_capabilities` or read `videocreator://platform-capabilities`. On direct, call `get_server_info` and check `role`, `version`, `registeredToolCount`, and `staleSourceDetected`. Confirm live tool schemas and resources before relying on version-dependent options.
2. Call `get_plugin_registry({ detail: "summary" })` and targeted `preflight_check({ targets })` (supports individual IDs or domain groups `"video"`, `"image"`, `"modeling"`, `"game"`). Inspect `workerRuntimes` and `modelRoutingAdvisory` before dispatch.
3. Read skills through `read_skill({ skillId })`; load only needed detail with `read_skill({ skillId, relativePath })`. Browse `videocreator://skills` first. Do not copy external host skill paths into the built-in registry.
4. **Mandatory ≥3-Proposal Creative Ideation & Proactive Q&A**: For every new creative kickoff or major structural plan across **video, image, 3D modeling, and game** (whether planned by the external Brain or delegated to a `director` worker in `directorMode: "ideation"`), prepare **at least 3 genuinely distinct proposals** differing in both visual/creative style (`styleDirection`) and overall content/workflow structure (`flowStructure`)—plus concrete tooling/cost trade-offs and a clear recommendation—then synthesize and present them to the user for lock-in (allowing single choice or hybrid blend). Whenever ambiguities affect the deliverable, proactively ask **1–3 concise, decision-shaping questions** alongside the options instead of guessing. Bypass multi-proposal ideation only for targeted single-shot edits, bug fixes, asset imports, or when the user explicitly locks one direction.
5. **Thematic World Lens.** Across the ≥3 proposals, consider related cultural, historical or physical worlds. Explain how each `thematicLens` changes the medium, semantic colors, typography or recurring symbols in `visualWorld`. Set the `authoringMode` to match the production route.
6. **Concept-First, Library-Second (Anti-Template-Gravity).** Lock the concept before browsing. Use `search_resource_library({ viewMode: "craft_only" })` for pure craft inspiration where the live schema supports it. Otherwise inspect `reuseMode: "inspect_pattern"` for craft. When the bespoke world falls outside the five built-in themes or the original sixteen shot presets, carry it through `storyboard.themeOverrides`, the `StyleBible` (`storyboard.styleBible`), and custom or hybrid layering.
7. Set aspect, fps, theme, runtime and frame count in the plan. Consult `videocreator://production-presets` for suitable assets after concept lock. Follow `docs/RESOURCE_INGESTION_GUIDE.md` and `npm run validate:presets` when expanding resources. Use `expectedRevision` on supported writes.

## Dual-speed control

- **Direct:** use `create_project`, `render_shot_still`, `render_blender_preset`, `render_image_template`, or `import_library_asset` for single-step work. Linked outputs become immutable `recorded` artifacts (`verified: false`) and advance the `CreationProject` revision.
- **Planned DAG:** use `platform_capabilities`, `creation_project`, `plan_manage`, `run_control`, `artifact_manage`, and `patch_submit` for multi-step or cross-domain work. Start from built-in templates (`dag-series-contact-sheet`, `dag-tension-keyframe-hybrid`, `dag-narrative-story-film`, `dag-science-knowledge-explainer`, `dag-3d-product-studio`, `dag-godot-4-playable-slice`, `dag-cross-domain-3d-to-video-and-game`), then revise with `append_tasks` or `replace_pending`. Handle `revision_conflict` by reconciling the current revision instead of overwriting it.
- **Task-scoped worker:** use `--toolset worker`; read the contract and inputs, stage artifacts, and submit through `worker_get_task_contract`, `worker_read_input_artifact`, `worker_stage_output`, and `worker_submit_result`. The coordinator verifies staged outputs before atomically applying workspace candidates. `platform_capabilities` reports enforced timeout, attempt, and output limits; memory is advisory.

## Track 1 - 3D modeling and studio stills

Route parametric hard-surface work to `3d-sculta-showcase`; probe `sculta-mcp`, import `.glb` as `kind: "model_3d"`, and `.svg` as `kind: "svg_blueprint"`. Use `search_resource_library` for `models`, `materials`, `hdri`, and `blender-rigs`; bind `modelAssetId`, `hdriAssetId`, `screenAssetId`, and `screenMeshName` on `model_3d_showcase`. For custom modeling or Cycles stills, use `3d-blender-modeling` and `render_blender_preset` when `blender-3d` is live. Inspect alpha edges, reflections, screen orientation, and readable detail before compositing.

## Track 2 - Precision and diffusion images

Use `render_image_template({ projectId, presetId, props, imageAssetId, fontId })` for exact copy, `render_shader` for procedural stills, and `capture_ui_page` for precise UI states. Read `style-anchors` and use `import_reference`, `inspect_reference`, and `compare_with_reference` for visual evidence. For structured generation, call `compile_prompt_blueprint` before `generate_reference`, then read `diffusion-reference`. Static series and covers route through `visual-series-designer` (Track A); high-tension action and tension-keyframe I2V route through `cinematic-action-prompt` (Track B). Browse the 3x3 visual galleries under `presets/prompt-packs/static-visual/galleries/`. Keep final typography, charts, UI, and 3D under programmatic control; inspect `appliedReferences` and `droppedReferences`.

## Track 3 - Programmatic video, web, and audio

Use `list_templates` and `get_component_catalog` when a bundled component fits the locked concept. Route by brief to `product-promo`, `narrative-storytelling` (60–180s fast-cut micro-narratives), `ui-demo`, `tech-explainer`, `data-viz`, `motion-poster`, or `marketing-batch`. Search `shots`, call `apply_shot_preset` with checked props, and use `custom-shot-authoring` for sandboxed TSX through `write_custom_shot`, `write_custom_shots_batch` (shared TS program), or `write_shared_module`. Use `render_shader`, `render_manim_scene`, `capture_ui_page`, and `record_web_scene`; bind returned assets. Route narration, beat analysis (`analyze_audio_track`), captions, music, and SFX to `audio-tts-captions`, then lock `sync_audio_timeline` (`generateSubtitleCues: true` for auto voice-aligned multi-color single-line cues). Preview all shots rapidly with `render_storyboard_preview_sheet` before `render_final` (per-shot segment cache auto-enables on multi-shot videos ≥120 frames; set `showProgressBar: false` for duration-change-resilient segment caching).

## Track 4 - Godot games

Read `game-godot-4` and check `platform_capabilities({ workspaceKind: "game" })`. Use `game.godot.import_asset` and revision-checked patches for GLBs and project files. Run `game.godot.headless_check` for import, parse, and logic. `game.godot.visual_capture` requires a real installed Godot 4.x graphics session; failures are `unavailable` unless scene or runtime errors make them `failed`. Verify optional export with the installed binary and exactly matching templates.

## Visual acceptance, cleanup, and routing

1. Call `render_storyboard_preview_sheet` for a fast whole-film overview and `render_shot_still` for opening, focal, and settled frames; inspect actual PNGs. Use `render_shot_preview` when motion or transition timing is the risk.
2. Run `render_final`, then `verify_qc({ projectId, requireAudio, sampleMode: "per_shot" })` (or `"even"`). Call `get_keyframes({ projectId })` and view the 3x2 `contact-sheet.png`. A green machine report still needs visual review; match evidence to the current render, storyboard, and audio.
3. Preserve final output, report, and QC evidence with `build_report({ projectId, cleanupBuild: true })`, or call `cleanup_project_build({ projectId, dryRun: true })` and `clear_cache({ dryRun: true })` before cleanup.
4. Use `configure_plugins` only within the live schema; store secrets in `.env` and names in the registry. Use `assetPacks` for an approved catalog directory, `import_asset` for a trusted standalone file, and `worker_run` for unified async worker jobs. When parallel work is enabled, follow `brain-worker-orchestration` and keep built-in skill bindings lean.
