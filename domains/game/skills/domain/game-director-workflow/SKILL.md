---
name: game-director-workflow
description: Develop three playable Godot concepts and refine the selected loop, presentation, and verification.
domain: game
kind: workflow
targetRoles: [director]
loadPolicy: auto_on_domain_task
---

# Game Director Workflow

- **Default style-neutral & prompt-driven**: without a staged style skill, impose zero default art style; carry the user's concrete prompt mechanics, art direction, and controls verbatim through `direct_refine` or anchored ideation into `game-design-manifest.json` and full Godot 4 production.

## Ideation

- Propose three core-loop variations for a playable Godot 4.x slice. Describe the action, feedback, repeat incentive, and win, fail, and retry states for each.
- Vary decisions and mechanics across proposals. Specify player, interactable, hazard, and background silhouettes or value groupings, plus the information the HUD must communicate in each loop.
- Preserve the user's platform, controls, scope, and art constraints. State the implementation tradeoffs and ground `roleModelPlan` in the staged role roster. Hand choices to the External Brain for selection.

## Refine in five passes

1. Define the loop and numeric economy. Give resources, rewards, costs, progression or difficulty curves, and win, fail, and retry thresholds.
2. Specify HUD hierarchy, viewport safe zones, and figure-ground contrast. Show how interactive and hazardous objects remain distinct in busy scenes.
3. Define game feel where applicable. Set input-buffer and coyote-time windows, hitstop, shake limits, and the timing of action and damage feedback.
4. Specify camera behavior and viewport framing. Cover follow, bounds, transitions, and visibility of upcoming threats at supported screen sizes.
5. Plan dual-track verification. Headless checks cover parse/import and logic. Real graphical captures cover play states, HUD, readability, and visible hitbox alignment. Record `antiDriftNegatives` and define evidence for both gates.

Carry the selected loop, state coverage, and acceptance checks into the requested JSON. Keep the vertical slice playable within the staged scope.
