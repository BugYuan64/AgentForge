/** Clip an area chart to the current sample time and lock the readout to the interpolated value. */
import { type FC, useId } from "react";
import { AbsoluteFill, Easing, interpolate, useCurrentFrame, useVideoConfig } from "remotion";
import type { ThemeTokens } from "videocreator/primitives";

const defaults = {
  title: "Peak output",
  unit: "kW",
  accent: "#f0422e",
  values: [2.5, 4, 3.8, 7, 8.3, 6.1, 9, 11.6, 11.2, 14.9, 16.3, 19.2],
  startLabel: "06:00",
  endLabel: "18:00",
};
type Input = {
  shot: { durationInFrames: number; props: Partial<typeof defaults> };
  theme: ThemeTokens;
};

export const CustomShot: FC<Input> = ({ shot, theme }) => {
  const { width, height } = useVideoConfig();
  const frame = useCurrentFrame();
  const mask = useId();
  const fill = useId();
  const { title, accent, unit, values, startLabel, endLabel } = { ...defaults, ...shot.props };
  const samples =
    Array.isArray(values) && values.length > 1 && values.every(Number.isFinite)
      ? values
      : defaults.values;
  const factor = Math.min(width, height) / 1080;
  const p = interpolate(frame, [0, (shot.durationInFrames - 1) * 0.89], [0, 1], {
    easing: Easing.bezier(0.4, 0.02, 0.29, 1),
    extrapolateRight: "clamp",
  });
  const cursor = p * (samples.length - 1);
  const index = Math.min(samples.length - 2, Math.floor(cursor));
  const live = interpolate(cursor, [index, index + 1], [samples[index]!, samples[index + 1]!]);
  const minimum = Math.min(0, ...samples);
  const maximum = Math.max(0, ...samples);
  const chartWidth = width * 0.84;
  const chartHeight = height * 0.46;
  const x = (i: number) => (chartWidth * i) / (samples.length - 1);
  const y = (v: number) => chartHeight * (1 - (v - minimum) / (maximum - minimum || 1));
  const path = samples.map((v, i) => `${i === 0 ? "M" : "L"}${x(i)} ${y(v)}`).join(" ");
  return (
    <AbsoluteFill
      style={{
        background: "#fbf8ed",
        color: "#24201b",
        fontFamily: theme.fontSans,
        padding: "0 8%",
        justifyContent: "center",
      }}
    >
      <div style={{ fontSize: 45 * factor, fontWeight: 580 }}>{title}</div>
      <div
        style={{
          fontSize: 135 * factor,
          fontWeight: 720,
          letterSpacing: "-.07em",
          lineHeight: 1.16,
          fontVariantNumeric: "tabular-nums",
        }}
      >
        {live.toFixed(1)}{" "}
        <span style={{ fontSize: 58 * factor, letterSpacing: "-.045em", color: accent }}>
          {unit}
        </span>
      </div>
      <svg
        aria-hidden
        width={chartWidth}
        height={chartHeight}
        style={{ overflow: "visible", marginTop: 44 * factor }}
      >
        <defs>
          <clipPath id={mask}>
            <rect x="0" y={-18 * factor} width={x(cursor)} height={chartHeight + 36 * factor} />
          </clipPath>
          <linearGradient id={fill} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor={accent} stopOpacity=".34" />
            <stop offset="1" stopColor={accent} stopOpacity=".01" />
          </linearGradient>
        </defs>
        {Array.from({ length: 6 }, (_, i) => (
          <path
            key={i}
            d={`M0 ${(chartHeight * i) / 5}H${chartWidth}`}
            stroke="#d8d3c5"
            strokeWidth={2 * factor}
          />
        ))}
        <path
          d={path}
          stroke="#cfc5ac"
          strokeDasharray={`${6 * factor} ${10 * factor}`}
          strokeWidth={3 * factor}
          fill="none"
        />
        <g clipPath={`url(#${mask})`}>
          <path d={`${path} L${chartWidth} ${y(0)}H0Z`} fill={`url(#${fill})`} />
          <path
            d={path}
            stroke={accent}
            strokeWidth={8 * factor}
            strokeLinejoin="round"
            fill="none"
          />
        </g>
        <path
          d={`M${x(cursor)} ${y(live)}V${chartHeight}`}
          stroke={accent}
          strokeWidth={2 * factor}
          strokeDasharray="7 7"
        />
        <circle cx={x(cursor)} cy={y(live)} r={24 * factor} fill={accent} opacity=".2" />
        <circle cx={x(cursor)} cy={y(live)} r={12 * factor} fill={accent} />
      </svg>
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          fontFamily: theme.fontMono,
          fontSize: 32 * factor,
          marginTop: 21 * factor,
        }}
      >
        <span>{startLabel}</span>
        <span>{endLabel}</span>
      </div>
    </AbsoluteFill>
  );
};
