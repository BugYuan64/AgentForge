---
name: modeling-domain-orchestration
description: Position the 3D Modeling domain and orchestrate Brain, Director, Worker, and Visual Reviewer roles across style-neutral CAD, procedural Blender, hybrid organic/animated 3D, UV-baked GLB, and verified cross-domain handoff workflows.
domain: modeling
kind: workflow
targetRoles: [brain, director]
loadPolicy: auto_on_domain_task
---

# Modeling Domain Orchestration

The Modeling domain owns parametric CAD, sculptural and organic 3D scene authoring, PBR material/UV baking, multi-angle Cycles/EEVEE stills and animated showcase videos, GLB validation, and verified `agentforge.handoff.v1` exports for Video, Game, and WebGL/HTML showcases.

## Domain Positioning (Style-Neutral Default · Prompt-Driven Execution)

- **Style-neutral default**: without a loaded style skill, impose zero default lookdev finish (no forced clay, darkroom, or stylized shader); derive scale, topology, pivot grounding, physically accurate PBR contracts, lighting mood, and camera framing strictly from the user's concrete prompt.
- **Concrete prompt end-to-end execution**: when the user supplies concrete prompt content (geometry, dimensions, materials, lighting mood, animation, or reference cues), preserve every constraint verbatim through `modeling_ideation` / `direct_refine` → `modeling_prompt` → production → `inspect_glb` → `handoff_bundle`.
- **On-demand styles**: load `domains/modeling/skills/styles/*` strictly on demand when explicitly requested or matched by the job brief; explicit user prompt directives always take precedence over any style skill.

## Mandatory Discipline for External Brain

1. **Modality Fidelity (Never Silently Downgrade Video to Stills)**: when the user supplies a reference video or animated showcase brief (e.g. tossing, swaying foliage, camera motion, clay-vs-render cuts), extract keyframe evidence first and explicitly preserve animated delivery options in Phase-1 proposals. Never silently downgrade a dynamic reference into static stills or drop a primary subject without explicit user selection and transparent trade-off disclosure.
2. **Feasibility & Asset Route Transparency**: evaluate geometric complexity before committing to pure procedural `bpy` code:
   - Hard-surface / parametric mechanical parts → `cad_sculta` + `procedural_bpy`
   - Architectural / stylized diorama / product staging → `procedural_bpy` + catalog presets (`presets/materials`, `presets/hdri`, `presets/blender-rigs`)
   - Photoreal/stylized humans, articulated characters, furred animals, draped garments, or dense botanical scenes → disclose pure `bpy` primitive-blockout limits up front and propose `hybrid_gen3d_plus_blender` or `imported_asset_kitbash` alongside pure-code trade-offs.
3. **Closed-Loop Four-Role Execution (No Silent Bypass)**:
   - **Brain (`role-brain-core`)**: checks `modeling_env`, initializes `modeling_project` in `projectDir`, extracts reference frames when applicable, runs `modeling_ideation` (`dispatch_director` with `attachments` + proposal gate), dispatches scoped workers, checks machine QC + visual review closure, and exports `handoff_bundle`.
   - **Director (`role-director-core` + `modeling-director-workflow`)**: produces 3–4 genuinely distinct proposals covering `purposeMode`, `targetDelivery`, `assetRoute`, `animationPlan`/`clayVsRenderSpec`, and `bakePolicy`, then refines the selected option into a zero-truncation `modeling_prompt` spec.
   - **Worker (`role-worker-core` + `3d-blender-modeling` / `3d-sculta-showcase` / `3d-webgl-html-showcase` + task skills)**: authors modular scripts (`output/scene.py` + sibling modules), parametric Sculta models, or offline WebGL2 HTML showcases (`blender_scene_coder` / `modeling_sculta_coder` / `modeling_html_showcase_coder`) in isolated Zero-MCP sandboxes under Write-Render Separation, reuses catalog PBR/HDRI/rig presets, and runs bounded smoke self-checks.
   - **Visual Reviewer (`role-visual-reviewer-core` + `modeling-visual-review-rubric`)**: inspects rendered candidates side-by-side against staged `REF_*` reference anchors (when present) and machine QC logs using the 6-axis `modelingScorecard`. After any post-review edit, Brain MUST re-run QC and Visual Review on the final `contentHash` before claiming acceptance.
4. **Cross-Platform Parity**: whenever delivering `.glb` for Three.js / HTML 360° / Godot, require valid `TEXCOORD_0` UVs and baked PBR textures (`bakePolicy.required: true`) so Blender procedural shaders do not vanish on export.
5. **Async Dispatch for Long-Running Roles & Sequences.** Pass `async: true` on `dispatch_director`, `author_scene`, `author_batch`, `author_html_showcase`, `render_scene`, `render_sequence`, and `inspect_glb(action="visual_review")` when execution may exceed the host MCP client timeout. Poll with `modeling_project(action="role_job_status")` or `modeling_project(action="role_job_wait")`. Cancel with `modeling_project(action="role_job_cancel")`.
6. **Multi-Module Assembly & Parity Closure.** Declare `assemblyContract` in `modeling_prompt` before dispatching modules.
   - For a WebGL2 showcase, export `parity-manifest.json` alongside the `.glb`. Run `inspect_glb(action="verify_html_webgl")` to verify multiple WebGL2 presets and zero CDN assets, then inspect its side-by-side Cycles/WebGL2 parity sheet.
   - Use `inspect_glb(action="qc")` to verify `Z=0` grounding and check MP4 delivery against the target duration and exact frame count (`nb_frames === round(durationSec * fps)`).

## Closed-Loop Orchestration Order for Brain

1. **Catalog discovery first.** Before Director ideation or Worker authoring, inspect `modeling_catalog(action="search")` for the built-in/local CC0 PBR material sets (30+ sets; 41 in local catalog) and 14 HDRIs, including photographic Poly Haven HDRIs. Stage the results in `context/catalog-inventory.json` for Director and Workers. Bind suitable assets before considering procedural synthesis and document each fallback.
2. **Default concept anchor for complex `3d_scene_env`.** When `references: []`, include one Lookdev/Color-Script keyframe in the proposal recommendation. After proposal selection and before 3D coding, trigger it by default unless the user opts out, using the platform's enabled image workflow (`external-brain-image-gen` or `agy-image`). Register the generated keyframe as `REF_01` and stage the same anchor for Director refinement, Workers, and Visual Reviewer.
3. **Lossless versioned prompt compilation.** Call `modeling_prompt(action="compile", refinedSpecPath=...)` with the selected, versioned `refined-spec.json`. Carry its full source hash and structured fields through compilation and dispatch, including color, staging, budget, catalog, materials, assembly, and showcase settings. Preserve the full content with zero 480-character truncation.
4. **Specialist parallel batch and single integrator.** Use `assemblyContract` to assign hero, environment/midground, distant horizon/foliage, and lookdev/integration specialties. Dispatch independent modules in parallel and honor `dependsOn` for dependent modules. Assign one integrator to assemble the scene and require a single `worldOwnerModuleId` and a single `cameraOwnerModuleId`.
5. **Close multi-view evidence before review.** For `3d_scene_env`, capture and stage at least three views from the current deliverables: a wide establishing view showing foreground, midground, background, and horizon, a hero close-up showing materials and reflections, and a capture of the actual delivered WebGL2 HTML viewport verifying the effective `hudMode` and its default `clean_gallery` presentation. Complete machine QC and stage the evidence before dispatching Visual Reviewer.

## Subscribed Resource Categories

- `category:modeling_tool`, `category:media_tool`, `category:browser_capture`, `category:asset_pack` (plus shared Layer-1 `executors` pool).
