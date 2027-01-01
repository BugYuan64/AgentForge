---
name: custom-shot-authoring
description: Sandbox contract, safe-zone layout, physical grounding, and fast still-frame iteration for custom TSX shots.
domain: video
domains: [video, media]
kind: workflow
targetRoles: [worker:video_world_architect, worker:video_shot_coder, worker:shot_coder]
loadPolicy: auto_on_domain_task
---

# Custom TSX Shot Authoring

Use for a `shot_coder` worker or a direct `custom` shot (`kind: "custom"`, `shots/<shotId>.tsx`). Open the [TSX contract and primitive cheatsheet](references/custom-tsx-cheatsheet.md) with `media_catalog({ action: "read_skill", skillId: "custom-shot-authoring", relativePath: "references/custom-tsx-cheatsheet.md" })`. A scoped worker reads its staged copy.

## Start from the contract

Start with the concept, storyboard `motionDesignBible` (for pure-code motion design), `styleBible`, `themeOverrides`, and `pacingBlueprint` / `shot.internalPhases`. Match `shot.visualDriver`:
- `"code_motion"` / `"code_only"` (**default for `video-code` — ZERO task reference images, ZERO 2.5D slideshows**): pure procedural animation powered by shared world modules (`shots/_shared/<world>.tsx`), Procedural Theater 3.0 (`LayeredDepthCanvas`, `ProceduralCamera2D`, `MorphPath2D`, `createProceduralTexturePattern`, `sampleGlyphParticles`, `drawParticleGlyphs`, `drawProceduralTransitionMask`), generative WebGL worlds (`GenerativeWorldShader`), deterministic Canvas 2D fields (`ProceduralCanvasStage`), SVG shape morphing & path drawing (`MorphingVectorStage`), declarative Three.js 3D stages (`Procedural3DStage`), agency-grade kinetic typography (`EditorialKineticStage`), and multi-phase internal shot choreography (`useShotPhases` / `BeatChoreographyStage`).
- `"reference_guided_code"` (**opt-in**): when an explicit visual mockup/diagram reference is supplied to match layout proportions, implemented in pure procedural code (never `<Img>` slideshow) and verified with `reference_manage(action="compare")`.
Presets are optional starting points when a recipe fits. Use `shot_code({ action: "apply_preset", projectId, shotId, presetId, props })` and inspect `ok` and `diagnostics`. A bound coder stages `output/shot.tsx` or uses a scoped `shot_code(action="write_shot")` call. The Brain owns integration.

## Worker sharding

For `video_shot_coder`, prefer 2–4 shots per shard at `effort: "medium"` (`RECOMMENDED_MAX_SHOTS_PER_CODER_SHARD = 4`). Split batches of five or more shots before running at `high` or `max` effort.

## Visual Craft Redline & Pure-Code Motion Design First

Never degrade `video-code` into a static-image Ken Burns slideshow (`<Img>` + gentle zoom/pan), and never hand-draw crude flat SVG stick figures to imitate realistic illustration. Play to code's native strengths:

- **Multi-phase choreography on long shots (4.5–10s).** Use `useShotPhases` / `BeatChoreographyStage` so every long hold evolves cleanly through 3–4 continuous stages (enter → morph/develop → climax → morph-out) rather than repeating one static motion.
- **Full-frame procedural visual worlds.** Combine `GenerativeWorldShader` (`aurora-silk-flow`, `raymarch-prism-tunnel`, `audio-ripple-moire`, `liquid-gold-marble`, `starfield-nebula-warp`, `editorial-halftone-wave`), `ProceduralCanvasStage`, `MorphingVectorStage`, `Procedural3DStage`, `EditorialKineticStage`, `KineticLyricStage`, `BeatImpactStack`, and `useAudioEnergy()`.
- **Spatial camera choreography.** When the opening calls for movement, use the first 3s to establish a tracked subject and traverse distinct depth planes. A uniform planar zoom under 8% reads as pseudo-motion. Use `TrackingCameraRig` from `videocreator/primitives` for curved pose keyframes, follow lag, velocity-derived bank and motion blur, and unlagged impact shakes. Compose `DepthParallaxStage` with procedural `DepthLayer` planes at distinct Z depths so translation and scale vary by depth. Use `DropletOrPortalLens` for a refractive dive or bookend reveal with a caustic rim and a scaled view inside the mask.

For audio-driven MVs, read `music-beat-mv` for Phase-1 `pacingBlueprint` duration design (mixing 0.8–2.2s bursts with 5–10s multi-phase holds), `audio_manage(action="auto_sfx_plan")`, and `code_animation_vitality` / `pacing_duration_variety` acceptance.

## Sandbox contract

- Import `type { CustomShotProps }` from `"videocreator/primitives"` and provide `export const CustomShot: React.FC<CustomShotProps>`.
- Allowed imports are controlled by enabled `engines`: `react`, `remotion`, `videocreator/primitives`, `@remotion/transitions`, `@remotion/captions`, `@remotion/shapes`, `@remotion/paths`, `@remotion/noise`, `@remotion/media-utils`, `lucide-react`, `three`, `@remotion/three`, and `@react-three/fiber`.
- Never import `node:*`, `fs`, `path`, `os`, `child_process`, `http`, `https`, `net`, or parent paths. Never use `eval`, `new Function`, `require`, `fetch`, `WebSocket`, `process.env`, CSS `transition`, or `@keyframes`.
- Drive motion from `useCurrentFrame()` with `interpolate()`, `spring()`, `useSpringMotion` or `useBeatPulse`. Keep files at or below 64 KiB. Read `theme.fontDisplay`, `theme.fontSans` and `theme.fontMono` for project fonts.
- Import `CameraKeyframeRig`, `MicroBreath`, `SpotlightFreeze`, `TextureOverlay` and `DiegeticLabel` from `videocreator/primitives` as needed. Keep `cinema_clean` subtitles clear and preview seams for `whip_pan`, `flash_cut` and `wipe_ink`.
- In an isolated worker, typecheck only against the supplied local `tsconfig.worker.json`; never scan AppData, editor stores, package caches, or home directories for `tsc` or `node_modules`.

## Layout and physical grounding

Reserve `y = 24..108` for top chrome and keep content in `x = 88..1832`, `y = 128..850` at 1080p. Reserve `y = 855..1080` (bottom ≈21%) for subtitles. Minimum text sizes are `56px` headlines, `28px` section titles, `22px` annotations, and `20px` metadata. Put readable copy on a controlled plate or scrim with at least `4.5:1` contrast.

Before adding glow, grain, or particles, establish object structure and contact. Ground characters with planted feet, held objects with a hand or cradle, and props with a visible surface. Anchors must continue across frames; camera movement does not excuse foot sliding or floating props.

## Declarative Remotion overlays and transitions

Use these storyboard controls during Remotion assembly for both `code_motion` and `diffusion_cinema`.

- `transition: "occlusion_wipe"` bridges cuts at a foreground occlusion.
- Use `portal_push` for passage through an opening, `lens_dive` for a refractive reveal, `tiny_planet` for a polar wrap, `radial_rush` for a radial acceleration, or `reverse_ink_mask` for a receding ink reveal. Set the storyboard `transition` and carry the planned seam in `ShotHandoffSchema.outgoingTransition`. Preview both sides of the cut to check the focal anchor and screen direction.
- `lyricStylePreset: "cinema_letterbox" | "bilingual_anime" | "paper_ticket"` selects the lyric overlay. `cinema_letterbox` automatically hides the bottom progress bar hairline.
- `shot.sideAnnotation` adds a vertical poetic insert. `shot.endingMaskOverlay` adds a silhouette-to-solid ending mask.

## Fast visual loop

1. Stage `output/shot.tsx` in a worker or submit directly with `shot_code({ action: "write_shot", projectId, shotId, tsxCode })`. Use `shot_code(action="write_batch")` for shared TypeScript program validation and atomic saves across shots.
2. Inspect opening, focal, and settled frames with `render_media({ action: "still", projectId, shotId, frame })`. Fix geometry and copy before adding decorative effects. With `shotId` omitted, `render_media(action="still", frame=...)` renders a global frame on the assembled timeline.
3. If a style reference exists, call `reference_manage({ action: "compare", projectId, shotId, referenceId, frame })` and judge composition, palette, focal weight, and contrast separately.
4. Run `render_media({ action: "shot", projectId, shotId })` when motion or transitions matter. The Brain or Orchestrator owns `render_media(action="final")` and `qc_and_report(action="verify_qc")`.
5. For long videos, use `render_media(action="preview_sheet", async=true)` and `qc_and_report(action="visual_review", async=true)` to keep MCP calls responsive.

For deterministic Remotion, Three and media patterns, open `media_catalog({ action: "read_skill", skillId: "custom-shot-authoring", relativePath: "references/remotion-sandbox-idioms.md" })`.
