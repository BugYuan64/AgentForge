---
name: brain-worker-orchestration
description: "Use when an external VideoCreator Brain plans, configures, dispatches, reviews, or accepts video, 3D, or image work delegated to optional workers. Audit live models and maximum reasoning effort, assign disjoint work with lean built-in skills, and validate the integrated render before delivery."
---

# VideoCreator Brain and Worker Orchestration

An external MCP Brain drives VideoCreator, owns the project contract, and decides when worker delegation helps. VideoCreator can render and verify a project with the Brain driving it directly.

## 1. Capability scoping, preflight, and routing

1. **Merge host + platform capabilities strictly within `enabled: true` resources**: inspect host tools plus `get_plugin_registry({ detail: "summary" })` (or `detect_agents({ detail: "summary" })`) and run targeted **`preflight_check({ targets, probeMode })`** (`"fast"` default ~1–2 s; `"live"` runs a bounded read-only CLI handshake to expose upstream HTTP 403/429 blocks before launching a batch) ONLY on candidate `enabled: true` executors, domain tools (`imageProviders`, `modelingTools`, `browserCapture`, `audioTools`, `mediaTools`, `gameTools`), or domain groups (`"video"`, `"image"`, `"modeling"`, `"game"`). Disabled resources (`enabled: false`) short-circuit immediately as `status: "disabled"` and must never be invoked or silently toggled on—always ask the user first before requesting `configure_plugins` with `userApprovedEnableToggle: true` and `approvalNote`. For `codex-cli`, `preflight_check` validates the binary, live `~/.codex/config.toml` model/effort, and syncs the layered `vc-worker` profile. On upstream CLI worker `HTTP 403`/`429` or idle timeouts, the built-in `WorkerCircuitBreaker` trips and skips blind retries—switch immediately to an enabled, ready `fallbackExecutorId` or finish directly as Brain.
2. **Dual Creation Mode & Decision Gate Boundary**: if the user did not specify `creationMode` on a new creative task (outside localized tweaks/bugfixes), ask first whether to run **`direct_generate`** (Brain autonomously picks the strongest enabled proposal, engine, providers, and nodes, then executes end-to-end through QC) or **`guided_debug`** (plan from `WorkflowNodeRegistry` via `videocreator://workflow-nodes`, pause at every controllable gate—including single-enabled-option confirmations—present ≥3 distinct proposals via Brain or `directorMode: "ideation"` + enabled pool options + 1–3 `openQuestions`, and resolve each gate via `plan_manage({ action: "resolve_gate" })`). Always pause for authorization boundaries (paid spend, external publish, destructive deletion, or toggling any `enabled: false` resource or workflow node).
3. **Model & effort gate**: inspect `available`, `effectiveModel`, `effectiveEffort`, `tier`, `maxConcurrency`, and capabilities. Prefer `model: "inherit"` so CLI workers track live host config; keep reasoning effort at `"max"` (or highest supported) across `worker_run`, `dispatch_worker`, `dispatch_workers`, `dispatch_pipeline`, and `rerun_shot`.
4. **Thematic World Lens.** Across the ≥3 proposals, consider related cultural, historical or physical worlds. Tie each `thematicLens` to medium, semantic color pairs, typography and recurring symbols in `visualWorld`. Record the tooling route in `authoringMode`.
5. **Independent image provider fallback ladder (strict `enabled: true` boundary)**: `imageProviders` are four completely independent resources (`external-brain-image-gen`, `agy-image`, `codex-image`, `comfyui-mcp`). Never mix or chain a disabled provider. Cap cloud image concurrency at `<= 2–3` staggered waves. On provider failure or HTTP 429/quota errors: (a) reduce concurrency & retry once after backoff -> (b) switch cleanly to another **`enabled: true` & `ready`** provider in `imageProviders` (for example, between `external-brain-image-gen` and `agy-image`) -> (c) if a disabled provider such as `comfyui-mcp` or `codex-image` would help, ask the user before enabling it -> (d) otherwise use procedural SVG/Canvas/Remotion motion or CC0 preset assets without fabricating unrendered art.

## 2. Roles and project contract

| Role | Responsibility |
| --- | --- |
| External Brain | Owns brief, `storyboard` (including `styleBible`), timing, theme, shared modules, asset imports, integration, final render, QC, and acceptance. |
| `director` | In `directorMode: "ideation"`, outputs ≥3 distinct creative proposals + `openQuestions` (`output/proposals.json`) for Brain-to-user lock-in; in `directorMode: "storyboard"`, authors the locked `StoryboardSchema`-valid plan (`output/storyboard.json`). |
| `template_filler` | Supplies schema-valid props (`output/props-patch.json`) for its assigned shot. |
| `shot_coder` | Authors or revises sandboxed TSX (`output/shot.tsx`), typechecked locally only via `npx tsc --noEmit -p tsconfig.worker.json`. |
| `visual_reviewer` | Audits stills/contact sheets, side-by-side comparisons, and machine QC (`output/review.json`). Brain owns final acceptance. |

Lock aspect, fps, duration, theme, `styleBible`, copy, and asset IDs before parallel shot work. Assign disjoint `shotId` locks and use `expectedRevision` on supported writes.

## 3. Unified async worker engine (`worker_run`) and isolation

- **Preferred entry**: use **`worker_run`** (`action: "probe" | "start" | "batch" | "status" | "wait" | "cancel"`). Jobs persist under `<dataRoot>/worker-jobs/` so multi-shot batches survive MCP restarts without timeouts.
- **Controlled snapshot + Zero-MCP default**: each worker receives an isolated `workerDir` containing `AGENTS.md`, `TASK_BRIEF.md`, staged built-in `skills/<id>/{SKILL.md, references/, styles/}`, `context/storyboard.snapshot.json`, `context/assets.manifest.json`, `context/references.manifest.json`, read-only `context/shared/*`, `context/previous-shot.tsx` (on revisions), `tsconfig.worker.json`, `attachments/*`, and `output/`.
- **Zero-MCP by default (`includeVideoCreatorMcp: false`, `mcps: []`) & secret stripping**: attach companion MCPs (`sculta-mcp`, etc.) only when live tool calls are strictly needed. Worker and external MCP subprocesses strip sensitive host env vars (`*_API_KEY`, `*_TOKEN`, `*_SECRET`, etc.) by default; explicitly list required keys in per-executor or per-MCP `passEnv` when needed.
- **Layered CLI isolation**: Codex uses `-p vc-worker` (or ephemeral `-p vc-worker-<hash10>` with collision aliasing `vc_<id>`, never mutating `~/.codex/config.toml`); Claude uses `--strict-mcp-config`, `--no-session-persistence`, `--disable-slash-commands`; Agy uses `--sandbox`, `--disable-slash-commands`, and explicit deny settings.

## 4. Lean built-in skill & asset selection (anti-bloat rule)

- **Built-in pool only**: platform workers use ONLY built-in skills from `host/skills/` and `domains/{media,modeling,game}/skills/` (never external host skill directories; external skills stay on the external Brain host).
- **Keep bindings lean (1–3 skills per worker)**: pass only the built-in skill IDs directly relevant to the assigned task—never flood `shot_coder` or `director` with unrelated tracks. The injector automatically stages each selected skill's `references/` and `styles/` text subtrees so workers load detail progressively on demand.
  - Video, 3D & Game tracks: `product-promo`, `narrative-storytelling`, `ui-demo`, `tech-explainer`, `data-viz`, `motion-poster`, `marketing-batch`, `custom-shot-authoring`, `audio-tts-captions`, `3d-blender-modeling`, `3d-sculta-showcase`, `game-godot-4`, `visual-qc-review`.
  - Structured prompt tracks: `diffusion-reference`, `visual-series-designer` (Track A static/series/covers), `cinematic-action-prompt` (Track B action/epic/I2V).
- **Concept-First, Library-Second (Anti-Template-Gravity).** Lock the concept before browsing. Use `search_resource_library({ viewMode: "craft_only" })` for pure craft inspiration where the live schema supports it. Otherwise inspect `reuseMode: "inspect_pattern"` for craft. When the bespoke world falls outside the five built-in themes or the original sixteen shot presets, carry it through `storyboard.themeOverrides`, the `StyleBible` (`storyboard.styleBible`), and custom or hybrid layering.
- Discover suitable assets after concept lock via `videocreator://production-presets`, `videocreator://asset-packs`, and `search_resource_library({ source, query, commercialSafeOnly: true })`. Use `configure_plugins({ target: "local" })` for machine-specific binaries or asset packs; any change to a resource's `enabled` boolean requires explicit user confirmation (`userApprovedEnableToggle: true` + `approvalNote`); keep secrets in `.env`.

## 5. Integrate, verify, and report

1. Wait for jobs (`worker_run({ action: "wait", jobIds })`), confirm `audit.suspiciousHits` is empty, and inspect changed shots with `render_shot_still` / `render_shot_preview`.
2. Run `render_final({ projectId, segmented: "auto", async: true })`, then `verify_qc({ projectId, sampleMode: "per_shot" })` and inspect `get_keyframes({ projectId })` contact sheets before recording acceptance.
3. Finalize with `build_report({ projectId, cleanupBuild: true })` and confirm hashes via `show_report({ projectId })`.
