---
name: visual-qc-review
description: Evidence-gated visual review for contact sheets, stills, and rendered motion; routes domain checks to on-demand rubrics.
---

# Visual QC Review

Open [Director aesthetic checks](references/director-aesthetic-checks.md) with `read_skill({ skillId: "visual-qc-review", relativePath: "references/director-aesthetic-checks.md" })` when planning or reviewing this track.

Inspect a `render_storyboard_preview_sheet` PNG before final render. Review `validate_storyboard` director advisories when available and apply the aesthetic checks to rendered evidence. Use `verify_qc` for the machine gate.

## Language / 语言

Respond in the user's conversation language unless asked otherwise; preserve exact names, brands, and approved copy. Respect no-text requests and verify rendered text for clipping, missing glyphs, and accuracy instead of assuming it.

## Evidence and honesty gate

1. If `verify_qc` reports any blocking failure (resolution mismatch, duration drift, excessive black frames, missing required audio), the verdict MUST be `revise`.
2. Never claim visual inspection without viewing the actual rendered PNG, keyframe, or contact sheet. Frame differences are not proof of character motion; a green machine report is not aesthetic approval.
3. State the evidence you inspected and its limits. If frames, playback, audio, or a required contact sheet are unavailable, report `unavailable` rather than inventing a pass.
4. Use `get_keyframes({ projectId })` and view the current 3x2 `contact-sheet.png`; inspect start, focal, and settled frames with `render_shot_still` when the sheet cannot prove a transition or text state.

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
