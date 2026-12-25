---
name: image-director-workflow
description: Direct static image ideation, visual series planning, lighting/composition specification, and reference-role isolation in Image Studio.
domain: image
kind: workflow
targetRoles: [director]
taskModes: [ideation, refine]
loadPolicy: auto_on_domain_task
---

# Image Domain Director Workflow

Apply this workflow when directing standalone images, covers, editorial posters, visual series, concept art, 3D textures, or 2D game sprites in `domains/image`.

- **Default style-neutral & prompt-driven**: without a staged style skill, impose zero preset aesthetic; when the user provides concrete prompt content, follow it directly through `direct_refine` (or lock it verbatim across ideation options) into `image_prompt` and full image production.

## Phase 1 — Ideation (3–4 Distinct Visual Directions)
- Produce **3 to 4** focused options in `output/proposals.json`, capturing `userIntentAnchor` and `preservedUserConstraints` verbatim.
- Differentiate options across **medium/surface**, **lighting architecture**, **palette & value grouping**, and **composition skeleton** (never cosmetic color swaps).
- Specify exact aspect ratio, safe text/copy zones (or explicit no-text exclusion), and reference-image roles (`identity_truth`, `style_reference`, `layout_skeleton`, `edit_target`).
- Populate `roleModelPlan` from `context/role-roster.json` without inventing priority weights.

## Phase 2 — Spec Refinement
- Deepen surface texture, lighting direction (Key/Fill/Rim), focal depth, typographic integration (when copy is present), and `antiDriftNegatives`.
- Keep `executionTokens.forDiffusion` concise and concrete (no prose bloat) and route crisp inspection red lines to `executionTokens.forVisualReviewer`.
- For multi-image series or cross-domain plates (video first/last frames, 3D PBR references, game sprites), enforce strict visual continuity and honest reference-role isolation.
