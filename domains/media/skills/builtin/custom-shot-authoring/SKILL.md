---
name: custom-shot-authoring
description: Sandbox contract, safe-zone layout, physical grounding, and fast still-frame iteration for custom TSX shots.
---

# Custom TSX Shot Authoring

Use for a `shot_coder` worker or a direct `custom` shot (`kind: "custom"`, `shots/<shotId>.tsx`). Open the [TSX contract and primitive cheatsheet](references/custom-tsx-cheatsheet.md) with `read_skill({ skillId: "custom-shot-authoring", relativePath: "references/custom-tsx-cheatsheet.md" })`. A scoped worker reads its staged copy.

## Start from the contract

Start with the concept, storyboard `styleBible` (the `StyleBible`), `themeOverrides`, and any locked scene reference (`shot.referenceId` / `context/references.manifest.json`). Match `shot.visualDriver`:
- `"plate_animated"`: promote the locked scene reference plate (`promote_reference_to_asset`) and animate camera motion, parallax layers (`ParallaxLayerStage`), volumetric lighting (`VolumetricLightBeam`), particles (`AmbientParticleField`), `MicroBreath`, and typography over the plate.
- `"reference_guided_code"`: treat the scene reference as visual truth for palette, proportions, silhouette, and lighting while authoring bespoke animated SVG/Canvas/Three.js/Remotion code, then verify alignment with `compare_with_reference`.
- `"code_only"`: pure programmatic graphics for UI demos, charts, math/code explainers, or typographic cards where no pictorial scene reference is needed.
Presets are optional starting points when a recipe fits. Use `apply_shot_preset({ projectId, shotId, presetId, props, expectedRevision })` and inspect `ok` and `diagnostics`. A bound coder stages `output/shot.tsx` or uses a scoped `write_custom_shot` call. The Brain owns integration.

## Visual Craft Redline & Dual-Recipe Code-MV Guidance

Never hand-draw complex narrative characters, scenes, or smoke by stacking crude, flat SVG `<rect>` and `<circle>` primitives. Choose one Code-MV route.

- **2.5D layered plates or cutouts.** Load foreground, midground, and background plates through `assetDataUris` and animate their depth, lighting, and camera motion with `LayeredParallaxScene`, `UnifiedLookLayer`, and `WebGLShaderLayer`.
- **Pure-code kinetic typography, geometric motion graphics, and shaders.** Build an intentional abstract composition for lyrics and rhythmic motion with `KineticLyricStage`, `BeatImpactStack`, and `WebGLShaderLayer` (`light-leak-warm`, `chromatic-hit`, `film-halation`, `bokeh-drift`, `radial-zoom-blur`).

For audio-driven MVs, use `useAudioEnergy()` to time visual accents to the analyzed track and read the `music-beat-mv` skill for cut cadence, `subclips`, `speed_ramp_video`, `auto_sfx_plan`, and acceptance.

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

## Fast visual loop

1. Stage `output/shot.tsx` in a worker or submit directly with `write_custom_shot({ projectId, shotId, tsxCode })`. Use `write_custom_shots_batch` for shared TypeScript program validation and atomic saves across shots.
2. Inspect opening, focal, and settled frames with `render_shot_still({ projectId, shotId, frame })`. Fix geometry and copy before adding decorative effects.
3. If a style reference exists, call `compare_with_reference({ projectId, shotId, referenceId, frame })` and judge composition, palette, focal weight, and contrast separately.
4. Run `render_shot_preview({ projectId, shotId })` when motion or transitions matter. The Brain or Orchestrator owns `render_final` and `verify_qc`.

For deterministic Remotion, Three and media patterns, open `read_skill({ skillId: "custom-shot-authoring", relativePath: "references/remotion-sandbox-idioms.md" })`.
