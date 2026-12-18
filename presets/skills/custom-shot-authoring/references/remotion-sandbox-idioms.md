# Remotion 4 Sandbox Idioms

Use only the APIs below when they fit the installed sandbox. See the loaded props, not assumptions, for available media and asset keys.

1. Push `useCurrentFrame()` into the smallest animated component so a parent frame change does not rerender the whole shot.
2. Derive timing from `useVideoConfig().fps` and duration, not hardcoded frame counts. Convert seconds before interpolation or sequencing.
3. Clamp `interpolate()` with `extrapolateLeft: "clamp"` and `extrapolateRight: "clamp"`. Use `Easing.bezier(...)` for precise curves, `Easing.spring({ damping: 200 })` for a calm settle, `output: "perceptual-scale"` for scale, and `posterize` only for deliberate stepped motion.
4. Inside `<ThreeCanvas width={width} height={height}>`, use React Three Fiber's standard scene lifecycle, never `useFrame()` for deterministic timing. Wrap animated Three content in `<Sequence layout="none">` so Remotion frame context reaches the scene.
5. For waveform or audio visualization, use `@remotion/media-utils` (`useWindowedAudioData` or `visualizeAudio`). Resolve all media through the `assetDataUris` key supplied by the host; never read a file path or URL from disk.
6. Build internal transitions with `@remotion/transitions` (`TransitionSeries`). Build vectors and procedural variation with `@remotion/shapes`, `@remotion/paths`, and `@remotion/noise` rather than hand-rolling SVG math.

## Guardrails

- Do not import packages outside the sandbox allowlist.
- Do not use CSS transitions or keyframes; frame-deterministic motion must survive render and preview equally.
- Do not infer a project asset from its filename: bind the ID, confirm the returned URI, and inspect a still before compositing it.
- Keep a 1080p composition inside the safe zones and legibility floor from the L1 skill.