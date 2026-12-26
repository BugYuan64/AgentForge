---
name: visual-qc-review
description: Evidence-gated visual review for contact sheets, stills, and rendered motion; routes domain checks to on-demand rubrics.
domain: host
kind: workflow
targetRoles: [visual_reviewer, brain]
loadPolicy: auto_on_domain_task
---

# Visual QC Review

Open [Director aesthetic checks](references/director-aesthetic-checks.md) via Gateway `domain_skill({ domain: "video", skillId: "visual-qc-review", subPath: "references/director-aesthetic-checks.md" })` or `media_catalog(action="read_skill")` when planning or reviewing this track.

Inspect a `render_media(action="preview_sheet", sampleMode="mid"|"seam")` PNG before final render. Review `storyboard_manage(action="validate")` director advisories when available and apply the aesthetic checks to rendered evidence. Use `qc_and_report(action="verify_qc")` for the machine gate and `qc_and_report(action="visual_review")` for independent multimodal review.

## Language / 语言

Respond in the user's conversation language unless asked otherwise; preserve exact names, brands, and approved copy. Respect no-text requests and verify rendered text for clipping, missing glyphs, and accuracy instead of assuming it.

## Evidence and honesty gate

1. If `qc_and_report(action="verify_qc")` (or domain machine verification) reports any blocking failure (resolution mismatch, duration drift, excessive black frames, missing required audio, `Shadow buffer full`, failed headless logic check), the verdict MUST be `revise`.
2. **Multimodal Hard Gate**: Never claim visual inspection without viewing the actual rendered PNG, keyframe, contact sheet, seam strip, 3D turnaround view, or live game capture. Non-multimodal executors (`deterministic-local`) MUST return `needs_brain_visual_review` rather than blindly issuing `approve`. Frame differences are not proof of character motion; a green machine report is not aesthetic approval.
3. State the evidence you inspected and its limits. If frames, playback, audio, a required contact sheet, or a real Godot graphical display session are unavailable, report `needs_brain_visual_review` / `unavailable` rather than inventing a pass.
4. Use `qc_and_report(action="keyframes")` and view the current 3x2 `contact-sheet.png` (including mandatory tail hold frame) plus adjacent-shot `seam` strips; inspect start, focal, and settled frames with `render_media(action="still")` when the sheet cannot prove a transition or text state. Check every `executionTokens.forVisualReviewer` style-fidelity red line (catching plastic sheen, SaaS/template drift, or lighting breaks).

## Dual-track acceptance gate (`tech_qc_passed` vs `delivery_approved`)

A green FFmpeg machine check (`qc.state === "passed"`) is **NOT** delivery approval. When no current visual review is recorded (`reviews.json` empty or stale), `report.deliveryGateStatus` stays `"pending_visual_review"` and `report.md` displays a warning banner.

For music videos and high-craft deliverables, run `qc_and_report(action="verify_qc", includeTripleSheets=true)` and inspect **all 3 review sheets**:
1. `opening-strip-0-3s.png` — 0–3s @ 2fps (opening hook clarity, zero black pinhole/dead hold, clean title contrast).
2. `continuity-sheet.png` — 1 mid-frame per shot (character identity lock, palette unity, zero AI→flat-SVG cliff).
3. `drop-climax-strip.png` — drop/chorus climax frames (pace escalation, kinetic lyrics, optical punch).

When submitting a video review via `qc_and_report(action="submit_review")`, attach the **7-axis `aestheticScorecard`** (`openingHook`, `compositionDepth`, `identityCohesion`, `motionBeatEnergy`, `typographyIntegration`, `lightingFinish`, and `narrativeArc`, each `0..10`). Other domains enforce their corresponding structured scorecards with the same `< 6` hard floor: **Modeling** 6-axis `modelingScorecard` (`geometryCraft`, `referenceFidelity`, `opticalSharpness`, `materialLighting`, `groundingCleanEdges`, `deliveryParity`), **Image** 5-axis `imageScorecard` (`framingAspect`, `typographyAccuracy`, `materialLighting`, `seriesContinuity`, `cutoutCleanliness`), and **Game** 5-axis `gameScorecard` (`figureGroundReadability`, `hudSafeZones`, `hitboxAlignment`, `stateClarity`, `visualCohesion`). **Hard floor**: any axis `< 6` downgrades `"approve"` to `"revise"`, marks `deliveryGateStatus: "visual_review_failed"`, and requires targeted rework (`>= 7.5` recommended for final ship).

Prefer `qc_and_report(action="visual_review")` (or `image_qc_and_handoff(visual_review)` / `inspect_glb(visual_review)` / `godot_verify(visual_review)`) when an independent multimodal `visualReviewer` executor (`codex-cli` / `agy-cli` / `claude-cli`) is ready: it automatically attaches the domain's review sheets and staged context files, evaluates the domain scorecard, auto-falls back across enabled multimodal adapters if the primary binary is unavailable, and auto-persists (`autoSubmit !== false`) into project review history. If submitting an `external_brain` self-review instead, pass `selfReviewReason` to document why independent review was skipped.

## Defect output schema

Return only actionable defects, then a verdict. Every defect MUST be a JSON object with `shotId` (or `"project"`), `severity` (`blocking` or `suggestion`), `category`, and a concrete `suggestedFix`; add the affected frame or timestamp when known.

```json
[{"shotId":"shot-02","severity":"blocking","category":"text-clip","suggestedFix":"Shorten line 2 and re-render frames 40-75"}]
```

## Route checks by evidence

| Need | Read on demand |
| --- | --- |
| Four visual gates, typography scale, privacy, fix priority | `references/four-gates-rubric.md` |
| Static series, gallery delivery, pose diversity, safe zones | `references/static-series-checks.md` |
| Cinematic motion, freezes, sliding, seams, final-second stops | `references/cinematic-motion-checks.md` |

For review of a specific shot, read `references/four-gates-rubric.md`; choose Track A or Track B from the artifact being reviewed, not from the project name. Report machine QC status separately from visual verdicts.
