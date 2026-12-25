---
name: modeling-reference-replication
description: Replicate a user-supplied reference image or video into a 3D scene by locking keyframe anchors, delivery modality, subject inventory, feasibility route, and side-by-side reference visual review.
domain: modeling
kind: workflow
targetRoles: [brain, director, visual_reviewer]
loadPolicy: on_demand
---

# Modeling Reference Replication Workflow

Use this skill whenever the user supplies a reference link, video, or image set and asks to build a matching or inspired 3D model, scene, or Clay-vs-Render showcase.

## 1. Hard Guardrails

- **Modality Lock**: inspect whether the reference is a **static image** or an **animated video** (duration, aspect ratio, camera motion, subject action loop, Clay-to-Render cut/wipe timing). Never silently downgrade a dynamic reference video into static stills without presenting an explicit animated option and getting user confirmation.
- **Subject Inventory Lock**: catalog EVERY major subject in the reference (lead character/figure, secondary animals/props, terrain/water, foreground framing, lighting polarity). Never silently drop a primary character or prop—if geometric complexity exceeds pure procedural `bpy` capability, state the exact feasibility trade-off and offer a hybrid/imported-mesh option.
- **Originality & Rights**: replicate composition, camera elevation, lighting ratio, material contrast, and motion cadence—never copy watermarks, logos, or copyrighted identities verbatim.

## 2. Four-Stage Closed-Loop Replication

1. **Extract & Stage Reference Anchors (`Brain`)**:
   - Capture or extract 1–4 clean reference keyframes (e.g., Clay state + Beauty state + detail crop) inside `<projectDir>/references/` (read-only).
   - Attach these reference paths directly to `modeling_ideation(action="dispatch_director", attachments=[...])` so Director inspects the pixels directly rather than relying solely on prose summaries.
2. **Anchored Proposals & Feasibility Routing (`Director`)**:
   - Populate `userIntentAnchor` with exact modality, subject inventory, framing, and lighting cues from `attachments/`.
   - Propose 3–4 genuinely distinct options (at least one preserving full modality + subject inventory via `hybrid_gen3d_plus_blender` or `imported_asset_kitbash` when characters/complex organic forms are present).
   - Bind the extracted reference anchor path(s) into `ModelingPromptSpec.references[]` (`role: "style_reference"` / `"layout_skeleton"` / `"identity_truth"`).
3. **Production with Identical Framing & Craft Checks (`Worker`)**:
   - Match reference camera elevation, focal length, and horizon/shoreline diagonal before fine shader tuning.
   - Keep hero subjects crisp (`f/4.5+`), grounded, and free of border-intruding proxy shapes.
4. **Side-by-Side Reference Visual Review (`Visual Reviewer`)**:
   - Always pass `referenceImagePaths: [...]` into `inspect_glb(action="visual_review")` so `REF_*` and `CAND_*` are staged together.
   - Score `referenceFidelity` honestly against `REF_*`. Any unauthorized drop of a core subject, severe silhouette gap, or blurry output scores `< 6` and triggers `verdict: "revise"`.
