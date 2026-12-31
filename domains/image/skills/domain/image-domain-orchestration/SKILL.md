---
name: image-domain-orchestration
description: Position the standalone Image Studio domain and orchestrate Brain, Director, Worker, and Visual Reviewer roles across style-neutral precision and diffusion image workflows.
domain: image
kind: workflow
targetRoles: [brain, director]
loadPolicy: auto_on_domain_task
---

# Image Domain Orchestration

The Image domain owns standalone single-image, multi-page series, precision HTML/CSS poster, template typesetting, reference-sheet, and parallax-layer asset creation. Downstream domains (`video`, `modeling`, `game`) consume image outputs via `agentforge.handoff.v1` bundles.

## Domain positioning (style-neutral default · prompt-driven execution)

- **Style-neutral default**: without a loaded style skill, apply zero preset palette, typography look, border treatment, or layout aesthetic—define only clean structural hygiene (`identity_truth`, exact copy locks, safe zones, aspect ratios, reference isolation).
- **Concrete prompt end-to-end execution**: when the user supplies concrete prompt content (subject, mood, palette, lighting, typography, composition, or custom style), carry it verbatim through the full Image pipeline (`image_env(preflight)` → `image_ideation`/`direct_refine` → `image_prompt` → `image_project(create)` → `image_generate` → `image_edit` → `image_qc_and_handoff(verify_qc|visual_review|approve_asset|export_handoff)` → `image_project(build_report|cleanup)`) without forcing or substituting any preset style.
- **On-demand styles**: load `domains/image/skills/styles/*` strictly on demand when explicitly requested or matched by the job brief; explicit user prompt directives always take precedence over any style skill.

## Four-role orchestration

1. **Brain (`role-brain-core`)**: calls `image_env(preflight)` and `image_project(create)` in the user's `projectDir` (inheriting `proposalBundleId` / `promptSpecId` / `visualBible` and configuring `series_upsert` for multi-page decks), presents Phase-1 proposals for approval, records approvals and manual reviews via `image_qc_and_handoff(action="approve_asset"|"submit_review")`, invokes `image_qc_and_handoff(action="export_handoff")`, and closes cleanly with `image_project(build_report|cleanup)`.
2. **Director (`role-director-core` + `image-director-workflow`)**: runs `image_ideation(dispatch_director)` to produce 3–4 distinct visual/layout options, then compiles structured prompts and locked tokens via `image_prompt` (mirrored into `<projectDir>/proposals/` and `<projectDir>/prompts/`).
3. **Worker (`worker:image_template_coder`, `role-worker-core` + `image-generation-pipeline` / `image-precision-render` / `visual-series-designer`)**: executes single/batch diffusion generation (`generate`, `batch_generate`), precision HTML/template rendering (`render_html`, `render_template`, `author_batch`), and non-destructive edits (`crop`, `upscale`, `fit_aspect`, `trim_border`, `remove_background`, `composite`, `extract_parallax_layers`).
4. **Visual Reviewer (`role-visual-reviewer-core` + `image-visual-review-rubric`)**: runs deterministic machine QC (`image_qc_and_handoff(verify_qc)`) first, then inspects generated stills and contact sheets via `image_qc_and_handoff(action="visual_review"|"submit_review")` for legibility, aspect ratio, safe zones, and subject continuity.

## Subscribed resource categories

- `category:image_provider`, `category:browser_capture`, `category:media_tool`, `category:asset_pack` (plus shared Layer-1 `executors` pool).
