---
name: game-playtest-and-telemetry
description: Author deterministic headless physics/input invariant tests, simultaneous multi-key chord timelines, motion strips, and structured runtime telemetry for Godot 4 and Web/H5 games.
domain: game
kind: workflow
targetRoles: [worker:game_playtest_coder, worker:game_gameplay_coder, worker:game_script_coder, visual_reviewer]
loadPolicy: auto_on_domain_task
---

# Playtest Automation, Simultaneous Input Timelines & Telemetry

Static boot screenshots only prove a game did not crash on frame 1. Every playable slice MUST ship automated playtests proving input responsiveness, physics invariants, level navigability, and full win/fail/retry closure.

## 1. Five Mandatory Machine Invariants (`playtest_verify`)

Every game slice test suite (`tests/*.test.mjs` for Web/H5, `scripts/tests/test_playtest.gd` for Godot 4) MUST assert:
1. **Input & SOCD Semantics**: Pressing opposing directions resolves per `gameplayFeelContract.inputSemantics.socdPolicy` (e.g., Left held + Right pressed -> Right; Right released -> Left; no stuck keys after release/blur).
2. **Physics & Freedom of Control**: Zero input produces expected coast/idle behavior (no unrequested auto-turn); directional input produces expected signed angular/linear delta within 2–6 physics steps.
3. **Level Geometry & Anti-Stuck**: Corner curvature, jump arcs, or path bounds pass mathematical invariants; sustained movement + wall contact never yields `NaN`, out-of-bounds tunneling, or permanent stuck velocity (`0` speed while throttle held).
4. **Full State Machine Closure**: `boot -> start -> (optional variant switch) -> active_play -> win/fail -> retry` transitions cleanly and resets score, timer, lap/wave counters, position, and active cooldowns.
5. **Runtime Hygiene**: Zero unhandled exceptions, zero Godot `SCRIPT ERROR`/`PARSE ERROR`, zero browser `console.error`/`pageerror`, zero external network URLs, and bundle size within `bundleBudgetKb`.

## 2. Simultaneous Multi-Key Chord Timelines

Never test action or driving games with one-key-at-a-time sequences only. Author `timeline` plans that hold realistic multi-key chords:
- Example kart drift sequence: `press: ["accel"]` (launch) -> `press: ["steer_left", "drift"]` (enter drift while still holding `accel`) -> `press: ["steer_right"]` (SOCD counter-steer test) -> `release: ["drift"]` (trigger mini-turbo) -> tap touch/key nitro.
- Always pair multi-state captures with:
  - **`playtest-telemetry.json`**: per-step position, heading, speed, state, active inputs, wall-hit count, FPS/frame-time summary.
  - **`motion-strip.png`**: 4–8 sequential gameplay frames stitched horizontally so the multimodal `visual_reviewer` can evaluate motion pacing, camera follow, drift/action clarity, and speed feedback rather than guessing from one frozen frame.
  - **Dual viewport captures** (for Web/H5 dual-platform projects): verify both Mobile portrait (`390×844` DPR 1/2) and PC landscape (`1280×720`) layouts.

## 3. Canvas-Only Web/H5 Playtests

Pass these optional fields in `captureOptions` for `game_verify(check="playtest_verify")`.

- Test taps with `tapCanvas: { x, y }` and swipes with `swipeCanvas: { from: { x, y }, to: { x, y }, durationMs?, steps? }`. Use coordinates normalized from 0 to 1 within the canvas and assert the resulting gameplay state in telemetry.
- Use `triggerBlur: true` to verify held keys clear on focus loss and `repeatKey: { key, count }` to verify the `event.repeat` guard prevents repeated keydowns from retriggering actions.
- Use `dualDpr: true` to expand the mobile viewport to `mobile-dpr1` and `mobile-dpr2`. Require real browser evidence from both mobile DPRs and the PC viewport for full dual-platform sign-off. Use `skipBrowser: true` (also set by `headlessOnly: true`) for fast Node-only runs.
- Use `captureHitboxOverlay: true` to pair normal gameplay with a `hitbox-overlay` frame and verify `hasHitboxOverlay: true`. The capture loads `?debugHitbox=1` by default. Set `hitboxQueryParam` when the workspace uses a different query parameter.
- Review `startupTiming` in `playtest-telemetry.json` for `loadMs`, `firstAnimationFrameMs`, and `firstTelemetryMs`. Set `maxFirstFrameMs` to tune the `slow_first_frame` warning threshold (default 1500 ms).
