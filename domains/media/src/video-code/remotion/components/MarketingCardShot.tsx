import { type FC, useState } from "react";
import { AbsoluteFill, Easing, Img, interpolate, useCurrentFrame, useVideoConfig } from "remotion";
import type { MarketingCardProps } from "../../../shared/contracts/index.js";
import type { ThemeTokens } from "../themes.js";

const easeOut = {
  extrapolateLeft: "clamp",
  extrapolateRight: "clamp",
  easing: Easing.out(Easing.cubic),
} as const;

const BenefitList: FC<{ points: string[]; theme: ThemeTokens; scale: number }> = ({
  points,
  theme,
  scale,
}) => {
  const frame = useCurrentFrame();
  const { fps, durationInFrames } = useVideoConfig();
  const timing = Math.max(1, Math.min(fps, durationInFrames - 1));
  return (
    <ul style={{ listStyle: "none", padding: 0, margin: 0, display: "grid", gap: 12 * scale }}>
      {points.map((point, index) => {
        const start = timing * (0.13 + index * 0.12);
        const progress = interpolate(frame, [start, start + timing * 0.34], [0, 1], easeOut);
        return (
          <li
            key={index}
            style={{
              display: "flex",
              alignItems: "flex-start",
              gap: 11 * scale,
              fontSize: 23 * scale,
              lineHeight: 1.21,
              overflowWrap: "anywhere",
              opacity: progress,
              translate: `0 ${(1 - progress) * 15 * scale}px`,
            }}
          >
            <span
              aria-hidden
              style={{
                flexShrink: 0,
                display: "grid",
                placeItems: "center",
                width: 25 * scale,
                height: 25 * scale,
                borderRadius: "50%",
                background: theme.accentSoft,
                color: theme.success,
                fontSize: 16 * scale,
                fontWeight: 850,
              }}
            >
              ✓
            </span>
            <span style={{ minWidth: 0 }}>{point}</span>
          </li>
        );
      })}
    </ul>
  );
};

const MetricPanel: FC<{
  value: string;
  label: string;
  theme: ThemeTokens;
  scale: number;
  src?: string;
  wide: boolean;
}> = ({ value, label, theme, scale, src, wide }) => {
  const frame = useCurrentFrame();
  const { fps, durationInFrames } = useVideoConfig();
  const [failed, setFailed] = useState(false);
  const hasImage = Boolean(src) && !failed;
  const timing = Math.max(1, Math.min(fps * 0.54, (durationInFrames - 1) * 0.65));
  const reveal = interpolate(frame, [0, timing], [0, 1], easeOut);
  const labelWidth = Math.max(1, [...label].length);
  const valueWidth = Math.max(
    1,
    [...value].reduce((sum, char) => sum + (/[^\x00-\xff]/u.test(char) ? 1 : 0.77), 0),
  );
  return (
    <div
      style={{
        display: "grid",
        gridTemplateColumns:
          hasImage && !wide ? "minmax(0, 1.15fr) minmax(0, 1fr)" : "minmax(0, 1fr)",
        gridTemplateRows: hasImage && wide ? "minmax(0, 1fr) minmax(0, 0.8fr)" : "minmax(0, 1fr)",
        gap: 8 * scale,
        minWidth: 0,
        minHeight: 0,
        border: `1px solid ${theme.border}`,
        background: theme.surface,
        borderRadius: 16 * scale,
        padding: 8 * scale,
        opacity: reveal,
        translate: `0 ${(1 - reveal) * 22 * scale}px`,
      }}
    >
      <div
        style={{
          containerType: "size",
          minHeight: 0,
          minWidth: 0,
          background: theme.accent,
          borderRadius: 10 * scale,
          color: theme.accentText,
          padding: `${19 * scale}px ${23 * scale}px`,
          display: "grid",
          alignContent: "center",
          gap: 9 * scale,
          overflowWrap: "anywhere",
        }}
      >
        <strong
          style={{
            fontFamily: theme.fontDisplay,
            fontSize: `min(${160 * scale}px, ${93 / valueWidth}cqw, 52cqh)`,
            lineHeight: 1,
            fontWeight: 900,
            letterSpacing: "-0.05em",
          }}
        >
          {value}
        </strong>
        <span
          style={{
            fontSize: `min(${25 * scale}px, ${260 / labelWidth}cqw, 15cqh)`,
            fontWeight: 750,
            lineHeight: 1.18,
          }}
        >
          {label}
        </span>
      </div>
      {hasImage && src && (
        <div
          style={{
            minHeight: 0,
            minWidth: 0,
            position: "relative",
            background: theme.surfaceMuted,
            borderRadius: 8 * scale,
            overflow: "hidden",
          }}
        >
          <Img
            src={src}
            alt="Product image"
            maxRetries={0}
            onError={() => setFailed(true)}
            style={{
              position: "absolute",
              inset: 0,
              width: "100%",
              height: "100%",
              objectFit: "contain",
            }}
          />
        </div>
      )}
    </div>
  );
};

export const MarketingCardShot: FC<{
  props: MarketingCardProps;
  theme: ThemeTokens;
  resolvedImageSrc?: string;
}> = ({ props, theme, resolvedImageSrc }) => {
  const { width, height } = useVideoConfig();
  const scale = Math.min(width, height) / 1080;
  const wide = width / height > 1.25;
  const src = resolvedImageSrc || props.imageSrc;
  return (
    <AbsoluteFill
      style={{
        boxSizing: "border-box",
        display: "grid",
        gridTemplateRows: "auto minmax(0, 1fr)",
        gap: 25 * scale,
        padding: 58 * scale,
        overflow: "hidden",
        color: theme.text,
        fontFamily: theme.fontSans,
        background: `radial-gradient(ellipse at 86% 17%, ${theme.accentSoft}, ${theme.bg} 75%)`,
      }}
    >
      <header
        style={{
          display: "grid",
          gridTemplateColumns: "minmax(0, 1.1fr) minmax(0, 1fr)",
          alignItems: "center",
          gap: 12 * scale,
          paddingBottom: 16 * scale,
          borderBottom: `1px solid ${theme.border}`,
          overflowWrap: "anywhere",
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 9 * scale,
            fontSize: 24 * scale,
            fontWeight: 850,
          }}
        >
          <span
            aria-hidden
            style={{
              display: "block",
              flexShrink: 0,
              width: 12 * scale,
              height: 12 * scale,
              background: theme.accent,
              rotate: "45deg",
            }}
          />
          <span style={{ minWidth: 0 }}>{props.brandName}</span>
        </div>
        <span
          style={{
            justifySelf: "end",
            textAlign: "right",
            padding: `${6 * scale}px ${10 * scale}px`,
            boxSizing: "border-box",
            maxWidth: "100%",
            border: `1px solid ${theme.border}`,
            borderRadius: 999,
            background: theme.surface,
            color: theme.accent,
            fontFamily: theme.fontMono,
            fontSize: 15 * scale,
            fontWeight: 750,
          }}
        >
          {props.badge}
        </span>
      </header>
      <div
        style={{
          display: "grid",
          minHeight: 0,
          minWidth: 0,
          gridTemplateColumns: wide ? "minmax(0, 1.45fr) minmax(0, 1fr)" : "minmax(0, 1fr)",
          gridTemplateRows: wide ? "minmax(0, 1fr)" : "minmax(0, 0.72fr) minmax(0, 1fr)",
          gap: (wide ? 24 : 36) * scale,
        }}
      >
        <div
          style={{
            display: "grid",
            alignContent: "center",
            justifyItems: "start",
            minWidth: 0,
            gap: (wide ? 19 : 28) * scale,
            gridRow: wide ? 1 : 2,
            overflowWrap: "anywhere",
          }}
        >
          <h1
            style={{
              margin: 0,
              fontFamily: theme.fontDisplay,
              fontSize: (wide ? 75 : 68) * scale,
              fontWeight: 850,
              lineHeight: 1.06,
              letterSpacing: "-0.04em",
            }}
          >
            {props.headline}
          </h1>
          <BenefitList
            points={props.sellingPoints}
            theme={theme}
            scale={wide ? scale : scale * 1.25}
          />
          <strong
            style={{
              display: "inline-block",
              width: "fit-content",
              maxWidth: "100%",
              boxSizing: "border-box",
              borderRadius: 999,
              padding: `${(wide ? 11 : 16) * scale}px ${(wide ? 20 : 30) * scale}px`,
              background: theme.accent,
              color: theme.accentText,
              fontSize: (wide ? 21 : 27) * scale,
              lineHeight: 1.2,
            }}
          >
            {props.ctaText} <span aria-hidden>↗</span>
          </strong>
        </div>
        <MetricPanel
          key={src}
          value={props.metricValue}
          label={props.metricLabel}
          theme={theme}
          scale={scale}
          src={src}
          wide={wide}
        />
      </div>
    </AbsoluteFill>
  );
};
