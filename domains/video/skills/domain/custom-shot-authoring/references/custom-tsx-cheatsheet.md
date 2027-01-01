# Custom TSX cheatsheet

## Entry point and frame contract

- Register `kind: "custom"` with `customFile: "shots/<shotId>.tsx"`. The path must match the shot ID.
- Import `type { CustomShotProps }` from `"videocreator/primitives"` and provide the named `export const CustomShot: React.FC<CustomShotProps>`.
- The host provides `shot` (including `shot.props`), `theme`, and `assetDataUris?: Record<string, string>`.

```tsx
import React from "react";
import { AbsoluteFill, useCurrentFrame, useVideoConfig } from "remotion";
import { type CustomShotProps, LayeredDepthCanvas } from "videocreator/primitives";
// Import reusable procedural entities from shots/_shared/<world>.tsx:
// import { drawBackdrop, drawHeroSubject } from "./_shared/world";

export const CustomShot: React.FC<CustomShotProps> = ({ theme }) => {
  const frame = useCurrentFrame();
  const { width, height, fps } = useVideoConfig();
  const t = frame / fps;
  return (
    <AbsoluteFill style={{ background: theme.bg }}>
      <LayeredDepthCanvas
        width={width}
        height={height}
        textureOverlay="paper_grain"
        layers={[
          {
            id: "bg",
            depth: 0.2,
            draw: (ctx, env) => {
              const g = ctx.createLinearGradient(0, 0, 0, env.height);
              g.addColorStop(0, theme.bg);
              g.addColorStop(1, theme.bgAlt);
              ctx.fillStyle = g;
              ctx.fillRect(0, 0, env.width, env.height);
            },
          },
          {
            id: "hero",
            depth: 1.0,
            draw: (ctx, env) => {
              ctx.fillStyle = theme.accent;
              ctx.beginPath();
              ctx.arc(env.width * 0.5, env.height * 0.5 + Math.sin(t * 2) * 18, 42, 0, Math.PI * 2);
              ctx.fill();
            },
          },
        ]}
      />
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

## Tracking camera and spatial transitions

Import these from `videocreator/primitives`. `CSSProperties` and `ReactNode` are from `react`.

| Export | Exact arguments or props |
| --- | --- |
| `TrackingCameraRig` | `{ keyframes: readonly TrackingCameraKeyframe[]; lagFrames?: number; shakes?: readonly TrackingCameraShake[]; motionBlurPolicy?: CameraMotionBlurPolicy; motionBlurScale?: number; maxMotionBlurPx?: number; bankStrength?: number; maxBankDeg?: number; fovPx?: number; perspectivePx?: number; style?: CSSProperties; children: ReactNode }`. |
| `DepthParallaxStage` | `{ camX?: number; camY?: number; camZ?: number; fov?: number; focalZ?: number; maxDofBlurPx?: number; perspectivePx?: number; style?: CSSProperties; children: ReactNode }`. |
| `DepthLayer` | `{ z: number; dofBlurFactor?: number; opacity?: number; style?: CSSProperties; children: ReactNode }`. |
| `DropletOrPortalLens` | `{ progress?: number; shape?: "droplet" \| "circle" \| "arch"; radiusPct?: number; minRadiusPct?: number; maxRadiusPct?: number; refractionStrength?: number; zoomFactor?: number; centerXPct?: number; centerYPct?: number; rimColor?: string; highlightColor?: string; backdrop?: ReactNode; style?: CSSProperties; children?: ReactNode }`. |
| `useTrackingCamera` | `(): TrackingCameraSample \| null`. Returns the current sample inside `TrackingCameraRig` and `null` outside it. |

- `TrackingCameraKeyframe` is `{ frame: number; x?: number; y?: number; z?: number; pitchDeg?: number; yawDeg?: number; rollDeg?: number; fovPx?: number; easing?: "linear" | "ease_out" | "ease_in_out" | "overshoot" | "bezier_arc"; bezier?: [number, number, number, number] }`. Easing applies on the way into that keyframe. The optional Bézier tuple is `[p1x, p1y, p2x, p2y]`.
- `TrackingCameraShake` is `{ startFrame: number; durationFrames: number; amplitudePx: number; frequencyHz?: number }`. Shakes use the current frame independently of `lagFrames`. `CameraMotionBlurPolicy` is `"none" | "subtle_180deg" | "directional_whip" | "radial_rush"`.
- Inside `TrackingCameraRig`, `DepthParallaxStage` fills omitted camera offsets from the tracking sample. Give procedural layers distinct `z` values and use stage `focalZ` with layer `dofBlurFactor` to set focus. The lens clips `children` inside its shape and renders `backdrop` behind it. Omitted `progress` follows the shot’s frame progress.

Record the planned seam in the prompt shot’s `handoff.outgoingTransition` and use the matching storyboard `transition` during assembly. Use `portal_push` for passage through an opening, `lens_dive` for a refractive reveal, `tiny_planet` for a polar wrap, `radial_rush` for radial acceleration, or `reverse_ink_mask` for a receding ink reveal.

## Science and stage primitive props

| Export | Exact props |
| --- | --- |
| `OrbitDiagram` | `{ theme: ThemeTokens; bodies: OrbitBody[]; centerLabel?: string; axialTiltDeg?: number; showAngle?: boolean; showTicks?: boolean; eccentricity?: number; orbitCyclesPerShot?: number; speedDegPerFrame?: number; durationInFrames?: number }`. |
| `MetricCompareBar` | `{ theme: ThemeTokens; items: MetricCompareItem[]; unit?: string; target?: number; durationInFrames?: number }`. |
| `TimelineTrack` | `{ theme: ThemeTokens; items: TimelineMilestone[]; durationInFrames?: number }`. |
| `RuleMatrixCard` | `{ theme: ThemeTokens; title: string; subtitle?: string; columns: string[]; rows: RuleMatrixRow[]; durationInFrames?: number }`. |
| `VolumetricLightBloom` | `{ xPct?: number; yPct?: number; radiusPct?: number; color?: string; secondaryColor?: string; intensity?: number; rays?: number; breathHz?: number }`. |
| `AtmosphericParticles` | `{ count?: number; preset?: "dust" \| "embers" \| "fireflies" \| "snow"; color?: string; opacity?: number; speed?: number; sizeRange?: [number, number]; seed?: number }`. |
| `LayeredDepthCanvas` | `{ width?: number; height?: number; cameraX?: number; cameraY?: number; zoom?: number; layers: Array<{ id: string; depth: number; draw: (ctx: CanvasRenderingContext2D, env: { width: number; height: number; frame: number; fps: number; progress: number; depth: number }) => void }>; lightSource?: { x: number; y: number; radius: number; color: string; intensity?: number }; textureOverlay?: "none" \| "paper_grain" \| "linen_weave" \| "ink_wash" \| "halftone_fine"; textureIntensity?: number }`. |
| `createProceduralTexturePattern` | `(ctx: CanvasRenderingContext2D, kind: "paper_grain" \| "linen_weave" \| "ink_wash" \| "halftone_fine", options?: { seed?: number; baseColor?: string; accentColor?: string; intensity?: number; tileSize?: number }) => CanvasPattern \| null`. |
| `sampleGlyphParticles` | `(text: string, options?: { font?: string; width?: number; height?: number; step?: number; maxParticles?: number }) => GlyphParticlePoint[]`. |
| `drawParticleGlyphs` | `(ctx: CanvasRenderingContext2D, points: ReadonlyArray<GlyphParticlePoint>, progress: number, options?: { color?: string; glowColor?: string; scatterRadius?: number; particleRadius?: number; seed?: number; strokeBoost?: number; backdropAlpha?: number; originX?: number; originY?: number }) => void`. |
| `drawProceduralTransitionMask` | `(ctx: CanvasRenderingContext2D, width: number, height: number, progress: number, kind?: "ink_bloom" \| "paper_tear" \| "radial_iris" \| "curtain_slit", options?: { color?: string; seed?: number; invert?: boolean }) => void`. |
| `ProceduralCamera2D` | `{ panX?: [number, number]; panY?: [number, number]; zoom?: [number, number]; rotateDeg?: [number, number]; focusX?: number; focusY?: number; shakeAmplitude?: number; children?: ReactNode }`. |
| `MorphPath2D` | `{ paths: string[]; progress?: number; strokeColor?: string; fillColor?: string; strokeWidth?: number; glowColor?: string }`. |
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

## Procedural world & shared-module layering (`code_motion`)

1. Record medium, palette, typography, recurring symbols, lighting, and narrative arc in `storyboard.storyBlueprint`, `storyboard.worldEngineSpec`, `storyboard.motionDesignBible`, and `storyboard.themeOverrides`. Keep a valid `storyboard.theme` as the base.
2. Never use static-image 2.5D slideshows (`<Img>`, `LayeredParallaxScene`, `ParallaxStage`) on `code_motion`. Put reusable procedural entities, palettes, and deterministic particle/lighting helpers in `shots/_shared/<world>.tsx` and import them from `./_shared/<world>` in every shot.
3. Separate depth planes inside `LayeredDepthCanvas` (`depth: 0` far sky/horizon, `0.3..0.6` architecture/midground, `1.0` hero plane, `>1.1` foreground weather/framing) with matching lighting direction and deterministic PRNG seeds (never `Math.random()`).
4. Configure gradient serif subtitles at the storyboard level (`subtitleStyle.mode: "cinema_clean"`, `fontFamily: "serif"`, `emphasisGradients`) or sample title glyphs via `sampleGlyphParticles` + `drawParticleGlyphs`. Check CJK glyphs and contrast over both moving extremes.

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
- Author reusable procedural world systems first with `shot_code(action="write_shared", moduleName=..., tsxCode=...)` (combining `createProceduralTexturePattern`, `sampleGlyphParticles`, `drawParticleGlyphs`, `drawProceduralTransitionMask`, `LayeredDepthCanvas`, `ProceduralCamera2D`, and `MorphPath2D`), then import them via `./_shared/<name>`.
- For pure-code `code_motion` projects, NEVER use `<Img>`, `LayeredParallaxScene`, or `ParallaxStage` 2.5D static-image slideshows (physically removed and blocked by `code_animation_vitality`).
- For global kinetic lyrics synced to the storyboard timeline, call `audio_manage(action="import_lyrics")` (auto-binds `storyboard.lyricsAssetId`) and `audio_manage(action="apply_lyrics")` after any storyboard replacement.
- A scoped Video Worker writes ONLY to the designated `output/<target>` file (`output/<world>.tsx` for `video_world_architect`, `output/shot.tsx` for `video_shot_coder`); the platform validator automatically runs sandbox, 0% 2.5D, procedural craft, and in-process TypeScript checks after completion (no local `tsconfig.worker.json` check is required).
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
