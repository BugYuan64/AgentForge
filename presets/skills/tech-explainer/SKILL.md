---
name: tech-explainer
description: Explain technical systems, algorithms, and code with paced chapters, animated diagrams, and synchronized narration.
---

# Technical Explainer

## Plan chapter pacing

- Start with `tpl-tech-explainer`. Organize the explanation around a question, a model of how the system works, a worked example, and the outcome or trade-off.
- Use `tech_explainer` with a numbered `chapter` such as `01 / REQUEST PATH`. Introduce one idea per shot. Establish the diagram before revealing the key change, then hold the result through the last line of narration.
- Use 3–5 concise `diagramNodes` for the main path, with short `label` values and selective `tone` accents. Move alternate paths to a later beat when the main path needs room.
- Keep `codeSnippet.lines` to about 12 lines and use `highlightLines` (1-based) for 1–3 pivotal lines. Pair the snippet with 2–3 plain-language `bullets` about the behavior the code produces.

## Choose an animation for the concept

Discover the eight curated clips using `search_resource_library({ source: "manim" })`. Choose a `presetId` for the concept being narrated.

| Concept | `presetId` |
| --- | --- |
| Optimization step | `gradient-descent` |
| Halving a search interval | `binary-search` |
| Midpoint estimate of area | `riemann-sum` |
| Conversion from logits to probabilities | `softmax` |
| Projecting onto a direction | `vector-projection` |
| Graph traversal by depth | `breadth-first` |
| Angles and trigonometric coordinates | `unit-circle` |
| Sliding a kernel over a signal | `convolution` |

Check the local `manim` runtime with `get_plugin_registry`, then call `render_manim_scene({ projectId, presetId, quality: "preview" })`. Use `quality: "high"` for the selected deliverable clip.
Bind the resulting `asset.id` to `video_clip.props.videoAssetId`. Use `fit: "contain"` to keep axes and labels visible. Check the asset duration and align the shot's time range to the intended part of the animation using `trimStartSec` and `playbackRate` when needed.

## Build diagrams and code views

- Search `vectors` for `branch-flow` to show branches, `pipeline-flow` to show ordered stages, `database-flow` to mark storage, or `chip-trace` to show circuitry. Keep connective arrows and labels consistent with the system being explained.
- To reveal a vector path, pass the matching `pathData`, `viewBox` and `strokeWidth` as `props` to `apply_shot_preset` with `presetId: "blueprint-trace"`. Use `exploded-stack` with four `labels` in top-to-bottom order when the relationship is layered.
- Import `jetbrains-mono` from `fonts` with `import_library_asset` and bind the returned `asset.id` to `storyboard.monoFontAssetId` through `update_storyboard`. Check code alignment and font readability in the final aspect.

## Sync narration and review

- Lock `narrationText` and call `sync_audio_timeline` for voiced shots. Follow `audio-tts-captions` for TTS or imported narration, pronunciation checks, and optional timed captions.
- After audio sync, check the new `durationInFrames` against diagram reveals and Manim clips. Review that each highlight appears on the line that explains it and that captions leave room for labels and code.
- Inspect key frames with `render_shot_still`, then run `render_final` and review chapter transitions and audio. Run `verify_qc` and inspect the 3×2 contact sheet with `get_keyframes` before accepting the render.
