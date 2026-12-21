/** Magnify a moving normalized focal point without resampling the UI into a canvas. */
import type { FC } from "react";
import { AbsoluteFill, Easing, Img, interpolate, useCurrentFrame, useVideoConfig } from "remotion";
import type { ThemeTokens } from "videocreator/primitives";

const defaults = {
  title: "Choose a swatch",
  screenAssetId: "",
  accent: "#493ce4",
  focusX: 0.62,
  focusY: 0.63,
  zoom: 1.78,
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
  const { title, screenAssetId, accent, focusX, focusY, zoom } = { ...defaults, ...shot.props };
  const src = assetDataUris?.[screenAssetId];
  const unit = Math.min(width, height) / 1080;
  const travel = interpolate(p, [0, 0.58], [0, 1], {
    easing: Easing.bezier(0.28, 0.03, 0.33, 1),
    extrapolateRight: "clamp",
  });
  const x = 100 * interpolate(travel, [0, 1], [0.22, Math.min(1, Math.max(focusX, 0))]);
  const y = 100 * interpolate(travel, [0, 1], [0.3, Math.min(1, Math.max(focusY, 0))]);
  const spread = interpolate(p, [0.12, 0.45, 0.84, 1], [0, 1, 1, 0.15], {
    easing: Easing.out(Easing.cubic),
    extrapolateLeft: "clamp",
  });
  const surface = src ? (
    <Img src={src} style={{ width: "100%", height: "100%", objectFit: "contain" }} />
  ) : (
    <AbsoluteFill
      style={{
        display: "grid",
        gridTemplateColumns: "repeat(4, 1fr)",
        gap: 20 * unit,
        padding: 49 * unit,
        background: "#fdfdfc",
      }}
    >
      {[
        "#f5d3c7",
        "#fec473",
        "#a6d3c6",
        "#8fade8",
        "#ef7978",
        "#ff8c31",
        "#179d8a",
        "#4d67e7",
        "#a43457",
        "#a1540f",
        "#07625d",
        "#2736ac",
        "#602241",
        "#56351c",
        "#103f42",
        "#20184c",
      ].map((color) => (
        <div
          key={color}
          style={{
            background: color,
            borderRadius: 14 * unit,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <span
            style={{
              padding: `${7 * unit}px ${9 * unit}px`,
              background: "#0005",
              color: "#fff",
              fontFamily: theme.fontMono,
              fontSize: 24 * unit,
              borderRadius: 8 * unit,
            }}
          >
            {color}
          </span>
        </div>
      ))}
    </AbsoluteFill>
  );
  return (
    <AbsoluteFill
      style={{
        background: "#dedfea",
        fontFamily: theme.fontDisplay,
        alignItems: "center",
        justifyContent: "center",
        gap: 52 * unit,
      }}
    >
      <div
        style={{ fontSize: 79 * unit, fontWeight: 670, letterSpacing: "-.047em", color: "#181929" }}
      >
        {title}
      </div>
      <div
        style={{
          position: "relative",
          width: "78%",
          height: "66%",
          background: "white",
          boxShadow: "0 35px 95px #1e28532e",
          borderRadius: 34 * unit,
          overflow: "hidden",
        }}
      >
        {surface}
        <AbsoluteFill
          style={{
            clipPath: `circle(${spread * 181 * unit}px at ${x}% ${y}%)`,
            background: "#fff",
          }}
        >
          <AbsoluteFill
            style={{
              scale: 1 + (Math.min(4, Math.max(1, zoom)) - 1) * spread,
              transformOrigin: `${x}% ${y}%`,
            }}
          >
            {surface}
          </AbsoluteFill>
        </AbsoluteFill>
        <div
          style={{
            position: "absolute",
            top: `${y}%`,
            left: `${x}%`,
            width: 362 * unit,
            height: 362 * unit,
            boxSizing: "border-box",
            border: `${9 * unit}px solid ${accent}`,
            borderRadius: "50%",
            scale: spread,
            translate: "-50% -50%",
            boxShadow: "0 10px 50px #0004, inset 0 0 0 5px #fff",
          }}
        />
      </div>
    </AbsoluteFill>
  );
};
