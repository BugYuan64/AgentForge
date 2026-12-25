---
name: style-crisp-2d-arcade
description: Use high-contrast 2D silhouettes, responsive hit cues, and a legible arcade HUD.
domain: game
kind: style
targetRoles: [director, worker, visual_reviewer]
loadPolicy: on_demand
styleKeywords: ["crisp 2d arcade", "pixel arcade", "retro arcade pixel", "街机像素风", "2d像素街机", "高对比像素街机"]
---

# Crisp 2D Arcade

## Visual anchors

- Group the background in quieter values and reserve strong edge contrast for interactive objects. Keep the player, enemies, pickups, and hazards distinct by silhouette and secondary cues such as shape or motion.
- Give sprites crisp edges at supported viewport scales. Keep particles, streaks, and background detail clear of threats and player outlines during dense action.
- Put urgent health, timer, or threat information in stable HUD positions inside viewport safe zones. Establish a clear type hierarchy and keep values readable over bright and dark scenes.

## Game feel and evaluation

- Stage a brief, tunable hitstop on confirmed contacts with a readable flash, impact shape, or recoil. Preserve input responsiveness and confirm that shake and flashes keep the player and hazard visible.
- Match contact and damage cues to the collision zones. Review hitbox overlays and real gameplay captures at normal speed and around peak action.
- Check HUD, silhouettes, and hit cues at the smallest supported viewport and in crowded states. Preserve the brief's accessibility and platform constraints when tuning effects.

- Reserve the strongest effect values for confirmed hits so ambient motion leaves threats easy to read.
- Check that an impact cue clears before it can mask the next actionable event.
