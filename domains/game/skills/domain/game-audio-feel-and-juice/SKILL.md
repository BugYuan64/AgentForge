---
name: game-audio-feel-and-juice
description: Tune input response and event-driven audio, motion, and visual feedback for the game's specified feel and accessibility needs.
domain: game
kind: workflow
targetRoles: [director, worker:game_world_architect, worker:game_script_coder, worker:game_scene_coder, visual_reviewer:game_playability_critic]
loadPolicy: on_demand
---

# Game Audio, Feel, and Juice

Use the user's requested tone and the manifest's controls, timing, and accessibility constraints. Choose feedback intensity, sound sources, and optional effects for the specific loop.

## Define feedback by event

1. List the events that change a player's decision, such as action accepted, impact confirmed, damage received, pickup, state change, and retry. Attach each cue to a committed gameplay event and specify its priority, duration, and stop condition.
2. Expose cues through the shared `event_bus.gd` or established signals. Keep the state machine authoritative for damage, score, and transitions. Presentation listeners play optional sound, motion, or VFX.
3. Use the workspace's `default_bus_layout.tres` and declared bus names for playback. Verify each player's assigned bus and test mute, volume, and restart behavior. Check repeated cues at peak density for clipping and intelligibility.

## Tune the controls and response

- Measure input-to-response in the target build. Where the mechanic calls for buffering or coyote time, define the window in time or physics ticks and consume the buffered action once. Test just inside and outside the boundary.
- Tie hitstop, camera motion, and impact cues to confirmed events. Check pause processing and timer behavior so the feedback ends and the next input can register. Clear transient cues and time-scale changes on fail, reload, and retry.
- Validate the brief's reduced motion, flash, and audio settings. Check that essential cues remain available when a supported setting reduces an effect or mutes a bus.

## Verify in play

- Assert cue signals and reset logic in headless tests. Listen to a graphical run for timing, routing, and audibility, then inspect recordings for frame-level timing and HUD or silhouette obstruction during effects.
- Use `godot_verify(check="game_qc")` to catch missing InputMap or audio-bus references. Record the tested events, settings, and remaining gaps in the review handoff.
- Use [headless testing and capture](../game-headless-testing-and-capture/SKILL.md) for repeatable input and graphical evidence.
