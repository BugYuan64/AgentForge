# Custom TSX cheatsheet

## Entry point and frame contract

- Register `kind: "custom"` with `customFile: "shots/<shotId>.tsx"`. The path must match the shot ID.
- Import `type { CustomShotProps }` from `"videocreator/primitives"` and provide the named `export const CustomShot: React.FC<CustomShotProps>`.
- The host provides `shot` (including `shot.props`), `theme`, and `assetDataUris?: Record<string, string>`.

```tsx
import React from "react";
import { AbsoluteFill, Img } from "remotion";
import type { CustomShotProps } from "videocreator/primitives";

export const CustomShot: React.FC<CustomShotProps> = ({ shot, theme, assetDataUris }) => {
  const id = shot.props.plateAssetId;
  const plate = typeof id === "string" ? assetDataUris?.[id] : undefined;
  return (
    <AbsoluteFill style={{ background: theme.bg }}>
      {plate && <Img src={plate} alt="" style={{ width: "100%", height: "100%", objectFit: "cover" }} />}
    </AbsoluteFill>
  );
};
```

Drive motion from `useCurrentFrame()` and `useVideoConfig()`. Use `spring` or clamped `interpolate`; derive seconds-to-frames from `fps`. Use the configured import allowlist, resolve assets through supplied IDs, and keep source at or below 64 KiB. CSS keyframes, CSS transitions, runtime fetches and Node APIs are outside the sandbox.

## Core and cinematic primitive props

Import the named exports from `videocreator/primitives`. `?` marks optional props. Frame values are shot-local. `ReactNode` is from `react`.

| Export | Exact arguments or props |
| --- | --- |
| `useSpringMotion` | Optional object `{ delay?: number; damping?: number; stiffness?: number; mass?: number; durationInFrames?: number }`, returns `number`. |
| `useBeatPulse` | `(bpm?: number, intensity?: number): number`. |
| `KineticText` | `{ lines: string[]; fontSize?: number; color?: string; fontFamily?: string; staggerFrames?: number; delay?: number; align?: "left" \| "center" \| "right" }`. |
| `CameraRig` | `{ zoomFrom?: number; zoomTo?: number; panX?: [number, number]; panY?: [number, number]; rotateDeg?: [number, number]; children: ReactNode }`. |
| `CameraKeyframeRig` | `{ keyframes: CameraKeyframe[]; shakes?: Array<{ startFrame: number; durationFrames: number; amplitudePx: number; frequencyHz?: number }>; lagFrames?: number; children: ReactNode }`. |
| `MicroBreath` | `{ frequencyHz?: number; scaleAmplitude?: number; floatPx?: number; phaseRad?: number; children: ReactNode }`. |
| `SpotlightFreeze` | `{ triggerFrame: number; durationFrames?: number; flashFrames?: number; focusXPct?: number; focusYPct?: number; radiusPct?: number; dimOpacity?: number; flashColor?: string }`. |
| `TextureOverlay` | `{ preset?: "film_grain" \| "papyrus" \| "rice_paper" \| "vignette" \| "warm_sweep"; opacity?: number; tint?: string; animateStepFrames?: number }`. |
| `DiegeticLabel` | `{ text: string; sublabel?: string; xPct: number; yPct: number; startFrame?: number; endFrame?: number; color?: string; accentColor?: string; align?: "left" \| "center" \| "right"; showPointer?: boolean; pointerDirection?: "down" \| "left" \| "right"; fontFamily?: string }`. |
| `SvgPathDraw` | `{ d: string; viewBox?: string; stroke?: string; strokeWidth?: number; delay?: number; durationInFrames?: number; width?: number \| string; height?: number \| string }`. |
| `AmbientBackdrop` | `{ theme: ThemeTokens; accentColor?: string; showGrid?: boolean }`. |
| `BlueprintOverlay` | `{ src?: string; opacity?: number; tintColor?: string; stripLightBackground?: boolean }`. |
| `MotionStage` | `{ theme: ThemeTokens; padding?: number; children: ReactNode }`. |

`CameraKeyframe` is `{ frame: number; zoom?: number; x?: number; y?: number; rotateDeg?: number; easing?: "linear" | "ease_out" | "ease_in_out" | "overshoot" }`. Pan uses pixels. Omitted pose fields carry forward. Seed the starting pose at frame `0`.

`SpotlightFreeze` draws a timed dim/flash overlay. Hold subject motion separately during an intended freeze. `DiegeticLabel.endFrame` is exclusive. Keep captions outside camera transforms.

## Science and stage primitive props

| Export | Exact props |
| --- | --- |
| `OrbitDiagram` | `{ theme: ThemeTokens; bodies: OrbitBody[]; centerLabel?: string; axialTiltDeg?: number; showAngle?: boolean; showTicks?: boolean; eccentricity?: number; orbitCyclesPerShot?: number; speedDegPerFrame?: number; durationInFrames?: number }`. |
| `MetricCompareBar` | `{ theme: ThemeTokens; items: MetricCompareItem[]; unit?: string; target?: number; durationInFrames?: number }`. |
| `TimelineTrack` | `{ theme: ThemeTokens; items: TimelineMilestone[]; durationInFrames?: number }`. |
| `RuleMatrixCard` | `{ theme: ThemeTokens; title: string; subtitle?: string; columns: string[]; rows: RuleMatrixRow[]; durationInFrames?: number }`. |
| `VolumetricLightBloom` | `{ xPct?: number; yPct?: number; radiusPct?: number; color?: string; secondaryColor?: string; intensity?: number; rays?: number; breathHz?: number }`. |
| `AtmosphericParticles` | `{ count?: number; preset?: "dust" \| "embers" \| "fireflies" \| "snow"; color?: string; opacity?: number; speed?: number; sizeRange?: [number, number]; seed?: number }`. |
| `ParallaxStage` | `{ background?: ReactNode; midground?: ReactNode; foreground?: ReactNode; panX?: [number, number]; panY?: [number, number]; zoom?: [number, number]; depthFactors?: [number, number, number]; durationInFrames?: number }`. |
| `ProceduralBorderFrame` | `{ style?: "mosaic_gold" \| "manuscript" \| "cinema_letterbox" \| "editorial_rule"; accentColor?: string; secondaryColor?: string; borderPx?: number; opacity?: number }`. |

- `OrbitBody` is `{ label: string; angleDeg?: number; radius?: number; color?: string; speedDegPerFrame?: number; orbitCyclesPerShot?: number }`.
- `MetricCompareItem` is `{ label: string; value: number; highlight?: boolean; delta?: string }`.
- `TimelineMilestone` is `{ year: string; label: string; detail?: string; highlight?: boolean }`.
- `RuleMatrixRow` is `{ label: string; cells: string[]; status?: "pass" | "warn" | "fail" | "accent" }`.
- `depthFactors` follow background, midground, foreground order. Keep the foreground contact anchor attached to its subject.

## 1920 × 1080 safe zones

| Region | Bounds |
| --- | --- |
| Top chrome | `y = 24..108` |
| Stage and readable labels | `x = 88..1832`, `y = 128..850` |
| Reserved bottom subtitle lane (≈21%) | `y = 855..1080` |

Check translated and zoomed bounds at motion extremes. Let backgrounds bleed full frame and use a controlled scrim behind copy. For other aspect ratios, remap safe areas and inspect at delivery size.

## Hybrid AI + code layering

1. Record medium, palette, typography, recurring symbols and lighting in `storyboard.styleBible`. Set `storyboard.themeOverrides` for the world’s color and font tokens. Keep a valid `storyboard.theme` as the base.
2. For illustration-heavy subjects, use `generate_reference` for bespoke character cutouts and clean backdrop plates. Ask for alpha where the provider supports it, ample crop margin, coherent perspective, and matching light direction. Verify edges and separate the subject from the plate before compositing.
3. Promote approved images via `promote_reference_to_asset`; bind returned IDs to shot props. Keep SVG for clean diagrams, rules, masks and vector accents. Build programmatic type, camera moves, lighting and particles around the illustrated subject.
4. Describe `layerPlan.foreground`, `.midground` and `.background`, plus shot `lightingMood` and `visualMetaphor`. Separate planes in Remotion, pin contact points, and place light and particle drift according to the setting.
5. Configure gradient serif subtitles at the storyboard level (`subtitleStyle.mode: "cinema_clean"`, `fontFamily: "serif"`, `emphasisGradients`). Check CJK glyphs and contrast over both moving extremes.

## Video playback (`<OffthreadVideo>`) and beat-synced motion in custom shots

For custom shots (`kind: "custom"`), the loopback asset server exposes the **full** project asset map via `assetDataUris` (images, videos, audio, 3D models, HDRIs, and captions — not only template prop keys). Resolve video assets by ID and render with `<OffthreadVideo>`:

```tsx
import React from "react";
import { AbsoluteFill, OffthreadVideo, useVideoConfig } from "remotion";
import { type CustomShotProps, useBeatPulse } from "videocreator/primitives";

export const CustomShot: React.FC<CustomShotProps> = ({ shot, theme, assetDataUris }) => {
  const { fps } = useVideoConfig();
  const videoId = shot.props.videoAssetId;
  const videoSrc = typeof videoId === "string" ? assetDataUris?.[videoId] : undefined;
  // Calling useBeatPulse() without explicit BPM locks onto storyboard.beatBpm / beatPhaseSec / beatFrames automatically.
  const pulse = useBeatPulse(undefined, 0.04);
  return (
    <AbsoluteFill style={{ background: theme.bg, transform: `scale(${1 + pulse})` }}>
      {videoSrc && (
        <OffthreadVideo
          src={videoSrc}
          startFrom={Math.round(Number(shot.props.trimStartSec ?? 0) * fps)}
          endAt={shot.props.trimEndSec ? Math.round(Number(shot.props.trimEndSec) * fps) : undefined}
          muted
          style={{ width: "100%", height: "100%", objectFit: "cover" }}
        />
      )}
    </AbsoluteFill>
  );
};
```

> Tip: keep `videoAssetId` (or any `*AssetId` prop) in `shot.props` so `listReferencedAssetIds` preserves it during `pruneUnusedAssets` / `cleanup`.

## Write and inspect

- Save reusable logic first with `shot_code(action="write_shared", moduleName=..., tsxCode=...)` (or `code` / `codeFilePath`), then import it via `./_shared/<name>`.
- Submit 1–40 distinct registered custom shots with `shot_code(action="write_batch", shots=[{ shotId, tsxCode|code|codeFilePath }], expectedRevision)`. Empty source is rejected before sandbox write; the call checks one shared TypeScript program and rolls back the batch on failure.
- For crisp 1080p plates and true 2.5D depth separation, use `asset_manage(action="upscale_image", sourceAssetId=..., width=1920, height=1080)` and (when `matte-cutout` is enabled) `asset_manage(action="extract_parallax_layers", sourceAssetId=...)` to derive `*_fg`, `*_mg`, `*_bg` RGBA assets for `<ParallaxStage>`.
- For global kinetic lyrics synced to the storyboard timeline, call `audio_manage(action="import_lyrics")` (auto-binds `storyboard.lyricsAssetId`) and `audio_manage(action="apply_lyrics")` after any storyboard replacement.
- A scoped worker stages `output/shot.tsx` and typechecks with `npx tsc --noEmit -p tsconfig.worker.json`. The Brain owns batch integration.
- View opening, focal and settled frames from `render_media(action="still")`. Play a preview when contact, timing or a seam requires motion evidence.

## Pure-Code Procedural Motion Primitives 2.0 (Zero Reference Images)

Default `video-code` (`productionTrack: "code_motion"`, `visualDriver: "code_motion"` / `"code_only"`) uses procedural motion design without raster reference PNGs:

```tsx
import {
  BeatChoreographyStage,
  EditorialKineticStage,
  GenerativeWorldShader,
  MorphingVectorStage,
  Procedural3DStage,
  ProceduralCanvasStage,
  useShotPhases,
} from "videocreator/primitives";

// Multi-phase 6.5s long shot (enter -> develop -> climax -> exit)
const phases = [
  { id: "enter", startFraction: 0, endFraction: 0.22, easing: "ease_out" },
  { id: "develop", startFraction: 0.22, endFraction: 0.62, easing: "ease_in_out" },
  { id: "climax", startFraction: 0.62, endFraction: 0.86, easing: "back_out" },
  { id: "exit", startFraction: 0.86, endFraction: 1, easing: "ease_in" },
] as const;

export const CustomShot: React.FC<CustomShotProps> = () => (
  <BeatChoreographyStage phases={phases}>
    {(s) => (
      <>
        <GenerativeWorldShader
          preset="aurora-silk-flow"
          palette={["#0A1022", "#E8B949", "#4CC9F0"]}
        />
        <ProceduralCanvasStage
          preset="audio_spectrum_ring"
          palette={["#0A1022", "#E8B949", "#4CC9F0"]}
          opacity={0.78}
        />
        <MorphingVectorStage
          shapes={["circle", "hexagon", "star", "prism_frame"]}
          strokeColor="#F4C95D"
        />
        <EditorialKineticStage
          mode="split_mask"
          eyebrow={s.activeId.toUpperCase()}
          headline="DESIGNED TO MOVE"
          subline="Multi-phase procedural choreography"
          accentColor="#F4C95D"
        />
      </>
    )}
  </BeatChoreographyStage>
);
```

- `GenerativeWorldShader`: 6 opaque full-frame WebGL worlds (`aurora-silk-flow`, `raymarch-prism-tunnel`, `audio-ripple-moire`, `liquid-gold-marble`, `starfield-nebula-warp`, `editorial-halftone-wave`).
- `Procedural3DStage`: 4 zero-asset Three.js 3D stages (`prism_monoliths`, `orbital_rings`, `audio_wave_grid`, `corridor_flythrough`).
- `ProceduralCanvasStage`: 4 deterministic Canvas 2D presets (`flow_ribbons`, `audio_spectrum_ring`, `constellation_network`, `kinetic_particles`) or custom `draw(ctx, state)`.
- `EditorialKineticStage`: 4 hero typography modes (`split_mask`, `stagger_physics`, `kinetic_wall`, `grid_callout`).
