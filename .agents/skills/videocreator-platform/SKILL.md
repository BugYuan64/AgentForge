---
name: videocreator-platform
description: Route external-agent creation across 3D, precision and diffusion imaging, programmatic video, and Godot games through direct tools or planned DAGs.
---

# VideoCreator Platform

Use this as the external Brain's entry point. VideoCreator executes and records artifacts; the Brain directs, verifies, and accepts deliverables. Built-in skills (19 total) live strictly under `host/skills/` and `domains/{media,modeling,game}/skills/`: never mount external skill directories. For low-token operation, mount the ~620-token 4-tool Gateway (`npm run mcp:gateway`: `domain_discover`, `domain_call`, `domain_resource`, `domain_skill`), or run standalone domain MCPs/CLIs (`mcp:media`/`vc:media`, `mcp:modeling`/`vc:modeling`, `mcp:game`/`vc:game`, `mcp:control`). **Always pass the user's absolute project working directory as `projectDir` (or `--project-dir`) when creating projects or producing outputs so build caches and deliverables stay out of the platform repo.**

## Start and intake

1. **Inspect live surface**: On `control`, call `platform_capabilities` / `get_server_info` or read `videocreator://platform-capabilities`. On domain MCPs, call `media_env(action="info")`, `modeling_env(action="info")`, or `game_env(action="info")`. Confirm live tool schemas before relying on version-dependent options.
2. **Strict `enabled: boolean` Resource Governance (Single-Source Registry v3)**: Inspect `media_env(action="registry")` / `modeling_env(action="registry")` / `game_env(action="registry")` and run targeted `preflight_check({ targets })` (or `media_env(action="preflight")`). Root `agentforge.plugins.json` (+ `.local.json`) governs all functional pools (`imageProviders`, `videoProviders`, `modelingTools`, `browserCapture`, `audioTools`, `mediaTools`, `gameTools`, `engines`, `skills`, `assetPacks`, `promptPacks`, `workers`) with Layer-1 `RoleExecutorPlugin`, Layer-2A `ToolDriverPlugin`, and Layer-2B `CapabilityProviderPlugin` adapters. **Only use `enabled === true` resources.** Any `enabled` toggle requires explicit user confirmation (`userApprovedEnableToggle: true` + `approvalNote`).
3. **Read skills on demand**: Use Gateway `domain_skill({ domain, skillId, subPath })`, `media_catalog(action="read_skill")`, `modeling_catalog(action="read_skill")`, or `game_skills(action="read")`. Browse `videocreator://skills` first.
4. **Dual Creation Mode Gate (`direct_generate` vs `guided_debug`)**: For every new creative kickoff across video, image, 3D modeling, and game (outside localized edits or bug fixes), check whether `creationMode` is specified. If unspecified, ask the user to choose:
   - **`direct_generate`**: Autonomously choose the strongest route, engine, and providers strictly from `enabled: true` resources and run end-to-end through full QC.
   - **`guided_debug`**: Plan from `WorkflowNodeRegistry` (`videocreator://workflow-nodes`) and pause at every controllable gate—even when only 1 enabled resource exists—presenting ≥3 distinct proposals and 1–3 concise questions, then unlocking via `plan_manage(action="resolve_gate")`.
5. **Two-Phase Entry (`ideation` -> `refine`) & Anti-Bloat Token Translation**:
   - Open direction (`entryMode: "ideation_then_refine"`): run `media_ideation` / `modeling_ideation` / `game_ideation` (or `dispatch_director` with `directorMode: "ideation"`) to produce 3–6 options -> lock -> `refine`.
   - Detailed style/specs supplied (`entryMode: "direct_refine"`): skip Phase 1 and run `prompt_manage` / `modeling_prompt` / `game_prompt` (`expand_contract` -> `evaluate` -> `compile`) directly, preserving user style verbatim while generating `antiDriftNegatives` and engine-routed `executionTokens` (`forDiffusion`, `forRemotion`, `forBlender`, `forGodot`, `forVisualReviewer`).
6. **Concept-First, Library-Second**: Lock the concept before browsing. Use `media_catalog(action="search_library")` (`videocreator://resource-library`) for craft inspiration; when a bespoke world goes beyond the 5 themes or 20 shot presets, carry it via `storyboard.themeOverrides`, `storyboard.styleBible`, and custom/hybrid shots. Follow `docs/RESOURCE_INGESTION_GUIDE.md` and `npm run validate:presets` when expanding resources.

## Control surfaces (6 servers · 50 tools)

- **Domain MCPs**: fast single-domain creation via `media` (15 tools), `modeling` (10 tools), and `game` (9 tools); cross-domain exchange uses immutable SHA-256 `agentforge.handoff.v1` bundles (`handoff_bundle` / `worker_and_handoff`).
- **Control Plane DAG (`control`, 8 tools)**: `platform_capabilities`, `creation_project`, `plan_manage` (includes `resolve_gate`, `dispatch_director`, `import_plan_draft`), `run_control` (includes `dispatch_visual_review`), `artifact_manage`, `patch_submit`, `get_server_info`, `preflight_check`. Built-in templates (`videocreator://plan-templates`): `dag-scene-reference-to-code`, `dag-series-contact-sheet`, `dag-tension-keyframe-hybrid`, `dag-narrative-story-film`, `dag-science-knowledge-explainer`, `dag-3d-product-studio`, `dag-godot-4-playable-slice`, `dag-cross-domain-3d-to-video-and-game`.
- **Scoped Worker (`platform/mcp/workerCli.ts`, 4 tools)**: `worker_get_task_contract`, `worker_read_input_artifact`, `worker_stage_output`, `worker_submit_result`.

## Track 1 - 3D modeling and studio stills (`modeling`, 10 tools)

Use `modeling_env`, `modeling_catalog` (honors `assetPacks`), `modeling_ideation`, and `modeling_prompt`. Route parametric hard-surface work to `3d-sculta-showcase` (`sculta_session` / `generate_glb`) and organic/Cycles/EEVEE 5.3 scenes to `3d-blender-modeling` (`generate_glb`, `apply_material`, `inspect_glb(action="glb"|"verify_blender_script"|"visual_review")`, `render_studio_still(action="still"|"author_scene"|"author_batch"|"render_scene")`). Export `.glb` + preview stills via `handoff_bundle(action="export")`.

## Track 2 - Precision and diffusion images (`media`)

Use `media_produce(action="image_template")` for exact Safe-Zone copy, `media_produce(action="shader")` for procedural stills, and `web_capture(action="still")` for UI captures. Manage references via `reference_manage(action="generate"|"import"|"inspect"|"sheet"|"compare"|"promote")` across strictly independent `enabled: true` `imageProviders` (`external-brain-image-gen`, `agy-image`, `codex-image`, `comfyui-mcp`). Route static series/covers to `visual-series-designer` (Track A) and high-tension I2V to `cinematic-action-prompt` (Track B).

## Track 3 - Video (`video-code` vs `video-diffusion`) & Non-Destructive User Asset Editing

- **Programmatic Video (`video` adapter)**: Create with `media_project(action="create", projectDir=...)`; inspect templates/components via `media_catalog`. Run `prompt_manage(expand_contract -> evaluate -> compile_storyboard -> save)` before writing shots or generating plates. For narrative/art-directed videos, follow Scene-Reference-First (`reference_manage(sheet)` -> bind `referenceId` & `visualDriver` -> `shot_code(write_shot|write_shared|write_batch|apply_preset)` -> `reference_manage(compare)`). Route audio/TTS/captions to `audio-tts-captions` (`audio_manage(action="analyze"|"sync_timeline"|"transcribe_asr")`).
- **Non-Destructive User Media Editing**: Keep user sources read-only; derive immutable assets under `assets/derived/*` via `asset_manage(action="trim_video"|"crop_image"|"slice_audio"|"extract_frame")` or non-destructive `video_clip` (`trimEndSec`/`cropRect`/`focalPoint`) and `musicTracks` (`sourceTrimStartSec`/`sourceTrimEndSec`/`fadeInSec`/`fadeOutSec`).
- **Diffusion Video (`video-diffusion` adapter)**: Use `media_produce(action="diffusion_video")` + `bind_clip` via `diffusion-video-pipeline` strictly on `enabled: true` `videoProviders` (`cloud-video-generic`, `kling-api`, `kling-cli`, `veo-api`, `seedance-api`, `comfyui-video-mcp`); falls back honestly to `plate_animated` when none enabled. Never read `~/.kling/.credentials`.

## Track 4 - Games (`game`, 9 tools)

Confirm the single locked `enabled: true` engine (`godot4` -> read `game-godot-4`). Drive standalone projects via `game_env`, `game_skills`, `game_ideation`, `game_prompt`, `godot_scaffold(projectDir=...)`, `godot_import_asset` (accepts `handoffBundlePath`), `godot_author`, and `godot_verify(check="workspace_lint"|"headless_check"|"visual_capture"|"export_readiness"|"visual_review")`, or cross-domain `game.godot.*` DAG tasks. Graphical checks without a real display session remain `unavailable` and never count as `passed`.

## Visual acceptance, cleanup, and worker delegation

1. Preview rapidly with `render_media(action="preview_sheet", sampleMode="mid"|"tri"|"seam")` and `render_media(action="still"|"shot")`; inspect actual PNGs.
2. Render final via `render_media(action="final", async=true)` (`status`/`cancel`), then verify with `qc_and_report(action="verify_qc", sampleMode="per_shot")`, `keyframes`, `visual_review` (multimodal hard gate), and `submit_review`.
3. Finalize and reclaim build caches via `qc_and_report(action="build_report", cleanupBuild=true)` or `media_project(action="cleanup"|"clear_cache")`.
4. When optional parallel workers are enabled, follow `brain-worker-orchestration` and drive jobs via `worker_and_handoff` / `render_studio_still(author_batch)`.
