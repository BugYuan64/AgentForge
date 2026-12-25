import type React from "react";
import { AbsoluteFill, Easing, Img, interpolate, useCurrentFrame, useVideoConfig } from "remotion";
import type { TitleCardProps } from "../../../shared/contracts/index.js";
import type { ThemeTokens } from "../themes.js";

const revealOptions = {
  extrapolateLeft: "clamp",
  extrapolateRight: "clamp",
  easing: Easing.out(Easing.cubic),
} as const;

// Keep the image and scrim below all copy, including static grid items.
export const ShotBackdrop: React.FC<{
  src: string;
  opacity: number;
  theme: ThemeTokens;
  centered: boolean;
}> = ({ src, opacity, theme, centered }) => {
  const frame = useCurrentFrame();
  const { durationInFrames } = useVideoConfig();
  const zoom = interpolate(frame, [0, Math.max(1, durationInFrames - 1)], [1, 1.04], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });
  const scrim = centered
    ? `radial-gradient(ellipse at center, ${theme.bg}c0 10%, ${theme.bg}90 65%, ${theme.bg}55)`
    : `linear-gradient(100deg, ${theme.bg}cc, ${theme.bg}99 56%, ${theme.bg}44)`;
  return (
    <AbsoluteFill aria-hidden style={{ zIndex: -1, pointerEvents: "none" }}>
      <Img
        src={src}
        alt=""
        style={{
          position: "absolute",
          inset: 0,
          width: "100%",
          height: "100%",
          objectFit: "cover",
          opacity,
          transform: `scale(${zoom})`,
        }}
      />
      {opacity > 0 && <AbsoluteFill style={{ background: scrim }} />}
    </AbsoluteFill>
  );
};

const TitleCopy: React.FC<{
  props: TitleCardProps;
  theme: ThemeTokens;
  accent: string;
  scale: number;
  headlineSize: number;
  subtitleSize: number;
}> = ({ props, theme, accent, scale, headlineSize, subtitleSize }) => {
  const frame = useCurrentFrame();
  const { fps, durationInFrames } = useVideoConfig();
  const timing = Math.max(1, Math.min(fps, durationInFrames - 1));
  const words = props.headline.match(/\s+|\p{Script=Han}|[^\s\p{Script=Han}]+/gu) ?? [];
  const center = props.alignment === "center";
  const kickerProgress = interpolate(frame, [0, timing * 0.23], [0, 1], revealOptions);
  const subtitleProgress = interpolate(
    frame,
    [timing * 0.28, timing * 0.68],
    [0, 1],
    revealOptions,
  );
  return (
    <div
      style={{
        display: "grid",
        gap: 33 * scale,
        justifyItems: center ? "center" : "start",
        textAlign: props.alignment,
        minWidth: 0,
      }}
    >
      <div
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: 12 * scale,
          maxWidth: "100%",
          boxSizing: "border-box",
          padding: `${10 * scale}px ${16 * scale}px`,
          border: `1px solid ${theme.border}`,
          borderRadius: 999,
          background: theme.surface,
          fontFamily: theme.fontMono,
          fontSize: 18 * scale,
          fontWeight: 700,
          overflowWrap: "anywhere",
          opacity: kickerProgress,
          translate: `0 ${(1 - kickerProgress) * 14 * scale}px`,
        }}
      >
        <span
          aria-hidden
          style={{
            width: 8 * scale,
            height: 8 * scale,
            flexShrink: 0,
            background: accent,
            borderRadius: "50%",
          }}
        />
        <span style={{ minWidth: 0 }}>{props.kicker}</span>
      </div>
      <h1
        style={{
          margin: 0,
          maxWidth: "100%",
          fontFamily: theme.fontDisplay,
          fontSize: headlineSize,
          fontWeight: 900,
          letterSpacing: "-0.045em",
          lineHeight: 1.04,
          whiteSpace: "pre-wrap",
          overflowWrap: "anywhere",
        }}
      >
        {words.map((word, index) => {
          if (/^\s+$/u.test(word)) return word;
          const start = timing * (0.04 + (0.37 * index) / words.length);
          const progress = interpolate(
            frame,
            [start, start + timing * 0.33],
            [0, 1],
            revealOptions,
          );
          return (
            <span
              key={index}
              style={{
                display: "inline-block",
                maxWidth: "100%",
                verticalAlign: "top",
                overflow: "hidden",
                paddingBottom: "0.08em",
                marginBottom: "-0.08em",
              }}
            >
              <span
                style={{
                  display: "inline-block",
                  maxWidth: "100%",
                  opacity: progress,
                  translate: `0 ${(1 - progress) * 104}%`,
                }}
              >
                {word}
              </span>
            </span>
          );
        })}
      </h1>
      {props.subtitle && (
        <p
          style={{
            margin: 0,
            maxWidth: 1020 * scale,
            fontSize: subtitleSize,
            lineHeight: 1.35,
            color: theme.textMuted,
            overflowWrap: "anywhere",
            opacity: subtitleProgress,
            translate: `0 ${(1 - subtitleProgress) * 16 * scale}px`,
          }}
        >
          {props.subtitle}
        </p>
      )}
      {props.highlights.length > 0 && (
        <div
          style={{
            display: "flex",
            flexWrap: "wrap",
            justifyContent: center ? "center" : "start",
            gap: 10 * scale,
            maxWidth: "100%",
          }}
        >
          {props.highlights.map((label, index) => {
            const start = timing * (0.4 + index * 0.05);
            const progress = interpolate(
              frame,
              [start, start + timing * 0.28],
              [0, 1],
              revealOptions,
            );
            return (
              <span
                key={index}
                style={{
                  background: theme.accentSoft,
                  color: theme.text,
                  padding: `${8 * scale}px ${15 * scale}px`,
                  borderRadius: 999,
                  fontSize: 18 * scale,
                  fontWeight: 650,
                  overflowWrap: "anywhere",
                  opacity: progress,
                  translate: `0 ${(1 - progress) * 10 * scale}px`,
                }}
              >
                {label}
              </span>
            );
          })}
        </div>
      )}
    </div>
  );
};

export const TitleCardShot: React.FC<{
  props: TitleCardProps;
  theme: ThemeTokens;
  resolvedBackdropSrc?: string;
}> = ({ props, theme, resolvedBackdropSrc }) => {
  const { width, height } = useVideoConfig();
  const scale = Math.min(width, height) / 1080;
  const accent = props.accentColor ?? theme.accent;
  const inset = 90 * scale;
  const copyWidth = Math.min(width - 2 * inset, 1510 * scale);
  const headlineWidth = [...props.headline].reduce(
    (length, char) => length + (/[^\x00-\xff]/u.test(char) ? 1 : 0.56),
    0,
  );
  const subtitleWidth = [...props.subtitle].reduce(
    (length, char) => length + (/[^\x00-\xff]/u.test(char) ? 1 : 0.56),
    0,
  );
  const headlineSize = Math.min(152 * scale, (copyWidth * 3) / headlineWidth);
  const subtitleSize = Math.min(
    30 * scale,
    (Math.min(copyWidth, 1020 * scale) * 4) / Math.max(1, subtitleWidth),
  );
  return (
    <AbsoluteFill
      style={{
        isolation: "isolate",
        overflow: "hidden",
        background: theme.bg,
        color: theme.text,
        fontFamily: theme.fontSans,
        justifyContent: "center",
        alignItems: props.alignment === "center" ? "center" : "flex-start",
        boxSizing: "border-box",
        padding: `${inset}px`,
      }}
    >
      {resolvedBackdropSrc && (
        <ShotBackdrop
          src={resolvedBackdropSrc}
          opacity={props.backdropOpacity ?? 0.32}
          theme={theme}
          centered={props.alignment === "center"}
        />
      )}
      <div
        aria-hidden
        style={{
          position: "absolute",
          inset: 0,
          background: `radial-gradient(ellipse at 92% 13%, ${theme.accentSoft}, transparent 66%), linear-gradient(${theme.gridColor} 1px, transparent 1px), linear-gradient(90deg, ${theme.gridColor} 1px, transparent 1px)`,
          backgroundSize: `auto, ${48 * scale}px ${48 * scale}px, ${48 * scale}px ${48 * scale}px`,
        }}
      />
      <div
        aria-hidden
        style={{
          position: "absolute",
          top: inset,
          right: inset,
          width: 64 * scale,
          height: 64 * scale,
          borderTop: `2px solid ${accent}`,
          borderRight: `2px solid ${accent}`,
          opacity: 0.64,
        }}
      />
      <div
        aria-hidden
        style={{
          position: "absolute",
          bottom: inset,
          left: inset,
          width: 72 * scale,
          height: 2 * scale,
          background: accent,
        }}
      />
      {props.badge && (
        <div
          style={{
            position: "absolute",
            top: inset + 13 * scale,
            right: inset + 14 * scale,
            maxWidth: "75%",
            textAlign: "right",
            overflowWrap: "anywhere",
            color: theme.textMuted,
            fontFamily: theme.fontMono,
            fontSize: 18 * scale,
          }}
        >
          {props.badge}
        </div>
      )}
      <div style={{ position: "relative", width: copyWidth }}>
        <TitleCopy
          props={props}
          theme={theme}
          accent={accent}
          scale={scale}
          headlineSize={headlineSize}
          subtitleSize={subtitleSize}
        />
      </div>
    </AbsoluteFill>
  );
};
