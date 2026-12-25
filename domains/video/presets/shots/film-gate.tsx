/** A two-exposure transition with traveling sprockets, deterministic dust and a warm emulsion flare. */
import type { FC } from "react";
import {
  AbsoluteFill,
  Easing,
  Img,
  interpolate,
  random,
  useCurrentFrame,
  useVideoConfig,
} from "remotion";
import type { ThemeTokens } from "videocreator/primitives";

const defaults = {
  fromAssetId: "",
  toAssetId: "",
  fromTitle: "Dusk",
  toTitle: "Dawn",
  accent: "#ff6724",
};
type Input = {
  shot: { durationInFrames: number; props: Partial<typeof defaults> };
  theme: ThemeTokens;
  assetDataUris?: Record<string, string>;
};

export const CustomShot: FC<Input> = ({ shot, theme, assetDataUris }) => {
  const frame = useCurrentFrame();
  const { width, height, fps } = useVideoConfig();
  const unit = Math.min(width, height) / 1080;
  const p = frame / Math.max(1, shot.durationInFrames - 1);
  const { fromAssetId, toAssetId, fromTitle, toTitle, accent } = { ...defaults, ...shot.props };
  const travel = interpolate(p, [0.18, 0.82], [0, 1], {
    easing: Easing.bezier(0.72, 0, 0.24, 1),
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });
  const flare = Math.sin(travel * Math.PI);
  const tick = Math.floor((frame * 18) / fps);
  const jitter = (random(`gate-${tick}`) - 0.5) * flare * 11;
  return (
    <AbsoluteFill
      style={{
        background: "#100c0b",
        fontFamily: theme.fontDisplay,
        color: "#fff7e6",
        overflow: "hidden",
      }}
    >
      {[fromAssetId, toAssetId].map((id, i) => {
        const src = assetDataUris?.[id];
        return (
          <AbsoluteFill
            key={i}
            style={{
              translate: `${jitter}px ${(i - travel) * 101}%`,
              overflow: "hidden",
              background:
                i === 0
                  ? "radial-gradient(ellipse at 70% 40%,#895654,#37294d 53%,#170f1b)"
                  : "radial-gradient(ellipse at 31% 40%,#ffc279,#f56947 62%,#862728)",
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            {src ? (
              <Img src={src} style={{ width: "100%", height: "100%", objectFit: "cover" }} />
            ) : (
              <>
                <div
                  style={{
                    position: "absolute",
                    width: 480 * unit,
                    height: 480 * unit,
                    borderRadius: "50%",
                    border: `${2 * unit}px solid #fff9`,
                    translate: `${i === 0 ? 21 : -21}% ${Math.sin(p * Math.PI) * 14}%`,
                  }}
                />
                <div
                  style={{
                    fontFamily: `'Instrument Serif', Georgia, ${theme.fontDisplay}`,
                    fontSize: 242 * unit,
                    fontStyle: "italic",
                    letterSpacing: "-.065em",
                  }}
                >
                  {i === 0 ? fromTitle : toTitle}
                </div>
              </>
            )}
          </AbsoluteFill>
        );
      })}
      {["0%", "96%"].map((left) => (
        <div
          key={left}
          style={{
            position: "absolute",
            left,
            top: "-20%",
            bottom: "-20%",
            width: "4%",
            background: "#151313",
            opacity: Math.min(1, flare * 3),
            translate: `0 ${-((travel * 18) % 1) * 90 * unit}px`,
          }}
        >
          {Array.from({ length: Math.ceil((height / (90 * unit)) * 1.45) }, (_, i) => (
            <div
              key={i}
              style={{
                height: 50 * unit,
                margin: `${40 * unit}px auto`,
                width: "62%",
                borderRadius: 6 * unit,
                background: "#eee1cc",
              }}
            />
          ))}
        </div>
      ))}
      {Array.from({ length: 70 }, (_, i) => (
        <div
          key={i}
          style={{
            position: "absolute",
            left: `${100 * random(tick * 713 + i)}%`,
            top: `${100 * random(tick * 713 + i + 70)}%`,
            height: (i % 27 === 0 ? 125 : 5) * unit,
            width: 3 * unit,
            background: "#fff",
            opacity: 0.45 * flare,
          }}
        />
      ))}
      <AbsoluteFill
        style={{
          background: `radial-gradient(ellipse at ${120 * travel - 10}% 48%,#fff8ce 0%,${accent} 25%,transparent 74%)`,
          mixBlendMode: "screen",
          opacity: flare * 0.86,
        }}
      />
    </AbsoluteFill>
  );
};
