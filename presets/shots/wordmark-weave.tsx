/** A ribbon of nested curves folds across the mark, then contracts into a signature stroke. */
import type { FC } from "react";
import { AbsoluteFill, Easing, Img, interpolate, useCurrentFrame, useVideoConfig } from "remotion";
import type { ThemeTokens } from "videocreator/primitives";

const defaults = { title: "Forma", subtitle: "Design systems", logoAssetId: "", accent: "#ff9767" };
type Input = {
  shot: { durationInFrames: number; props: Partial<typeof defaults> };
  theme: ThemeTokens;
  assetDataUris?: Record<string, string>;
};

export const CustomShot: FC<Input> = ({ shot, theme, assetDataUris }) => {
  const { width, height } = useVideoConfig();
  const frame = useCurrentFrame();
  const p = frame / Math.max(1, shot.durationInFrames - 1);
  const unit = Math.min(width, height) / 1080;
  const { title, subtitle, logoAssetId, accent } = { ...defaults, ...shot.props };
  const logo = assetDataUris?.[logoAssetId];
  const unfold = interpolate(p, [0.09, 0.65], [0, 1], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
    easing: Easing.bezier(0.69, 0.02, 0.16, 1),
  });
  const headlineHeight = logo ? 240 * unit : Math.min(260 * unit, (width * 0.82) / Math.max(1, title.length));
  const offset = (headlineHeight - 48 * unit) * 0.5;
  return (
    <AbsoluteFill
      style={{
        background: "#141820",
        fontFamily: theme.fontDisplay,
        alignItems: "center",
        justifyContent: "center",
        color: "#fdf8f0",
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          width: "86%",
          fontWeight: 700,
          fontSize: headlineHeight,
          lineHeight: 1,
          letterSpacing: "-.057em",
          clipPath: `inset(0 ${(1 - unfold) * 100}% 0 0)`,
          scale: 1.21 - 0.21 * unfold,
        }}
      >
        {logo ? (
          <Img src={logo} style={{ width: "100%", height: 240 * unit, objectFit: "contain" }} />
        ) : (
          title
        )}
      </div>
      <div
        style={{
          fontFamily: theme.fontSans,
          fontSize: 40 * unit,
          lineHeight: 1.2,
          letterSpacing: ".035em",
          marginTop: 84 * unit,
          color: accent,
          opacity: Math.max(0, (unfold - 0.9) * 10),
          translate: `0 ${(1 - unfold) * 58 * unit}px`,
        }}
      >
        {subtitle}
      </div>
      <svg
        aria-hidden
        width="100%"
        height="100%"
        viewBox="0 0 1500 1000"
        preserveAspectRatio="none"
        style={{ position: "absolute", inset: 0 }}
      >
        {Array.from({ length: 34 }, (_, i) => {
          const t = i / 33;
          const wave = (1 - unfold) * (490 + 88 * Math.cos(p * 9));
          const y = 500 + (unfold * offset * 1000) / height;
          const length = 1500 - 1100 * unfold;
          const x = (1500 - length) / 2;
          const left = y + (t - 0.5) * wave * 1.35;
          const right = y - (t - 0.5) * wave * 1.35;
          return (
            <path
              key={i}
              d={`M${x} ${left}C${x + length * 0.31} ${y - wave * 1.14} ${x + length * 0.69} ${y + wave * 1.14} ${x + length} ${right}`}
              stroke={accent}
              fill="none"
              strokeWidth="3.5"
              strokeLinecap="round"
              opacity={0.44 + 0.49 * t}
            />
          );
        })}
      </svg>
    </AbsoluteFill>
  );
};
