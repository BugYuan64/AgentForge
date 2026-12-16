/** Reveal lines in order and keep the active row centered in a scrolling code viewport. */
import type { FC } from "react";
import { AbsoluteFill, Easing, interpolate, useCurrentFrame, useVideoConfig } from "remotion";
import type { ThemeTokens } from "videocreator/primitives";

const defaults = {
  title: "motion.ts",
  lines: [
    'const track = open("studio");',
    "const takes = track.select(3);",
    "",
    "for (const shot of takes) {",
    "  shot.speed(1.25);",
    "  shot.trim(12, 84);",
    "}",
    "await track.render();",
  ],
  accent: "#b5f9a1",
};
type Input = {
  shot: { durationInFrames: number; props: Partial<typeof defaults> };
  theme: ThemeTokens;
};

// Preserve spacing when splitting the display line into tokens.
function tokens(line: string, accent: string) {
  return line
    .split(
      /("[^"]*"|'[^']*'|\b(?:let|var|class|const|function|await|for|of|return|true|false|if|import|from|async|\d+(?:\.\d+)?)\b)/g,
    )
    .map((token, index) => {
      const color =
        index % 2 === 0
          ? "#f1f5ef"
          : /^["']/.test(token)
            ? accent
            : /^\d/.test(token)
              ? "#ffcd90"
              : "#b1abff";
      return (
        <span key={index} style={{ color }}>
          {token}
        </span>
      );
    });
}

export const CustomShot: FC<Input> = ({ shot, theme }) => {
  const frame = useCurrentFrame();
  const { width, height, fps } = useVideoConfig();
  const unit = Math.min(width, height) / 1080;
  const { title, lines, accent } = { ...defaults, ...shot.props };
  const rows = Array.isArray(lines) && lines.length ? lines.map(String) : defaults.lines;
  const position = interpolate(frame, [0, 0.92 * (shot.durationInFrames - 1)], [0, rows.length], {
    extrapolateRight: "clamp",
  });
  const active = Math.min(rows.length - 1, Math.floor(position));
  const enter = Easing.out(Easing.cubic)(Math.min(1, (frame + 2) / (fps * 0.34)));
  const advance = Easing.inOut(Easing.cubic)(Math.min(1, (position - active) * 2.9));
  const cursor = Math.max(0, active - 1 + advance);
  const maxRows = height > width ? 12 : 8;
  const rowHeight = (height > width ? 91 : 78) * unit;
  const longest = Math.max(
    1,
    ...rows.map((line) =>
      Array.from(line).reduce((sum, c) => sum + (c.charCodeAt(0) > 255 ? 1.72 : 1), 0),
    ),
  );
  const fontSize = Math.min(42 * unit, (width * 0.86 - 225 * unit) / (longest * 0.63));
  const offset = Math.min(
    Math.max(0, rows.length - maxRows),
    Math.max(0, cursor - (maxRows - 1) / 2),
  );
  return (
    <AbsoluteFill
      style={{
        background: "radial-gradient(ellipse at 24% 88%,#515d72,#1a222e 67%)",
        justifyContent: "center",
        alignItems: "center",
        fontFamily: theme.fontMono,
      }}
    >
      <section
        style={{
          boxSizing: "border-box",
          width: "86%",
          background: "#0f1218",
          boxShadow: "0 48px 120px #090c1299",
          color: "#d6dcea",
          borderRadius: 31 * unit,
          border: `${2 * unit}px solid #ffffff33`,
          overflow: "hidden",
          scale: 0.95 + enter * 0.05,
        }}
      >
        <header
          style={{
            display: "flex",
            alignItems: "center",
            gap: 15 * unit,
            background: "#242833",
            padding: 33 * unit,
            fontSize: 31 * unit,
          }}
        >
          {["#fc8071", "#ffcb6b", "#71d098"].map((color) => (
            <div
              key={color}
              style={{
                background: color,
                width: 21 * unit,
                height: 21 * unit,
                borderRadius: "50%",
              }}
            />
          ))}
          <span style={{ marginLeft: 32 * unit }}>{title}</span>
        </header>
        <div
          style={{
            position: "relative",
            height: rowHeight * Math.min(rows.length, maxRows),
            overflow: "hidden",
            margin: `${40 * unit}px 0`,
          }}
        >
          <div style={{ position: "absolute", inset: 0, translate: `0 ${-rowHeight * offset}px` }}>
            <div
              style={{
                position: "absolute",
                width: "100%",
                boxSizing: "border-box",
                height: rowHeight,
                background: "#222c30",
                borderLeft: `${7 * unit}px solid ${accent}`,
                top: cursor * rowHeight,
              }}
            />
            {rows.map((line, index) => {
              const visible =
                index < active
                  ? line
                  : index === active
                    ? line.slice(
                        0,
                        Math.ceil(line.length * Math.min(1, (position - active) * 1.48)),
                      )
                    : "";
              return (
                <div
                  key={index}
                  style={{
                    position: "relative",
                    display: "flex",
                    alignItems: "center",
                    height: rowHeight,
                    fontSize,
                    whiteSpace: "pre",
                    opacity: index === active ? 1 : 0.62,
                  }}
                >
                  <span
                    style={{
                      display: "block",
                      width: 92 * unit,
                      textAlign: "right",
                      marginRight: 44 * unit,
                      color: index === active ? accent : "#818b9d",
                      fontSize: fontSize * 0.81,
                    }}
                  >
                    {index + 1}
                  </span>
                  <span>{tokens(visible, accent)}</span>
                  {index === active && (
                    <span
                      style={{
                        background: accent,
                        width: 0.45 * fontSize,
                        height: 1.19 * fontSize,
                        marginLeft: 4 * unit,
                        opacity: Math.floor((frame / fps) * 3) % 2 ? 0.3 : 1,
                      }}
                    />
                  )}
                </div>
              );
            })}
          </div>
        </div>
      </section>
    </AbsoluteFill>
  );
};
