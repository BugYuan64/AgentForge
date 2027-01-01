---
name: game-visual-review-rubric
description: Verify gameplay readability, motion feel, asset craft, and visible hitbox alignment across static captures, motion strips, and runtime telemetry.
domain: game
kind: workflow
targetRoles: [visual_reviewer]
loadPolicy: auto_on_domain_task
---

# Game Visual Review Rubric

Evaluate the current playable slice against the user's prompt and `context/game-design-manifest.json`. Give explicit user directives precedence over any opted-in style skill. Read `context/game-review-context.json` for capture coverage, machine checks, runtime telemetry, and prior-round findings.

## Evidence (Static + Dynamic + Telemetry)

- Inspect live gameplay captures for normal play, peak action, relevant HUD changes (Mobile portrait + PC landscape when dual-platform), and win, fail, or retry screens in scope.
- Inspect `motion-strip.png` and `playtest-telemetry.json` alongside static PNGs so controls responsiveness, camera follow, drift/action tension, speed cues, and anti-stuck progress are judged on real motion evidence rather than a single frozen frame.
- Pair clean and `debugCollisions` captures of the same interaction and timing when judging collision bounds.
- Report headless/playtest verification and `game_qc` results as machine evidence. Failed `game_qc` or failed `headless_check`/`playtest_verify` blocks approval.
- If the graphical session is unavailable or captures are missing, return `needs_brain_visual_review` with a blocking `graphics_unavailable` issue.

## 7-Axis Scorecard and approval

- Score all seven `gameScorecard` axes from 0 to 10 using the [scorecard and redlines](references/game-five-axis-scorecard-and-redlines.md):
  - `figureGroundReadability` — separation of terrain, actors, interactables, hazards, and effects.
  - `hudSafeZones` — legibility, safe-area margins (portrait & landscape), and unobstructed play focus.
  - `hitboxAlignment` — visible collision bounds, damage/contact timing, and wall-slide alignment.
  - `stateClarity` — immediate feedback and transitions through launch, action, combo, and win/fail/retry.
  - `visualCohesion` — lighting, shaders, palette, and UI consistency across states.
  - `controlsAndFeel` — responsive SOCD/steering/movement delta in motion strips & telemetry, zero unwanted rail stiffness, clear speed/action tension.
  - `assetAndStyleFidelity` — hero craft quality (rejecting crude primitive placeholders), equal polish across selectable options, and strict adherence to symbolic motifs & `forbiddenLiteralCopy`.
- Set `domainAssessment.hitboxBasis` to `hitbox_overlay` when the capture context records an overlay, or `visual_only` otherwise. A visual-only `hitboxAlignment` score is capped at 7.
- Require every scored axis to reach 6/10 for approval. Failed QC, failed playtest/headless verification, or unresolved prior findings above suggestion severity block approval.

## Review rounds

- Include a `findingResolutions` entry keyed by `findingId` for each staged `openFindings` entry, in automated review and manual `game_verify(check="submit_review")` alike. Use `resolved` with a current `evidenceRef`, `waived` with a specific `note`, or `still_open` when evidence remains insufficient.
- Record tested and missing states, viewport sizes covered, and exact recaptures needed for each blocking issue.
