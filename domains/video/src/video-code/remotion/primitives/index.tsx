/** Frame-driven motion shared by template shots and custom shot modules. */
import {
  type CSSProperties,
  createContext,
  type ReactNode,
  useContext,
  useId,
  useMemo,
} from "react";
import { AbsoluteFill, Easing, Img, spring, useCurrentFrame, useVideoConfig } from "remotion";
import {
  type AudioFrameEnergyEnvelope,
  type CustomShot,
  type MusicSection,
  type MusicSectionRole,
  stripOpaqueLightSvgBackgrounds,
} from "../../../shared/contracts/index.js";
import type { ThemeTokens } from "../themes.js";

export type { ThemeTokens };
export { stripOpaqueLightSvgBackgrounds };

export interface CustomShotProps {
  shot: CustomShot;
  theme: ThemeTokens;
  assetDataUris?: Record<string, string>;
}

// Keep discovery data serializable and independent of a mounted Remotion composition.
export const ANIMATION_PRIMITIVES_CATALOG: Array<{
  name: string;
  kind: "hook" | "component";
  summary: string;
  propsHint: string;
  example: string;
}> = [
  {
    name: "useSpringMotion",
    kind: "hook",
    summary: "Delayed spring progress clamped to 0–1 at the current frame rate.",
    propsHint:
      "options?: { delay?: number, damping?: number, stiffness?: number, mass?: number, durationInFrames?: number }",
    example: "const progress = useSpringMotion({ delay: 4, damping: 18 });",
  },
  {
    name: "useBeatPulse",
    kind: "hook",
    summary:
      "Pulse from zero to intensity synced to explicit BPM or Storyboard BeatGridContext (beatBpm/beatPhaseSec/beatFrames).",
    propsHint: "bpm?: number, intensity?: number",
    example: "const scale = 1 + useBeatPulse(undefined, 0.04);",
  },
  {
    name: "useBeatGrid",
    kind: "hook",
    summary:
      "Read analyzed track BPM, phase offset, global beatFrames, music sections, energy envelope, and shotOffsetFrame.",
    propsHint: "() => BeatGridValue",
    example: "const { bpm, phaseSec, beatFrames, sections } = useBeatGrid();",
  },
  {
    name: "useAudioEnergy",
    kind: "hook",
    summary:
      "Read per-frame multi-band audio energy (kick, vocal, hihat, rms), beatPulse, active music sectionRole, targetEnergy, and isDropWindow.",
    propsHint: "() => AudioEnergySample",
    example: "const { kick, vocal, isDropWindow } = useAudioEnergy();",
  },
  {
    name: "KineticText",
    kind: "component",
    summary: "Reveal lines in order, staggering words and individual Han characters.",
    propsHint:
      "lines: string[], fontSize?: number, color?: string, fontFamily?: string, staggerFrames?: number, delay?: number, align?: 'left' | 'center' | 'right'",
    example: '<KineticText lines={["Built for", "motion"]} color={theme.text} align="center" />',
  },
  {
    name: "CameraRig",
    kind: "component",
    summary: "Ease a full-frame layer between two camera poses with pixel pans and rotation.",
    propsHint:
      "zoomFrom?: number, zoomTo?: number, panX?: [number, number], panY?: [number, number], rotateDeg?: [number, number], children: ReactNode",
    example:
      "<CameraRig zoomTo={1.08} panX={[0, -24]}><AmbientBackdrop theme={theme} /></CameraRig>",
  },
  {
    name: "CameraKeyframeRig",
    kind: "component",
    summary: "Ease into each camera pose with fractional lag and impact shakes.",
    propsHint:
      "keyframes: CameraKeyframe[], shakes?: { startFrame: number, durationFrames: number, amplitudePx: number, frequencyHz?: number }[], lagFrames?: number, children: ReactNode",
    example:
      '<CameraKeyframeRig keyframes={[{ frame: 0 }, { frame: 12, zoom: 1.2, easing: "overshoot" }]} lagFrames={0.25}><AmbientBackdrop theme={theme} /></CameraKeyframeRig>',
  },
  {
    name: "TrackingCameraRig",
    kind: "component",
    summary:
      "Track a perspective camera with eased poses, banking, impact shakes, and motion blur.",
    propsHint:
      "keyframes, shakes?, lagFrames?, motionBlurPolicy?, motionBlurScale?, maxMotionBlurPx?, bankStrength?, maxBankDeg?, fovPx?, perspectivePx?, style?, children",
    example:
      '<TrackingCameraRig keyframes={[{ frame: 0 }, { frame: 24, z: -320, easing: "bezier_arc" }]}>{scene}</TrackingCameraRig>',
  },
  {
    name: "DepthParallaxStage",
    kind: "component",
    summary: "Set the camera, perspective, and focus plane shared by depth layers.",
    propsHint:
      "camX?, camY?, camZ?, fov?, focalZ?, maxDofBlurPx?, perspectivePx?, style?, children",
    example:
      "<DepthParallaxStage camX={40} focalZ={2}><DepthLayer z={2}>{scene}</DepthLayer></DepthParallaxStage>",
  },
  {
    name: "DepthLayer",
    kind: "component",
    summary: "Project a scene layer with depth-dependent scale, parallax, occlusion, and focus.",
    propsHint: "z, dofBlurFactor?, opacity?, style?, children",
    example: "<DepthLayer z={4} dofBlurFactor={1.5}>{background}</DepthLayer>",
  },
  {
    name: "DropletOrPortalLens",
    kind: "component",
    summary:
      "Reveal a scene through a magnified droplet, circular portal, or arch with a specular rim.",
    propsHint:
      "progress?, shape?, centerXPct?, centerYPct?, radiusPct?, minRadiusPct?, maxRadiusPct?, refractionStrength?, zoomFactor?, rimColor?, highlightColor?, backdrop?, style?, children?",
    example:
      '<DropletOrPortalLens shape="arch" progress={progress} backdrop={world}>{interior}</DropletOrPortalLens>',
  },
  {
    name: "MicroBreath",
    kind: "component",
    summary: "Add breathing and vertical float to a still layer with an optional phase offset.",
    propsHint:
      "frequencyHz?: number, scaleAmplitude?: number, floatPx?: number, phaseRad?: number, children: ReactNode",
    example: '<MicroBreath phaseRad={0.8}><KineticText lines={["Breathe"]} /></MicroBreath>',
  },
  {
    name: "SpotlightFreeze",
    kind: "component",
    summary: "Flash on impact and dim the scene around a focal point for a timed hold.",
    propsHint:
      "triggerFrame: number, durationFrames?: number, flashFrames?: number, focusXPct?: number, focusYPct?: number, radiusPct?: number, dimOpacity?: number, flashColor?: string",
    example: "<SpotlightFreeze triggerFrame={36} focusXPct={62} focusYPct={40} flashFrames={2} />",
  },
  {
    name: "TextureOverlay",
    kind: "component",
    summary: "Unify layers with grain, paper fibers, a vignette or a drifting wash of light.",
    propsHint:
      "preset?: 'film_grain' | 'papyrus' | 'rice_paper' | 'vignette' | 'warm_sweep', opacity?: number, tint?: string, animateStepFrames?: number",
    example: '<TextureOverlay preset="film_grain" opacity={0.16} animateStepFrames={2} />',
  },
  {
    name: "DiegeticLabel",
    kind: "component",
    summary: "Spring a borderless label into the scene with an optional leader line and dot.",
    propsHint:
      "text: string, sublabel?: string, xPct: number, yPct: number, startFrame?: number, endFrame?: number, color?: string, accentColor?: string, align?: 'left' | 'center' | 'right', showPointer?: boolean, pointerDirection?: 'down' | 'left' | 'right', fontFamily?: string",
    example:
      '<DiegeticLabel text="托特" xPct={64} yPct={28} accentColor={theme.accent} showPointer />',
  },
  {
    name: "SvgPathDraw",
    kind: "component",
    summary: "Trace an SVG path over a specified number of frames.",
    propsHint:
      "d: string, viewBox?: string, stroke?: string, strokeWidth?: number, delay?: number, durationInFrames?: number, width?: number | string, height?: number | string",
    example:
      '<SvgPathDraw d="M5 75 L40 30 L65 50 L95 10" stroke={theme.accent} durationInFrames={24} />',
  },
  {
    name: "AmbientBackdrop",
    kind: "component",
    summary: "Layer soft theme glows and an optional fine grid behind foreground content.",
    propsHint: "theme: ThemeTokens, accentColor?: string, showGrid?: boolean",
    example: "<AmbientBackdrop theme={theme} showGrid />",
  },
  {
    name: "BlueprintOverlay",
    kind: "component",
    summary: "Fit an optional SVG data URI over the frame and tint its visible strokes.",
    propsHint: "src?: string, opacity?: number, tintColor?: string",
    example: '<BlueprintOverlay src={assetDataUris?.["blueprint"]} tintColor={theme.accent} />',
  },
  {
    name: "MotionStage",
    kind: "component",
    summary: "Lay out themed content with padding relative to a 1080px short edge.",
    propsHint: "theme: ThemeTokens, padding?: number, children: ReactNode",
    example:
      '<MotionStage theme={theme} padding={72}><KineticText lines={["Launch"]} /></MotionStage>',
  },
  {
    name: "OrbitDiagram",
    kind: "component",
    summary:
      "Trace orbiting bodies around a center with a projected path and optional angle guides.",
    propsHint:
      "theme, bodies: OrbitBody[], centerLabel?, axialTiltDeg?, showAngle?, showTicks?, eccentricity?, orbitCyclesPerShot?, speedDegPerFrame?, durationInFrames?",
    example: '<OrbitDiagram theme={theme} bodies={[{ label: "Moon", angleDeg: 30 }]} showAngle />',
  },
  {
    name: "MetricCompareBar",
    kind: "component",
    summary: "Compare values along a shared scale with optional targets and per-row deltas.",
    propsHint: "theme, items: MetricCompareItem[], unit?, target?, durationInFrames?",
    example:
      '<MetricCompareBar theme={theme} items={[{ label: "A", value: 52 }, { label: "B", value: 76, highlight: true }]} unit="%" target={70} />',
  },
  {
    name: "TimelineTrack",
    kind: "component",
    summary: "Advance a progress beam through a sequence of labeled milestones.",
    propsHint: "theme, items: TimelineMilestone[], durationInFrames?",
    example:
      '<TimelineTrack theme={theme} items={[{ year: "1957", label: "Sputnik 1" }, { year: "1969", label: "Apollo 11", highlight: true }]} />',
  },
  {
    name: "RuleMatrixCard",
    kind: "component",
    summary: "Reveal comparison rows with aligned columns and semantic status badges.",
    propsHint:
      "theme, title, subtitle?, columns: string[], rows: RuleMatrixRow[], durationInFrames?",
    example:
      '<RuleMatrixCard theme={theme} title="Checks" columns={["Result"]} rows={[{ label: "Contrast", cells: ["4.5:1"], status: "pass" }]} />',
  },
  {
    name: "VolumetricLightBloom",
    kind: "component",
    summary: "Add a breathing bloom and optional angled beams with screen blending.",
    propsHint: "xPct?, yPct?, radiusPct?, color?, secondaryColor?, intensity?, rays?, breathHz?",
    example: '<VolumetricLightBloom xPct={28} yPct={18} color="#9dc8ff" rays={4} />',
  },
  {
    name: "AtmosphericParticles",
    kind: "component",
    summary: "Scatter seeded dust, embers, fireflies, or snow with repeatable motion.",
    propsHint: "count?, preset?, color?, opacity?, speed?, sizeRange?: [number, number], seed?",
    example: '<AtmosphericParticles preset="embers" count={38} seed={7} />',
  },
  {
    name: "ProceduralBorderFrame",
    kind: "component",
    summary: "Fade in a mosaic, manuscript, letterbox, or editorial frame around the stage.",
    propsHint:
      "style?: 'mosaic_gold' | 'manuscript' | 'cinema_letterbox' | 'editorial_rule', accentColor?, secondaryColor?, borderPx?, opacity?",
    example: '<ProceduralBorderFrame style="manuscript" accentColor="#e9ba68" />',
  },
  {
    name: "BeatImpactStack",
    kind: "component",
    summary:
      "Beat-reactive zoom punch, additive bloom flash, RGB chromatic split, and micro-shake synced to BeatGridContext or beatFrames.",
    propsHint:
      "enabled?, beatFrames?, zoomPunch?, flashOpacity?, rgbSplitPx?, shakePx?, useAudioEnergy?, accentColor?, children",
    example: "<BeatImpactStack zoomPunch={0.07} rgbSplitPx={8}><VideoClip /></BeatImpactStack>",
  },
  {
    name: "WebGLShaderLayer",
    kind: "component",
    summary:
      "Live beat-reactive WebGL fragment shader overlay (light-leak-warm, chromatic-hit, film-halation, bokeh-drift, radial-zoom-blur) with CSS fallback.",
    propsHint: "preset?, fragmentSource?, opacity?, blendMode?, beatReactive?, speed?",
    example: '<WebGLShaderLayer preset="light-leak-warm" opacity={0.48} />',
  },
  {
    name: "KineticLyricStage",
    kind: "component",
    summary:
      "Section-adaptive lyric choreography switching between clean verse scrim, pre-drop strike-through correction, and drop poster-scale karaoke bounce.",
    propsHint:
      "text, kicker?, startFrame?, endFrame?, fontFamily?, accentColor?, baseColor?, editCorrection?, forceMode?",
    example: '<KineticLyricStage text="闪亮的星星" accentColor="#ffd875" />',
  },
  {
    name: "UnifiedLookLayer",
    kind: "component",
    summary:
      "Cohesive cross-shot finishing layer blending animated grain, vignette, halation, and tint (film_warm, cinema_noir, dreamy_halation, neon_cyber, papercraft_grain).",
    propsHint: "preset?, intensity?",
    example: '<UnifiedLookLayer preset="film_warm" intensity={0.65} />',
  },
  {
    name: "LayeredRevealStage",
    kind: "component",
    summary: "Restore color over a graded plate with timed, composition-locked masks.",
    propsHint:
      "src: string, choreography: RevealChoreography, assetDataUris?, zoomFrom?, zoomTo?, panX?, panY?, ignitionTint?, style?",
    example:
      "<LayeredRevealStage src={plateSrc} choreography={choreography} assetDataUris={assetDataUris} />",
  },
  {
    name: "LayeredDepthCanvas",
    kind: "component",
    summary:
      "Pure procedural Canvas 2D multi-depth stage with genuine inter-layer occlusion, local radial point-light attenuation, and cached surface textures.",
    propsHint:
      "layers, cameraX?, cameraY?, zoom?, lightSource?, textureOverlay?, textureIntensity?",
    example: '<LayeredDepthCanvas layers={layers} textureOverlay="paper_grain" />',
  },
  {
    name: "ProceduralCamera2D",
    kind: "component",
    summary:
      "Deterministic world-space camera with linear or exponential zoom, perspective tilt, pan, rotation, focus origin, and shake.",
    propsHint:
      "panX?, panY?, zoom?, zoomCurve?: 'linear' | 'exponential', perspectivePx?, tiltXDeg?, tiltYDeg?, rotateDeg?, focusX?, focusY?, shakeAmplitude?, children",
    example:
      '<ProceduralCamera2D zoom={[1.8, 1]} zoomCurve="exponential" tiltXDeg={[12, 0]}>{scene}</ProceduralCamera2D>',
  },
  {
    name: "CinematicFramingMask",
    kind: "component",
    summary:
      "Frame-driven apertures and foreground silhouettes for windows, moon gates, archways, foliage, photo prints, ripple portals, and layered geometric frames.",
    propsHint:
      "kind, color?, accentColor?, opacity?, parallaxPx?, insetPct?, seed?, style?, children?",
    example:
      '<CinematicFramingMask kind="moon_gate" accentColor={theme.accent}>{scene}</CinematicFramingMask>',
  },
  {
    name: "DiegeticStoryHud",
    kind: "component",
    summary:
      "Style-neutral, caller-colored story UI for beats involving emotional gauges, counters, choices, status shifts, or lyric metaphors. Use editorial_minimal, cinema_hud, handwritten_note, or pixel_rpg to suit the project aesthetic.",
    propsHint:
      "kind, variant?, label?, value?, fromValue?, toValue?, unit?, options?, selectedIndex?, text?, position?, startFrame?, endFrame?, bgColor?, borderColor?, textColor?, accentColor?, fontFamily?, style?",
    example:
      '<DiegeticStoryHud kind="gauge" variant="editorial_minimal" label="Resolve" fromValue={0.25} toValue={0.8} accentColor={theme.accent} />',
  },
  {
    name: "MorphPath2D",
    kind: "component",
    summary:
      "Continuous SVG path morphing via @remotion/paths interpolatePath for seamless cross-motif match-cuts.",
    propsHint: "paths, progress?, viewBox?, strokeColor?, fillColor?, strokeWidth?, glowColor?",
    example: '<MorphPath2D paths={[pathA, pathB]} strokeColor="#f4c95d" />',
  },
  {
    name: "useShotPhases",
    kind: "hook",
    summary:
      "Multi-phase internal shot state machine (enter -> develop -> climax -> exit) for 5-10s pure-code motion shots without static holds.",
    propsHint: "phases: ShotPhaseSpec[]",
    example:
      'const state = useShotPhases([{ id: "enter", startFraction: 0, endFraction: 0.25 }, { id: "climax", startFraction: 0.55, endFraction: 0.85 }]);',
  },
  {
    name: "BeatChoreographyStage",
    kind: "component",
    summary:
      "Render-prop wrapper around useShotPhases for clean multi-stage procedural shot choreography.",
    propsHint: "phases, children: (state) => ReactNode",
    example: "<BeatChoreographyStage phases={phases}>{(s) => ...}</BeatChoreographyStage>",
  },
  {
    name: "GenerativeWorldShader",
    kind: "component",
    summary:
      "Full-frame opaque procedural WebGL 1.00 worlds (aurora-silk-flow, raymarch-prism-tunnel, audio-ripple-moire, liquid-gold-marble, starfield-nebula-warp, editorial-halftone-wave) with 3-color palette & audio reactivity. Zero reference images required.",
    propsHint:
      "preset?, fragmentSource?, palette?: [hex, hex, hex], speed?, beatReactive?, scaleFactor?",
    example:
      '<GenerativeWorldShader preset="raymarch-prism-tunnel" palette={["#0B1020", "#F4C95D", "#4EE2EC"]} />',
  },
  {
    name: "ProceduralCanvasStage",
    kind: "component",
    summary:
      "Deterministic frame-driven Canvas 2D generative stage (flow_ribbons, audio_spectrum_ring, constellation_network, kinetic_particles, or custom draw).",
    propsHint: "preset?, palette?, density?, seed?, speed?, backgroundColor?, draw?, opacity?",
    example:
      '<ProceduralCanvasStage preset="audio_spectrum_ring" palette={["#0D111A", "#F4C95D", "#4EE2EC"]} />',
  },
  {
    name: "MorphingVectorStage",
    kind: "component",
    summary:
      "Smooth equal-vertex SVG geometric shape morphing (circle, triangle, diamond, hexagon, star, wave_ring, prism_frame) with concentric echo rings and staggered strokePaths.",
    propsHint:
      "shapes?, strokePaths?, strokeColor?, fillColor?, glowColor?, strokeWidth?, echoRings?",
    example: '<MorphingVectorStage shapes={["circle", "hexagon", "star"]} strokeColor="#F4C95D" />',
  },
  {
    name: "Procedural3DStage",
    kind: "component",
    summary:
      "Zero-asset declarative Three.js 3D motion stage (prism_monoliths, orbital_rings, audio_wave_grid, corridor_flythrough) with animated camera and 3-point studio lighting.",
    propsHint: "preset?, palette?, speed?, beatReactive?, cameraFov?, backgroundAlpha?",
    example:
      '<Procedural3DStage preset="prism_monoliths" palette={["#0B1020", "#E8B949", "#4CC9F0"]} />',
  },
  {
    name: "EditorialKineticStage",
    kind: "component",
    summary:
      "Hero-grade Swiss/editorial kinetic typography stage (split_mask, stagger_physics, kinetic_wall, grid_callout) where typography and grid rules are the visual centerpiece.",
    propsHint:
      "headline, subline?, eyebrow?, metrics?, mode?, accentColor?, inkColor?, enterFrame?",
    example:
      '<EditorialKineticStage mode="split_mask" eyebrow="ACT 01" headline="PURE MOTION" accentColor="#F4C95D" />',
  },
];

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function useStageScale(): number {
  const { width, height } = useVideoConfig();
  return Math.min(width, height) / 1080;
}

export function useSpringMotion({
  delay = 0,
  damping = 18,
  stiffness = 120,
  mass = 1,
  durationInFrames,
}: {
  delay?: number;
  damping?: number;
  stiffness?: number;
  mass?: number;
  durationInFrames?: number;
} = {}): number {
  const frame = useCurrentFrame() - delay;
  const { fps } = useVideoConfig();
  if (frame < 0) return 0;
  if (durationInFrames !== undefined && frame >= durationInFrames - 1) return 1;
  return clamp01(
    spring({
      frame,
      fps,
      config: { damping, stiffness, mass },
      durationInFrames,
    }),
  );
}

export interface BeatGridValue {
  bpm?: number;
  phaseSec?: number;
  beatFrames?: number[];
  shotOffsetFrame?: number;
  sections?: MusicSection[];
  energyEnvelope?: AudioFrameEnergyEnvelope;
}

export interface AudioEnergySample {
  kick: number;
  vocal: number;
  hihat: number;
  rms: number;
  beatPulse: number;
  sectionRole?: MusicSectionRole;
  targetEnergy: number;
  isDropWindow: boolean;
}

export const BeatGridContext = createContext<BeatGridValue>({});

export function BeatGridProvider({
  value,
  children,
}: {
  value: BeatGridValue;
  children: ReactNode;
}) {
  return <BeatGridContext.Provider value={value}>{children}</BeatGridContext.Provider>;
}

export function useBeatGrid(): BeatGridValue {
  return useContext(BeatGridContext);
}

export function useAudioEnergy(): AudioEnergySample {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const grid = useBeatGrid();
  const pulse = useBeatPulse(undefined, 1);
  const globalFrame = Math.max(0, frame + (grid.shotOffsetFrame ?? 0));
  const env = grid.energyEnvelope;
  let kick = pulse;
  let vocal = 0;
  let hihat = 0;
  let rms = pulse * 0.7;
  if (env && env.rms.length > 0) {
    const rawIdx = env.fps === fps ? globalFrame : Math.round((globalFrame / fps) * env.fps);
    const idx = Math.max(0, Math.min(env.rms.length - 1, rawIdx));
    kick = env.kick[idx] ?? pulse;
    vocal = env.vocal[idx] ?? 0;
    hihat = env.hihat[idx] ?? 0;
    rms = env.rms[idx] ?? 0;
  }
  const activeSection = grid.sections?.find(
    (section) => globalFrame >= section.startFrame && globalFrame < section.endFrame,
  );
  return {
    kick,
    vocal,
    hihat,
    rms,
    beatPulse: pulse,
    ...(activeSection ? { sectionRole: activeSection.role } : {}),
    targetEnergy: activeSection?.targetEnergy ?? 3,
    isDropWindow: activeSection?.role === "drop" || activeSection?.role === "chorus",
  };
}

export function useBeatPulse(bpm?: number, intensity = 1): number {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const grid = useBeatGrid();
  if (intensity <= 0) return 0;
  if (bpm !== undefined) {
    if (bpm <= 0) return 0;
    const beats = (frame * bpm) / (fps * 60);
    const phase = beats - Math.floor(beats);
    return intensity * (1 - phase) ** 3;
  }
  const globalFrame = frame + (grid.shotOffsetFrame ?? 0);
  if (grid.beatFrames?.length) {
    let prevBeat: number | undefined;
    for (let i = 0; i < grid.beatFrames.length; i++) {
      const bf = grid.beatFrames[i]!;
      if (bf <= globalFrame) prevBeat = bf;
      else break;
    }
    if (prevBeat !== undefined) {
      const decayFrames =
        grid.bpm && grid.bpm > 0 ? Math.max(4, Math.min(24, (fps * 60) / grid.bpm)) : 12;
      const dist = globalFrame - prevBeat;
      if (dist <= decayFrames) {
        return intensity * (1 - dist / decayFrames) ** 3;
      }
      return 0;
    }
  }
  const resolvedBpm = grid.bpm && grid.bpm > 0 ? grid.bpm : 120;
  const elapsedSec = globalFrame / fps - (grid.phaseSec ?? 0);
  const beats = (elapsedSec * resolvedBpm) / 60;
  const phase = beats - Math.floor(beats);
  return intensity * (1 - phase) ** 3;
}

export function KineticText({
  lines,
  fontSize,
  color,
  fontFamily,
  staggerFrames,
  delay = 0,
  align = "left",
}: {
  lines: string[];
  fontSize?: number;
  color?: string;
  fontFamily?: string;
  staggerFrames?: number;
  delay?: number;
  align?: "left" | "center" | "right";
}) {
  const frame = useCurrentFrame() - delay;
  const { fps, durationInFrames } = useVideoConfig();
  const scale = useStageScale();
  const tokens = lines.map((line) => line.match(/\s+|\p{Script=Han}|[^\s\p{Script=Han}]+/gu) ?? []);
  const wordCount = tokens.flat().filter((word) => !/^\s+$/u.test(word)).length;
  const available = Math.max(1, durationInFrames - delay - 1);
  const reveal = Math.min(fps * 0.34, available * 0.65);
  const step =
    staggerFrames ?? Math.min(fps * 0.08, (available - reveal) / Math.max(1, wordCount - 1));
  let wordIndex = 0;
  return (
    <div
      style={{
        position: "relative",
        minWidth: 0,
        fontSize: fontSize ?? 88 * scale,
        fontFamily,
        fontWeight: 800,
        lineHeight: 1.1,
        color,
        textAlign: align,
        whiteSpace: "pre-wrap",
        overflowWrap: "anywhere",
      }}
    >
      {tokens.map((line, index) => (
        <div key={index} style={{ minHeight: "1.1em" }}>
          {line.map((word, i) => {
            if (/^\s+$/u.test(word)) return word;
            const start = wordIndex++ * step;
            const progress = Easing.out(Easing.cubic)(clamp01((frame - start) / reveal));
            return (
              <span
                key={i}
                style={{
                  display: "inline-block",
                  maxWidth: "100%",
                  verticalAlign: "top",
                  opacity: progress,
                  transform: `translateY(${(1 - progress) * 0.5}em)`,
                }}
              >
                {word}
              </span>
            );
          })}
        </div>
      ))}
    </div>
  );
}

export function CameraRig({
  zoomFrom = 1,
  zoomTo = 1.04,
  panX = [0, 0],
  panY = [0, 0],
  rotateDeg = [0, 0],
  children,
}: {
  zoomFrom?: number;
  zoomTo?: number;
  panX?: [number, number];
  panY?: [number, number];
  rotateDeg?: [number, number];
  children: ReactNode;
}) {
  const frame = useCurrentFrame();
  const { durationInFrames } = useVideoConfig();
  const progress = Easing.inOut(Easing.cubic)(clamp01(frame / Math.max(1, durationInFrames - 1)));
  const mix = ([from, to]: [number, number]) => from + (to - from) * progress;
  return (
    <AbsoluteFill style={{ overflow: "hidden" }}>
      <AbsoluteFill
        style={{
          transform: `translate3d(${mix(panX)}px, ${mix(panY)}px, 0) rotate(${mix(rotateDeg)}deg) scale(${mix([zoomFrom, zoomTo])})`,
          transformOrigin: "center",
        }}
      >
        {children}
      </AbsoluteFill>
    </AbsoluteFill>
  );
}

export interface CameraKeyframe {
  frame: number;
  zoom?: number;
  x?: number;
  y?: number;
  rotateDeg?: number;
  /** Easing into this pose. Omitted pose coordinates carry forward. */
  easing?: "linear" | "ease_out" | "ease_in_out" | "overshoot";
}

const neutralCamera: Required<CameraKeyframe> = {
  frame: 0,
  zoom: 1,
  x: 0,
  y: 0,
  rotateDeg: 0,
  easing: "linear",
};

const cameraEasing = {
  linear: Easing.linear,
  ease_out: Easing.out(Easing.cubic),
  ease_in_out: Easing.inOut(Easing.cubic),
  overshoot: Easing.out(Easing.back(1.2)),
};

export function CameraKeyframeRig({
  keyframes,
  shakes = [],
  lagFrames = 0,
  children,
}: {
  keyframes: CameraKeyframe[];
  shakes?: Array<{
    startFrame: number;
    durationFrames: number;
    amplitudePx: number;
    frequencyHz?: number;
  }>;
  lagFrames?: number;
  children: ReactNode;
}) {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const poses = useMemo(() => {
    const timeline = new Map<number, Required<CameraKeyframe>>();
    let pose = neutralCamera;
    // Merge simultaneous edits before sampling, without mutating the caller's array.
    for (const key of [...keyframes].sort((a, b) => a.frame - b.frame)) {
      pose = {
        frame: key.frame,
        zoom: key.zoom ?? pose.zoom,
        x: key.x ?? pose.x,
        y: key.y ?? pose.y,
        rotateDeg: key.rotateDeg ?? pose.rotateDeg,
        easing: key.easing ?? "ease_in_out",
      };
      timeline.set(key.frame, pose);
    }
    return [...timeline.values()];
  }, [keyframes]);
  const time = frame - Math.max(0, lagFrames);
  const next = poses.findIndex((pose) => pose.frame > time);
  const to = poses[next] ?? poses[poses.length - 1] ?? neutralCamera;
  const from = poses[next - 1] ?? to;
  const t =
    from === to ? 0 : cameraEasing[to.easing]((time - from.frame) / (to.frame - from.frame));
  const mix = (a: number, b: number) => a + (b - a) * t;
  let x = mix(from.x, to.x);
  let y = mix(from.y, to.y);
  // Impact timing stays locked to the shot even when tracking trails the subject.
  for (const { startFrame, durationFrames, amplitudePx, frequencyHz = 9 } of shakes) {
    const age = frame - startFrame;
    if (age < 0 || age >= durationFrames) continue;
    const amplitude = amplitudePx * (1 - age / durationFrames) ** 2;
    const phase = (2 * Math.PI * frequencyHz * age) / fps;
    x += amplitude * Math.cos(phase + startFrame * 2.4);
    y += amplitude * Math.sin(phase * 1.37 + startFrame * 1.7 + 0.6);
  }
  return (
    <AbsoluteFill style={{ overflow: "hidden" }}>
      <AbsoluteFill
        style={{
          transform: `translate3d(${x}px, ${y}px, 0) rotate(${mix(from.rotateDeg, to.rotateDeg)}deg) scale(${mix(from.zoom, to.zoom)})`,
        }}
      >
        {children}
      </AbsoluteFill>
    </AbsoluteFill>
  );
}

export function MicroBreath({
  frequencyHz = 1.25,
  scaleAmplitude = 0.012,
  floatPx = 3,
  phaseRad = 0,
  children,
}: {
  frequencyHz?: number;
  scaleAmplitude?: number;
  floatPx?: number;
  phaseRad?: number;
  children: ReactNode;
}) {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const phase = (2 * Math.PI * frequencyHz * frame) / fps + phaseRad;
  const zoom = 1 + scaleAmplitude * Math.sin(phase);
  const y = -floatPx * useStageScale() * Math.sin(phase - Math.PI / 4);
  return (
    <div
      style={{
        height: "100%",
        transform: `translateY(${y}px) scale(${zoom})`,
        transformOrigin: "50% 80%",
      }}
    >
      {children}
    </div>
  );
}

export function SpotlightFreeze({
  triggerFrame,
  durationFrames = 24,
  flashFrames = 3,
  focusXPct = 50,
  focusYPct = 50,
  radiusPct = 32,
  dimOpacity = 0.72,
  flashColor = "#ffffff",
}: {
  triggerFrame: number;
  durationFrames?: number;
  flashFrames?: number;
  focusXPct?: number;
  focusYPct?: number;
  radiusPct?: number;
  dimOpacity?: number;
  flashColor?: string;
}) {
  const age = useCurrentFrame() - triggerFrame;
  const { width, height } = useVideoConfig();
  if (age < 0 || age >= durationFrames) return null;
  const flash = Math.min(3, Math.max(0, Math.round(flashFrames)));
  const x = clamp01(focusXPct / 100) * 100;
  const y = clamp01(focusYPct / 100) * 100;
  // An explicit short-edge radius keeps the spotlight circular in portrait and landscape.
  const radius = (Math.min(width, height) * Math.min(80, Math.max(10, radiusPct))) / 100;
  const dim = Math.min(0.92, Math.max(0, dimOpacity));
  return (
    <AbsoluteFill
      aria-hidden
      style={{
        pointerEvents: "none",
        background: `radial-gradient(circle ${radius}px at ${x}% ${y}%, transparent 55%, rgba(0,0,0,${dim}) 100%)`,
      }}
    >
      {age < flash && <AbsoluteFill style={{ background: flashColor, opacity: 1 - age / flash }} />}
    </AbsoluteFill>
  );
}

export function TextureOverlay({
  preset = "film_grain",
  opacity,
  tint,
  animateStepFrames = preset === "film_grain" ? 2 : 0,
}: {
  preset?: "film_grain" | "papyrus" | "rice_paper" | "vignette" | "warm_sweep";
  opacity?: number;
  tint?: string;
  animateStepFrames?: number;
}) {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const filterId = useId();
  const vignette = preset === "vignette";
  const sweep = preset === "warm_sweep";
  const grain = preset === "film_grain";
  const papyrus = preset === "papyrus";
  const step = Math.round(animateStepFrames);
  const seed = step > 0 ? 1 + Math.floor(frame / step) : 1;
  const center = 50 + 32 * Math.sin((frame / fps) * 0.65);
  const background = vignette
    ? `radial-gradient(ellipse closest-side, transparent 52%, ${tint ?? "#150e12"} 145%)`
    : sweep
      ? `linear-gradient(115deg, transparent ${center - 35}%, ${tint ?? "#ffcf89"} ${center}%, transparent ${center + 35}%)`
      : undefined;
  return (
    <AbsoluteFill
      aria-hidden
      style={{
        pointerEvents: "none",
        opacity: clamp01(opacity ?? (vignette ? 0.55 : sweep ? 0.32 : 0.18)),
        mixBlendMode: grain ? "overlay" : sweep ? "soft-light" : "multiply",
        background,
      }}
    >
      {!background && (
        <svg width="100%" height="100%" aria-hidden="true">
          <defs>
            <filter
              id={filterId}
              x="0"
              y="0"
              width="100%"
              height="100%"
              colorInterpolationFilters="sRGB"
            >
              <feTurbulence
                type="fractalNoise"
                baseFrequency={grain ? "0.78" : papyrus ? "0.025 0.38" : "0.29 0.16"}
                numOctaves={grain ? 1 : 3}
                seed={seed}
              />
              <feColorMatrix type="saturate" values="0" />
              <feComponentTransfer>
                <feFuncA type="linear" slope="0" intercept="1" />
              </feComponentTransfer>
              <feBlend in2="SourceGraphic" mode="multiply" />
            </filter>
          </defs>
          <rect
            width="100%"
            height="100%"
            fill={tint ?? (grain ? "#ffffff" : papyrus ? "#e8bd83" : "#fff9eb")}
            filter={`url(#${filterId})`}
          />
        </svg>
      )}
    </AbsoluteFill>
  );
}

export function DiegeticLabel({
  text,
  sublabel,
  xPct,
  yPct,
  startFrame = 0,
  endFrame,
  color = "#fffaf0",
  accentColor = "#ffcf89",
  align = "center",
  showPointer = false,
  pointerDirection = "down",
  fontFamily,
}: {
  text: string;
  sublabel?: string;
  xPct: number;
  yPct: number;
  startFrame?: number;
  endFrame?: number;
  color?: string;
  accentColor?: string;
  align?: "left" | "center" | "right";
  showPointer?: boolean;
  pointerDirection?: "down" | "left" | "right";
  fontFamily?: string;
}) {
  const frame = useCurrentFrame();
  const { fps, durationInFrames } = useVideoConfig();
  const scale = useStageScale();
  const end = endFrame ?? durationInFrames;
  if (frame < startFrame || frame >= end) return null;
  // Mirror the entrance at the exclusive end, shortening the spring for brief callouts.
  const progress = clamp01(
    spring({
      frame: Math.min(frame - startFrame + 1, end - frame),
      fps,
      config: { damping: 18, stiffness: 180 },
      durationInFrames: Math.max(
        1,
        Math.min(Math.round(fps * 0.5), Math.floor((end - startFrame) / 2)),
      ),
    }),
  );
  const anchor = align === "left" ? 0 : align === "right" ? 100 : 50;
  const down = pointerDirection === "down";
  const left = pointerDirection === "left";
  return (
    <div
      style={{
        position: "absolute",
        pointerEvents: "none",
        left: `${clamp01(xPct / 100) * 100}%`,
        top: `${clamp01(yPct / 100) * 100}%`,
        transform: `translate(-${anchor}%, -50%) translateY(${(1 - progress) * 0.35}em)`,
        opacity: progress,
        color,
        fontFamily,
        fontSize: 46 * scale,
        lineHeight: 1.2,
        fontWeight: 700,
        textAlign: align,
        textShadow: "0 0.04em 0.08em #000b, 0 0 0.24em #0008",
        whiteSpace: "nowrap",
      }}
    >
      {text}
      {sublabel && (
        <div
          style={{ color: accentColor, fontSize: "0.52em", fontWeight: 500, marginTop: "0.25em" }}
        >
          {sublabel}
        </div>
      )}
      {showPointer && (
        <svg
          aria-hidden="true"
          viewBox="0 0 64 12"
          width={64 * scale}
          height={12 * scale}
          style={{
            position: "absolute",
            left: down ? `${anchor}%` : left ? "0%" : "100%",
            top: down ? "100%" : "50%",
            transformOrigin: "left center",
            transform: `translateY(-50%) rotate(${down ? 90 : left ? 180 : 0}deg)`,
          }}
        >
          <line x1="8" y1="6" x2="58" y2="6" stroke={accentColor} strokeWidth="1.5" />
          <circle cx="58" cy="6" r="3.5" fill={accentColor} />
        </svg>
      )}
    </div>
  );
}

export function SvgPathDraw({
  d,
  viewBox = "0 0 100 100",
  stroke = "currentColor",
  strokeWidth = 2,
  delay = 0,
  durationInFrames,
  width = "100%",
  height = "100%",
}: {
  d: string;
  viewBox?: string;
  stroke?: string;
  strokeWidth?: number;
  delay?: number;
  durationInFrames?: number;
  width?: number | string;
  height?: number | string;
}) {
  const frame = useCurrentFrame() - delay;
  const config = useVideoConfig();
  const duration = durationInFrames ?? Math.min(config.fps, config.durationInFrames - delay);
  const progress = duration <= 1 ? Number(frame >= 0) : clamp01(frame / (duration - 1));
  // A unit path length avoids DOM measurement and supports arbitrary authored curves.
  return (
    <svg aria-hidden="true" viewBox={viewBox} width={width} height={height} fill="none">
      <path
        d={d}
        pathLength={1}
        stroke={stroke}
        strokeWidth={strokeWidth}
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeDasharray={1}
        strokeDashoffset={1 - progress}
        opacity={progress === 0 ? 0 : 1}
      />
    </svg>
  );
}

export function AmbientBackdrop({
  theme,
  accentColor = theme.accent,
  showGrid = true,
}: {
  theme: ThemeTokens;
  accentColor?: string;
  showGrid?: boolean;
}) {
  const cell = Math.round(48 * useStageScale());
  return (
    <AbsoluteFill aria-hidden style={{ pointerEvents: "none", background: theme.bg }}>
      <AbsoluteFill
        style={{
          background: `radial-gradient(ellipse at 85% 10%, ${accentColor}, transparent 60%), radial-gradient(ellipse at 8% 90%, ${theme.accentSoft}, transparent 55%)`,
          opacity: 0.2,
        }}
      />
      {showGrid && (
        <AbsoluteFill
          style={{
            backgroundImage: `linear-gradient(${theme.gridColor} 1px, transparent 1px), linear-gradient(90deg, ${theme.gridColor} 1px, transparent 1px)`,
            backgroundSize: `${cell}px ${cell}px`,
          }}
        />
      )}
    </AbsoluteFill>
  );
}

function decodeSvgDataUri(src: string): string | undefined {
  const match = /^data:image\/svg\+xml([^,]*),(.*)$/is.exec(src);
  if (!match) return undefined;
  const meta = match[1] ?? "";
  const payload = match[2] ?? "";
  try {
    if (/;base64/i.test(meta)) {
      const binary = atob(payload.replace(/\s+/g, ""));
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
      }
      return new TextDecoder("utf-8").decode(bytes);
    }
    return decodeURIComponent(payload);
  } catch {
    return undefined;
  }
}

function resolveBlueprintSrc(
  src: string | undefined,
  stripLightBackground: boolean,
): string | null {
  if (!src) return null;
  if (/^data:image\/svg\+xml(?:;[^,]*)?,./i.test(src)) {
    if (!stripLightBackground) return src;
    const decoded = decodeSvgDataUri(src);
    if (!decoded) return src;
    const cleaned = stripOpaqueLightSvgBackgrounds(decoded);
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(cleaned)}`;
  }
  if (/^(?:https?:\/\/|\/(?:api|media)\/)/i.test(src)) {
    return src;
  }
  return null;
}

export function BlueprintOverlay({
  src,
  opacity = 0.35,
  tintColor,
  stripLightBackground = true,
}: {
  src?: string;
  opacity?: number;
  tintColor?: string;
  stripLightBackground?: boolean;
}) {
  const filterId = useId();
  const resolvedSrc = useMemo(
    () => resolveBlueprintSrc(src, stripLightBackground),
    [src, stripLightBackground],
  );
  if (!resolvedSrc) return null;
  // Load through Remotion's image barrier. Tint via source alpha without injecting SVG markup.
  return (
    <AbsoluteFill aria-hidden style={{ pointerEvents: "none", opacity: clamp01(opacity) }}>
      {tintColor && (
        <svg aria-hidden="true" width={0} height={0} style={{ position: "absolute" }}>
          <defs>
            <filter id={filterId} colorInterpolationFilters="sRGB">
              <feFlood floodColor={tintColor} />
              <feComposite in2="SourceAlpha" operator="in" />
            </filter>
          </defs>
        </svg>
      )}
      <Img
        alt=""
        src={resolvedSrc}
        style={{
          width: "100%",
          height: "100%",
          objectFit: "contain",
          filter: tintColor ? `url(#${filterId})` : undefined,
        }}
      />
    </AbsoluteFill>
  );
}

export function MotionStage({
  theme,
  padding = 72,
  children,
}: {
  theme: ThemeTokens;
  padding?: number;
  children: ReactNode;
}) {
  const scale = useStageScale();
  return (
    <AbsoluteFill
      style={{
        boxSizing: "border-box",
        overflow: "hidden",
        justifyContent: "center",
        padding: padding * scale,
        color: theme.text,
        fontFamily: theme.fontSans,
        fontSize: 32 * scale,
        overflowWrap: "anywhere",
      }}
    >
      {children}
    </AbsoluteFill>
  );
}

export interface OrbitBody {
  label: string;
  angleDeg?: number;
  radius?: number;
  color?: string;
  speedDegPerFrame?: number;
  orbitCyclesPerShot?: number;
}

export interface OrbitDiagramProps {
  theme: ThemeTokens;
  bodies: OrbitBody[];
  centerLabel?: string;
  axialTiltDeg?: number;
  showAngle?: boolean;
  showTicks?: boolean;
  eccentricity?: number;
  orbitCyclesPerShot?: number;
  speedDegPerFrame?: number;
  durationInFrames?: number;
}

export function OrbitDiagram({
  theme,
  bodies,
  centerLabel = "",
  axialTiltDeg,
  showAngle = false,
  showTicks = false,
  eccentricity = 0.8,
  orbitCyclesPerShot = 0.75,
  speedDegPerFrame,
  durationInFrames,
}: OrbitDiagramProps) {
  const frame = useCurrentFrame();
  const { durationInFrames: sequenceDuration } = useVideoConfig();
  const gradientId = useId();
  const cx = 400;
  const cy = 300;
  const rx = 244;
  // Eccentricity is zero for a circle. The viewport includes space for guides and labels.
  const ry = rx * Math.sqrt(1 - Math.min(0.97, Math.abs(eccentricity)) ** 2);
  const shotFrames = Math.max(1, (durationInFrames ?? sequenceDuration) - 1);
  const position = (degrees: number, offset = 0) => {
    const angle = (degrees * Math.PI) / 180;
    return [cx + (rx + offset) * Math.cos(angle), cy + (ry + offset) * Math.sin(angle)] as const;
  };
  const orbiting = bodies.map((body, index) => {
    const cycles = body.orbitCyclesPerShot ?? orbitCyclesPerShot;
    const bodySpeed = body.speedDegPerFrame ?? speedDegPerFrame ?? (cycles * 360) / shotFrames;
    const angle = (body.angleDeg ?? (index * 360) / bodies.length) + frame * bodySpeed;
    return { ...body, angle, point: position(angle) };
  });
  const first = orbiting[0];
  const arcAngle = first ? ((first.angle % 360) + 360) % 360 : 0;
  const [arcX, arcY] = position(arcAngle);
  const arcScale = 0.31;
  const axis = ((axialTiltDeg ?? 0) * Math.PI) / 180;
  const axisX = 72 * Math.sin(axis);
  const axisY = 72 * Math.cos(axis);
  return (
    <svg
      role="img"
      viewBox="0 0 800 600"
      style={{ width: "100%", height: "100%", display: "block", fontFamily: theme.fontSans }}
    >
      <title>{centerLabel ? `Orbital diagram around ${centerLabel}` : "Orbital diagram"}</title>
      <defs>
        <radialGradient id={gradientId} cx="36%" cy="30%" r="70%">
          <stop stopColor={theme.text} />
          <stop offset="0.48" stopColor={theme.accent} />
          <stop offset="1" stopColor={theme.accentSoft} />
        </radialGradient>
      </defs>
      <ellipse cx={cx} cy={cy} rx={rx} ry={ry} fill="none" stroke={theme.border} strokeWidth={2} />
      {showTicks &&
        Array.from({ length: 12 }, (_, index) => {
          const [x1, y1] = position(index * 30, -5);
          const [x2, y2] = position(index * 30, 5);
          return <line key={index} x1={x1} x2={x2} y1={y1} y2={y2} stroke={theme.textMuted} />;
        })}
      {showAngle && first && (
        <g stroke={theme.accent} fill="none" strokeWidth={1.5}>
          <path
            d={`M${cx + rx * arcScale} ${cy} A${rx * arcScale} ${ry * arcScale} 0 ${arcAngle > 180 ? 1 : 0} 1 ${cx + (arcX - cx) * arcScale} ${cy + (arcY - cy) * arcScale}`}
          />
          <path
            opacity={0.45}
            strokeDasharray="4 5"
            d={`M${cx + rx} ${cy} H${cx} L${arcX} ${arcY}`}
          />
          <text
            x={cx + rx * arcScale + 14}
            y={cy - 10}
            stroke="none"
            fill={theme.accent}
            fontFamily={theme.fontMono}
            fontSize={17}
          >
            {Math.floor(arcAngle)}°
          </text>
        </g>
      )}
      <circle cx={cx} cy={cy} r={29} fill={`url(#${gradientId})`} />
      {axialTiltDeg !== undefined && (
        <line
          x1={cx - axisX}
          y1={cy + axisY}
          x2={cx + axisX}
          y2={cy - axisY}
          stroke={theme.text}
          strokeDasharray="5 5"
          opacity={0.8}
        />
      )}
      {centerLabel && (
        <text x={cx} y={cy + 57} fill={theme.text} fontSize={21} textAnchor="middle">
          {centerLabel}
        </text>
      )}
      {orbiting.map(({ label, point: [x, y], radius = 11, color = theme.accent }, index) => {
        return (
          <g key={`${label}-${index}`}>
            <circle cx={x} cy={y} r={radius + 5} fill="none" stroke={color} opacity={0.45} />
            <circle cx={x} cy={y} r={radius} fill={color} />
            <text
              x={x}
              y={y - radius - 12}
              textAnchor="middle"
              fill={theme.text}
              fontSize={20}
              style={{ paintOrder: "stroke" }}
              stroke={theme.bg}
              strokeWidth={3}
            >
              {label}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

export interface MetricCompareItem {
  label: string;
  value: number;
  highlight?: boolean;
  delta?: string;
}

export interface MetricCompareBarProps {
  theme: ThemeTokens;
  items: MetricCompareItem[];
  unit?: string;
  target?: number;
  durationInFrames?: number;
}

export function MetricCompareBar({
  theme,
  items,
  unit = "",
  target,
  durationInFrames,
}: MetricCompareBarProps) {
  const frame = useCurrentFrame();
  const { fps, durationInFrames: sequenceDuration } = useVideoConfig();
  const scale = useStageScale();
  const visible = items.slice(0, 8);
  const values = visible.map(({ value }) => value);
  const min = Math.min(0, ...values, target ?? 0);
  const max = Math.max(0, ...values, target ?? 0);
  const percent = (value: number) => (100 * (value - min)) / (max - min || 1);
  const zero = percent(0);
  const duration = durationInFrames ?? sequenceDuration;
  const gap = Math.min(0.07 * fps, (duration * 0.25) / Math.max(1, visible.length - 1));
  return (
    <div
      style={{
        display: "grid",
        gap: (visible.length > 5 ? 13 : 24) * scale,
        fontFamily: theme.fontSans,
        color: theme.text,
      }}
    >
      {target !== undefined && (
        <div
          style={{
            textAlign: "right",
            color: theme.textMuted,
            fontSize: 18 * scale,
            fontFamily: theme.fontMono,
          }}
        >
          Target {target}
          {unit}
        </div>
      )}
      {visible.map(({ label, value, highlight, delta }, index) => {
        const progress = clamp01(
          spring({
            frame,
            fps,
            delay: Math.round(gap * index),
            durationInFrames: Math.max(2, Math.round(Math.min(fps, duration * 0.65))),
            config: { damping: 20, stiffness: 105 },
          }),
        );
        const end = percent(value * progress);
        const color = highlight ? theme.accent : theme.textMuted;
        return (
          <div key={`${label}-${index}`}>
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "baseline",
                gap: 12 * scale,
                marginBottom: 7 * scale,
                fontSize: 23 * scale,
              }}
            >
              <span style={{ fontWeight: highlight ? 750 : 550 }}>{label}</span>
              <span
                style={{ color, fontFamily: theme.fontMono, fontWeight: 700, textAlign: "right" }}
              >
                {value}
                {unit}
                {delta && (
                  <span
                    style={{ color: theme.textMuted, fontSize: "0.77em", marginLeft: "0.65em" }}
                  >
                    {delta}
                  </span>
                )}
              </span>
            </div>
            <div
              style={{
                position: "relative",
                height: (visible.length > 5 ? 9 : 15) * scale,
                borderRadius: 4 * scale,
                background: theme.surfaceMuted,
              }}
            >
              <div
                style={{
                  position: "absolute",
                  left: `${Math.min(zero, end)}%`,
                  width: `${Math.abs(end - zero)}%`,
                  height: "100%",
                  borderRadius: "inherit",
                  background: color,
                }}
              />
              {target !== undefined && (
                <div
                  style={{
                    position: "absolute",
                    left: `${percent(target)}%`,
                    insetBlock: -3 * scale,
                    borderLeft: `2px solid ${theme.text}`,
                    opacity: 0.72,
                  }}
                />
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}

export interface TimelineMilestone {
  year: string;
  label: string;
  detail?: string;
  highlight?: boolean;
}

export interface TimelineTrackProps {
  theme: ThemeTokens;
  items: TimelineMilestone[];
  durationInFrames?: number;
}

export function TimelineTrack({ theme, items, durationInFrames }: TimelineTrackProps) {
  const frame = useCurrentFrame();
  const { width, height, fps, durationInFrames: sequenceDuration } = useVideoConfig();
  const scale = useStageScale();
  const duration = durationInFrames ?? sequenceDuration;
  const travel = Math.max(1, Math.min(duration * 0.7, fps * 2.5));
  const progress = clamp01(frame / travel);
  const inset = 50 / Math.max(1, items.length);
  const compact = width / height < 1.15;
  if (items.length === 0) return null;
  return (
    <div
      style={{
        position: "relative",
        color: theme.text,
        fontFamily: theme.fontSans,
        textAlign: "center",
      }}
    >
      <div
        style={{
          position: "absolute",
          left: `${inset}%`,
          right: `${inset}%`,
          top: 7 * scale,
          height: 2 * scale,
          background: theme.border,
        }}
      >
        <div
          style={{
            width: `${progress * 100}%`,
            height: "100%",
            background: theme.accent,
            boxShadow: `0 0 ${10 * scale}px ${theme.accent}`,
          }}
        />
      </div>
      <div
        style={{ display: "grid", gridTemplateColumns: `repeat(${items.length}, minmax(0, 1fr))` }}
      >
        {items.map(({ year, label, detail, highlight }, index) => {
          const delay = (travel * index) / Math.max(1, items.length - 1);
          const reveal = Easing.out(Easing.cubic)(
            clamp01((frame - delay) / Math.max(1, Math.min(duration * 0.24, fps * 0.26))),
          );
          const color = highlight ? theme.accent : theme.text;
          return (
            <div
              key={`${year}-${index}`}
              style={{
                position: "relative",
                paddingInline: (compact ? 7 : 18) * scale,
                overflowWrap: "anywhere",
              }}
            >
              <div
                style={{
                  boxSizing: "border-box",
                  width: 16 * scale,
                  height: 16 * scale,
                  margin: "0 auto",
                  border: `${2 * scale}px solid ${reveal > 0 ? color : theme.border}`,
                  borderRadius: "50%",
                  background: reveal > 0 ? color : theme.surface,
                }}
              />
              <div
                style={{
                  opacity: reveal,
                  transform: `translateY(${(1 - reveal) * 15 * scale}px)`,
                  paddingTop: (compact ? 18 : 27) * scale,
                }}
              >
                <div
                  style={{
                    fontFamily: theme.fontMono,
                    color,
                    fontWeight: 750,
                    fontSize: (compact ? 23 : 33) * scale,
                  }}
                >
                  {year}
                </div>
                <div
                  style={{
                    fontWeight: 700,
                    fontSize: (compact ? 18 : 26) * scale,
                    marginTop: 8 * scale,
                  }}
                >
                  {label}
                </div>
                {detail && (
                  <div
                    style={{
                      fontSize: (compact ? 15 : 19) * scale,
                      lineHeight: 1.35,
                      marginTop: 8 * scale,
                      color: theme.textMuted,
                    }}
                  >
                    {detail}
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

export interface RuleMatrixRow {
  label: string;
  cells: string[];
  status?: "pass" | "warn" | "fail" | "accent";
}

export interface RuleMatrixCardProps {
  theme: ThemeTokens;
  title: string;
  subtitle?: string;
  columns: string[];
  rows: RuleMatrixRow[];
  durationInFrames?: number;
}

export function RuleMatrixCard({
  theme,
  title,
  subtitle,
  columns,
  rows,
  durationInFrames,
}: RuleMatrixCardProps) {
  const frame = useCurrentFrame();
  const { fps, width, height, durationInFrames: sequenceDuration } = useVideoConfig();
  const scale = useStageScale();
  const duration = durationInFrames ?? sequenceDuration;
  const statusColor = {
    pass: theme.success,
    warn: theme.warning,
    fail: "#ed756e",
    accent: theme.accent,
  };
  const statusLabel = { pass: "Pass", warn: "Review", fail: "Fail", accent: "Key" };
  const compact = width / height < 1.15 || rows.length > 5;
  const inset = (compact ? 20 : 34) * scale;
  const cell: CSSProperties = {
    padding: `${(compact ? 12 : 17) * scale}px ${8 * scale}px`,
    textAlign: "left",
    overflowWrap: "anywhere",
  };
  return (
    <div
      style={{
        overflow: "hidden",
        border: `1px solid ${theme.border}`,
        borderRadius: 18 * scale,
        background: theme.surface,
        color: theme.text,
        fontFamily: theme.fontSans,
      }}
    >
      <div style={{ padding: inset, borderBottom: `1px solid ${theme.border}` }}>
        <h2
          style={{
            margin: 0,
            fontFamily: theme.fontDisplay,
            fontSize: (compact ? 44 : 57) * scale,
            lineHeight: 1.08,
          }}
        >
          {title}
        </h2>
        {subtitle && (
          <div style={{ marginTop: 8 * scale, color: theme.textMuted, fontSize: 22 * scale }}>
            {subtitle}
          </div>
        )}
      </div>
      <div style={{ paddingInline: inset }}>
        <table
          aria-label={title}
          style={{
            width: "100%",
            tableLayout: "fixed",
            borderCollapse: "collapse",
            fontSize: (compact ? 20 : 25) * scale,
          }}
        >
          <thead>
            <tr style={{ color: theme.textMuted }}>
              <th scope="col" style={{ ...cell, width: "28%" }}>
                Rule
              </th>
              {columns.map((column, index) => (
                <th key={`${column}-${index}`} scope="col" style={cell}>
                  {column}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map(({ label, cells, status }, index) => {
              const delay =
                index * Math.min(fps * 0.1, (duration * 0.48) / Math.max(1, rows.length - 1));
              const reveal = Easing.out(Easing.cubic)(
                clamp01((frame - delay) / Math.max(1, Math.min(fps * 0.27, duration * 0.48))),
              );
              return (
                <tr
                  key={`${label}-${index}`}
                  style={{
                    borderTop: `1px solid ${theme.border}`,
                    opacity: reveal,
                    transform: `translateY(${(1 - reveal) * 9 * scale}px)`,
                  }}
                >
                  <th scope="row" style={{ ...cell, fontWeight: 700 }}>
                    {label}
                    {status && (
                      <span
                        style={{
                          display: "table",
                          marginTop: 5 * scale,
                          border: `1px solid ${statusColor[status]}`,
                          color: statusColor[status],
                          borderRadius: 4 * scale,
                          padding: `${2 * scale}px ${6 * scale}px`,
                          fontSize: "0.65em",
                          lineHeight: 1,
                        }}
                      >
                        {statusLabel[status]}
                      </span>
                    )}
                  </th>
                  {columns.map((column, columnIndex) => (
                    <td key={`${column}-${columnIndex}`} style={cell}>
                      {cells[columnIndex]}
                    </td>
                  ))}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export interface VolumetricLightBloomProps {
  xPct?: number;
  yPct?: number;
  radiusPct?: number;
  color?: string;
  secondaryColor?: string;
  intensity?: number;
  rays?: number;
  breathHz?: number;
}

export function VolumetricLightBloom({
  xPct = 50,
  yPct = 30,
  radiusPct = 55,
  color = "#9dc8ff",
  secondaryColor = color,
  intensity = 0.32,
  rays = 0,
  breathHz = 0.25,
}: VolumetricLightBloomProps) {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const radius = Math.max(0, radiusPct);
  const breath = 1 - 0.16 * Math.sin((Math.PI * frame * breathHz) / fps) ** 2;
  const rayCount = Math.max(0, Math.min(20, Math.floor(rays)));
  const rayLayer = Array.from({ length: rayCount }, (_, index) => {
    const angle = 106 + (index * 65) / Math.max(1, rayCount - 1);
    const spread = 1.5 + (index % 3) * 0.9;
    return `conic-gradient(from ${angle}deg at ${xPct}% ${yPct}%, transparent, ${secondaryColor} ${spread}deg, transparent ${spread * 2}deg)`;
  }).join(", ");
  return (
    <AbsoluteFill
      aria-hidden
      style={{
        pointerEvents: "none",
        mixBlendMode: "screen",
        opacity: clamp01(intensity * breath),
        overflow: "hidden",
      }}
    >
      <AbsoluteFill
        style={{
          backgroundImage: `radial-gradient(ellipse ${radius}% ${radius}% at ${xPct}% ${yPct}%, ${color}, transparent 100%)`,
        }}
      />
      {rayCount > 0 && (
        <AbsoluteFill
          style={{
            backgroundImage: rayLayer,
            opacity: 0.58,
            maskImage: `radial-gradient(ellipse ${radius * 1.8}% ${radius * 1.8}% at ${xPct}% ${yPct}%, black, transparent 100%)`,
          }}
        />
      )}
    </AbsoluteFill>
  );
}

const particlePresets = {
  dust: { color: "#f6ead7", driftX: 1.4, driftY: -1.8, sway: 3, shimmer: 0.25, glow: 0 },
  embers: { color: "#ffab63", driftX: 3, driftY: -12, sway: 4, shimmer: 0.6, glow: 3 },
  fireflies: { color: "#e2ff99", driftX: 1, driftY: -1, sway: 7, shimmer: 0.85, glow: 5 },
  snow: { color: "#eef7ff", driftX: 0.9, driftY: 9, sway: 5, shimmer: 0.1, glow: 0 },
} as const;

export interface AtmosphericParticlesProps {
  count?: number;
  preset?: keyof typeof particlePresets;
  color?: string;
  opacity?: number;
  speed?: number;
  sizeRange?: [number, number];
  seed?: number;
}

export function AtmosphericParticles({
  count = 36,
  preset = "dust",
  color = particlePresets[preset].color,
  opacity = 0.6,
  speed = 1,
  sizeRange = [1, 4],
  seed = 0,
}: AtmosphericParticlesProps) {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const scale = useStageScale();
  const { driftX, driftY, sway, shimmer, glow } = particlePresets[preset];
  const time = (frame / fps) * speed;
  const wrap = (value: number) => value - Math.floor(value / 110) * 110 - 5;
  const particles = useMemo(
    () =>
      Array.from({ length: Math.min(400, Math.max(0, Math.floor(count))) }, (_, index) => {
        const sample = (channel: number) => {
          const value =
            Math.sin((index + 1) * 78.233 + channel * 12.9898 + seed * 31.137) * 43758.5453;
          return value - Math.floor(value);
        };
        return {
          x: 110 * sample(1),
          y: 110 * sample(2),
          phase: sample(3) * 2 * Math.PI,
          rate: 0.5 + sample(4),
          size: sample(5),
          alpha: 0.3 + 0.7 * sample(6),
        };
      }),
    [count, seed],
  );
  return (
    <AbsoluteFill aria-hidden style={{ pointerEvents: "none", overflow: "hidden" }}>
      {particles.map(({ x, y, phase, rate, size, alpha }, index) => {
        const left = wrap(x + time * rate * driftX + Math.sin(time * rate + phase) * sway);
        const top = wrap(y + time * rate * driftY + Math.cos(time * rate + phase) * sway * 0.35);
        const diameter = Math.max(0, sizeRange[0] + (sizeRange[1] - sizeRange[0]) * size) * scale;
        return (
          <span
            key={index}
            style={{
              position: "absolute",
              left: `${left}%`,
              top: `${top}%`,
              width: diameter,
              height: diameter,
              borderRadius: "50%",
              background: color,
              opacity: clamp01(
                opacity * alpha * (1 - shimmer * Math.sin(time * rate + phase) ** 2),
              ),
              boxShadow: glow ? `0 0 ${glow * scale}px ${color}` : undefined,
            }}
          />
        );
      })}
    </AbsoluteFill>
  );
}

export interface ProceduralBorderFrameProps {
  style?: "mosaic_gold" | "manuscript" | "cinema_letterbox" | "editorial_rule";
  accentColor?: string;
  secondaryColor?: string;
  borderPx?: number;
  opacity?: number;
}

export function ProceduralBorderFrame({
  style = "editorial_rule",
  accentColor = style === "cinema_letterbox" ? "#060608" : "#d2a356",
  secondaryColor = "#745335",
  borderPx = style === "cinema_letterbox" ? 70 : 14,
  opacity = 1,
}: ProceduralBorderFrameProps) {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const scale = useStageScale();
  const thickness = Math.max(0, borderPx * scale);
  let frameStyle: CSSProperties;
  switch (style) {
    case "mosaic_gold":
      frameStyle = {
        border: `${thickness}px solid`,
        borderImage: `repeating-linear-gradient(45deg, ${accentColor} 0 ${thickness}px, ${secondaryColor} ${thickness}px ${thickness * 1.8}px) 1`,
        boxShadow: `inset 0 0 ${thickness}px ${secondaryColor}`,
      };
      break;
    case "manuscript":
      frameStyle = {
        border: `${thickness}px double ${accentColor}`,
        boxShadow: `inset 0 0 0 ${thickness * 0.2}px ${secondaryColor}`,
        margin: `${thickness * 0.55}px`,
      };
      break;
    case "cinema_letterbox":
      frameStyle = { borderBlock: `${thickness}px solid ${accentColor}` };
      break;
    case "editorial_rule":
      frameStyle = {
        border: `${thickness * 0.2}px solid ${secondaryColor}`,
        borderBlockColor: accentColor,
        margin: `${thickness}px`,
      };
      break;
  }
  return (
    <AbsoluteFill
      aria-hidden
      style={{
        ...frameStyle,
        pointerEvents: "none",
        boxSizing: "border-box",
        opacity: clamp01(opacity) * Easing.out(Easing.cubic)(clamp01(frame / (fps * 0.24))),
      }}
    />
  );
}

export * from "./cameraRigs.js";
export {
  type CinemaLetterboxAspect,
  type CinemaPanCropSpec,
  computeAudioSilenceGain,
  computeFrameEnvelopeOpacity,
  computeLetterboxBarPx,
  computePanCropTransform,
} from "./cinemaPost.js";
export {
  computeRevealIgnitionPulse,
  computeRevealLayerOpacity,
  computeSdfSweepClipPath,
  easeOutExpo,
  isNonTrivialRevealLayer,
  LayeredRevealStage,
  type LayeredRevealStageProps,
} from "./LayeredRevealStage.js";
export {
  BeatImpactStack,
  type BeatImpactStackProps,
  KineticLyricStage,
  type KineticLyricStageProps,
  MV_BUILTIN_SHADERS,
  type MvBuiltinShaderId,
  UnifiedLookLayer,
  type UnifiedLookLayerProps,
  WebGLShaderLayer,
  type WebGLShaderLayerProps,
} from "./mvPrimitives.js";
export {
  BeatChoreographyStage,
  type BeatChoreographyStageProps,
  type EditorialKineticMode,
  EditorialKineticStage,
  type EditorialKineticStageProps,
  GENERATIVE_WORLD_SHADERS,
  GenerativeWorldShader,
  type GenerativeWorldShaderId,
  type GenerativeWorldShaderProps,
  MorphingVectorStage,
  type MorphingVectorStageProps,
  type MorphShapeKind,
  type Procedural3DPreset,
  Procedural3DStage,
  type Procedural3DStageProps,
  type ProceduralCanvasDrawState,
  type ProceduralCanvasPreset,
  ProceduralCanvasStage,
  type ProceduralCanvasStageProps,
  type ShotPhaseEasing,
  type ShotPhaseItemState,
  type ShotPhaseSpec,
  type ShotPhaseState,
  useShotPhases,
} from "./proceduralMotion.js";
export {
  type CinematicFramingKind,
  CinematicFramingMask,
  type CinematicFramingMaskProps,
  createProceduralTexturePattern,
  type DepthCanvasLayerSpec,
  DiegeticStoryHud,
  type DiegeticStoryHudKind,
  type DiegeticStoryHudProps,
  type DiegeticStoryHudVariant,
  type DrawParticleGlyphsOptions,
  drawParticleGlyphs,
  drawProceduralTransitionMask,
  type GlyphParticlePoint,
  LayeredDepthCanvas,
  type LayeredDepthCanvasProps,
  type LayeredDepthEnv,
  MorphPath2D,
  type MorphPath2DProps,
  ProceduralCamera2D,
  type ProceduralCamera2DProps,
  type ProceduralTextureKind,
  type ProceduralTextureOptions,
  type ProceduralTransitionMaskKind,
  type ProceduralTransitionMaskOptions,
  type SampleGlyphParticlesOptions,
  sampleGlyphParticles,
} from "./proceduralTheater.js";
