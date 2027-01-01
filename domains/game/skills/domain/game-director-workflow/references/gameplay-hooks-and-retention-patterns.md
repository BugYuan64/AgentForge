# Gameplay Hooks and Retention Patterns

Choose 2–4 complementary hooks per Phase 1 proposal, based on the genre and the decisions the player can repeat and improve. Never combine more than four hooks in one vertical slice. Treat the values below as starting points. In Phase 2, lock the chosen values, their units, and the corresponding assertions in `game-design-manifest.json`. Include retry latency and telegraph timing assertions wherever the loop relies on those behaviors.

Use `playtest_verify` for scripted inputs and telemetry, `capture_sheet` for what players can see at key states, and `game_qc` for visual health and motion across those states. Test both sides of each threshold and include a failure or reset path where applicable.

## Risk & Decision Tension

### Risk vs Reward Dual Paths

- **Core Rule** — Offer a safe slow route and a risky fast route with a shared goal and visible costs.
- **Best-Fit Genres** — Racing, platformers, dungeon crawlers.
- **Quantitative Contract Parameters** — Target 12 s for the safe route and 9 s for a clean risky route, with a 4 s recovery cost for a missed obstacle.
- **Common Anti-Pattern** — The fast route dominates even after a mistake, or the fork gives too little warning to choose.
- **Testable Verification Assertion** — `playtest_verify` checks that the clean risky route wins and a single missed obstacle reverses the result. `capture_sheet` shows both branches from the decision point.

### Push-Your-Luck Growing Pot

- **Core Rule** — Each successful action grows an exposed pot. The player may bank it before risking another action.
- **Best-Fit Genres** — Extraction games, score attacks, dice and card games.
- **Quantitative Contract Parameters** — Start with 100 bankable points, add 50 per success, and expose the unbanked pot to one clear loss condition. Offer cash-out after every success.
- **Common Anti-Pattern** — Forced continuation or a loss that also wipes previously banked points.
- **Testable Verification Assertion** — `playtest_verify` verifies that banking after two increments preserves 200 points and a later loss clears only the new pot.

### Dual-Use Single Resource

- **Core Rule** — Spend the same scarce resource on healing or offense, and refill it by taking productive action.
- **Best-Fit Genres** — Action RPGs, combat platformers, arena games.
- **Quantitative Contract Parameters** — Cap energy at 100, charge 40 for healing and 30 for a heavy attack, and restore 10 per eligible hit.
- **Common Anti-Pattern** — Passive recharge permits waiting through every encounter, or an empty bar prevents the actions needed to refill it.
- **Testable Verification Assertion** — `playtest_verify` checks that healing at 40 leaves 0, the heavy attack is then unavailable, and three eligible basic hits restore access to it.

### Shrinking Safe Zone

- **Core Rule** — Shrink the usable play space on a visible schedule, creating a reason to reposition before exposure becomes costly.
- **Best-Fit Genres** — Survival arenas, extraction games, racing elimination modes.
- **Quantitative Contract Parameters** — Warn 5 s before closure, shrink the radius from 40 m to 20 m over 15 s, and apply 5 damage per second outside the boundary.
- **Common Anti-Pattern** — A boundary jumps across a player or contracts faster than a signposted route can be traversed.
- **Testable Verification Assertion** — `playtest_verify` checks boundary positions, damage ticks, and a reachable escape route. `capture_sheet` shows the warning and next boundary before the move.

## Action Feel & Readable Fairness

### Draining Combo Meter

- **Core Rule** — Qualified consecutive actions refill a draining timer and raise the score multiplier and feedback pitch at tier boundaries.
- **Best-Fit Genres** — Score attacks, brawlers, rhythm-action games.
- **Quantitative Contract Parameters** — Start with 2.0 s, subtract 0.1 s per tier down to 0.75 s, and add 1× multiplier and 0.08× pitch scale every five hits, capped at 8× score.
- **Common Anti-Pattern** — Unshown interruptions break the chain, or escalating audio clips at high tiers.
- **Testable Verification Assertion** — `playtest_verify` checks the fifth hit, multiplier cap, and clean reset at expiry. `capture_sheet` shows the active tier and remaining time.

### Forgiving Normal and Tight Perfect Timing

- **Core Rule** — Give normal credit across a forgiving input window and extra feedback or reward for the precise center.
- **Best-Fit Genres** — Rhythm games, parry combat, sports, reload systems.
- **Quantitative Contract Parameters** — Use a 240 ms total normal window and an approximately 100 ms total perfect window centered on the same cue. Define inclusive edges.
- **Common Anti-Pattern** — Ordinary success requires perfect timing, or visual and audio cues drift apart at lower frame rates.
- **Testable Verification Assertion** — `playtest_verify` injects ±49 ms, ±51 ms, and ±121 ms offsets and gets perfect, normal, and miss results respectively across supported frame rates.

### Three-Phase Telegraph

- **Core Rule** — Signal an attack during windup, apply its hitbox during a short active phase, and expose a response opportunity during recovery.
- **Best-Fit Genres** — Boss fights, action platformers, fighting games.
- **Quantitative Contract Parameters** — Use approximately 0.6 s windup, 0.1 s active, and 0.8 s recovery. Define the hitbox and cue onset for each phase.
- **Common Anti-Pattern** — The hitbox activates before the readable cue or persists through recovery.
- **Testable Verification Assertion** — `playtest_verify` checks no damage immediately before and after the active interval. `capture_sheet` shows each phase with the hitbox overlay where supported.

### Temporary Power Reversal Burst

- **Core Rule** — A brief earned state reverses pressure, letting the player chase, counter, or traverse. A countdown signals the return to normal.
- **Best-Fit Genres** — Chase games, arena action, monster combat.
- **Quantitative Contract Parameters** — Use a 10 s burst and a distinct countdown cue for the final 3 s. Define which interactions change and which conditions end the state.
- **Common Anti-Pattern** — The burst expires without warning or persists through retry.
- **Testable Verification Assertion** — `playtest_verify` checks the interaction change, expiry, and retry cleanup. `capture_sheet` records onset, countdown, and return to normal.

### Tension-and-Release Pacing Waves

- **Core Rule** — Alternate sustained pressure with enough recovery time to read the arena and plan the next move.
- **Best-Fit Genres** — Horde games, action adventures, racing, defense games.
- **Quantitative Contract Parameters** — Start with 18–24 s pressure waves, 6–8 s recovery breaks, and a 2 s cue before pressure returns.
- **Common Anti-Pattern** — Constant maximum pressure or a break during which surviving enemies maintain the same threat density.
- **Testable Verification Assertion** — `playtest_verify` checks active threat counts and break durations across two cycles. `game_qc` compares the wave and recovery captures for readable state changes and frozen frames.

## Build Depth & Systemic Emergence

### Pick One of Three Playstyle Upgrades

- **Core Rule** — Offer one selection from three upgrades that alter how the player acts.
- **Best-Fit Genres** — Roguelites, deckbuilders, arena survival games.
- **Quantitative Contract Parameters** — Offer three choices at the first milestone, for example +25% dash range, one extra projectile at −15% damage each, or 20% guard recovery.
- **Common Anti-Pattern** — All choices raise the same statistic, or one option improves every playstyle with no cost.
- **Testable Verification Assertion** — `playtest_verify` selects each option in separate runs and checks its declared change with no activation of the other two. `capture_sheet` shows the three tradeoffs before selection.

### Tag-Based Multiplicative Synergies

- **Core Rule** — Defined tags interact through reusable rules. Oil and fire can amplify damage across any eligible entities.
- **Best-Fit Genres** — Tactics, immersive sims, action RPGs.
- **Quantitative Contract Parameters** — Apply 1.5× fire damage to an `oiled` target for 4 s, cap the combined multiplier at 2×, and declare stacking order.
- **Common Anti-Pattern** — Pair-specific exceptions make visually equivalent targets react differently, or repeated application multiplies indefinitely.
- **Testable Verification Assertion** — `playtest_verify` compares a 100-point fire hit on clean, oiled, repeatedly oiled, and expired targets and checks the expected damage and cap.

### Hard-Counter Triangle

- **Core Rule** — Give three approaches distinct counter relationships. Fast closes on ranged, ranged spaces heavy, and heavy punishes fast.
- **Best-Fit Genres** — Tactics, arena combat, strategy games.
- **Quantitative Contract Parameters** — Start from a 20% advantage in a declared matchup metric, and specify range, timing, or resource constraints for each counter.
- **Common Anti-Pattern** — One archetype can bypass both of its tradeoffs under ordinary conditions.
- **Testable Verification Assertion** — `playtest_verify` runs all six directed matchups from equivalent resources and verifies the three expected advantages.

### World-Opening Versatile Traversal Tool

- **Core Rule** — Introduce a tool that solves traversal in several contexts and opens earlier reachable-looking spaces.
- **Best-Fit Genres** — Metroidvanias, puzzle platformers, exploration games.
- **Quantitative Contract Parameters** — Give the tool a 6 m reach and 1 s cooldown. Author at least two distinct uses and one backtracking payoff.
- **Common Anti-Pattern** — The tool functions as a one-off key for a marked door, or inconsistent targets make its reach unpredictable.
- **Testable Verification Assertion** — `playtest_verify` tests an anchor just inside and just outside 6 m and traverses the payoff route after obtaining the tool. `capture_sheet` shows the target cue before and after activation.

### Systemic Physical and Elemental Rules

- **Core Rule** — Apply the same fire, wind, and water rules across reusable materials and entities.
- **Best-Fit Genres** — Sandboxes, immersive sims, puzzle and action adventures.
- **Quantitative Contract Parameters** — Use a 0.5 s ignition delay, a 2 m downwind spread range, and extinguish after 0.3 s continuous water contact. Define update order and chain limits.
- **Common Anti-Pattern** — Interactions only work in authored set pieces or run in frame-dependent order.
- **Testable Verification Assertion** — `playtest_verify` repeats the ignition, spread, and extinguish sequence on two eligible objects and verifies matching state transitions across frame rates.

## Instant-Retry & Mastery Loop

### Rubber-Band / Comeback Assistance

- **Core Rule** — Offer capped assistance to a trailing player while preserving the need to execute well.
- **Best-Fit Genres** — Racing, sports, competitive arenas.
- **Quantitative Contract Parameters** — Trigger after a 3 s gap, cap the boost at 8%, and taper it to zero as the gap closes to 1 s.
- **Common Anti-Pattern** — Assistance guarantees a win, or deliberate underperformance becomes the dominant strategy.
- **Testable Verification Assertion** — `playtest_verify` checks activation, taper, and cap. A trailing scripted player that misses the required maneuver still loses with assistance enabled.

### Near-Miss Fail Progress and Personal Best Line

- **Core Rule** — Show measured progress at failure alongside the personal-best marker so the next target is visible.
- **Best-Fit Genres** — Precision platformers, endless runners, time trials.
- **Quantitative Contract Parameters** — Normalize progress to 0–1, show the prior best as a marker, and show the near-miss cue at ≥90% of that best or the finish line on the first attempt.
- **Common Anti-Pattern** — Exaggerated progress or a best line that moves before the player can compare the attempt against it.
- **Testable Verification Assertion** — `playtest_verify` fails at 0.76 with a prior best of 0.82 and checks that telemetry flags a near miss. `capture_sheet` shows distinct 76% fill and 82% marker.

### Instant Retry

- **Core Rule** — Return the player from failure to a playable start with one action or an automatic restart.
- **Best-Fit Genres** — Precision platformers, arcade games, short challenge rooms.
- **Quantitative Contract Parameters** — Require under 1 s from failure to control using the earliest supported retry input, with zero unskippable menus or death screens. Retain personal best across retry.
- **Common Anti-Pattern** — The button responds quickly but a transition, held input, or stale entity delays actual control.
- **Testable Verification Assertion** — `playtest_verify` records failure and first accepted gameplay input across 10 retries and checks the maximum latency, starting state, and personal-best retention.

### Variable Reward and Pity Guarantee

- **Core Rule** — Vary eligible earned rewards with a published or clearly signaled upper bound on dry streaks.
- **Best-Fit Genres** — Loot adventures, deckbuilders, progression roguelites.
- **Quantitative Contract Parameters** — Start at 15% reward probability per eligible success and guarantee a reward on the eighth consecutive eligible attempt without a reward. Reset the counter on grant.
- **Common Anti-Pattern** — Hidden resets or ineligible actions incrementing the counter.
- **Testable Verification Assertion** — `playtest_verify` forces seven eligible misses, inserts an ineligible action, and verifies the guaranteed eighth eligible result and counter reset.

### Personal-Best Ghost Race

- **Core Rule** — Replay the best completed run as a translucent, non-colliding ghost and compare elapsed time at equivalent course progress.
- **Best-Fit Genres** — Racing, speedrunning platformers, route optimization games.
- **Quantitative Contract Parameters** — Sample every 50 ms, interpolate between samples, start at 35% opacity, and display the live delta to 0.1 s. Positive delta means the player trails.
- **Common Anti-Pattern** — A ghost changes collision outcomes, obscures obstacles, or measures time delta from raw world distance.
- **Testable Verification Assertion** — `playtest_verify` crosses 50% progress 0.4 s after the ghost, checks a +0.4 s delta and unchanged collision outcomes. `capture_sheet` shows the ghost and delta alongside an unobscured route.

### Skill-Based Hidden Shortcuts

- **Core Rule** — Give observant players a subtle visual cue to a faster route that requires deliberate execution.
- **Best-Fit Genres** — Racing, speedrunning, traversal platformers.
- **Quantitative Contract Parameters** — Target a 10–15% time saving versus the standard segment. Define a visible approach cue, input window, and recoverable miss cost.
- **Common Anti-Pattern** — The shortcut is discovered only by probing arbitrary geometry, or the miss costs less than the successful saving.
- **Testable Verification Assertion** — `playtest_verify` compares the normal, clean shortcut, and missed shortcut times. `capture_sheet` confirms the micro-cue is visible from the normal approach.
