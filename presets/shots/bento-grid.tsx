/** Staggered product tiles. Drop a project screenshot into the hero tile or keep the radial study. */
import type { FC } from "react";
import { AbsoluteFill, Img, spring, useCurrentFrame, useVideoConfig } from "remotion";
import type { ThemeTokens } from "videocreator/primitives";

const defaults = {
  title: "Resonance",
  subtitle: "Spatial audio",
  accent: "#bef381",
  items: ["48 h", "Playback", "24 bit", "Lossless", "42 g", "Weight"],
  screenAssetId: "",
};

type Input = {
  shot: { durationInFrames: number; props: Partial<typeof defaults> };
  theme: ThemeTokens;
  assetDataUris?: Record<string, string>;
};

export const CustomShot: FC<Input> = ({ shot, theme, assetDataUris }) => {
  const { width, height, fps } = useVideoConfig();
  const frame = useCurrentFrame();
  const p = frame / Math.max(1, shot.durationInFrames - 1);
  const { title, subtitle, accent, items, screenAssetId } = { ...defaults, ...shot.props };
  const screen = assetDataUris?.[screenAssetId];
  const wide = width > height;
  const unit = Math.min(width, height) / 1080;
  const values = defaults.items.map((fallback, index) => String(items?.[index] ?? fallback));
  const areas = wide ? '"hero a b" "hero c c"' : '"hero hero" "a b" "c c"';
  const tile = (index: number) => {
    const reveal = spring({
      frame,
      fps,
      delay: Math.round(shot.durationInFrames * index * 0.055),
      durationInFrames: Math.ceil(shot.durationInFrames * 0.38),
      config: { damping: 17, stiffness: 118 },
    });
    return {
      position: "relative" as const,
      overflow: "hidden",
      background: "#fff",
      borderRadius: 42 * unit,
      padding: 40 * unit,
      boxSizing: "border-box" as const,
      scale: 0.83 + reveal * 0.17,
      opacity: Math.min(1, reveal * 1.5 + 0.05),
      translate: `0 ${(1 - reveal) * 66 * unit}px`,
    };
  };
  return (
    <AbsoluteFill
      style={{
        background: "#e4e7df",
        padding: 64 * unit,
        display: "grid",
        gap: 22 * unit,
        gridTemplateAreas: areas,
        gridTemplateColumns: wide ? "1.75fr 1fr 1fr" : "1fr 1fr",
        gridTemplateRows: wide ? "1fr 1fr" : "1.65fr 1fr 1fr",
        fontFamily: theme.fontSans,
        color: "#1b2320",
      }}
    >
      <div
        style={{
          ...tile(0),
          gridArea: "hero",
          background: "#18211d",
          color: "#fff",
          display: "flex",
          justifyContent: "end",
          flexDirection: "column",
        }}
      >
        {screen ? (
          <Img
            src={screen}
            style={{
              position: "absolute",
              inset: 0,
              width: "100%",
              height: "100%",
              objectFit: "cover",
            }}
          />
        ) : (
          <svg
            aria-hidden
            viewBox="0 0 700 700"
            style={{
              position: "absolute",
              right: "-5%",
              top: "-9%",
              width: wide ? "123%" : "77%",
              height: "110%",
            }}
          >
            {Array.from({ length: 54 }, (_, i) => (
              <ellipse
                key={i}
                cx="350"
                cy="350"
                rx={290 + 26 * Math.sin(i * 0.21 + 6 * p)}
                ry={95 + i * 0.9}
                transform={`rotate(${3.3 * i + 44 * p} 350 350)`}
                fill="none"
                stroke={accent}
                strokeWidth="2.5"
                opacity={0.37 + (0.6 * i) / 54}
              />
            ))}
          </svg>
        )}
        <AbsoluteFill style={{ background: "linear-gradient(0deg,#101a16 0%,transparent 59%)" }} />
        <div style={{ position: "relative", fontSize: 31 * unit, color: accent }}>{subtitle}</div>
        <div
          style={{
            position: "relative",
            fontFamily: theme.fontDisplay,
            fontSize: Math.min(106, (wide ? 660 : 830) / Math.max(1, title.length)) * unit,
            fontWeight: 720,
            letterSpacing: "-.055em",
            lineHeight: 1.18,
            whiteSpace: "nowrap",
          }}
        >
          {title}
        </div>
      </div>
      {["a", "b", "c"].map((area, i) => (
        <div
          key={area}
          style={{
            ...tile(i + 1),
            gridArea: area,
            background: i === 1 ? accent : "#fdfdfb",
            display: "flex",
            flexDirection: "column",
            justifyContent: "center",
          }}
        >
          <div style={{ fontSize: 30 * unit, color: "#48554c" }}>{values[i * 2 + 1]}</div>
          <div
            style={{
              fontFamily: theme.fontDisplay,
              fontWeight: 680,
              fontSize: Math.min(92, 405 / Math.max(1, values[i * 2]!.length)) * unit,
              letterSpacing: "-.05em",
              lineHeight: 1.15,
            }}
          >
            {values[i * 2]}
          </div>
          {i === 2 && (
            <svg
              aria-hidden
              viewBox="0 0 300 180"
              style={{ position: "absolute", right: "4%", width: "48%", height: "78%" }}
            >
              {Array.from({ length: 26 }, (_, i) => {
                const h = 12 + 65 * Math.sin(i * 0.27 + 8 * p) ** 2 * Math.sin((Math.PI * i) / 26);
                return (
                  <path
                    key={i}
                    d={`M${11 + i * 11} ${90 - h}v${h * 2}`}
                    stroke="#20392a"
                    strokeWidth="7"
                    strokeLinecap="round"
                  />
                );
              })}
            </svg>
          )}
        </div>
      ))}
    </AbsoluteFill>
  );
};
