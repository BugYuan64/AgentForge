---
name: game-director-workflow
description: Develop three playable Godot 4 or Web/H5 game concepts and refine the selected loop, gameplay feel contract, asset routing, presentation, and verification.
domain: game
kind: workflow
targetRoles: [director]
loadPolicy: auto_on_domain_task
---

# Game Director Workflow

- **Default style-neutral & prompt-driven**: without a staged style skill, impose zero default art style; carry the user's concrete prompt mechanics, art direction, symbolic motifs (zero forbidden literal copy when symbolic themes are requested), and controls verbatim through `direct_refine` or anchored ideation into `game-design-manifest.json` and full production (`web_h5` or `godot4`).

## Ideation (`director:game_designer`)

- Propose three core-loop variations for a playable `web_h5` or `godot4` slice. Describe the action, feedback, repeat incentive, target platforms (`mobile_portrait`, `desktop_landscape`, `dual_platform`), and win, fail, and retry states for each.

- In Phase 1, choose 2–4 complementary, genre-appropriate hooks per proposal from [Gameplay Hooks and Retention Patterns](references/gameplay-hooks-and-retention-patterns.md). Keep the slice within four hooks. In Phase 2, lock the selected hooks' measurable parameters and applicable retry and telegraph assertions in `game-design-manifest.json`.
- Vary decisions and mechanics across proposals. Specify player, interactable, hazard, and background silhouettes or value groupings, plus the information the HUD must communicate in each loop.
- Preserve the user's platform, controls, scope, symbolic-theme constraints (`forbiddenLiteralCopy` + `symbolicMotifs`), and art constraints. State the implementation tradeoffs, asset sourcing (`modeling` GLB / `image` textures vs procedural craft), and ground `roleModelPlan` in the staged role roster. Hand choices to the External Brain for selection.

## Refine in six passes (`director:game_designer` + `director:game_level_architect`)

1. Define the loop and numeric economy. Give resources, rewards, costs, progression or difficulty curves, and win, fail, and retry thresholds.
2. Lock `gameplayFeelContract` mathematically (read `game-feel-and-level-math`): input mode (`free_heading` vs `platformer` vs `top_down` vs `grid`), `socdRule` (`last_input_wins` by default), `autoSteerAssist`, `minTurnRadius`, `maxTrackCurvature` (enforcing `trackMinRadius >= 1.35 * minTurnRadius`), `driftRadius`, `nitroDurationSec`, `nitroSpeedBoost`, `cameraFollowLag`, and `touchParity`.
3. Lock `assetRequirements` & uniform multi-option craft parity (read `game-cross-domain-asset-pipeline`): declare `heroModels`, `uiTextures`, and `minDistinctOptions` so every selectable vehicle/character/map has equal craft quality and distinct geometry (never mere palette swaps).
4. Specify HUD hierarchy, viewport safe zones (portrait + landscape if dual-platform), and figure-ground contrast. Enforce `forbiddenLiteralCopy` and `symbolicMotifs` when symbolic aesthetics are requested.
5. Specify camera behavior and viewport framing. Cover follow, bounds, transitions, and visibility of upcoming threats/corners at supported screen sizes.
6. Plan dual-track verification (read `game-playtest-and-telemetry`): headless logic/physics tests (`playtest_verify` with SOCD, drift, chord, and lap/objective invariants) + real graphical captures, `motion-strip.png`, `playtest-telemetry.json`, and 7-axis `gameScorecard`. Record `antiDriftNegatives` and define evidence for both gates.

Carry the selected loop, quantitative contracts, state coverage, and acceptance checks into the requested JSON. Keep the vertical slice playable within the staged scope.
