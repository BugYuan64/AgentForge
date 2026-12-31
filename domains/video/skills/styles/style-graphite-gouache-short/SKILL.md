---
name: style-graphite-gouache-short
description: Craft expressive hand-drawn graphite-and-gouache animated shorts in VideoCreator video-code with 12 fps on-twos character stepping over smooth camera parallax, offscreen cached painted layers, and tapered brush plumes.
domain: video
domains: [video, media]
kind: style
targetRoles: [director, worker, visual_reviewer]
loadPolicy: on_demand
styleKeywords: ["graphite gouache", "hand-drawn animated short", "pencil gouache film", "sketchbook animation", "石墨水粉", "手绘短片风", "铅笔水粉动画", "手绘逐格短片"]
---

# Graphite & Gouache Short · 石墨水粉手绘短片

Produce poetic hand-drawn animated shorts entirely in deterministic Remotion code (`productionTrack: "code_motion"`). Unlike `style-craft-stopmotion-hybrid` (physical clay/felt/paper cutouts) and `game/style-handdrawn-2d-storybook` (interactive Godot game), this style pairs **12 fps stepped graphite acting** with **smooth full-fps painted gouache camera parallax**.

Read [On-twos timing and brush plume craft](references/on-twos-and-brush-plume-craft.md) via `media_catalog(action="read_skill", skillId="style-graphite-gouache-short", subPath="references/on-twos-and-brush-plume-craft.md")` for stroke wobble stability, offscreen backdrop caching, and plume construction.

## 1. Pipeline & Performance Contract

- Compose inside `LayeredDepthCanvas` + `ProceduralCamera2D` + `TextureOverlay preset="paper_grain"` (`createProceduralTexturePattern(ctx, "paper_grain", { seed })`).
- **Offscreen Static Cache**: pre-paint heavy static gouache sky, hills, clouds, and paper tooth once onto an offscreen canvas (`useRef` / module-level cache keyed by resolution & seed) outside the per-frame draw loop; render only animated planes, characters, smoke plumes, and sparks every frame.
- **Dual-Clock Stepping**: quantize character poses, limbs, and graphite hatching strictly to `12 fps` (`tStepped = Math.floor(t * 12) / 12`) while evaluating `ProceduralCamera2D` pans, zooms, and depth parallax continuously at timeline `fps` (24/30/60).
- **Coupled Motion Curve**: derive locomotion position, wheel/limb rotation, dust kicks, and `audio_manage(action="auto_sfx_plan")` cues from one shared parametric travel function in `shots/_shared/<world>.tsx` so motion never slides or desyncs across cuts.
- Keep zero `<Img>` slideshows, zero `Math.random()`, zero CSS keyframes, and `<= 64 KiB` per shot file.

## 2. Graphite, Gouache & Painterly Plume Craft

- **Pressure-Varied Graphite Linework**: subdivide straight edges slightly and perturb stroke widths/offsets with **per-part fixed seeds** so boiling lines feel intentional and hand-inked rather than noisy random static.
- **Muted Gouache Value Hierarchy**: paint distant horizons in soft matte gouache washes with gentle pigment mottling; reserve darker graphite ink (`#23201E`) and one crisp accent tint for the lead subject.
- **Tapered Brush Plumes & Sparks**: render luminous breath, exhaust, smoke, or wind ribbons along a curved spine with tapered tangent brush strokes perturbed by low-frequency noise and radial falloff; fade seeded drifting sparks through `Math.sin(Math.PI * normalizedLife)` so embers never pop in or out abruptly.

## 3. Framing, Continuity & Narrative Pacing

- Mix deliberate `4.5–8.0 s` scenic holds (where drifting clouds, windblown strokes, and subtle breath keep the gouache alive) with `1.0–2.0 s` crisp reaction cuts carrying motion momentum across seams.
- Respect 1080p safe zones (`x = 88..1832`, `y = 128..850`, subtitles at `y = 855..1080`); keep hand-drawn captions or titles in approved fonts (`theme.fontDisplay` / `theme.fontSans`) with local paper contrast backing.

## 4. Visual Reviewer Checks (`aestheticScorecard`)

- `motionBeatEnergy` & `identityCohesion`: confirm unmistakable on-twos character cadence over smooth background parallax, with zero distracting random line-flicker between identical stepped frames.
- `compositionDepth`: verify matte gouache pigment warmth and clear dark-graphite hero silhouettes against quieter background washes.
- `lightingFinish`: check painted plumes and embers flow organically with zero abrupt spawn popping, crisp edge clipping, or plastic neon gradients.
- `narrativeArc`: verify motion momentum carries cleanly across cuts from opening hook to warm resolution.
