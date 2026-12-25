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
3. **Previous-Round Defect Closure**: inspect `previousIssues` from `context/evidence.manifest.json` and explicitly confirm whether every prior `blocking` defect was genuinely resolved without introducing regressions.
4. **Machine QC Cross-Check**: read `machineChecksSummary` and verify non-black pixels, sharpness warnings, GLB UV/texture checks, and Blender 5.3 stderr logs (`Shadow buffer full`, Python tracebacks, deprecated APIs).

## 2. Mandatory 6-Axis `modelingScorecard` (Each 0..10)

Populate `modelingScorecard` in `output/review.json` alongside `verdict`, `summary`, `issues`, `styleFidelityFindings`, and `affectedTargetIds`:
- `geometryCraft`: organic/hard-surface silhouette credibility, anatomical/structural proportion, bevels, folds, seam quality, zero primitive blockout look.
- `referenceFidelity`: faithful preservation of user brief constraints and staged `REF_*` anchors (score `8..10` only when prompt/reference subjects, composition, and modality match cleanly; if no reference was requested, score prompt faithfulness).
- `opticalSharpness`: razor-sharp hero focus, disciplined DoF (`f/4+` on hero/inspection views), zero OIDN denoising smear on fur/hair/textures, clean background reflections.
- `materialLighting`: believable PBR roughness/metalness/IOR/SSS/sheen separation, readable AgX value hierarchy, zero uniform plastic gloss or crushed shapeless blacks.
- `groundingCleanEdges`: grounded contact shadows, zero floating/clipping geometry, zero stray corner artifacts (clipped branches, floating cylinders, cropped hero props).
- `deliveryParity`: clay-vs-render pixel alignment (when paired) and real-time GLB UV/texture/material parity (when WebGL/Godot/HTML delivery is requested).

## 3. Hard Verdict Gate

- **NEVER return `verdict: "approve"`** if `qcPassed === false`, ANY `blocking` issue exists, OR ANY axis in `modelingScorecard` is `< 6`.
- Cite exact attachment filenames (`CAND_01-...`, `REF_01-...`), spatial regions (e.g., top-right corner, hero cat head, foreground strap), and a concrete geometry/material/camera/lighting `suggestedFix` for every issue.
