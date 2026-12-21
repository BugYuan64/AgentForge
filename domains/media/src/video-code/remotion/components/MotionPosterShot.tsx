import type React from "react";
import { AbsoluteFill, Easing, interpolate, useCurrentFrame, useVideoConfig } from "remotion";
import type { MotionPosterProps } from "../../../shared/contracts/index.js";
import type { ThemeTokens } from "../themes.js";
import { ShotBackdrop } from "./TitleCardShot.js";

const reveal = {
  extrapolateLeft: "clamp",
  extrapolateRight: "clamp",
  easing: Easing.out(Easing.cubic),
} as const;

const PosterLines: React.FC<{
  lines: string[];
  layout: MotionPosterProps["layout"];
  theme: ThemeTokens;
  scale: number;
}> = ({ lines, layout, theme, scale }) => {
  const frame = useCurrentFrame();
  const { fps, durationInFrames } = useVideoConfig();
  const timing = Math.max(1, Math.min(fps * 1.12, durationInFrames - 1));
  const grid = layout === "grid";
  const columns = grid ? Math.min(lines.length, 2) : 1;
  const rows = Math.ceil(lines.length / columns);
  return (
    <h1
      style={{
        display: "grid",
        gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
        gridTemplateRows: `repeat(${rows}, minmax(0, 1fr))`,
        alignContent: "center",
        minWidth: 0,
        minHeight: 0,
        height: "100%",
        boxSizing: "border-box",
        margin: 0,
        gap: (grid ? 10 : 0) * scale,
        fontFamily: theme.fontDisplay,
        fontWeight: 900,
        letterSpacing: "-0.055em",
      }}
    >
      {lines.map((line, index) => {
        // Budget width in ems so both Latin display copy and full-width CJK fit each cell.
        const estimatedWidth = Math.max(
          1,
          [...line].reduce((sum, char) => {
            if (/[^\x00-\xff]/u.test(char) || /[MW@%]/u.test(char)) return sum + 1;
            if (/[ilI .,:!]/u.test(char)) return sum + 0.4;
            return sum + (/[A-Z]/u.test(char) ? 0.78 : 0.66);
          }, 0),
        );
        const start = timing * (0.03 + 0.12 * index);
        const progress = interpolate(frame, [start, start + timing * 0.34], [0, 1], reveal);
        return (
          <span
            key={index}
            style={{
              display: "grid",
              placeItems: grid ? "center" : "center start",
              background: grid ? (index === 0 ? theme.accentSoft : theme.surface) : undefined,
              border: grid ? `1px solid ${theme.border}` : undefined,
              padding: grid ? 12 * scale : 0,
              minWidth: 0,
              minHeight: 0,
              overflow: "hidden",
              containerType: "size",
            }}
          >
            <span
              style={{
                display: "block",
                maxWidth: "100%",
                fontSize: `min(${268 * scale}px, ${95 / estimatedWidth}cqw, 87cqh)`,
                lineHeight: 1,
                overflowWrap: "anywhere",
                color:
                  index === lines.length - 1 || (grid && index === 0) ? theme.accent : theme.text,
                opacity: progress,
                translate: `0 ${(1 - progress) * (index % 2 === 0 ? 115 : -115)}%`,
              }}
            >
              {line}
            </span>
          </span>
        );
      })}
    </h1>
  );
};

const Divider: React.FC<{ theme: ThemeTokens; scale: number }> = ({ theme, scale }) => {
  const frame = useCurrentFrame();
  const { fps, durationInFrames } = useVideoConfig();
  const timing = Math.max(1, Math.min(fps, durationInFrames - 1));
  return (
    <div aria-hidden style={{ height: Math.max(1, 2 * scale), background: theme.border }}>
      <div
        style={{
          height: "100%",
          width: `${interpolate(frame, [timing * 0.12, timing * 0.74], [0, 100], reveal)}%`,
          background: theme.accent,
        }}
      />
    </div>
  );
};

export const MotionPosterShot: React.FC<{
  props: MotionPosterProps;
  theme: ThemeTokens;
  resolvedBackdropSrc?: string;
}> = ({ props, theme, resolvedBackdropSrc }) => {
  const { width, height } = useVideoConfig();
  const scale = Math.min(width, height) / 1080;
  const wide = width / height > 1.23;
  const split = props.layout === "split";
  const splitColumns = wide && split;
  const hasDetails = Boolean(props.subline || props.metaTags.length || props.ctaText);
  return (
    <AbsoluteFill
      style={{
        isolation: "isolate",
        boxSizing: "border-box",
        overflow: "hidden",
        display: "grid",
        gridTemplateRows: "auto minmax(0, 1fr) auto",
        gap: 25 * scale,
        padding: 62 * scale,
        color: theme.text,
        fontFamily: theme.fontSans,
        background:
          props.layout === "grid"
            ? `linear-gradient(120deg, ${theme.bg}, ${theme.bgAlt})`
            : theme.bg,
      }}
    >
      {resolvedBackdropSrc && (
        <ShotBackdrop
          src={resolvedBackdropSrc}
          opacity={props.backdropOpacity ?? 0.32}
          theme={theme}
          centered={props.layout === "grid"}
        />
      )}
      <header style={{ display: "grid", gap: 15 * scale }}>
        <div
          style={{
            fontFamily: theme.fontMono,
            fontSize: 20 * scale,
            letterSpacing: "0.12em",
            fontWeight: 800,
            color: theme.accent,
            overflowWrap: "anywhere",
          }}
        >
          {props.eyebrow}
        </div>
        <Divider theme={theme} scale={scale} />
      </header>
      <div
        style={{
          display: "grid",
          gridRow: splitColumns ? "2 / 4" : 2,
          gridTemplateColumns:
            splitColumns && hasDetails ? "minmax(0, 1.75fr) minmax(0, 1fr)" : "minmax(0, 1fr)",
          gap: 30 * scale,
          minHeight: 0,
        }}
      >
        <PosterLines lines={props.bigLines} layout={props.layout} theme={theme} scale={scale} />
        {splitColumns && hasDetails && (
          <div
            style={{
              display: "grid",
              alignContent: "center",
              minWidth: 0,
              gap: 18 * scale,
              borderLeft: `1px solid ${theme.border}`,
              background: theme.bgAlt,
              padding: 30 * scale,
            }}
          >
            <PosterDetails props={props} theme={theme} scale={scale} />
          </div>
        )}
      </div>
      {!splitColumns && hasDetails && (
        <div
          style={{
            display: "grid",
            gridTemplateColumns:
              wide && props.subline && (props.metaTags.length || props.ctaText)
                ? "minmax(0, 1fr) minmax(0, 1fr)"
                : "minmax(0, 1fr)",
            alignItems: "center",
            gap: 15 * scale,
            background: split ? theme.bgAlt : undefined,
            borderTop: split ? `1px solid ${theme.border}` : undefined,
            padding: split ? 24 * scale : 0,
            minWidth: 0,
          }}
        >
          <PosterDetails props={props} theme={theme} scale={scale} />
        </div>
      )}
    </AbsoluteFill>
  );
};

const PosterDetails: React.FC<{ props: MotionPosterProps; theme: ThemeTokens; scale: number }> = ({
  props,
  theme,
  scale,
}) => (
  <>
    {props.subline && (
      <p
        style={{
          margin: 0,
          color: theme.textMuted,
          fontSize: 28 * scale,
          lineHeight: 1.23,
          overflowWrap: "anywhere",
        }}
      >
        {props.subline}
      </p>
    )}
    {(props.metaTags.length > 0 || props.ctaText) && (
      <div
        style={{
          display: "flex",
          alignItems: "center",
          flexWrap: "wrap",
          gap: 8 * scale,
          minWidth: 0,
          overflowWrap: "anywhere",
        }}
      >
        {props.metaTags.map((tag, index) => (
          <span
            key={index}
            style={{
              maxWidth: "100%",
              boxSizing: "border-box",
              border: `1px solid ${theme.border}`,
              background: theme.surface,
              borderRadius: 999,
              color: theme.textMuted,
              fontFamily: theme.fontMono,
              padding: `${6 * scale}px ${10 * scale}px`,
              fontSize: 15 * scale,
            }}
          >
            {tag}
          </span>
        ))}
        {props.ctaText && (
          <strong
            style={{
              maxWidth: "100%",
              boxSizing: "border-box",
              borderRadius: 999,
              padding: `${8 * scale}px ${16 * scale}px`,
              background: theme.accent,
              color: theme.accentText,
              fontSize: 18 * scale,
            }}
          >
            {props.ctaText} <span aria-hidden>↗</span>
          </strong>
        )}
      </div>
    )}
  </>
);
