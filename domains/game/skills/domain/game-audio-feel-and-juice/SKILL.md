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
3. **Engine-specific audio wiring**:
   - **Godot 4 (`godot4`)**: use the workspace's `default_bus_layout.tres`, declared bus names (`BGM`, `SFX`, `UI`), and MIT presets `audio_manager.gd` / `procedural_sfx.gd`. Verify each player's assigned bus and test mute, volume, and restart behavior.
   - **Web/H5 (`web_h5`)**: prefer `zzfx` via the MIT preset `domains/game/presets/systems/zzfx_audio_bridge.js` (`~3 KB`, lazy first-gesture `AudioContext` unlock, per-event cooldown, zero eager `new Audio()` allocations so minigame containers stay within handle limits and headless Node tests never crash on missing `AudioContext`). Scale SFX pitch subtly with combo tiers (`combo_meter.js`) while capping peak density to avoid clipping.

## Tune the controls and response

- Measure input-to-response in the target build. Where the mechanic calls for buffering or coyote time, define the window in time or physics ticks and consume the buffered action once. Test just inside and outside the boundary.
- Tie hitstop, camera motion, and impact cues to confirmed events. Check pause processing and timer behavior so the feedback ends and the next input can register. Clear transient cues and time-scale changes on fail, reload, and retry.
- Validate the brief's reduced motion, flash, and audio settings. Check that essential cues remain available when a supported setting reduces an effect or mutes a bus.

## Web/H5 & Minigame Containers

- Create audio handles lazily and reuse them from a capped pool. Keep mobile at 10 concurrent handles or fewer and give each SFX a cooldown so rapid events cannot flood playback.
- Use the container SDK's supported audio loading path. Avoid `Audio().preload` outside the SDK contract. Verify `.ogg` playback on the target runtime and prefer `.mp3` or `.wav` for mobile minigames.
- Run `game_verify(check="game_qc")` for Web/H5 and check `audio_unregistered_files` for files in `assets/audio/` missing from the workspace audio registry.

## Verify in play

- Assert cue signals and reset logic in headless tests. Listen to a graphical run for timing, routing, and audibility, then inspect recordings for frame-level timing and HUD or silhouette obstruction during effects.
- Use `godot_verify(check="game_qc")` to catch missing InputMap or audio-bus references. Record the tested events, settings, and remaining gaps in the review handoff.
- Use [headless testing and capture](../game-headless-testing-and-capture/SKILL.md) for repeatable input and graphical evidence.
