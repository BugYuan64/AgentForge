---
name: tech-explainer
description: Explain technical systems, algorithms, and natural science/knowledge topics with paced chapters, bespoke visual metaphors, Manim/SVG diagrams, and synchronized narration.
domain: video
domains: [video, media]
kind: workflow
targetRoles: [director, brain]
loadPolicy: on_demand
---

# Technical & Science Explainer

## 1. Propose ≥3 treatments, then lock chapter pacing
- **Kickoff ideation**: For a new explainer topic (unless the user already locked one style and outline), present **≥3 distinct proposals** varying visual style (e.g., editorial geometric diagram vs cinematic story-led vs code/data benchmark), chapter flow structure, and asset/render route, plus 1–3 clarifying questions on audience depth/duration/voice before authoring shots.
- **Software/system explainers**: start with `tpl-tech-explainer` (`tech_explainer` with numbered `chapter`, 3–5 concise `diagramNodes`, `<= 12`-line `codeSnippet` + 1–3 `highlightLines`).
- **Science & knowledge explainers (科普讲解)**: read `references/science-explainer-craft.md` on demand and start from `dag-science-knowledge-explainer` or custom TSX shots (`write_custom_shot` / `write_custom_shots_batch` + `write_shared_module`) using geometric/orbital/timeline metaphors with `CameraKeyframeRig`, `MicroBreath`, `DiegeticLabel`, `SpotlightFreeze`, and `TextureOverlay`.
- Structure every explainer as **Hook Paradox -> Core Mechanism -> Edge-Case/Correction -> Takeaway Callback**; introduce one idea per shot and reserve the bottom 18–21% strictly for subtitles.

## 2. Choose animations & visual diagrams
- For math/CS formulas, search `search_resource_library({ source: "manim" })` (`gradient-descent`, `binary-search`, `riemann-sum`, `softmax`, `vector-projection`, `breadth-first`, `unit-circle`, `convolution`), verify `manim` via `preflight_check({ targets: ["manim"] })`, call `render_manim_scene`, and bind to `video_clip` (`fit: "contain"`).
- For vector flows (`branch-flow`, `pipeline-flow`, `database-flow`, `chip-trace`), use `apply_shot_preset({ presetId: "blueprint-trace" | "exploded-stack" })`.
- Import `jetbrains-mono` (`storyboard.monoFontAssetId`) for code/numeric columns and `source-han-sans-sc` (`storyboard.fontAssetId`) for crisp CJK typography.

## 3. Narration, multi-color subtitles & audio sync
- Query `videocreator://tts-voices` (or `preflight_check({ targets: ["video"] })`) and follow `audio-tts-captions`.
- Use `subtitleStyle.mode = "cinema_clean"` with inline semantic color tags (`[gold:...]`, `[accent:...]`, `[danger:...]`) for key numbers and terms; `sync_audio_timeline` strips markup automatically before TTS synthesis.
- Pre-import BGM and run `analyze_audio_track` for rhythmic alignment; pair `musicTracks`, `audioDuckingCues` (brief dips on key reveals), and subtle `sfxCues` at chapter lock-ins.
- After `sync_audio_timeline`, verify each shot's `durationInFrames` gives diagrams enough settled time to read.

## 4. Verify & deliver
- Inspect opening, midpoint, and settled frames with `render_shot_still` before full render (check numeric accuracy and zero subtitle/diagram overlap).
- Run `render_final({ projectId, normalizeLoudness: true })`, then `verify_qc({ projectId, requireAudio: true, sampleMode: "per_shot" })` and inspect `get_keyframes` `contact-sheet.png` before acceptance.
