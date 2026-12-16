---
name: brain-worker-orchestration
description: >-
  Use when an external VideoCreator Brain plans, configures, dispatches, reviews,
  or accepts video, 3D, or image work delegated to optional workers. Audit live
  models and maximum reasoning effort, assign disjoint work and scoped skills,
  and validate the integrated render before delivery.
---

# VideoCreator Brain and Worker Orchestration

An external MCP Brain drives VideoCreator, owns the project contract, and decides when worker delegation helps. VideoCreator can render and verify a project with the Brain driving it directly.

## 0. Mandatory runtime audit before dispatch

1. Start with `detect_agents` and `get_plugin_registry`. Inspect `workerRuntimes` and `modelRoutingAdvisory`. If the discovery handler is unavailable, use the registry snapshot. Repeat the audit after any configuration change and before a dispatch or rerun.
2. Check each candidate and fallback for `available`, `effectiveModel`, `effectiveModelSource`, `effectiveEffort`, `effectiveEffortSource`, `tier`, `maxConcurrency`, and role capabilities. Verify the resolved model against the detected catalog when one is available. Different tiers can resolve to the same model.
3. Route complex work to stronger available models and simpler work to lighter models when the registry offers a meaningful choice. Set `effort: "max"` for every selected worker, or use the highest supported `ExecutorEffort` value for its exact model and executor. Use `ultra` only when supported as the maximum. Keep effort at that level regardless of task difficulty. If the model or maximum effort remains unresolved, resolve it before dispatch or handle the task directly.
4. Apply this gate to `dispatch_worker`, `dispatch_workers`, `dispatch_pipeline`, and `rerun_shot`. When overriding a model or effort, check the resolved values with `dryRun: true` on `dispatch_worker` or `dispatch_workers`. Audit fallback defaults independently because they can resolve differently from primary overrides.

## 1. Roles and project contract

| Role | Responsibility |
| --- | --- |
| External Brain | Owns the brief, storyboard, timing, theme, shared modules, asset imports, resource configuration, integration, final render, QC, and acceptance. |
| `director` | Proposes a storyboard from the brief, available assets, and template and component contracts. The Brain reviews its proposal before shot work. |
| `template_filler` | Supplies schema-valid props for its assigned template shot. |
| `shot_coder` | Authors or revises TSX and inspects previews for its assigned custom shot. |
| `visual_reviewer` | Reviews renders and QC evidence, identifies affected shots, and returns an `approve` or `revise` recommendation. The Brain owns acceptance. |

Agree on output aspect, frame rate, duration, theme, copy, and asset IDs before parallel shot work. Give each worker the task, expected output, acceptance criteria, and `projectId`. Include `shotId` for `template_filler` and `shot_coder`. Let the Brain integrate structured outputs and coordinate shared changes. Use `expectedRevision` on supported writes to detect stale edits.

## 2. Configured workers and isolated dispatch

- Discover executor IDs, role bindings, MCPs, and skills from `get_plugin_registry`. When configuration needs to change, use `configure_plugins` with the supported sections. An array supplied in the patch replaces that section, so carry forward unrelated entries. A supplied `workers.executors` map also replaces that map. For machine-specific executors, paths, or dependencies, use the optional gitignored `videocreator.plugins.local.json` override. Check `localOverridePath` and `hasLocalOverride` in the registry. With an existing override, configuration saves target it by default. Keep credentials in `.env` and store environment variable names in the registry.
- Use `dispatch_worker` for a single role, `dispatch_workers` for independent tasks, `dispatch_pipeline` for a full worker workflow with optional per-role `orchestration` overrides, and `rerun_shot` for a targeted revision. For parallel tasks, assign disjoint `shotId` locks and stay within both the batch limit and each executor's reported `maxConcurrency`. Complete shared storyboard, asset, and audio changes before parallel shot edits.
- Start each attempt in its isolated workspace with the staged instructions, designated skills, role-scoped VideoCreator MCP, and explicitly selected companion MCPs. Workers use only their staged context. Keep sessions stateless with unrelated user MCPs and memories disabled. For Codex CLI the adapter uses `--ephemeral` and `features.memories=false`. Require equivalent isolation from other adapters before delegating to them. Use the dry-run workspace and staged configuration to inspect task scope before execution.

## 3. Select skills and production assets

Read `videocreator://skills` or call `read_skill()` to discover registered skills and live availability, then read any specific skill with `read_skill({ skillId })`. Pass only the registered skill IDs relevant to each role in `skills`, and pass only available companion MCP IDs needed by that task in `mcps`.

- Choose the scene guide matching the actual work, such as `product-promo`, `ui-demo`, `tech-explainer`, `data-viz`, `motion-poster`, or `marketing-batch`.
- Select `custom-shot-authoring` for TSX, `audio-tts-captions` for audio and timing, `3d-blender-modeling` or `3d-sculta-showcase` for the media workflow in use, `diffusion-reference` for optional visual guidance, and `visual-qc-review` for review.

Inspect `config.assetPacks` and its probes in `get_plugin_registry` (or read `videocreator://asset-packs`). Mount or toggle external packs via `configure_plugins({ assetPacks, target: "local" })`. Search active mounted preset catalogs with `search_resource_library` and inspect the returned `packId` and `packName`. For an individual trusted file outside a catalog, use `import_asset({ projectId, sourcePath, kind })`.

Read `videocreator://production-presets` and `videocreator://resource-library` for the repository catalogs. Search with `search_resource_library({ source: "all", query, commercialSafeOnly: true })`, then select a `source` and `itemId` for full metadata and add `includeSource: true` for a recipe. Follow `nextOffset` when present. Check individual licenses and attribution requirements. Use the catalog ID to select a preset and the returned project `asset.id` to bind imported media.

- For 3D, browse `models`, `materials`, `hdri`, and `blender-rigs`. Import a textured model or HDRI with `import_library_asset`, or render a transparent product still with `render_blender_preset`.
- For motion, inspect `shots` for defaults and supported props before `apply_shot_preset`. Check its diagnostics. `vectors`, `shaders`, and `manim` provide options for path animation, transitions, and explanatory clips.
- For images, inspect `style-anchors` and `image-templates`. Use `import_reference` and `compare_with_reference` for visual review, and `render_image_template` for exact copy. Inspect `workflows` for optional ComfyUI dependencies.
- For typography, audio, and grading, import `fonts` and `audio`, then bind their IDs in the storyboard. For H.264, pass a `luts` ID as `render_final.lutId` when the project calls for grading. `normalizeLoudness: true` targets −14 LUFS.
- For reusable web clips, look under `source: "library"` for entries with `recording` metadata. `record_web_scene({ projectId, libraryItemId })` uses the entry's capture settings and returns a video asset.

## 4. Integrate, verify, and report

1. Check returned worker results and use `get_run_status({ runId })` when a run ID is available. Integrate valid outputs, inspect changed shots with `render_shot_still` or `render_shot_preview`, and fix affected shots before rendering the final project.
2. Run `render_final({ projectId })`, and then `verify_qc({ projectId })` on the current output. Retrieve the 3×2 contact sheet with `get_keyframes({ projectId })` and inspect it. Evaluate playback and audio when the delivery calls for them. If edits make QC stale, rerender and verify again before recording a pass.
3. Call `build_report({ projectId, cleanupBuild: true })` (or `build_report({ projectId })` followed by `cleanup_project_build`) after acceptance to collect tamper-evident evidence and reclaim disposable build artifacts while keeping the final render, QC, and report intact. Use `show_report({ projectId })` to confirm the recorded state and evidence hashes.
