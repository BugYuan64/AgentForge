---
name: style-anime-sakuga-vfx
description: Direct high-energy anime sakuga VFX motion pieces in VideoCreator video-code with anticipation-impact-rebound timing, monochrome impact frames, dual-layer particle clocks, and crisp vector onomatopoeia.
domain: video
domains: [video, media]
kind: style
targetRoles: [director, worker, visual_reviewer]
loadPolicy: on_demand
styleKeywords: ["anime sakuga", "sakuga vfx", "impact frame animation", "anime action motion", "作画特效", "冲击帧动画", "二次元燃系动效", "作画演出"]
---

# Anime Sakuga VFX · 作画冲击帧动效

Deliver crisp, explosive anime action timing inside pure-code Remotion (`productionTrack: "code_motion"`). Built for `shots/_shared/<world>.tsx` (`video_world_architect`) and sharded `shots/<id>.tsx` (`video_shot_coder`) using deterministic frame clocks and zero task reference images or 2.5D slideshows.

Read [Impact frame and VFX timing](references/impact-frame-and-vfx-timing.md) via `media_catalog(action="read_skill", skillId="style-anime-sakuga-vfx", subPath="references/impact-frame-and-vfx-timing.md")` for normalized particle lifecycles, smear geometry, and beat tables.

## 1. Pipeline & Primitive Wiring

- Choreograph peak beats using `BeatChoreographyStage` (or `useShotPhases`) + `CameraKeyframeRig` (seeded shakes tied to confirmed impacts) + `SpotlightFreeze` (1–2 frame dramatic flash/dim) + `useSpringMotion` + `useAudioEnergy()` / `useBeatPulse()`.
- Build a dual-layer Canvas/SVG VFX bus in `shots/_shared/<world>.tsx`:
  - **Behind-subject layer**: charging rings, diagonal/radial speedlines, ground shock ovals, back aura.
  - **In-front layer**: tapered ink impact streaks, puff smoke plumes, sharp diamond sparks, hand-lettered bold vector onomatopoeia (only approved or sound-effect words; respect no-text briefs).
- Synchronize transient hits with `audio_manage(action="auto_sfx_plan")` so visual impact frames land on the exact audio transient frame.
- Pair `lyricStylePreset: "bilingual_anime"` when synced lyrics are requested, keeping action focal points inside `x = 88..1832`, `y = 128..850` and clear of the `y = 855..1080` subtitle lane.

## 2. Three-Stage Impact Grammar

1. **Anticipation (`2–4 frames` at 24/30 fps)**: pull subject back opposite the launch vector, squash along the motion axis (volume-preserving `scaleX * scaleY ≈ 1`), dim background contrast slightly, and tighten radial charge arcs.
2. **Impact Frame (`1–2 frames`)**: optional high-contrast monochrome/inverted silhouette burst (`SpotlightFreeze` + stark black/cream or palette-inverted ink flash), bold jagged slash smears spanning the trajectory, and `1-tick` micro-camera shake.
3. **Overshoot Rebound & Settle (`8–18 frames`)**: launch into damped spring overshoot (`useSpringMotion`), expand dust rings and drifting smoke puffs that clear fast before the next actionable beat, and restore calm breathing hold.

## 3. Shared Palette & Reduced-Clutter Rules

- Drive background, hero ink, primary accent, and impact flash color from one theme table (`themeOverrides` + `worldEngineSpec`) so every burst shifts cohesively across acts.
- Evaluate every transient particle statelessly from `(frame - spawnFrame) / lifetimeFrames` (normalized age `0..1`) with seeded deterministic offsets—zero stateful accumulators, zero `Math.random()`, zero CSS `@keyframes`.
- Reserve the highest luminance and sharpest saturation strictly for confirmed impact beats; keep idle holds clean and visually readable.

## 4. Visual Reviewer Checks (`aestheticScorecard`)

- `motionBeatEnergy` & `openingHook`: verify real anticipation-impact-rebound staging (not uniform linear slides or constant jittering noise).
- `compositionDepth`: confirm clear behind-vs-front VFX layering that amplifies—rather than buries—the hero silhouette.
- `lightingFinish`: check impact flashes last `1–2 frames` (no blinding prolonged white washouts) and smoke/streaks dissipate cleanly before the next beat.
- `typographyIntegration`: confirm vector callouts/lyrics stay sharp, high-contrast (`>= 4.5:1`), and clear of the subtitle lane.
