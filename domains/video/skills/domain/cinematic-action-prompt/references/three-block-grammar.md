# Three-Block Grammar

The compiler input is authored in three blocks and mapped directly into `prompt_manage({ action: "compile_blueprint", blueprint: { track: "cinematic_motion", ... } })` output. Load with `media_catalog({ action: "read_skill", skillId: "cinematic-action-prompt", relativePath: "references/three-block-grammar.md" })`.

## Block 1 — Global Setup

Lock the shot's physical world before any impact:

- `title`: short project name; optional, resolved by the storyboard.
- `totalDurationSec`: target duration (normally 2–3s per I2V beat, or the whole storyboard total); keep the target cut length exact.
- `sceneLock`: place, time of day, weather, light source direction, ground material, and continuous background landmarks. This is the anchor against background drift.
- `paletteRule`: two or three dominant colors plus one accent and the rule that preserves them across shots; avoid uncontrolled chromatic changes.
- `cameraSpec`: lens feel, height, distance, angle, and allowed camera grammar (locked tripod, low push, whip pan, crash zoom). Keep the chosen grammar consistent with the tension-keyframe workflow.
- `styleSkin`: one of `cinematic_realism`, `ink_wash`, `oil_2d`, `pop_comic`, `epic_documentary`; it skins presentation, not physics.
- `entityBoundaries`: for each actor, object, weapon, projectile, or hazard, provide `id`, `label`, `noBodyEffects`, `allowedTriggerSources`, optional `effectMix`, and `notes`. State exactly what can glow, break, burn, trigger, or fly, and what may not.
- `safetyProtocolId`: select a non-gore substitute where the impact level needs it (`zero-blood-particle`, `zero-blood-carbonize`, `ink-dissolve`, or `pop-shatter`) and keep it consistent through segments.
- `tensionI2vPatternId`: optional pattern ID from `tension-i2v-patterns.json` when using the keyframe-first workflow.
- `referenceImages`: roles `identity_truth`, `style_reference`, `layout_skeleton`, `first_frame`, `last_frame`, and `tension_keyframe` only where relevant; at most eight, each with one purpose.

## Block 2 — Tri-Slot Shot Segments

Each `segments[]` entry is one shot beat, with three slots:

| Slot | Field mapping | Authoring contract |
| --- | --- | --- |
| `【运镜规则】` | `timeRange`, `id`/`title`, `cameraRule` | State camera position, lens movement, speed changes, subject-to-lens distance, and exact start/end framing. Make movement begin on frame 0; use a fixed camera for a keyframe-driven I2V apex. |
| `【极速动势、动辅与碰撞分级】` | `actionAndImpact`, `impactMacro` | Name the body torque, foot plant, weapon/tool arc, direction of force, reaction, and collision class. Use `light`, `heavy`, `impact_lv1`, `impact_lv2`, `impact_lv3`, or `ultimate` from the impact catalog; add secondary motion such as debris, cloth, dust, sparks, or shock ring only from a bound trigger. |
| `【环境反馈】` | `environmentFeedback`, `irreversibleDamageNote` | Describe how the environment answers the force now and how the damage persists into the next beat: cracked ground, torn cloth, drifting dust, displaced rubble, water wake. Never reset the set between cuts. |

Keep a segment to one readable action beat in 2–3 seconds: anticipation, burst, impact, or recovery—not four unrelated events. Make camera, action, and environment agree on force direction and speed. Every segment must name what changes between frame 0 and the end; no empty connective pause to cover a model cut.

## Block 3 — Scene-Pruned Negatives

Combine `customNegatives` with the compiler's generated negatives and keep only those relevant to the scene:

- State `no [unbound entity]`, `no effect outside allowedTriggerSources`, and `no body aura where noBodyEffects is true`.
- State scene-specific failures: `no weapon duplication`, `no floating feet`, `no sliding foot contact`, `no frame-zero freeze`, `no premature final stop`, `no background location swap`, and `no recycled damage`.
- Only include an object or hazard negative if that object could plausibly enter this scene. Do not dump unrelated symbols, props, or style words.
- Pair every exclusion with the positive physical description in Block 2 so the model knows what to render instead.

## Compiler field checklist

Before calling `prompt_manage({ action: "compile_blueprint", blueprint: { track: "cinematic_motion" } })`, verify `sceneLock`, `paletteRule`, `cameraSpec`, `styleSkin`, `entityBoundaries`, `segments`, `customNegatives`, and `referenceImages` are populated or intentionally omitted. Attach `storyboard.styleBible` with palette, accent rule, lighting/lens, entity truths, forbidden patterns, and notes so downstream shots retain the same visual truth.

## Anti-AI-video-plastic checklist

- **0-frame motion start:** the first frame already shows the action's weight, lean, or camera initiation; there is no neutral pose held before movement begins.
- **Grounded foot torque:** planted feet grip the floor; rotate through ankle, knee, and hip torque instead of gliding the whole body across the ground. Check contact shadow and dust under the planted foot.
- **Continuous irreversible damage:** every cut carries forward visible consequences (scuff, debris, tear, smoke, water, dent). Environment changes must stay spatially consistent.
- **No premature final stop:** action and camera keep moving until the final frame unless an intentional match cut ends the shot; never land into a dead freeze at second two of a three-second clip.
- **No unanchored glowing body auras:** light, sparks, or energy must connect to a concrete source in `allowedTriggerSources`; an unbound human body never glows on its own.
- **No plastic physics:** collisions show mass, direction, and recoil; materials have grain, tension, and weight; smoke, cloth, and debris have inertia rather than smooth looping.
- **No continuity drift:** keep the same actor, costume, object, palette, lighting direction, and accumulated damage across all segments using concrete descriptions and the style bible.
