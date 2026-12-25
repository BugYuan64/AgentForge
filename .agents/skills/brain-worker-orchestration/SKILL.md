---
name: brain-worker-orchestration
description: "Use when an external VideoCreator Brain plans, configures, dispatches, reviews, or accepts video, 3D, or image work delegated to optional workers. Audit live models and maximum reasoning effort, assign disjoint work with lean built-in skills, and validate the integrated render before delivery."
domain: host
kind: role_core
targetRoles: [brain]
loadPolicy: on_demand
---

# VideoCreator Brain and Worker Orchestration

An external MCP Brain drives VideoCreator, owns the project contract, and decides when worker delegation helps. VideoCreator can render and verify a project with the Brain driving it directly.

## 1. Capability scoping, preflight, and routing

1. **Merge host + platform capabilities strictly within `enabled: true` resources**: Inspect host tools plus `media_env(action="registry")` (or `modeling_env`/`game_env`) and run targeted **`preflight_check({ targets, probeMode })`** (`"fast"` default ~1–2 s; `"live"` runs a bounded read-only CLI handshake to catch upstream HTTP 403/429 blocks) ONLY on candidate `enabled: true` executors, domain tools, or domain groups (`"video"`, `"image"`, `"modeling"`, `"game"`). Disabled resources (`enabled: false`) short-circuit as `status: "disabled"` and must never be toggled silently—ask the user before calling `media_env`/`modeling_env`/`game_env` `action="configure"` with `userApprovedEnableToggle: true` and `approvalNote`. On upstream `HTTP 403`/`429` or idle timeouts, `WorkerCircuitBreaker` trips and skips blind retries—switch to an enabled, ready fallback candidate or finish directly as Brain.
2. **Dual Creation Mode & Decision Gate Boundary**: When `creationMode` is unspecified on a new creative task, ask the user first to choose **`direct_generate`** vs **`guided_debug`** (pause at every controllable `WorkflowNodeRegistry` gate via `videocreator://workflow-nodes` and resolve via `plan_manage(action="resolve_gate")`). Always pause before paid spend, external publish, destructive deletion, or toggling any `enabled: false` resource.
3. **Adapter model/effort catalogs, last-used selection & Worker allocation sets**: Query `{media,modeling,game}_env(action="list_models")` or `platform_capabilities(action="list_models")` to inspect live `availableModels`, `supportedEfforts`, and `roster` (`roleExecutionRoster`). Present all 3 built-in roles' enabled adapters and `lastUsed` defaults (single adapter for `director`/`visualReviewer`; concurrent `allocationSet` slots for `workers`) to the user with proposals—default strictly to `lastUsed` without inventing priority weights. Use `action="switch_model"` (`scope="executor"|"role_candidate"|"role_last_used"|"worker_allocation_set"`) to probe-validate and persist switches; failed probes never overwrite prior annotations. Prefer heterogeneous model families between authors and `visualReviewer`.
4. **Thematic World Lens**: Across ≥3 proposals, ground options in distinct cultural, historical, or physical worlds (`thematicLens` + `visualWorld` + `authoringMode`).
5. **Independent image provider fallback ladder (`enabled: true` only)**: `imageProviders` (`external-brain-image-gen`, `agy-image`, `codex-image`, `comfyui-mcp`) run strictly independently. Cap cloud image concurrency at `<= 2–3` staggered waves. On 429/quota errors: reduce concurrency and retry once -> switch to another enabled & ready image provider -> ask user before enabling a disabled provider -> or fall back to procedural SVG/Remotion/CC0 presets.

## 2. Four-role model and Layer-1 executor plugins

| Role | Concurrency & Contract |
| --- | --- |
| External Brain | **Executive Producer / Orchestrator**: owns user dialogue, Option B approvals, `guided_debug` gates, render queues, integration, and final acceptance. |
| `director` (`maxConcurrency: 1`, platform-level) | **Art Director / Chief Planner (Zero-MCP, artifact-only)**: `ideation` (`output/proposals.json`), `refine` (`output/refined-spec.json`), `storyboard` (`output/storyboard.json`), or `plan` (`output/plan-draft.json`). Dispatched via `plan_manage(dispatch_director)`, `media_ideation(dispatch_director)`, `modeling_ideation(dispatch_director)`, or `game_ideation(dispatch_director)`. |
| `template_filler` / `shot_coder` / `blender_scene_coder` | **High-Concurrency Technical Artists (4–6 parallel, Zero-MCP)**: author sandboxed TSX (`output/shot.tsx`), props (`output/props-patch.json`), or Blender 5.3 Python (`output/scene.py`) consuming `context/compiled-spec.json`, `executionTokens`, and shared modules, verified via host Tier-1 smoke previews (write-render separation). |
| `visual_reviewer` (`maxConcurrency: 1`, platform-level, multimodal hard gate) | **Independent Multimodal Critic (Zero-MCP, heterogeneous VLM recommended)**: audits contact sheets, seam strips, 3D turnarounds, or live Godot captures against `executionTokens.forVisualReviewer` (`output/review.json`). Non-multimodal executors NEVER approve—they return `needs_brain_visual_review`. Dispatched via `run_control(dispatch_visual_review)`, `qc_and_report(visual_review)`, `inspect_glb(visual_review)`, or `godot_verify(visual_review)`. |

All built-in executor adapters (`codex_cli`, `agy_cli`, `claude_cli`, `builtin_api`, `deterministic_local`) and custom `RoleExecutorPlugin` kinds stay externalized from the platform kernel, pass per-session CLI model/effort flags without mutating host CLI defaults, auto-create `$CODEX_HOME/agentforge-worker.config.toml` for Codex Zero-MCP isolation, and implement `listModels()` + `validateModel()` with `supportedEfforts`. Top-level `roles.{brain, director, visualReviewer, workers}` expose unified role interfaces (`adapters` + `lastUsed`, no priority-weight routing), keeping `director` and `visualReviewer` independent of `roles.workers.enabled` while `roles.workers.lastUsed.allocationSet` assigns each concurrent worker slot to an explicit `(adapterId, model, effort)`.

## 3. Isolated bundles, Zero-MCP default, and GPU serialization

- **Preferred entries**: Media uses `worker_and_handoff(action="worker_probe"|"worker_start"|"worker_batch"|"worker_wait"|"worker_status"|"worker_cancel")`; Modeling 3D uses `render_studio_still(action="author_scene"|"author_batch"|"render_scene")`. Jobs persist under `<dataRoot>/worker-jobs/`.
- **Controlled snapshot + Layer-2A `workerSkillRefs`**: Each worker receives an isolated `workerDir` containing `AGENTS.md`, `TASK_BRIEF.md`, staged built-in `skills/<id>/{SKILL.md, references/, styles/}` (plus automatic Layer-2A tool-driver compat guides such as `blender-5.3-eevee-compat.md`), `context/storyboard.snapshot.json` (with `executionTokens` & `antiDriftNegatives`), `context/compiled-spec.json`, `context/assets.manifest.json`, `context/references.manifest.json`, read-only `context/shared/*`, `tsconfig.worker.json`, `attachments/*`, and `output/`.
- **Zero-MCP default & secret stripping**: Attach companion MCPs (`sculta-mcp`, task-scoped `videocreator_worker`) only when strictly required. `sanitizeWorkerEnv` strips sensitive host env vars (`*_API_KEY`, `*_TOKEN`, `*_SECRET`) unless explicitly listed in `passEnv`. Heavy 1080p Blender/Remotion renders serialize behind the cross-process `gpu_render` lock while coding workers run in parallel.

## 4. Lean built-in skill & asset selection

- **Built-in 3-layer pool only (1–3 skills per worker)**: Never flood workers with unrelated tracks or external host skill folders.
  - Role-core positioning (`host/skills/roles/{brain,director,visual-reviewer,worker}/`, always loaded per role): `role-brain-core`, `role-director-core`, `role-visual-reviewer-core`, `role-worker-core`.
  - Style-neutral domain positioning & workflows (`domains/{image,video,modeling,game}/skills/domain/`): `<domain>-domain-orchestration`, `<domain>-director-workflow`, `<domain>-visual-review-rubric`, plus domain production guides (`image-generation-pipeline`, `image-precision-render`, `visual-series-designer`, `product-promo`, `narrative-storytelling`, `ui-demo`, `tech-explainer`, `data-viz`, `motion-poster`, `marketing-batch`, `music-beat-mv`, `custom-shot-authoring`, `audio-tts-captions`, `diffusion-reference`, `diffusion-video-pipeline`, `cinematic-action-prompt`, `3d-blender-modeling`, `3d-sculta-showcase`, `game-godot-4`).
  - Expandable on-demand domain style skills (`domains/{image,video,modeling,game}/skills/styles/`, `loadPolicy: on_demand`, matched strictly by job content or explicit `styleSkills`): e.g. Image (`style-bold-headline`, `style-collage-journal`, `style-editorial-minimal`, `style-product-studio-keylight`), Video (`style-papercraft-3d`, `style-guofeng-craft-macro`, `style-craft-stopmotion-hybrid`, `style-editorial-kinetic-typography`), Modeling (`style-studio-clay-lookdev`, `style-hard-surface-industrial-pbr`), Game (`style-crisp-2d-arcade`, `style-lowpoly-tactile-3d`).
- **Concept-First, Library-Second**: Lock concept before browsing. Discover assets via `videocreator://resource-library`, `videocreator://asset-packs`, and `media_catalog(action="search_library", commercialSafeOnly=true)` / `modeling_catalog(action="search")`. When bespoke worlds go beyond the 5 themes or 20 shot presets, express them via `themeOverrides`, `styleBible`, and custom/hybrid shots.

## 5. Integrate, verify, and report

1. Wait for jobs (`worker_and_handoff(action="worker_wait", jobIds)`), confirm `audit.suspiciousHits` is empty, and inspect changed shots via `render_media(action="still"|"shot"|"preview_sheet", sampleMode="seam")`.
2. Run `render_media(action="final", segmented="auto", async=true)`, then `qc_and_report(action="verify_qc", sampleMode="per_shot")`, inspect `qc_and_report(action="keyframes")`, and optionally run `qc_and_report(action="visual_review")` before `submit_review`.
3. Finalize with `qc_and_report(action="build_report", cleanupBuild=true)` and confirm hashes via `qc_and_report(action="show_report")`.
