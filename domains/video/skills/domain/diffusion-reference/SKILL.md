---
name: diffusion-reference
description: Route optional visual generation and multi-reference workflows across static visual, poster, and cinematic tracks while preserving exact copy and honest reference accounting.
domain: shared
domains: [image, video, media]
kind: workflow
targetRoles: [director, brain]
loadPolicy: on_demand
---

# Diffusion & Multi-Reference Protocol

Use this skill when a visual reference, style anchor, generated still, or multi-image prompt can improve a shot. Start with `prompt_manage(action="compile_blueprint")` before `reference_manage(action="generate")` when the brief is structured; use the compiled prompt and lint issues instead of composing a blind prompt.

## Language / 语言

Respond in the user's conversation language, preserve exact names and brands, respect no-text requests, and verify rendered text against the actual image rather than assuming the model followed it.

## Reference isolation

Declare a separate `ReferenceImageInput` role for each image. Do not blur roles in one caption: `edit_target` is changed, `style_reference` guides palette/light, `layout_skeleton` guides placement, `identity_truth` locks person/product identity, `prop_sheet` and `texture_anchor` lock props/materials, `pacing_video` guides cut rhythm, `audio_ref` anchors sound mood/rhythm in `platform/prompt`, and `first_frame` / `last_frame` / `tension_keyframe` anchor temporal I2V beats. Use `gridCell` when a 3x3 gallery cell is the source.

For pre-creation setup before shots exist, call `reference_manage({ action: "import", projectId, scope: "project", role, sourcePath })` (omit `shotId`) and reference stored anchors by `referenceId` in `reference_manage(action="generate")`; project-scoped references are automatically staged into `context/references.manifest.json` for workers.

After generation or import, inspect `appliedReferences` and `droppedReferences` in the returned result. State which roles were honored and why any were dropped; never tell the user a reference was applied when the provider did not accept it. If a critical role was dropped, revise the request, split the job, or choose another provider instead of silently degrading.

## Route by artifact

- Static series, covers, contact sheets, and posters: `image_catalog(action="read_skill", skillId="visual-series-designer")` or `motion-poster`, and compile with `track: "static_visual"`. Use `imageTemplateId` so `[data-fit]` safe zones are reserved before generation.
- High-tension action, cinematic motion, and tension-keyframe I2V: `media_catalog({ action: "read_skill", skillId: "cinematic-action-prompt" })`, then compile with `track: "cinematic_motion"`. Use `first_frame`, `last_frame`, or `tension_keyframe` only for their temporal roles.
- Exact copy, legal text, logos, charts, UI, and final typography stay programmatic: call `media_produce(action="image_template")` and compare with `reference_manage(action="compare")`. Never ask diffusion to redraw approved typography.

## Provider setup

Image generation lives in the `imageProviders` domain pool as four strictly independent resources: `external-brain-image-gen`, `agy-image`, `codex-image`, and `comfyui-mcp` (self-contained with embedded MCP transport). Diffusion video lives in the symmetric `videoProviders` pool routed through the `video-diffusion` adapter (`kling-cli`, `comfyui-video-mcp` — all default disabled; when none are enabled, ask explicit user approval via Option B or switch explicitly to pure procedural `code_motion`; read `diffusion-video-pipeline` for video workflows). Note `comfyui-video-mcp` is gated independently from `imageProviders.comfyui-mcp`. Only select providers with `enabled: true`. Never toggle an `enabled: false` provider on your own—ask the user for explicit confirmation before calling `media_env(action="configure")` with `userApprovedEnableToggle: true` and `approvalNote`. If one enabled provider fails, fall back independently to another enabled provider (for example `external-brain-image-gen` -> `agy-image` -> `codex-image`). Auto mode falls back across enabled non-delegated providers automatically. When pinning a primary `providerId`, pass `allowFallback: true` to opt in. For detailed routes and ComfyUI checks, read `references/providers-and-comfy.md` on demand. Keep credentials in `.env` and reference only variable names in plugin configuration. Never read `~/.kling/.credentials`. Do not mount external skill directories; built-in skills live under `host/skills/` and `domains/{image,video,modeling,game}/skills/{domain,styles}/`. Keep default generation strictly style-neutral and derive visual direction from the user's concrete prompt unless an on-demand style skill is loaded.

## Compare, sheet review, and reuse

For multi-scene `diffusion_cinema` or `reference_guided_code` videos, generate/import scene reference anchors first, call `reference_manage({ action: "sheet", projectId })` to inspect style/palette/character consistency across all scenes in one contact sheet, then bind `shot.referenceId` and `shot.visualDriver` (`"diffusion_i2v"`, `"diffusion_first_last"`, or `"reference_guided_code"`). Use `reference_manage(action="inspect")` for tokens, `reference_manage(action="compare")` for side-by-side alignment, and `reference_manage({ action: "promote", projectId, referenceId, targetShotId })` when promoting an approved image into the project. Bind by returned asset ID; check `boundShotProp` and bind manually when the automatic mapping is not the intended slot.