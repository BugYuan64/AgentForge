---
name: image-generation-pipeline
description: Execute style-neutral reference-anchored diffusion image generation, batch synthesis, job tracking, non-destructive editing, machine QC, and verified cross-domain handoff.
domain: image
kind: workflow
targetRoles: [brain, director, worker]
loadPolicy: on_demand
---

# Image Generation Pipeline

Drive repeatable, style-neutral raster image generation and asset preparation in the standalone Image domain.

## Workflow

1. **Preflight enabled providers**: call `image_env(action="preflight")` and select only `enabled: true` entries from `imageProviders` (never silently invoke disabled providers). Enable `allowFallback: true` to fail over strictly across enabled automated providers with circuit-breaker protection.
2. **Lock prompt & role-isolated references**: compile structured visual tokens via `image_prompt` and pass structured `references: [{ assetId|sourcePath, role, label, gridCell, notes }]` (`edit_target`, `style_reference`, `character_reference`, `composition_reference`, `palette_reference`, `layout_reference`, `product_reference`). Inspect returned `appliedReferences` and `droppedReferences` so reference subjects never silently leak or drop.
3. **Generate, batch, or import with job tracking**: run `image_generate(action="generate" | "batch_generate" | "import")` into `<projectDir>`, using `fitMode` (`preserve` | `exact_resize` | `exact_crop`) and idempotent `useCache` reuse. Track async/delegated jobs via `image_project(action="job_list" | "job_status" | "job_cancel")`; importing a delegated image reconciles its `delegated_pending` job automatically.
4. **Review & refine non-destructively**: build a review contact sheet via `image_edit(action="contact_sheet")` or side-by-side comparison via `image_edit(action="compare")`. Apply `crop`, `upscale`, `fit_aspect`, `trim_border`, `remove_background`, `composite`, or `extract_parallax_layers` into derived outputs with full lineage (`derivedFromAssetId`, `editOperation`).
5. **Machine QC, review & handoff**: run `image_qc_and_handoff(action="verify_qc")` first, then `image_qc_and_handoff(action="visual_review")` (or `image_qc_and_handoff(action="submit_review")`) and `image_qc_and_handoff(action="approve_asset"). Package verified outputs via `image_qc_and_handoff(action="export_handoff")` (`agentforge.handoff.v1`) and finish with `image_project(action="build_report" | "cleanup")`.
