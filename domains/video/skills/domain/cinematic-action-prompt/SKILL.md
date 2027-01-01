---
name: cinematic-action-prompt
description: >-
  Engineer high-tension cinematic action and epic storyboard prompts for AI video, keyframes, and mixed code fallback. Triggers: "动作分镜提示词", "高燃视频提示词", "cinematic action storyboard", "tension I2V". Do not use for calm SaaS UI demos, static social cards, or simple data charts.
domain: video
domains: [video, media]
kind: workflow
targetRoles: [director, brain]
loadPolicy: on_demand
---

# Cinematic Action Prompt

Compile high-tension trailers, fight beats, and epic storyboard shots as one deterministic action grammar: global setup, tri-slot shot segments, and scene-pruned negatives.

## Language / 语言

> Follow the user's explicitly requested language for conversation and generated text; otherwise use the conversation language. Preserve exact user-provided wording, titles, names, and brands unless asked to translate them. Respect a request for no text. Check generated image/video text rather than promising accuracy.

## Route and read

Load the linked files via `domain_skill(domain="video", skillId="cinematic-action-prompt", subPath=...)` or `media_catalog(action="read_skill", skillId="cinematic-action-prompt", relativePath=...)` using the paths shown below.

| Need | Reference |
| --- | --- |
| Exact Block 1 / Block 2 / Block 3 authoring and compiler fields | [three-block grammar](references/three-block-grammar.md) |
| Impact macros, optional skin examples, safety substitution | [impact and skin catalog](references/impact-and-skin-catalog.md) |
| Tension keyframe, fast→slow→fast I2V, fallbacks | [tension keyframe workflow](references/tension-keyframe-workflow.md) |

## Core principles

- **Style-neutral default.** With no style skill loaded, derive surfaces, lighting, and palette strictly from the user's concrete prompt. Record surfaces and lighting in `sceneLock` and color in `paletteRule` as specified. Leave `styleSkin` unset unless the prompt explicitly calls for a supported skin and its expansion fits the brief. Carry the user's directives verbatim through compilation, keyframes, I2V, and QC. They take precedence over optional styles and example packs.
- **Three-Block Compiler & ≥3-Proposal Kickoff.** For new action/epic briefs (unless the user already locked one exact treatment), present **≥3 distinct proposals** that vary open decisions such as beat structure, camera, and I2V routing. Explore aesthetics only when the user asks for options. Ask 1–3 concise questions on any unclear constraints before compiling. Then write `Global Setup` → `Tri-Slot Shot Segments` (camera rule, momentum/impact, environment feedback) → `Scene-Pruned Negatives`. Map it to `prompt_manage({ action: "compile_blueprint", blueprint: { track: "cinematic_motion", title, totalDurationSec, styleSkin, cameraSpec, paletteRule, safetyProtocolId, entityBoundaries, sceneLock, tensionI2vPatternId, segments, referenceImages, customNegatives, targetModelMode } })`.
- **Strict entity VFX boundaries.** Every entity declares `noBodyEffects` and only its bound `allowedTriggerSources`; effect mix may not cross from weapon, projectile, impact object, or environment into an unbound body. No unanchored glowing body auras.
- **Intentional motion.** Honor specified holds, cuts, and motion timing. For a beat intended to stay active, start motion on frame 0 and use subtle follow-through when it fits the prompt.
- **Structured camera movement.** Use `cameraMove` values `follow_track`, `dive_drop`, `fly_through`, `arc_reveal`, `orbital_planet`, or `pull_back_reveal` where the beat calls for one. For a `cinematic_motion` segment, set the applicable fields on `segments[].cameraDirection` (`trackingTarget`, `cameraPathKind`, `parallaxLayers`, `motionBlurPolicy`, `dofTransition`, `endRevealAnchor`). The compiler incorporates those fields into the segment's `cameraRule` slot.
- **Keyframe first for tension I2V.** Lock the requested perspective and climax composition as a still via `reference_manage(action="generate")`. Use the fixed-camera, 2–3s `fast → slow (tension apex) → fast` pattern only when the brief calls for it. For material-change or multi-segment beats, specify a 5-tuple (`start state → action/resistance → camera/focus → end state → synced sound`), keep transitioning surfaces unlocked in global prefixes, and share a mid-transition handoff frame across consecutive segments when supported (`first_frame` / `last_frame`). Inspect four moments inside the contact segment (pre-trigger, contact, mid-change, post-force). Use a concrete, de-indexed prompt when the target model lacks multi-reference indexing.
- **Continuity across cuts.** On each storyboard shot, set `axisLock` to preserve screen direction, carry `damageState` forward as visible damage accumulates, and reuse `motifRefId` for recurring visual motifs.
- **Scene-pruned negatives only.** Add negatives for what can appear in this scene; do not dump unrelated objects. Keep safety substitutes compliant and sharply readable.
- **Evidence.** Check actual aspect, frame range, and visual output. Report unavailable tools or failed references.
