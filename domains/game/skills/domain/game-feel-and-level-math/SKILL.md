---
name: game-feel-and-level-math
description: Quantitative game feel, SOCD input semantics, free-heading/platformer/action kinematics, spline/level curvature math, and pacing tension rules for Game Director, Gameplay Coder, and Level Math Coder instances.
domain: game
kind: workflow
targetRoles: [director, worker:game_gameplay_coder, worker:game_level_math_coder, worker:game_script_coder]
loadPolicy: auto_on_domain_task
---

# Game Feel, Input Semantics & Level Math

Gameplay quality fails when controls feel stiff, contradictory, or mismatched to level geometry. Lock these mathematical invariants in `game-design-manifest.json` (`gameplayFeelContract`) and prove them in automated unit tests before visual polish.

## 1. Input Semantics & SOCD Discipline

- **Last-Input-Wins SOCD (default for racing, steering, and snappy 2D/3D movement)**: Track opposing press timestamps or an ordered key stack (`leftStack`/`rightStack`). Holding Left then pressing Right immediately steers Right; releasing Right while still holding Left immediately resumes Left—never cancel to dead `0` unless the brief explicitly specifies `socdPolicy: "neutral"`.
- **No Unrequested Rail-Lock / Auto-Turn**: Never silently steer a player along a spline or snap heading to track tangent unless the brief explicitly requests `autoAssistPolicy: "assisted"`. Give the player genuine planar heading & lateral velocity inertia so counter-steering and drift exits feel earned.
- **Responsiveness Windows**:
  - Input buffering (`80–140 ms`) for jumps, dashes, nitro triggers, and drift entries.
  - Coyote time (`90–130 ms`) for platform ledges.
  - Clean state release on window `blur`, `visibilitychange`, pause, and retry so keys never stick.

## 2. Kinematics-to-Level Geometry Ratio (Anti-Mismatch Rule)

Every level, arena, or racetrack must be mathematically derived from player kinematics:
1. **Racing / Kart Splines**:
   - Compute minimum sustained turning radius $R_{\min} = v_{\text{corner}} / \omega_{\max}$ (normal and drift).
   - Enforce track centerline minimum corner curvature radius $R_{\text{track}} \ge 1.35 \cdot R_{\min,\text{drift}}$ with track width $W \ge 4.5 \times \text{vehicleWidth}$.
   - Eliminate micro-kinks / folded hairpins where consecutive tangent deltas exceed $35^\circ$ over less than $2 \times \text{vehicleLength}$; add smooth entry/exit clothoid or Catmull-Rom transitions so drift initiation has predictable rhythm.
   - Verify total track length matches target lap duration (`lapSec = trackLength / avgCruiseSpeed`, e.g., 25–45 s/lap for 2–3 lap kart races) and distinct tracks actually differ in spline topology—never reskin one identical loop unless explicitly requested.
2. **Platformer / Action Spaces**:
   - Every required gap $\le 0.80 \cdot d_{\max,\text{jump}}$; every vertical ledge $\le 0.82 \cdot h_{\max,\text{jump}}$.
   - Arena corridors $\ge 3.5 \times \text{actorDiameter}$ so dodging and knockback never wedge actors in corners.

## 3. Pacing, Risk-Reward & Kinesthetic Feedback

- Pair every core maneuver with immediate multi-sensory feedback:
  - **Pre-cue**: upcoming corner chevrons / attack telegraphs `0.6–1.2 s` before commitment.
  - **Execution**: body roll/pitch tilt, wheel/limb articulation, skid/dust particles, engine/charge pitch ramp.
  - **Payoff**: drift mini-turbo / nitro burst with FOV kick, radial speed lines, micro screen shake, crisp SFX harmonic burst, and combo chain extension.
- **Anti-Stuck Guarantee**: Wall collisions must resolve via damped slide + normal push-out (preserving tangential momentum, never zeroing velocity or trapping actors inside barrier triangles).
