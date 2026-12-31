---
name: style-ink-wash-shanshui
description: Author procedural Chinese ink-wash and blue-green shanshui cinema in VideoCreator video-code with layered mountain silhouettes, altitude mist, noise-frayed palette transitions, and flowing silk/cloud physics.
domain: video
domains: [video, media]
kind: style
targetRoles: [director, worker, visual_reviewer]
loadPolicy: on_demand
styleKeywords: ["ink wash shanshui", "chinese ink landscape", "blue-green shanshui", "splashed ink cinema", "水墨山水", "青绿山水", "泼墨山水", "国风山水短片", "水墨长卷"]
---

# Ink-Wash & Blue-Green Shanshui · 水墨青绿山水

Build atmospheric East Asian scroll cinema in pure procedural Remotion code (`productionTrack: "code_motion"`). Distinct from `style-guofeng-craft-macro` (which drives `video_diffusion` physical object macros), this style executes end-to-end inside `shots/_shared/<world>.tsx` (`video_world_architect`) and `shots/<id>.tsx` (`video_shot_coder`) with zero task reference PNGs and zero 2.5D static-image slideshows.

Read [Layering and shader formulas](references/shanshui-layer-and-shader-formulas.md) via `media_catalog(action="read_skill", skillId="style-ink-wash-shanshui", subPath="references/shanshui-layer-and-shader-formulas.md")` when implementing transition fronts, mountain silhouettes, or 3D card parallax.

## 1. Pipeline & Layer Contract

- Stage the world with `LayeredDepthCanvas` (`depth: 0.15..1.25`) + `TextureOverlay preset="rice_paper"` + `createProceduralTexturePattern(ctx, "ink_wash", { seed })`, or use `ThreeCanvas` from `@remotion/three` with camera-facing painted-peak cards when deep aerial flight is specified.
- Author shared terrain generators, ink wash patterns, mist bands, and parallel-transport ribbon movers in `shots/_shared/<world>.tsx` so every shot flies through the same mountain range and sky mood.
- Bridge act changes with `drawProceduralTransitionMask(ctx, width, height, progress, "ink_bloom", { seed })` rather than hard alpha fades or flash cuts.
- Keep every file `<= 64 KiB`, drive motion strictly from `useCurrentFrame()` / `useVideoConfig()`, avoid `Math.random()` / CSS keyframes, and keep readable elements inside `x = 88..1832`, `y = 128..850` at 1080p.

## 2. Visual, Palette & Motion Discipline

- **Three-Stage Palette Arc**: anchor monochrome ink wash (aged xuan paper + charcoal soot), mineral blue-green (malachite + azurite + ochre ridge accents), and twilight/splashed-gold ink in `worldEngineSpec`. Transition across the landscape via a world-space noise-frayed front so the ink boundary stays anchored to the mountains during camera pans.
- **Altitude Mist & Figure-Ground Separation**: dissolve mountain feet smoothly into low valley haze using altitude-weighted fade; keep hero silhouettes (pavilion, bridge, flying ribbon, lone boat) sharper and darker/warmer than receding ridges.
- **Flowing Carrier Motion**: drive silk ribbons, cloud wisps, or winding river strokes along splines using twist-clamped parallel-transport `T/N/B` frames so elongated forms never flip or kink across curved paths.
- **Pre-Baked Drift Layers**: synthesize expensive multi-octave clouds once onto an offscreen canvas (outside per-frame draw) and driftUV/offset them deterministically by frame time alongside closer mist/rain streaks.

## 3. Typography & Framing

- Use `lyricStylePreset: "cinema_letterbox"` for horizontal scrolls so subtitles sit cleanly inside the reserved bottom lane (`y = 855..1080`), or pair sparse `shot.sideAnnotation` vertical poetic inserts with generous negative space (`>= 30%` sky/mist breathing room).
- Never render engineering metadata (BPM, codec, seeds) or unapproved seal calligraphy on screen.

## 4. Visual Reviewer Checks (`aestheticScorecard`)

- `compositionDepth`: confirm at least 4 distinct ridge/mist/foreground strata with convincing aerial desaturation.
- `lightingFinish` & `identityCohesion`: reject harsh digital gradients, flat triangle mountains, kinked ribbons, or ink fronts sliding unnaturally with screen coordinates instead of world space.
- `narrativeArc`: verify palette evolution tracks act progression (e.g., mist ink → mineral blue-green → dusk ink) and closes with a calm scroll-settle bookend.
- `typographyIntegration`: confirm `>= 4.5:1` legibility over paper grain and zero clipping inside 1080p safe zones.
