---
name: modeling-visual-review-rubric
description: Review 3D modeling renders against staged reference anchors, 6-axis 3D scorecard floors, optical sharpness, geometry silhouette craft, and cross-platform GLB parity.
domain: modeling
kind: workflow
targetRoles: [visual_reviewer]
loadPolicy: auto_on_domain_task
---

# Modeling Visual Review Rubric

Read `references/3d-six-axis-scorecard.md` and `references/defect-rejection-redlines.md` before issuing a verdict. When no domain style skill is staged, evaluate material finish, lighting mood, and surface presentation strictly against the user's concrete prompt, compiled spec, and staged reference anchors rather than any unrequested lookdev style.

## 1. Evidence Inspection Order

1. **Verify Real Graphical Evidence First**: confirm `attachments/` contains readable rendered candidate images (`CAND_*`) belonging to the current review round. If candidate images are missing, corrupt, near-black, or stale, return `needs_brain_visual_review` (`category: "graphics_unavailable"`, `multimodalVerified: false`) — never approve blind.
2. **Reference Anchor Comparison (`REF_*` vs `CAND_*`)**: when reference anchors are staged in `attachments/`, compare every candidate directly against `REF_*` for subject completeness (no silently dropped lead character or prop), dynamic/static modality alignment, camera angle, silhouette proportions, lighting contrast, and material realism.
3. **Previous-Round Defect Closure.** Inspect `previousIssues` from `context/evidence.manifest.json`. Verify every carried open finding against current-round evidence and check for regressions, including every mandatory finding from a prior `PARTIAL` result.
4. **Machine QC Cross-Check**: read `machineChecksSummary` and verify non-black pixels, sharpness warnings, GLB UV/texture checks, and Blender 5.3 stderr logs (`Shadow buffer full`, Python tracebacks, deprecated APIs).

For every review, declare the effective `purposeMode`, `targetDelivery`, and reference basis in `output/review.json`. Use `staged_ref_images` when verified `REF_*` images were inspected and `prompt_only` when the prompt and compiled spec are the only reference basis.

### Environment staging verification for `3d_scene_env`

Record `environmentStaging` with a pass or fail and cite the evidence for each check:

- **Wide establishing view.** Inspect foreground contact and deliberate framing, midground transitions and scale props, and background/horizon silhouette and aerial perspective.
- **Color and lighting.** Check the color script, value hierarchy, and motivated environmental practicals against the brief and any verified anchor.
- **Material and reflection close-up.** Check hero and environment surfaces, material separation, and readable reflections. Verify horizon and reflection legibility at `f/4.5–f/8.0`.
- **Live HTML evidence.** Inspect the actual delivered WebGL2 HTML viewport capture and record the effective `hudMode`. In `clean_gallery`, check for developer telemetry, debug banners, and diagnostic overlays.

If a required check fails or lacks evidence, record `environmentStaging` as failed. Apply the scene-mode sub-checks in the scorecard reference.

## 2. Mandatory 6-Axis `modelingScorecard` (Each 0..10)

Populate `modelingScorecard` in `output/review.json` alongside `verdict`, `summary`, `issues`, `styleFidelityFindings`, and `affectedTargetIds`:
- `geometryCraft`: organic/hard-surface silhouette credibility, anatomical/structural proportion, bevels, folds, seam quality, zero primitive blockout look.
- `referenceFidelity`: faithful preservation of user brief constraints and verified `REF_*` anchors across subject, composition, and modality. For `prompt_only`, score prompt faithfulness up to the policy cap of `7`.
- `opticalSharpness`: razor-sharp hero focus, disciplined DoF (`f/4+` on hero/inspection views), zero OIDN denoising smear on fur/hair/textures, clean background reflections.
- `materialLighting`: believable PBR roughness/metalness/IOR/SSS/sheen separation, readable AgX value hierarchy, zero uniform plastic gloss or crushed shapeless blacks.
- `groundingCleanEdges`: grounded contact shadows and clean subject silhouettes. Check for floating or intersecting geometry, accidental corner artifacts, and unintended hero crops. Assess deliberate depth framing by its contribution to the composition.
- `deliveryParity`: clay-vs-render pixel alignment (when paired) and real-time GLB UV/texture/material parity (when WebGL/Godot/HTML delivery is requested).

## 3. Hard Verdict Gate

- Include `findingResolutions` in `output/review.json` (use an empty array when there are no carried findings). For every open finding from a prior round, including mandatory `PARTIAL` findings, provide `findingId`, `status: "resolved" | "still_open" | "waived"`, `evidenceRef`, and `note`. Cite current-round evidence for resolution or the explicit authorization for a waiver. An omitted `findingId` stays open and blocks `approve`, as does any `still_open` entry.
- With zero verified `REF_*` anchors, cap `referenceFidelity` at `7`. A failed `environmentStaging` caps both `geometryCraft` and `materialLighting` at `5` and requires `revise` when graphical evidence is available. Developer telemetry in a `clean_gallery` viewport is blocking.
- **NEVER return `verdict: "approve"`** if `qcPassed === false`, any blocking issue or carried open finding remains, the `clean_gallery` HUD check fails, or any axis in `modelingScorecard` is `< 6`.
- Cite exact attachment filenames (`CAND_01-...`, `REF_01-...`), spatial regions (e.g., top-right corner, hero cat head, foreground strap), and a concrete geometry/material/camera/lighting `suggestedFix` for every issue.
