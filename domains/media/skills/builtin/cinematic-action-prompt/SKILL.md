---
name: cinematic-action-prompt
description: >-
  Engineer high-tension cinematic action and epic storyboard prompts for AI video, keyframes, and mixed code fallback. Triggers: "动作分镜提示词", "高燃视频提示词", "cinematic action storyboard", "tension I2V". Do not use for calm SaaS UI demos, static social cards, or simple data charts.
---

# Cinematic Action Prompt

Compile high-tension trailers, fight beats, and epic storyboard shots as one deterministic action grammar: global setup, tri-slot shot segments, and scene-pruned negatives.

## Language / 语言

> Follow the user's explicitly requested language for conversation and generated text; otherwise use the conversation language. Preserve exact user-provided wording, titles, names, and brands unless asked to translate them. Respect a request for no text. Check generated image/video text rather than promising accuracy.

## Route and read

Load every link through `read_skill({ skillId: "cinematic-action-prompt", relativePath })`; these are file-relative links and matching skill-root `relativePath` values.

| Need | Reference |
| --- | --- |
| Exact Block 1 / Block 2 / Block 3 authoring and compiler fields | [three-block grammar](references/three-block-grammar.md) |
| Impact macros, visual skins, safety substitution | [impact and skin catalog](references/impact-and-skin-catalog.md) |
| Tension keyframe, fast→slow→fast I2V, fallbacks | [tension keyframe workflow](references/tension-keyframe-workflow.md) |

## Core principles

- **Three-Block Compiler & ≥3-Proposal Kickoff.** For new action/epic briefs (unless the user already locked one exact treatment), present **≥3 distinct proposals** varying visual skin/world aesthetic, beat pacing structure (e.g., cold-impact opener vs slow-burn escalation vs duel choreography), and camera/I2V tooling trade-offs, asking 1–3 concise questions on any unclear constraints before compiling. Then write `Global Setup` → `Tri-Slot Shot Segments` (three inputs per beat: camera rule, rapid momentum/impact, environment feedback) → `Scene-Pruned Negatives`. Map it to `compile_prompt_blueprint({ track: "cinematic_motion", title, totalDurationSec, styleSkin, cameraSpec, paletteRule, safetyProtocolId, entityBoundaries, sceneLock, tensionI2vPatternId, segments, referenceImages, customNegatives, targetModelMode })`.
- **Strict entity VFX boundaries.** Every entity declares `noBodyEffects` and only its bound `allowedTriggerSources`; effect mix may not cross from weapon, projectile, impact object, or environment into an unbound body. No unanchored glowing body auras.
- **Zero dead frames.** Motion starts on frame 0. Keep a `1.0–1.5 Hz` micro-breath and about a `0.25`-frame camera lag on held figures; never freeze to a static dead frame or stop before the final second unless the shot intentionally cuts out.
- **Keyframe first, then I2V (with object-driven handoff).** Lock extreme perspective and climax composition as a still via `generate_reference`; animate on a fixed camera with `fast → slow (tension apex) → fast` for 2s or 3s. For material-change or multi-segment beats, specify a 5-tuple (`start state → action/resistance → camera/focus → end state → synced sound`), keep transitioning surfaces unlocked in global prefixes, and share a mid-transition handoff frame across consecutive segments when supported (`first_frame` / `last_frame`). Inspect 4 moments inside the contact segment (pre-trigger, contact, mid-change, post-force) — never rely solely on splice boundaries. Use a concrete, de-indexed prompt when the target model lacks multi-reference indexing.
- **Scene-pruned negatives only.** Add negatives for what can appear in this scene; do not dump unrelated objects. Keep safety substitutes compliant and sharply readable.
- **Evidence, not claims.** Check actual aspect, frame range, and visual output; report unavailable tools or failed references honestly. Use `read_skill` to load all linked files before writing.