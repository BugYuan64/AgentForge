/** Word-by-word type choreography. Timed caption pages or uniform musical subdivisions. */
import type { Caption } from "@remotion/captions";
import type { FC } from "react";
import { AbsoluteFill, Img, spring, useCurrentFrame, useVideoConfig } from "remotion";
import type { ThemeTokens } from "videocreator/primitives";

const defaults = {
  words: ["FIND", "YOUR", "OWN", "RHYTHM"],
  accent: "#ff6738",
  backdropAssetId: "",
  captions: [] as Caption[],
  bpm: 0,
};
type Input = {
  shot: { durationInFrames: number; props: Partial<typeof defaults> };
  theme: ThemeTokens;
  assetDataUris?: Record<string, string>;
};

export const CustomShot: FC<Input> = ({ shot, theme, assetDataUris }) => {
  const frame = useCurrentFrame();
  const { width, height, fps } = useVideoConfig();
  const { words, accent, backdropAssetId, captions, bpm } = { ...defaults, ...shot.props };
  const background = assetDataUris?.[backdropAssetId];
  const text = Array.isArray(words) && words.length ? words.map(String) : defaults.words;
  const timeMs = (frame * 1000) / fps;
  const duration = bpm > 0 ? 60000 / bpm : (shot.durationInFrames * 1000) / (fps * text.length);
  const tokens: Caption[] =
    Array.isArray(captions) && captions.length
      ? captions
      : text.map((word, i) => ({
          text: word,
          startMs: i * duration,
          endMs: (i + 1) * duration,
          timestampMs: null,
          confidence: null,
        }));
  const index = tokens.findIndex((word) => word.startMs <= timeMs && word.endMs > timeMs);
  const focus =
    index < 0
      ? Math.max(
          0,
          tokens.findLastIndex((word) => word.startMs <= timeMs),
        )
      : index;
  const start = Math.floor(focus / 4) * 4;
  const unit = Math.min(width, height) / 1080;
  const page = tokens.slice(start, start + 4);
  const longest = Math.max(
    1,
    ...page.map((token) =>
      Array.from(token.text).reduce(
        (sum, c) => sum + (/[A-Z]/.test(c) ? 0.8 : c.charCodeAt(0) > 255 ? 1.04 : 0.68),
        0,
      ),
    ),
  );
  const size = Math.min((width * 0.76) / longest, height * 0.179);
  return (
    <AbsoluteFill
      style={{
        background: "#141316",
        fontFamily: theme.fontDisplay,
        alignItems: "center",
        justifyContent: "center",
        overflow: "hidden",
      }}
    >
      {background && (
        <Img
          src={background}
          style={{
            position: "absolute",
            width: "100%",
            height: "100%",
            objectFit: "cover",
            opacity: 0.44,
          }}
        />
      )}
      <div
        style={{
          position: "relative",
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          rotate: "-5deg",
        }}
      >
        {page.map(({ text, startMs, endMs }, i) => {
          const active = index === start + i;
          const pulse = spring({
            frame: frame - Math.round((startMs * fps) / 1000),
            fps,
            durationInFrames: Math.max(2, Math.round((endMs - startMs) * fps * 0.00052)),
            config: { damping: 13, stiffness: 190 },
          });
          return (
            <div
              key={i}
              style={{
                position: "relative",
                fontSize: size,
                fontWeight: 950,
                lineHeight: 1.1,
                letterSpacing: "-.04em",
                color: active ? "#150e0e" : "white",
                opacity: active ? 1 : timeMs >= endMs ? 0.78 : 0.29,
                whiteSpace: "pre",
                scale: active ? 0.88 + pulse * 0.18 : 1,
              }}
            >
              {active && (
                <div
                  style={{
                    position: "absolute",
                    inset: `${unit * 4}px -5%`,
                    background: accent,
                    scale: `1 ${0.88 + pulse * 0.12}`,
                    borderRadius: 6 * unit,
                  }}
                />
              )}
              <span style={{ position: "relative" }}>{text}</span>
            </div>
          );
        })}
      </div>
    </AbsoluteFill>
  );
};
