---
name: game-visual-review-rubric
description: Verify gameplay readability and visible hitbox alignment using captures from a real graphical session.
domain: game
kind: workflow
targetRoles: [visual_reviewer]
loadPolicy: auto_on_domain_task
---

# Game Visual Review Rubric

When no domain style skill is staged, evaluate art direction, palette, and UI presentation strictly against the user's concrete prompt and `game-design-manifest.json` with zero assumed preset style.

## Evidence

- Inspect live graphical captures from the current build across staged gameplay states. Sample normal play, high action density, relevant HUD state changes, and win, fail, or retry screens when in scope.
- Read headless import, parse, and logic results alongside the captures. Use headless results as machine evidence and real graphical captures for visual findings.
- Check figure-ground readability at the intended viewport. Verify that player, interactables, hazards, and effects have distinct silhouettes and remain recognizable at peak action.
- Check HUD safe zones, text, priority, and visibility over bright and busy backgrounds. Inspect a staged hitbox overlay or paired capture when needed to establish alignment between visible attack, obstacle, or actor edges and collision or damage feedback.
- Cite the capture, gameplay state, and target ID for each defect. Request a specific recapture or adjustment for failures in legibility, hitbox alignment, or feedback timing.

## Unavailable graphics

If the graphical session is unavailable or live gameplay captures are missing, return `needs_brain_visual_review` with a blocking issue in category `graphics_unavailable`. Request captures from a real Godot graphical session and report any headless failures separately. In this case, graphical review remains unavailable and approval is forbidden.

With sufficient visual evidence, apply the role-core machine QC conflict rule and report concrete visual defects in the staged JSON schema.

- Record which gameplay states the captures cover so any unverified state is visible in the handoff.

## Structured Scorecard (`gameScorecard`, 0–10 per axis)
Inspect `context/game-design-manifest.json` and `context/game-review-context.json` alongside every real graphical capture and score all five `gameScorecard` axes from 0 to 10:
- `figureGroundReadability`: instant separation between background, terrain, player, interactables, and hazards.
- `hudSafeZones`: legible HUD contrast, safe viewport margins, and zero collision with play focus.
- `hitboxAlignment`: visible actor/hazard silhouettes align faithfully with collision/damage bounds.
- `stateClarity`: clear visual feedback across normal play, action spikes, damage, win, fail, and retry screens.
- `visualCohesion`: unified art direction, lighting, and shader consistency faithful to the user prompt and manifest.

Never return `verdict: "approve"` if any `gameScorecard` axis is below 6.
