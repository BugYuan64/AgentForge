---
name: custom-shot-authoring
description: Sandbox rules, VideoCreator animation primitives (videocreator/primitives), allowlisted Remotion/Lucide/Three.js packages, and fast render_shot_still iteration loop for shot_coder workers writing custom TSX shots.
---

# Custom TSX Shot Authoring & Motion Primitives SOP

Use this skill whenever a `shot_coder` worker (or Orchestrator) writes or revises a bespoke custom shot (`kind: "custom"`, `shots/<shot_id>.tsx`).

Inspect `search_resource_library({ source: "shots", itemId: "bento-grid", includeSource: true })` for a tested TSX starting point, supported props, sample values and aspect ratios. The external Brain can apply the preset with `apply_shot_preset({ projectId, shotId, presetId: "bento-grid", props, expectedRevision })`. Reapplying the same source retains prior edits to props. A change of recipe takes its own defaults. A bound shot coder can adapt the returned `code` via `write_custom_shot` on its assigned shot. Use `theme.fontDisplay`, `theme.fontSans` and `theme.fontMono` to pick up the project's imported fonts.

## 1. Strict Sandbox Contract (`write_custom_shot`)
Every custom shot passes AST static analysis + isolated strict `tsc --noEmit` + automatic rollback on failure:
- **Required Export**: `export const CustomShot: React.FC = () => { ... }` or `export default`.
- **Allowed Imports** (controlled dynamically by enabled `engines` in `videocreator.plugins.json`):
  - Core: `react`, `remotion`
  - Built-in Primitives: `videocreator/primitives`
  - Remotion Motion Ecosystem: `@remotion/transitions`, `@remotion/captions`, `@remotion/shapes`, `@remotion/paths`, `@remotion/noise`, `@remotion/media-utils`
  - Vector Icons: `lucide-react`
  - 3D WebGL: `three`, `@remotion/three`, `@react-three/fiber`
- **Hard Prohibitions**:
  - NEVER import `node:*`, `fs`, `path`, `os`, `child_process`, `http`, `https`, `net`, or parent paths (`../`).
  - NEVER use `eval`, `new Function`, `require`, `fetch`, `WebSocket`, or `process.env`.
  - NEVER use CSS `transition` or `@keyframes`; drive ALL motion deterministically via `useCurrentFrame()`, `interpolate()`, `spring()`, or `videocreator/primitives`.
  - Max file size: `64 KiB`.

## 2. Built-in `videocreator/primitives` Kit
Inspect exact signatures via `get_animation_primitives` (or `videocreator://primitives`). Key exports:
- **Hooks**: `useSpringMotion`, `useBeatPulse`
- **Components**: `MotionStage`, `CameraRig`, `KineticText`, `SvgPathDraw`, `AmbientBackdrop`, `BlueprintOverlay`
- **Types**: `ThemeTokens`

## 3. Fast Craft Iteration Loop
1. Author `shots/<shot_id>.tsx` via `write_custom_shot` (fixes compile errors before saving; rolls back automatically on error).
2. Inspect visually in 1–2 seconds with `render_shot_still(projectId, shotId, frame=...)` instead of rendering a full MP4 on every tweak.
3. If a diffusion styleframe exists for this shot, call `compare_with_reference` and align palette, focal weight, and contrast.
4. Once stills look crisp at start/mid/end frames, run `render_shot_preview(projectId, shotId)` and exit cleanly; leave `render_final` and `verify_qc` to the Orchestrator.
