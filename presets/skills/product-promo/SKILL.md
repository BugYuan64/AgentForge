---
name: product-promo
description: Plan and render a three-act product launch promo with product imagery, feature proof, and a clear call to action.
---

# Product Promo

## Plan three acts

1. **Hook (2–3 seconds)**. Open with one product promise in `title_card`, a product hero image, or a short `model_3d_showcase` reveal.
2. **Demonstration (2–4 seconds per feature)**. Show the promise in action with a real `ui_demo` capture, a close-up of the product, or a `video_clip`. Give each feature its own beat.
3. **Proof and next step (2–3 seconds)**. Use `data_viz` for a sourced, labeled result or `marketing_card` for the offer and CTA. Hold the final card long enough to read the action.

Start with `create_project({ name, templateId: "tpl-product-promo" })` or choose `tpl-3d-hardware-showcase` for a model-led sequence. Treat timings as starting points and adapt them to narration and the brief.
Keep one storyboard theme and a consistent accent. Aim for fewer than nine words in the headline, fewer than 18 in the subtitle, and up to three short highlights.

## Prepare product imagery

- Use `search_resource_library` with `source` set to `models`, `materials`, or `hdri` to inspect geometry, PBR finishes, environment lighting, and asset terms.
- For a WebGL orbit, import a model with `import_library_asset({ projectId, source: "models", itemId: "phone", materialId: "brushed-metal" })` and import `photostudio-softbox` from `hdri`. Assign the returned `asset.id` values to `modelAssetId` and `hdriAssetId`.
- For a transparent product still, check the `blender-3d` runtime and use `render_blender_preset({ projectId, presetId: "phone", materialId: "brushed-metal", hdriId: "photostudio-softbox", placement: "right" })`. On supported devices, pass a project `screenAssetId` for screen content. Use the resulting image in `editorial-cover` or pass it as `imageAssetId` to `render_image_template` with `presetId: "launch-orbit"` and the approved copy.
- For original models, UVs, custom lighting or technical blueprints, use the repository's `3d-blender-modeling` and `3d-sculta-showcase` skills. Use `diffusion-reference` when a reference image helps establish palette or lighting.

## Build shots and mix audio

Inspect `search_resource_library({ source: "shots", itemId, includeSource: true })` for supported props and aspect ratios. Add a custom shot with `apply_shot_preset({ projectId, shotId, presetId, props, expectedRevision })` and check `ok` and `diagnostics`.

- Use `bento-grid` to group related feature proofs, `device-flight` to introduce a portrait interface, `feature-zoom` to isolate the control that proves the claim, and `editorial-cover` for a photo-led title or close.
- Choose a font from `fonts` with the required glyph coverage, such as `space-grotesk` for Latin text or `source-han-sans-sc` for Simplified Chinese, and import it via `import_library_asset`. Set `fontAssetId` and, for code or terminal copy, `monoFontAssetId` on the storyboard via `update_storyboard`. Check glyph coverage for all approved copy.
- Lock `narrationText` and run `sync_audio_timeline` for narrated shots. Use `audio-tts-captions` to choose narration and subtitle handling, then recheck shot timing against the target runtime.
- Import music and effects from `audio`. Try `tech-pulse-120bpm` as a music bed when its tempo suits the edit. Set `backgroundAudioAssetId`, `backgroundAudioVolume`, and `backgroundAudioDuckingDb` (start with `-10` dB under narration). Place a `whoosh-fast` or `impact-sub` with `sfxCues` entries such as `{ assetId, frame, volume, durationSec }` using project-frame offsets after timing is locked.

## Review and deliver

1. Sample opening, settled and closing frames via `render_shot_still({ projectId, shotId, frames })`. Check product framing, text scale, UI legibility and the CTA at the delivery aspect ratio.
2. If the project needs grading, inspect `luts` and use the selected `lutId` with `codec: "h264"` on `render_shot_preview` and `render_final`. Check that the grade preserves brand colors, skin tones where present, and readable interface states.
3. Run `render_final` and `verify_qc({ projectId, requireAudio })`. Inspect the current 3×2 contact sheet with `get_keyframes` and review cuts and audio cues in the final video before accepting it.
4. Collect render and QC evidence with `build_report({ projectId, cleanupBuild: true })` (or `build_report({ projectId })` followed by `cleanup_project_build`) to preserve the final render, contact sheet, and report evidence while reclaiming disposable build artifacts.
