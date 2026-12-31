---
name: video-reference-replication
description: Decompose an imported reference video into scene-cut segments, visual tokens, keyframes, and audio beat/ASR summaries, then guide dual-track replication across Remotion (Video-Code) and Kling/ComfyUI (Video-Diffusion) with sequence fidelity verification.
domain: video
domains: [video, media]
kind: workflow
targetRoles: [director, brain]
loadPolicy: on_demand
---

# Video Reference Replication (Dual-Track Workflow)

Use this skill when the user imports a reference video and asks to recreate a similar pacing, layout, visual rhythm, mood, or motion feel through **Video-Code (Remotion)**, **Video-Diffusion (Kling / ComfyUI)**, or **Hybrid** tracks.

## Hard Guardrails
- **Originality & Rights**: Replicate *structure, pacing, lighting ratios, color polarity, and motion cadence* — never copy copyrighted copy/logos/watermarks/faces verbatim.
- **Source Immutability**: Keep the imported reference video strictly read-only. Derived audio tracks (`asset_manage(action="extract_audio")`), trimmed pacing clips (`asset_manage(action="trim_video")`), and extracted keyframes live exclusively under `<projectDir>/assets/derived/` or `<projectDir>/references/breakdowns/`.
- **No Contact Sheets as Diffusion Anchors**: Use `contact-sheet.png` ONLY for multimodal visual inspection. Bind isolated per-segment `first` / `mid` / `last` PNGs to diffusion slots.
- **Honest Machine vs Multimodal Split**: Machine analysis provides duration/fps/cuts (`scdet`), 64x64 color/luma/3x3 composition energy, frame-diff motion energy, BPM/beats/silences, and optional `asr-whisper` captions. **You** (the external multimodal Brain) must inspect `contact-sheet.png` to fill in camera moves, lens/shot scale, typography hierarchy, transition craft, and narrative intent.

## 4-Stage Closed-Loop Procedure

1. **Analyze Reference Video** (`reference_manage(action="analyze_video")`)
   - Pass `sourceAssetId` (preferred so audio extraction and `asset_manage(action="trim_video")` reuse the registered project asset) or `sourcePath`.
   - Inspect the returned inline `contact-sheet.png`, `segments[]`, `globalVisualTokens`, `suggestedThemeOverrides`, `audioSummary` (BPM/`beatFrames`/`dropFrames`/optional ASR), and `unverifiedItems`.
   - If the reference has voiceover and `asr-whisper` is enabled, set `runAsr: true`.

2. **Semantic Annotation Gate** (`node.video.review_replication_blueprint`)
   - For each segment in `breakdown.segments`, record `semanticHints`:
     - `shotScale` (`ecu` / `cu` / `mcu` / `ms` / `ws` / `ews`), `cameraMove`, `cameraAngle`, `transitionIn`
     - `subjectSummary`, `layoutNotes`, `typographyNotes`, `moodNotes`
   - Choose per-segment `visualDriver`:
     - UI, typography, charts, editorial cards, geometric motion → `reference_guided_code` or `code_only`
     - Photoreal live-action, organic lighting, fluid VFX, complex character motion → `diffusion_full_ref` (when provider supports `full_ref` `--video`), `diffusion_first_last`, or `diffusion_i2v`

3. **Build Dual-Track Draft** (`reference_manage(action="build_replication_draft")`)
   - `mode: "code" | "diffusion" | "hybrid"` with `segmentAnnotations`.
   - **Track A (Video-Code)**: Set `snapToBeats: true` when matching music beats. Review `prompts/replication-code-guide.md`, author/refine shots via `shot_code`, then calibrate single frames via `reference_manage(action="compare")`.
   - **Track B (Video-Diffusion)**: Set `autoSlicePacingVideos: true` to trim per-segment reference MP4 clips into `assets/derived/`. Honor `480p` draft → `media_produce(action="verify_clip")` → `media_produce(action="approve_draft")` → `1080p` final promotion via `diffusion/jobs.json`. Note Option B (`enabled: false`) providers require explicit user approval before running.

4. **Sequence Fidelity Verification** (`reference_manage(action="compare_video")`)
   - Compare the rendered candidate MP4 against `breakdownId` (or `referencePath`).
   - Inspect the inline `comparison-strip.png` (top row: reference, bottom row: candidate) plus `avgCutErrorMs`, `colorHarmonyScore`, `layoutSimilarity`, `motionCurveCorrelation`, and `pacingMatch`.
   - Complete final acceptance with `qc_and_report(action="verify_qc")` and `qc_and_report(action="visual_review")`.
