/** Axonometric layer diagram with a frame-driven exploded view and anchored leader lines. */
import type { FC } from "react";
import { AbsoluteFill, Easing, interpolate, useCurrentFrame, useVideoConfig } from "remotion";
import type { ThemeTokens } from "videocreator/primitives";

const defaults = {
  title: "Inside the stack",
  labels: ["Cover glass", "Sensor grid", "Logic board", "Backplate"],
  accent: "#f75d34",
};
type Input = {
  shot: { durationInFrames: number; props: Partial<typeof defaults> };
  theme: ThemeTokens;
};

export const CustomShot: FC<Input> = ({ shot, theme }) => {
  const frame = useCurrentFrame();
  const { width, height } = useVideoConfig();
  const p = frame / Math.max(1, shot.durationInFrames - 1);
  const { title, labels, accent } = { ...defaults, ...shot.props };
  const reveal = interpolate(p, [0, 0.12, 0.7, 1], [0, 0, 1, 1], {
    easing: Easing.bezier(0.57, 0, 0.15, 1),
  });
  const wide = width > height;
  const unit = Math.min(width, height) / 1080;
  const layers = [
    ["#ccedf0", "#96bfc8"],
    ["#263842", "#102431"],
    [accent, "#892f22"],
    ["#cad0ca", "#738288"],
  ];
  return (
    <AbsoluteFill
      style={{
        background: "#ebece5",
        fontFamily: theme.fontSans,
        color: "#16232c",
        flexDirection: wide ? "row" : "column",
        alignItems: "center",
        justifyContent: "center",
        gap: wide ? 0 : 20 * unit,
      }}
    >
      <div
        style={{
          width: wide ? "30%" : "88%",
          fontFamily: theme.fontDisplay,
          fontSize: (wide ? 112 : 80) * unit,
          fontWeight: 740,
          letterSpacing: "-.055em",
          textAlign: wide ? "left" : "center",
          lineHeight: 1.08,
        }}
      >
        {title}
      </div>
      <svg
        aria-hidden
        width={wide ? "59%" : "93%"}
        height={wide ? "95%" : height === width ? "79%" : "65%"}
        viewBox="0 0 1100 1040"
      >
        <path
          d="M95 853 L345 742 L622 868 L372 978 Z"
          style={{ filter: "blur(24px)" }}
          fill="#172d36"
          opacity={0.24 * reveal}
        />
        {[3, 2, 1, 0].map((i) => {
          const y = 501 + (i - 1.5) * (34 + 197 * reveal);
          const [top, side] = layers[i]!;
          const text = String(labels?.[i] ?? defaults.labels[i]);
          return (
            <g key={i} transform={`translate(0 ${y})`}>
              <path
                d="M62 -8V26L382 166L697 22V-12L380 114Z"
                fill={side}
                stroke="#142937"
                strokeWidth="2"
              />
              <path
                d="M62 -8L377 -148L697 -12L382 132Z"
                fill={top}
                fillOpacity={i === 0 ? 0.86 : 1}
                stroke="#142937"
                strokeWidth="3"
              />
              <path d="M382 132V166" stroke="#142937" strokeWidth="2" />
              {i === 0 && (
                <path
                  d="M147 -13L376 -113 M205 -13L438 -113"
                  stroke="#fff"
                  strokeWidth="10"
                  opacity=".8"
                />
              )}
              {i === 1 &&
                Array.from({ length: 11 }, (_, n) => (
                  <g key={n} stroke="#99c6cc" opacity=".75" strokeWidth="2">
                    <path d={`M${133 + 24 * n} ${-8 - 10.7 * n}l250 106`} />
                    <path d={`M${133 + 24 * n} ${-8 + 10.7 * n}l250 -110`} />
                  </g>
                ))}
              {i === 2 && (
                <g>
                  <path d="M295 -8l84 -38l85 37l-83 39Z" fill="#1d313e" />
                  <path
                    d="M344 1L255 40L202 15 M396 -19L479 -57L557 -22 M398 3L468 37L535 8"
                    stroke="#fff"
                    strokeWidth="5"
                    fill="none"
                  />
                </g>
              )}
              <g opacity={Math.max(0, (reveal - 0.31) * 1.45)}>
                <circle cx="630" cy="-12" r="7" fill="#112235" />
                <path d="M630 -12H714L758 -56H802" stroke="#112235" fill="none" strokeWidth="2" />
                <text
                  x="821"
                  y="-45"
                  fontSize={Math.min(40, 390 / Math.max(1, text.length))}
                  fill="#122834"
                >
                  {text}
                </text>
              </g>
            </g>
          );
        })}
      </svg>
    </AbsoluteFill>
  );
};
