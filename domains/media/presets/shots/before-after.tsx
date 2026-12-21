/** A featherless, traveling split compares two registered images. The divider follows the visible region. */
import type { FC } from "react";
import { AbsoluteFill, Easing, Img, interpolate, useCurrentFrame, useVideoConfig } from "remotion";
import type { ThemeTokens } from "videocreator/primitives";

const defaults = {
  beforeAssetId: "",
  afterAssetId: "",
  beforeLabel: "Before",
  afterLabel: "After",
  accent: "#ebffb4",
};
type Input = {
  shot: { durationInFrames: number; props: Partial<typeof defaults> };
  theme: ThemeTokens;
  assetDataUris?: Record<string, string>;
};

export const CustomShot: FC<Input> = ({ shot, theme, assetDataUris }) => {
  const frame = useCurrentFrame();
  const { width, height } = useVideoConfig();
  const { beforeAssetId, afterAssetId, beforeLabel, afterLabel, accent } = {
    ...defaults,
    ...shot.props,
  };
  const before = assetDataUris?.[beforeAssetId];
  const after = assetDataUris?.[afterAssetId];
  const unit = Math.min(width, height) / 1080;
  const p = frame / Math.max(1, shot.durationInFrames - 1);
  const split = interpolate(p, [0, 0.35, 0.56, 0.87, 1], [88, 50, 50, 12, 12], {
    easing: Easing.bezier(0.67, 0.02, 0.21, 1),
  });
  const vertical = height > width;
  return (
    <AbsoluteFill style={{ background: "#1f2532", fontFamily: theme.fontDisplay, color: "white" }}>
      {[before ?? after, after ?? before].map((src, index) => (
        <AbsoluteFill
          key={index}
          style={{
            clipPath:
              index === 0
                ? undefined
                : vertical
                  ? `inset(${split}% 0 0)`
                  : `inset(0 0 0 ${split}%)`,
          }}
        >
          <AbsoluteFill
            style={{
              filter: index === 0 && !before ? "grayscale(1) contrast(.86)" : "none",
              background: "linear-gradient(#263e5d 4%,#fc9474 63%,#ed5541)",
            }}
          >
            {src ? (
              <Img src={src} style={{ width: "100%", height: "100%", objectFit: "cover" }} />
            ) : (
              <svg
                aria-hidden
                viewBox="0 0 1200 800"
                width="100%"
                height="100%"
                preserveAspectRatio="xMidYMid slice"
              >
                <circle cx="581" cy="355" r="139" fill="#fff3b4" />
                {["#ba5f51", "#874455", "#662a49", "#302040", "#211832"].map((color, i) => {
                  const top = 345 + i * 87;
                  const sweep = i % 2 === 0 ? 96 : -143;
                  return (
                    <path
                      key={i}
                      d={`M0 ${top}Q200 ${top + sweep} 452 ${top + 64} T931 ${top + 26} L1200 ${top + sweep} V800 H0Z`}
                      fill={color}
                    />
                  );
                })}
              </svg>
            )}
          </AbsoluteFill>
          <div
            style={{
              position: "absolute",
              ...(index === 0 ? { top: "7%", left: "6%" } : { bottom: "7%", right: "6%" }),
              fontSize: 46 * unit,
              fontWeight: 640,
              textShadow: "0 2px 10px #0006",
              opacity: Math.min(1, ((index === 0 ? split : 100 - split) - 12) / 22),
            }}
          >
            {index === 0 ? beforeLabel : afterLabel}
          </div>
        </AbsoluteFill>
      ))}
      <div
        style={{
          position: "absolute",
          left: vertical ? 0 : `${split}%`,
          top: vertical ? `${split}%` : 0,
          width: vertical ? "100%" : 5 * unit,
          height: vertical ? 5 * unit : "100%",
          background: accent,
          display: "flex",
          justifyContent: "center",
          alignItems: "center",
        }}
      >
        <svg
          aria-hidden
          viewBox="0 0 80 80"
          width={79 * unit}
          height={79 * unit}
          style={{ flexShrink: 0, rotate: vertical ? "90deg" : "0deg" }}
        >
          <circle cx="40" cy="40" r="39" fill={accent} />
          <path
            d="M32 29 L21 40 L32 51 M48 29 L59 40 L48 51"
            fill="none"
            stroke="#132322"
            strokeWidth="4"
            strokeLinecap="round"
          />
        </svg>
      </div>
    </AbsoluteFill>
  );
};
