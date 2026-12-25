/** Slice two source plates into scan bands. Static end frames allow seamless insertions. */
import type { FC } from "react";
import { AbsoluteFill, Img, random, useCurrentFrame, useVideoConfig } from "remotion";
import type { ThemeTokens } from "videocreator/primitives";

const defaults = {
  fromAssetId: "",
  toAssetId: "",
  fromTitle: "INPUT",
  toTitle: "OUTPUT",
  accent: "#cef84d",
};
type Input = {
  shot: { durationInFrames: number; props: Partial<typeof defaults> };
  theme: ThemeTokens;
  assetDataUris?: Record<string, string>;
};

export const CustomShot: FC<Input> = ({ shot, theme, assetDataUris }) => {
  const frame = useCurrentFrame();
  const { width, height, fps } = useVideoConfig();
  const p = frame / Math.max(1, shot.durationInFrames - 1);
  const mix = Math.sin(p * Math.PI) ** 2;
  const tick = Math.floor((frame * 15) / fps);
  const { fromAssetId, toAssetId, fromTitle, toTitle, accent } = { ...defaults, ...shot.props };
  const unit = Math.min(width, height) / 1080;
  const plate = (second: boolean) => {
    const src = assetDataUris?.[second ? toAssetId : fromAssetId];
    const text = second ? toTitle : fromTitle;
    return (
      <AbsoluteFill
        style={{
          background: second ? accent : "#14191f",
          color: second ? "#14191f" : accent,
          fontFamily: theme.fontDisplay,
          fontWeight: 900,
          fontSize: Math.min(unit * 307, (width * 0.85) / Math.max(1, text.length)),
          letterSpacing: "-.06em",
          alignItems: "center",
          justifyContent: "center",
          textShadow: `${mix * 15 * unit}px 0 #f52e64,${-mix * 15 * unit}px 0 #32e8ff`,
        }}
      >
        {src ? (
          <Img src={src} style={{ width: "100%", height: "100%", objectFit: "cover" }} />
        ) : (
          text
        )}
      </AbsoluteFill>
    );
  };
  return (
    <AbsoluteFill style={{ background: "#0e0f18", overflow: "hidden" }}>
      {plate(p >= 0.5)}
      {mix > 0.0001 &&
        Array.from({ length: 16 }, (_, i) => {
          const direction = random(37 * tick + i) - 0.5;
          const second = p > (i + 0.5) / 16 + 0.33 * mix * direction;
          return (
            <AbsoluteFill
              key={i}
              style={{ clipPath: `inset(${i * 6.25}% 0 ${(15 - i) * 6.25}% 0)` }}
            >
              <AbsoluteFill style={{ translate: `${direction * mix * 24}% 0` }}>
                {plate(second)}
              </AbsoluteFill>
            </AbsoluteFill>
          );
        })}
      <AbsoluteFill
        style={{
          opacity: mix * 0.34,
          backgroundImage: "repeating-linear-gradient(#14191f 0px 2px, transparent 2px 6px)",
        }}
      />
    </AbsoluteFill>
  );
};
