---
name: product-promo
description: Plan and render a three-act product launch promo with product imagery, feature proof, audio, and visual acceptance.
domain: video
domains: [video, media]
kind: workflow
targetRoles: [director, brain]
loadPolicy: on_demand
---

# Product Promo

Use `tpl-product-promo` for a standard promo or `tpl-3d-hardware-showcase` for a model-led sequence. Keep one theme and accent, and adapt timings to the brief and narration. Read `references/promo-direction-rubric.md` when choosing the energy arc or reviewing visual direction.

## Language / 语言

Respond in the user's conversation language and preserve exact product names, claims, brand tokens, and approved copy. Respect a no-text request. Verify rendered text, specifiers, and glyphs in the final frames instead of assuming a template or generated image got them right.

## Plan ≥3 directions and three acts

For a new promo brief (unless the user already locked one direction), present **at least 3 distinct promo proposals** varying aesthetic tone, three-act pacing structure (e.g., problem-first vs hero-3D-first vs social-proof-led), and asset/tooling trade-offs—alongside 1–3 clarifying questions on missing claims/CTA/aspect—before locking the storyboard.

1. **Hook (2-4 seconds):** one product promise, one product hero image, or one model reveal. Do not explain the whole feature list here.
2. **Demonstration (2-4 seconds per feature):** show the promise in action with a real `ui_demo`, product close-up, or `video_clip`. Give each feature a distinct beat and prove one claim at a time.
3. **Proof and next step (2-4 seconds):** use `data_viz` for a sourced, labeled result or `marketing_card` for the offer and CTA. Hold the final card long enough to read.

Keep the headline under about nine words, the subtitle under about 18, and highlights to at most three short items unless the brief explicitly requires more. Use the same product silhouette and brand color throughout.

## Prepare product imagery and bind assets

- Search `models`, `materials`, and `hdri` for geometry, PBR finish, environment lighting, and license terms. For a WebGL orbit, import a model with `asset_manage({ action: "import_library", projectId, source: "models", itemId: "phone", materialId: "brushed-metal" })` and an HDRI such as `photostudio-softbox`; bind their IDs to `modelAssetId` and `hdriAssetId`.
- For a transparent product still, confirm the `blender-3d` runtime and call `generate_glb({ projectDir, presetModelId: "phone", materialId: "brushed-metal" })` in the Modeling domain. Render the GLB with `render_studio_still({ action: "still", projectDir, inputGlbPath, productStudio: true, hdriId: "photostudio-softbox", placement: "right", transparent: true })`. Supply `screenImagePath` only for a device with a screen. Import the PNG with `asset_manage(action="import")` and use the asset in `editorial-cover` or as `imageAssetId` for `media_produce(action="image_template", presetId="launch-orbit")`.
- For original models, UVs, lighting, or technical blueprints, use the repository's `3d-blender-modeling` and `3d-sculta-showcase` skills when available; otherwise use curated assets. Use `diffusion-reference` only when a reference image clarifies palette or light, not to replace exact copy or approved product facts.
- Pick a font with required glyph coverage, such as `space-grotesk` for Latin or `source-han-sans-sc` for Simplified Chinese. Import it with `asset_manage(action="import_library")` and bind `fontAssetId` (and `monoFontAssetId`) through `storyboard_manage(action="replace")`.

## Build shots and mix audio

Inspect `media_catalog({ action: "search_library", source: "shots", itemId, includeSource: true })` before `shot_code({ action: "apply_preset", projectId, shotId, presetId, props })`; check `ok` and `diagnostics`. Use `bento-grid` for related feature proofs, `device-flight` for an interface reveal, `feature-zoom` for the control that proves a claim, and `editorial-cover` for a photo-led title or close.

Lock `narrationText` before `audio_manage(action="sync_timeline")`; use `audio-tts-captions` for voice, captions, music, and effects. Start music at a restrained level and duck it under narration (commonly `-10` dB). Place `whoosh-fast` or `impact-sub` through `sfxCues` after timing is locked. Mix and verify to the platform target: `-14 LUFS` integrated and `-1.5 dBTP` true peak at 48 kHz.

## Review and deliver

Render opening, settled, and closing frames with `render_media({ action: "still", projectId, shotId, frame })`. Check product framing, text scale, UI legibility, CTA readability, and material contact at the delivery aspect ratio. If grading is needed, choose a `lutId`, render with `codec: "h264"`, and confirm brand colors and interface states survive.

Run `render_media(action="final")` and `qc_and_report({ action: "verify_qc", projectId, requireAudio })`; view the current 3x2 contact sheet via `qc_and_report({ action: "keyframes", projectId })` and inspect playback, cuts, and audio cues. Preserve the final deliverable, report, and QC evidence with `qc_and_report({ action: "build_report", projectId, cleanupBuild: true })` or `qc_and_report(action="build_report")` followed by `media_project(action="cleanup")`.
