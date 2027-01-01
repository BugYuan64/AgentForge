---
name: procedural-world-craft
description: Pure-code procedural visual craft and shared world-engine architecture for Video Worker instances (`worker:video_world_architect`, `worker:video_shot_coder`). Enforces zero 2.5D static-image slideshows, shared world continuity modules (`shots/_shared/<world>.tsx`), Canvas/WebGL/Three.js/SVG procedural theater density, and deterministic frame-exact animation.
domain: video
kind: workflow
loadPolicy: auto_on_domain_task
targetRoles: [worker:video_world_architect, worker:video_shot_coder]
---

# Procedural World & Theater 3.0 Craft (`worker:video_world_architect`, `worker:video_shot_coder`)

All code videos (`productionTrack: "code_motion"`) are authored as **rich, continuous procedural visual worlds** rendered deterministically in code — **ZERO 2.5D static-image slideshows (`<Img>`, `LayeredParallaxScene`, `ParallaxStage`, `plate_animated` are physically deleted and strictly blocked)**.

## 1. Two-Stage Pure-Code Authoring Discipline

### Stage A — Shared World Architect (`worker:video_world_architect`, concurrency = 1)
Writes `shots/_shared/<world>.tsx` BEFORE parallel shot coding starts:
- Implements the single source of truth defined in `worldEngineSpec`:
  1. **Unified Palette & Atmospheric Color Script**: deterministic time/act color interpolation helpers so every shot belongs to the same living universe.
  2. **Procedural Surface & Lighting Helpers**: reuse `createProceduralTexturePattern`, radial practical light pools, atmospheric fog/haze gradients, and volumetric rims.
  3. **Reusable Procedural Entities & State Machines**: draw functions for recurring carriers/props (e.g. character silhouettes with micro-breathing/hair sway, architectural arches, water reflections, lantern glow, constellations, kinetic particle emitters) parameterized by `(ctx, state, timeSec, beatEnergy)` so every shot transforms the same recognizable motif!
  4. **Signature Procedural Transitions & Glyph Particles**: shared tear/rift/ink wipe helpers (`drawProceduralTransitionMask`) and crisp particle-sampled typography (`sampleGlyphParticles` / `drawParticleGlyphs`) with subtle readability cushion.
- Implement every renderer listed in `worldEngineSpec.sceneModules` and every multi-perspective helper specified by `worldEngineSpec.cameraPerspectiveRigs` in `shots/_shared/<world>.tsx`. Match the planned rigs, including `side_parallax`, `low_angle_up`, `top_down_flat`, `first_person_pov`, `macro_ecu_insert`, `frame_within_frame`, and `exponential_pullout`. Use `tracking_drop` for a tracked descent, `portal_flythrough` for passage through an opening, and `tiny_planet_wrap` for a polar wrap.
- Zero external I/O, zero `Math.random()` (use deterministic PRNG / `random(seed)`), zero network calls, zero `LayeredParallaxScene` or `<Img>`.

### Stage B — Parallel Shot Coder (`worker:video_shot_coder`, concurrency = 4–6)
Writes `shots/<shotId>.tsx` exporting `CustomShot`:
- **ALWAYS import and compose from `./_shared/<world>`** (staged read-only under `context/shared/`) alongside `videocreator/primitives` (`LayeredDepthCanvas`, `ProceduralCamera2D`, `MorphPath2D`, `GenerativeWorldShader`, `ProceduralCanvasStage`, `MorphingVectorStage`, `Procedural3DStage`, `EditorialKineticStage`, `useShotPhases`, `useAudioEnergy`).
- Read `context/storyboard.snapshot.json` and implement each shot's `shotScale`, `cameraAngle`, `cameraMove`, `cameraDirection`, `sceneGroup`, `framingDevice`, `shotRole`, `matchCutAxis`, and `diegeticHudHint`. Select the matching scene renderer and camera rig from the shared world. For CU/ECU or `detail_insert` shots, compose genuine close-up or macro views that reveal a specific prop, surface, or action.
- Pair procedural geometry and motifs from `shots/_shared/<world>.tsx` with `TrackingCameraRig`, `DepthParallaxStage`, and `DepthLayer`. Use `DropletOrPortalLens` when the path crosses a refractive opening or returns to a bookend motif. True traversal keeps the tracked subject readable as near and far geometry shift by different amounts and occlusion changes. A uniform planar zoom under 8% moves the frame as a single plane and reads as pseudo-motion, especially in the opening 3s.
- Use `CinematicFramingMask` for planned foreground framing and `ProceduralCamera2D` with `zoomCurve="exponential"`, `perspectivePx`, and `tiltXDeg` where the rig calls for nonlinear zoom, perspective, or tilt. Proactively use `DiegeticStoryHud` for script beats involving gauges, counters, choices, status badges, or speech cues. Match the HUD to the project's aesthetic.
- **Honor `narrativeSpec` strictly**:
  - Frame 0 MUST visually match `entryVisualState` and fulfill `causalBridgeFromPrev`.
  - Advance through all `internalPhases` to realize `storyDelta` with real camera motion, lighting shifts, entity state changes, and beat-reactive secondary physics.
  - Final frame MUST settle into `exitVisualState` for seamless handoff to the next shot.
- **Anti-Crudy Visual Density Rule**:
  - Never ship a bare CSS gradient with centered text. Every shot must render at least 3 distinct visual depth strata (background atmosphere/world, midground hero subject/architecture/carrier, foreground framing/particles/light bloom) with living continuous motion across frames.
- **Performance & Determinism**:
  - Cache offscreen texture patterns and glyph samples outside the per-frame render loop; never call `Math.random()`, `Date.now()`, or `fetch()`; keep WebGL/Three.js shaders compiled once via `useRef`.
