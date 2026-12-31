---
name: image-precision-render
description: Render deterministic, pixel-accurate HTML/CSS/SVG typography posters, asset-pack templates, UI plates, and structured graphic assets via Chromium in the standalone Image domain.
domain: image
kind: workflow
targetRoles: [worker:image_template_coder]
loadPolicy: auto_on_domain_task
---

# Image Precision Render

Produce crisp, deterministic typography, layout grids, editorial cards, and technical diagrams using HTML/CSS/SVG or parameterized asset-pack templates rendered through Chromium (`image_generate(action="render_html" | "render_template" | "author_batch")`).

## Precision rules (style-neutral)

- **Exact canvas geometry & DPI**: lock viewport `width`, `height`, `deviceScaleFactor` (e.g., `2` for retina posters), and `omitBackground` (when transparent PNG alpha is required) up front. Verify `width × height` exact pixel dimensions with `image_qc_and_handoff(action="verify_qc")`.
- **Asset-pack template discovery**: discover available HTML/SVG templates, style anchors, and local fonts via `image_catalog(action="list_templates" | "list_style_anchors" | "list_fonts")`, and render templates with `image_generate(action="render_template")` using built-in `[data-fit]` binary-search typography fitting.
- **Typography & safe zones**: render all approved copy verbatim in real web fonts or local SVG paths—never ask a diffusion model to spell dense copy. Reserve >= 8% outer margin and test the longest text line against overflow, clipping, and overlap.
- **Parallel HTML/SVG authoring**: for multi-page decks or multi-card batches, register the series via `image_project(action="series_upsert")` and dispatch parallel template authoring via `image_generate(action="author_batch")` (`image_template_coder` worker slot).
- **Layered compositing & QC**: combine diffusion subjects beneath crisp HTML/SVG typography via `image_generate(action="render_template", imageAssetId=...)` or `image_edit(action="composite")`, then run `image_qc_and_handoff(action="verify_qc")` and `image_qc_and_handoff(action="visual_review")` before `image_qc_and_handoff(action="export_handoff")`.
