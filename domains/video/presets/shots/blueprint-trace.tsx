/** Trace any catalog SVG path over ruled drafting paper, then introduce a project blueprint overlay. */
import type { FC } from "react";
import { AbsoluteFill, interpolate, useCurrentFrame, useVideoConfig } from "remotion";
import { BlueprintOverlay, SvgPathDraw, type ThemeTokens } from "videocreator/primitives";

const defaults = {
  title: "Power module",
  subtitle: "Copper traces",
  accent: "#98f0ee",
  blueprintAssetId: "",
  viewBox: "0 0 520 406",
  strokeWidth: 4,
  pathData:
    "M157 103H363V303H157Z M189 137H331V269H189Z M157 141H82L48 107H20 M157 182H20 M157 224H55L20 259 M157 265H82L48 299H20 M363 141H438L472 107H500 M363 182H500 M363 224H465L500 259 M363 265H438L472 299H500 M198 103V54L162 18 M240 103V18 M280 103V18 M322 103V54L358 18 M198 303V352L162 388 M240 303V388 M280 303V388 M322 303V352L358 388 M212 164H269 M212 187H309 M212 210H309 M212 233H252",
};
type Input = {
  shot: { durationInFrames: number; props: Partial<typeof defaults> };
  theme: ThemeTokens;
  assetDataUris?: Record<string, string>;
};

export const CustomShot: FC<Input> = ({ shot, theme, assetDataUris }) => {
  const frame = useCurrentFrame();
  const { width, height } = useVideoConfig();
  const { title, subtitle, accent, blueprintAssetId, pathData, viewBox, strokeWidth } = {
    ...defaults,
    ...shot.props,
  };
  const blueprint = assetDataUris?.[blueprintAssetId];
  const unit = Math.min(width, height) / 1080;
  const vertical = height > width;
  const wide = width > height;
  const p = frame / Math.max(1, shot.durationInFrames - 1);
  const grid = `${40 * unit}px ${40 * unit}px`;
  const rule =
    "linear-gradient(#a9e9ff24 1px,transparent 1px),linear-gradient(90deg,#a9e9ff24 1px,transparent 1px)";
  const phase = interpolate(p, [0, 0.76, 1], [0, 1, 1]);
  return (
    <AbsoluteFill
      style={{
        overflow: "hidden",
        background: "#0e3666",
        backgroundImage: rule,
        backgroundSize: grid,
        fontFamily: theme.fontMono,
        color: "white",
      }}
    >
      <div style={{ position: "absolute", inset: "5%", border: `${2 * unit}px solid #9ac5e0` }}>
        <div
          style={{
            position: "absolute",
            left: "5%",
            top: wide ? "42%" : vertical ? "10%" : "7%",
            width: wide ? "34%" : "90%",
            textAlign: wide ? "left" : "center",
          }}
        >
          <div
            style={{
              fontFamily: theme.fontDisplay,
              fontSize: (wide ? 80 : 71) * unit,
              fontWeight: 620,
              lineHeight: 1.06,
            }}
          >
            {title}
          </div>
          <div style={{ fontSize: 33 * unit, color: accent, marginTop: 22 * unit }}>{subtitle}</div>
        </div>
        <div
          style={{
            position: "absolute",
            top: wide ? "12%" : "32%",
            right: wide ? "7%" : "10%",
            width: wide ? "49%" : "80%",
            height: wide ? "76%" : "58%",
          }}
        >
          {blueprint && (
            <BlueprintOverlay src={blueprint} opacity={phase * 0.58} tintColor="#daeefd" />
          )}
          <SvgPathDraw
            d={pathData}
            viewBox={viewBox}
            stroke={accent}
            strokeWidth={strokeWidth}
            durationInFrames={Math.ceil(shot.durationInFrames * 0.74)}
          />
          <div
            style={{
              position: "absolute",
              left: `${100 * phase}%`,
              top: 0,
              bottom: 0,
              width: 3 * unit,
              background: "#d8fdff",
              boxShadow: "0 0 33px 9px #98f0ee8c",
              opacity: Math.sin(phase * Math.PI),
            }}
          />
          {["0%", "100%"].flatMap((left) =>
            ["0%", "100%"].map((top) => (
              <div
                key={left + top}
                style={{
                  position: "absolute",
                  top,
                  left,
                  translate: "-50% -50%",
                  fontSize: 48 * unit,
                  color: "#98f0ee",
                }}
              >
                +
              </div>
            )),
          )}
        </div>
      </div>
    </AbsoluteFill>
  );
};
