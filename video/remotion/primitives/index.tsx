/** Frame-driven motion shared by template shots and custom shot modules. */
import { type ReactNode, useId, useMemo } from "react";
import { AbsoluteFill, Easing, Img, spring, useCurrentFrame, useVideoConfig } from "remotion";
import { stripOpaqueLightSvgBackgrounds } from "../../contracts/index.js";
import type { ThemeTokens } from "../themes.js";

export type { ThemeTokens };
export { stripOpaqueLightSvgBackgrounds };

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
    summary: "Pulse from zero to intensity with the first beat on frame zero.",
    propsHint: "bpm?: number, intensity?: number",
    example: "const scale = 1 + useBeatPulse(120, 0.04);",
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

export function useBeatPulse(bpm = 120, intensity = 1): number {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  if (bpm <= 0 || intensity <= 0) return 0;
  // Derive phase from elapsed frames so fractional beat lengths never accumulate drift.
  const beats = (frame * bpm) / (fps * 60);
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
