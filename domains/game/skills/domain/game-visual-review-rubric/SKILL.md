---
name: game-visual-review-rubric
description: Verify gameplay readability and visible hitbox alignment using captures from a real graphical session.
domain: game
kind: workflow
targetRoles: [visual_reviewer]
loadPolicy: auto_on_domain_task
---

# Game Visual Review Rubric

Evaluate the current playable slice against the user's prompt and `context/game-design-manifest.json`. Give explicit user directives precedence over any opted-in style skill. Read `context/game-review-context.json` for capture coverage, machine checks, and prior-round findings.

## Evidence

- Inspect live gameplay captures for normal play, peak action, relevant HUD changes and win, fail, or retry screens in scope. Inspect the native captures for fine detail and use the contact sheet to compare states.
- Pair clean and `debugCollisions` captures of the same interaction and timing when judging collision and damage bounds. Cite the capture, state, and target ID for each defect, and specify the fix or recapture that would verify it.
- Report headless import, parse, and logic results as machine evidence. Inspect `game_qc` for unhealthy pixels, possibly frozen captures, and cross-file InputMap or audio-bus issues. Apply the role-core machine QC conflict rule.
- If the graphical session is unavailable or captures are missing, return `needs_brain_visual_review` with a blocking `graphics_unavailable` issue. Request real graphical evidence for the missing states before approval.

## Scorecard and approval

- Score all five `gameScorecard` axes from 0 to 10 using the [scorecard and redlines](references/game-five-axis-scorecard-and-redlines.md).
  - `figureGroundReadability` covers separation of terrain, actors, interactables, hazards, and effects.
  - `hudSafeZones` covers legibility, viewport margins, and clear play focus.
  - `hitboxAlignment` covers visible bounds, damage timing, and collision feedback.
  - `stateClarity` covers actionable feedback and transitions through play and end states.
  - `visualCohesion` covers consistency with the prompt and manifest across scenes, lighting, and effects.
- Set `domainAssessment.hitboxBasis` to `hitbox_overlay` when the capture context records an overlay, or `visual_only` otherwise. A visual-only `hitboxAlignment` score is capped at 7.
- Require every axis to reach 6/10 for approval. Failed Game QC or headless verification and unresolved prior findings above suggestion severity block approval.

## Review rounds

- Include a `findingResolutions` entry keyed by `findingId` for each staged `openFindings` entry, in automated review and manual `godot_verify(check="submit_review")` alike. Use `resolved` with a current `evidenceRef`, `waived` with a specific `note`, or `still_open` when evidence remains insufficient.
- Record the tested and missing states, any new issues, and the capture that demonstrates each fix. Recheck states affected by the fix at their supported viewport sizes.
