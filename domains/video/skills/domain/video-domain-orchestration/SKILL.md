---
name: video-domain-orchestration
description: Position the Video domain and orchestrate Brain, Director, Worker, and Visual Reviewer roles across style-neutral code motion, diffusion cinema, audio sync, and QC pipelines.
domain: video
domains: [video]
kind: workflow
targetRoles: [brain, director]
loadPolicy: auto_on_domain_task
---

# Video Domain Orchestration

The Video domain owns timeline-authored code motion (`video-code`), anchor-locked diffusion video (`video-diffusion`), audio-beat synchronization, and final encoded video delivery. Upstream raster stills and 3D assets enter through `agentforge.handoff.v1`.

## Domain positioning (style-neutral default · prompt-driven execution)

- **Style-neutral default**: without a loaded style skill, impose zero preset color theme, visual skin, LUT, or motion aesthetic—separate `code_motion` (pure procedural story & shared-world rendering, zero task reference PNGs, zero 2.5D slideshows) and `diffusion_cinema` (anchor-locked video) cleanly as neutral engineering pipelines.
- **Concrete prompt end-to-end execution**: when the user provides concrete prompt content (subject, aesthetic/mood, palette, lighting, pacing, camera, audio, or copy), carry it verbatim via `userIntentAnchor`, `styleBible` / `motionDesignBible`, and `themeOverrides` through the full Video pipeline (`media_ideation`/`direct_refine` → `prompt_manage` → `storyboard_manage`/`shot_code`/`media_produce` → `render_media` → `qc_and_report`) without injecting any unrequested preset look.
- **On-demand styles**: load `domains/video/skills/styles/*` strictly on demand when explicitly requested or matched by the job brief; explicit user prompt directives always take precedence over any style skill.

## Four-role orchestration

1. **Brain (`role-brain-core`)**: runs `media_env(preflight)` (and `image_catalog(action="list_providers")` before falling back to any host image generator), locks user selection on Phase-1 proposals (`media_ideation(select)`), drives `media_project(create)`, and approves final delivery only after full QC and visual evidence inspection.
2. **Director (`role-director-core` + `video-director-workflow`)**: creates 3–4 distinct proposals with per-segment `pacingBlueprint` and `roleExecutionRoster`, then refines `storyboard.json` and compiled prompts (`prompt_manage`).
3. **Worker (`role-worker-core` + task domain skills such as `procedural-world-craft`, `video-story-architecture`, `custom-shot-authoring`, `music-beat-mv`, `diffusion-video-pipeline`)**: authors isolated shared worlds and shot code (`video_world_architect` / `video_shot_coder` / `video_template_filler`), prepares audio/derived media, and renders previews (`render_media`).
4. **Visual Reviewer (`role-visual-reviewer-core` + `video-visual-review-rubric`)**: audits `contact-sheet.png`, `opening-strip-0-3s.png`, `continuity-sheet.png`, `drop-climax-strip.png`, and any staged `intraShotProgressionStrips` (`intra-shot-<id>.png`) via `qc_and_report(action="visual_review")` (`video_story_critic` / `video_diffusion_critic` / `video_clip_critic` / `video_keyframe_critic`).

## Subscribed resource categories

- `category:video_provider`, `category:image_provider`, `category:audio_tool`, `category:media_tool`, `category:browser_capture`, `category:code_engine`, `category:asset_pack` (plus shared Layer-1 `executors` pool).
