/** Three concentric gauges with independent spring dynamics and a number roll-up. */
import type { FC } from "react";
import { AbsoluteFill, spring, useCurrentFrame, useVideoConfig } from "remotion";
import type { ThemeTokens } from "videocreator/primitives";

const defaults = {
  title: "Daily goals",
  labels: ["Move", "Exercise", "Stand"],
  values: [92, 75, 58],
  colors: ["#ff6c79", "#ebf885", "#73e4ec"],
};
type Input = {
  shot: { durationInFrames: number; props: Partial<typeof defaults> };
  theme: ThemeTokens;
};

export const CustomShot: FC<Input> = ({ shot, theme }) => {
  const frame = useCurrentFrame();
  const { width, height, fps } = useVideoConfig();
  const unit = Math.min(width, height) / 1080;
  const wide = width > height;
  const { title, labels, values, colors } = { ...defaults, ...shot.props };
  const entries = defaults.values.map((fallback, i) => {
    const target = Math.max(0, Math.min(100, Number.isFinite(values?.[i]) ? values[i]! : fallback));
    const amount = spring({
      frame,
      fps,
      durationInFrames: Math.ceil(shot.durationInFrames * 0.65),
      delay: Math.round(i * 0.068 * shot.durationInFrames),
      config: { mass: 1.12, stiffness: 96, damping: 14 },
    });
    return {
      value: Math.min(100, target * amount),
      color: colors?.[i] ?? defaults.colors[i],
      label: String(labels?.[i] ?? defaults.labels[i]),
    };
  });
  const average = entries.reduce((sum, entry) => sum + entry.value / 3, 0);
  const diameter = wide ? "47%" : height === width ? "55%" : "83%";
  return (
    <AbsoluteFill
      style={{
        background: "radial-gradient(ellipse at 30% 70%,#242b31,#0c1014)",
        fontFamily: theme.fontSans,
        color: "#f4f8fc",
        flexDirection: wide ? "row" : "column",
        alignItems: "center",
        justifyContent: "center",
        gap: wide ? 89 * unit : 41 * unit,
      }}
    >
      <svg
        aria-hidden
        viewBox="0 0 840 840"
        width={diameter}
        style={{ flexShrink: 0, aspectRatio: "1", maxHeight: "87%" }}
      >
        {entries.map(({ value, color }, i) => {
          const r = 361 - i * 76;
          const angle = value * 0.02 * Math.PI;
          return (
            <g key={i}>
              <circle
                cx="420"
                cy="420"
                r={r}
                stroke={color}
                strokeWidth="58"
                opacity=".11"
                fill="none"
              />
              <circle
                cx="420"
                cy="420"
                r={r}
                stroke={color}
                pathLength="100"
                strokeWidth="58"
                strokeLinecap="round"
                strokeDasharray={`${value} 100`}
                fill="none"
                transform="rotate(-90 420 420)"
              />
              <circle
                cx={420 + r * Math.sin(angle)}
                cy={420 - r * Math.cos(angle)}
                r="10"
                fill="#10181a"
              />
            </g>
          );
        })}
        <text x="420" y="448" fill="#f4f8fc" fontSize="90" fontWeight="700" textAnchor="middle">
          {Math.round(average)}%
        </text>
      </svg>
      <section style={{ width: wide ? "35%" : "80%" }}>
        <div
          style={{
            fontFamily: theme.fontDisplay,
            fontSize: Math.min(93, 780 / Math.max(1, title.length)) * unit,
            fontWeight: 760,
            letterSpacing: "-.047em",
            lineHeight: 1.1,
            marginBottom: 38 * unit,
          }}
        >
          {title}
        </div>
        {entries.map(({ value, color, label }, i) => (
          <div
            key={i}
            style={{
              display: "flex",
              alignItems: "center",
              gap: 23 * unit,
              padding: `${21 * unit}px 0`,
              borderTop: "1px solid #fff4",
              fontSize: 41 * unit,
            }}
          >
            <span
              style={{
                width: 24 * unit,
                height: 24 * unit,
                borderRadius: "50%",
                background: color,
              }}
            />
            <span>{label}</span>
            <span style={{ marginLeft: "auto", fontFamily: theme.fontMono, color }}>
              {Math.round(value)}%
            </span>
          </div>
        ))}
      </section>
    </AbsoluteFill>
  );
};
