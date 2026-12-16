/** Magazine cover with a moving image aperture, optical parallax and staggered title lines. */
import type { FC } from "react";
import { AbsoluteFill, Easing, Img, interpolate, useCurrentFrame, useVideoConfig } from "remotion";
import type { ThemeTokens } from "videocreator/primitives";

const defaults = {
  title: "Light &\nShadow",
  subtitle: "Studies in architecture",
  accent: "#a53d2d",
  imageAssetId: "",
};
type Input = {
  shot: { durationInFrames: number; props: Partial<typeof defaults> };
  theme: ThemeTokens;
  assetDataUris?: Record<string, string>;
};

export const CustomShot: FC<Input> = ({ shot, theme, assetDataUris }) => {
  const frame = useCurrentFrame();
  const { width, height } = useVideoConfig();
  const p = frame / Math.max(1, shot.durationInFrames - 1);
  const { title, subtitle, imageAssetId, accent } = { ...defaults, ...shot.props };
  const src = assetDataUris?.[imageAssetId];
  const wide = width > height;
  const unit = Math.min(width, height) / 1080;
  const lines = title.split("\n");
  const longest = Math.max(
    1,
    ...lines.map((line) =>
      Array.from(line).reduce((sum, c) => sum + (c.charCodeAt(0) > 255 ? 1.1 : 0.61), 0),
    ),
  );
  const size = Math.min(
    214 * unit,
    (width * (wide ? 0.45 : 0.84)) / longest,
    (height * (wide ? 0.73 : 0.29)) / lines.length,
  );
  const reveal = interpolate(p, [0, 0.64], [0, 1], {
    extrapolateRight: "clamp",
    easing: Easing.bezier(0.3, 0.8, 0.28, 1),
  });
  return (
    <AbsoluteFill
      style={{
        background: "#f3eee1",
        color: "#312f29",
        fontFamily: theme.fontSans,
        overflow: "hidden",
      }}
    >
      <div
        style={{
          position: "absolute",
          left: wide ? "53%" : "7%",
          top: "7%",
          height: wide ? "86%" : "47%",
          width: wide ? "40%" : "86%",
          clipPath: `inset(0 0 ${(1 - reveal) * 88}% 0)`,
          overflow: "hidden",
          background: accent,
        }}
      >
        <AbsoluteFill style={{ scale: 1.19 - 0.13 * p, translate: `-2% ${2.7 * p}%` }}>
          {src ? (
            <Img src={src} style={{ width: "100%", height: "100%", objectFit: "cover" }} />
          ) : (
            <svg
              aria-hidden
              width="100%"
              height="100%"
              viewBox="0 0 740 880"
              preserveAspectRatio="xMidYMid slice"
            >
              <rect width="740" height="880" fill="#a1b4ad" />
              <circle cx="469" cy="267" r="130" fill="#fff4d7" />
              {Array.from({ length: 8 }, (_, i) => (
                <g key={i} transform={`translate(${i * 132 - 154 - i * p * 6} ${i * 55})`}>
                  <path d="M0 0L70 40V910H0Z" fill="#f5d6af" />
                  <path d="M70 40L210 4V910H70Z" fill={accent} />
                  <path d="M70 40L155 141V910H70Z" fill="#351915" opacity=".65" />
                </g>
              ))}
            </svg>
          )}
        </AbsoluteFill>
      </div>
      <div
        style={{
          position: "absolute",
          left: "7%",
          width: wide ? "45%" : "86%",
          bottom: wide ? "17%" : "8%",
        }}
      >
        {lines.map((line, i) => {
          const rise = interpolate(p, [i * 0.07, 0.44 + i * 0.07], [1, 0], {
            extrapolateLeft: "clamp",
            extrapolateRight: "clamp",
            easing: Easing.out(Easing.cubic),
          });
          return (
            <div key={i} style={{ overflow: "hidden", marginLeft: "-.04em", fontSize: size }}>
              <div
                style={{
                  fontFamily: `'Instrument Serif', Georgia, ${theme.fontDisplay}`,
                  fontStyle: i % 2 ? "italic" : "normal",
                  color: i % 2 ? accent : "#312f29",
                  letterSpacing: "-.063em",
                  lineHeight: 1.05,
                  translate: `0 ${rise * 100}%`,
                }}
              >
                {line}
              </div>
            </div>
          );
        })}
        <div
          style={{
            marginTop: (wide ? 50 : 28) * unit,
            borderTop: `${2 * unit}px solid ${accent}`,
            paddingTop: 18 * unit,
            fontSize: 31 * unit,
          }}
        >
          {subtitle}
        </div>
      </div>
    </AbsoluteFill>
  );
};
