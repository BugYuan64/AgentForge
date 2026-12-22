---
name: visual-qc-review
description: Evidence-gated visual review for contact sheets, stills, and rendered motion; routes domain checks to on-demand rubrics.
---

# Visual QC Review

Open [Director aesthetic checks](references/director-aesthetic-checks.md) via Gateway `domain_skill({ domain: "media", skillId: "visual-qc-review", subPath: "references/director-aesthetic-checks.md" })` or `media_catalog(action="read_skill")` when planning or reviewing this track.

Inspect a `render_media(action="preview_sheet", sampleMode="mid"|"seam")` PNG before final render. Review `storyboard_manage(action="validate")` director advisories when available and apply the aesthetic checks to rendered evidence. Use `qc_and_report(action="verify_qc")` for the machine gate and `qc_and_report(action="visual_review")` for independent multimodal review.

## Language / 语言

Respond in the user's conversation language unless asked otherwise; preserve exact names, brands, and approved copy. Respect no-text requests and verify rendered text for clipping, missing glyphs, and accuracy instead of assuming it.

## Evidence and honesty gate

1. If `qc_and_report(action="verify_qc")` (or domain machine verification) reports any blocking failure (resolution mismatch, duration drift, excessive black frames, missing required audio, `Shadow buffer full`, failed headless logic check), the verdict MUST be `revise`.
2. **Multimodal Hard Gate**: Never claim visual inspection without viewing the actual rendered PNG, keyframe, contact sheet, seam strip, 3D turnaround view, or live game capture. Non-multimodal executors (`deterministic-local`) MUST return `needs_brain_visual_review` rather than blindly issuing `approve`. Frame differences are not proof of character motion; a green machine report is not aesthetic approval.
3. State the evidence you inspected and its limits. If frames, playback, audio, a required contact sheet, or a real Godot graphical display session are unavailable, report `needs_brain_visual_review` / `unavailable` rather than inventing a pass.
4. Use `qc_and_report(action="keyframes")` and view the current 3x2 `contact-sheet.png` (including mandatory tail hold frame) plus adjacent-shot `seam` strips; inspect start, focal, and settled frames with `render_media(action="still")` when the sheet cannot prove a transition or text state. Check every `executionTokens.forVisualReviewer` style-fidelity red line (catching plastic sheen, SaaS/template drift, or lighting breaks).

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
