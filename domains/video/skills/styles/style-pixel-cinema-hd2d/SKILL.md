---
name: style-pixel-cinema-hd2d
description: >-
  Author crisp HD-2D pixel-art cinema and music videos in VideoCreator video-code with integer-scaled Canvas 2D pixel buffers, Bayer 4x4 dithering, low-res bloom, pixel character acting, and pure-black cinema letterbox framing.
domain: video
domains: [video, media]
kind: style
targetRoles: [director, worker, visual_reviewer]
loadPolicy: on_demand
styleKeywords: ["pixel cinema", "pixel art", "pixel-art video", "hd-2d", "hd2d", "8-bit pixel art", "16-bit pixel art", "retro pixel animation", "像素风", "像素电影", "像素MV", "像素艺术", "像素动画", "像素画风"]
---

# Pixel Cinema HD-2D · 像素电影工艺

Build authentic HD-2D pixel cinema directly in Remotion procedural Canvas 2D (`shots/_shared/<world>.tsx` + per-shot `shots/<id>.tsx`) with **zero** blurry upscaling and **zero** static 2.5D slideshows.

Read [HD-2D sprite depth and lighting](references/hd2d-sprite-depth-and-lighting.md) via `media_catalog(action="read_skill", skillId="style-pixel-cinema-hd2d", subPath="references/hd2d-sprite-depth-and-lighting.md")` for parallax staging, sprite contacts, and low-resolution light passes.

## 1. Integer Pixel Grid & Sharp Blit Discipline

- Author scenes on a true low-resolution logical canvas (e.g. `480x270` for 4x integer scale to `1920x1080`, or `320x180` for 6x scale).
- Render everything onto an offscreen logical buffer, then blit once onto the display `<canvas>` with `ctx.imageSmoothingEnabled = false` and integer pixel coordinates (`Math.round` / `| 0`) so every sprite edge, rain streak, and UI glyph stays razor-sharp.
- Never apply CSS blur filters to the full 1080p canvas. Compute soft atmospheric glow or lantern/neon bloom on a **1/4-resolution offscreen buffer** (`120x68`) with `globalCompositeOperation = "screen"` for ~4x faster deterministic frame renders.

## 2. Palette, Bayer 4x4 Dithering & Depth Planes

- Lock a curated 16–32 color ramp per emotional act in `worldEngineSpec` (cold blue-slate rain shadows, warm tungsten amber practicals, deep asphalt blacks, muted skin tones).
- Replace smooth linear CSS gradients with ordered **Bayer 4x4 dithering** ramps across skies, mist bands, halos, and water reflections so lighting breathes like hand-pixelled cinema rather than flat vector rectangles.
- Separate every shot into at least **4 parallax depth planes**: distant skyline/weather sky, mid-ground architecture & practical lights, interactive hero character stage (with crisp silhouette lighting and puddle/glass reflections), and foreground weather/occlusion particles.

## 3. Character Acting, RPG Micro-Cues & Environmental Time

- Build reusable articulated pixel character sprites in `shots/_shared/<world>.tsx` (idle breathing cycle, walking stride frames, umbrella tilt, head turn, cloak/hair wind sway, seated posture) driven deterministically from `frame` and `useAudioEnergy()`.
- Use compact pixel-art emotional cues (floating pixel thought/ellipsis/raindrop/heart bubbles, flickering streetlight halos, expanding concentric puddle ripples, falling snow/rain streaks) to carry narrative beats across long `breath_hold` shots.
- For dual-timeline or memory-contrast MVs, leverage mirrored wet-street puddles, window reflections, or split-screen silhouettes showing past warmth vs. present solitude.

## 4. Cinema Letterbox & Lyric Framing

- Frame 16:9 pixel worlds inside clean pure-black top/bottom cinema letterbox bars (`120px` at 1080p) and set `storyboard.lyricStylePreset = "cinema_letterbox"` so synced lyrics sit centered inside the bottom black bar with zero gradient wash over the pixel art.
- Reserve title typography for brief opening/closing beats (`firstReadableFrame <= 12`); keep engineering text (BPM, codec, version) strictly off-screen.
- Pair `video_world_architect` (1 shared pixel engine + palette/dither/sprite library) with sharded `video_shot_coder` batches (`shotIds`) so every act delivers distinct staging and camera pacing.
