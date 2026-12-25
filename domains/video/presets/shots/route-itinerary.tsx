/** A schematic route with constant arc-length travel, marked stops and a live destination pulse. */
import { getLength, getPointAtLength } from "@remotion/paths";
import type { FC } from "react";
import { AbsoluteFill, interpolate, useCurrentFrame, useVideoConfig } from "remotion";
import type { ThemeTokens } from "videocreator/primitives";

const defaults = {
  title: "Coastline",
  stops: ["Pier", "Market", "Station", "Cape"],
  accent: "#c74025",
};
type Input = {
  shot: { durationInFrames: number; props: Partial<typeof defaults> };
  theme: ThemeTokens;
};

export const CustomShot: FC<Input> = ({ shot, theme }) => {
  const { width, height } = useVideoConfig();
  const frame = useCurrentFrame();
  const wide = width > height;
  const { title, stops, accent } = { ...defaults, ...shot.props };
  const p = frame / Math.max(1, shot.durationInFrames - 1);
  const distance = interpolate(p, [0, 0.9], [0, 1], { extrapolateRight: "clamp" });
  const unit = Math.min(width, height) / 1080;
  const path =
    "M135 590 C285 510 198 378 410 470 C570 542 505 230 740 303 C975 376 810 84 1068 112";
  const length = getLength(path);
  const firstLength = getLength("M135 590 C285 510 198 378 410 470");
  const secondLength = getLength("M410 470 C570 542 505 230 740 303");
  const stations = [
    { x: 135, y: 590, at: 0 },
    { x: 410, y: 470, at: firstLength },
    { x: 740, y: 303, at: firstLength + secondLength },
    { x: 1068, y: 112, at: length },
  ];
  const current = getPointAtLength(path, length * distance) ?? stations[3]!;
  return (
    <AbsoluteFill
      style={{
        background: "#dfe7d8",
        fontFamily: theme.fontSans,
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <div
        style={{
          fontSize: 99 * unit,
          fontWeight: 740,
          letterSpacing: "-.05em",
          color: "#233f38",
          marginBottom: wide ? 0 : 50 * unit,
        }}
      >
        {title}
      </div>
      <svg aria-hidden width="92%" height={wide ? "77%" : "60%"} viewBox="0 0 1200 700">
        <path d="M0 0H1200V52Q589 138 25 700H0Z" fill="#a3c9c1" />
        {Array.from({ length: 21 }, (_, i) => (
          <g key={i} fill="none" stroke="#f7f4e8" strokeWidth="4" opacity=".86">
            <path d={`M${i * 60} 0L${i * 60 + 180} 700`} />
            <path d={`M0 ${i * 48 - 70}L1200 ${i * 48 - 250}`} />
          </g>
        ))}
        <path
          d={path}
          stroke="#2c4c45"
          opacity=".47"
          fill="none"
          strokeWidth="7"
          strokeDasharray="9 12"
        />
        <path
          d={path}
          stroke={accent}
          strokeWidth="10"
          fill="none"
          pathLength="1"
          strokeDasharray={`${distance} 1`}
          strokeLinecap="round"
        />
        {stations.map(({ x, y, at }, i) => {
          const reached = distance * length >= at - 0.1;
          return (
            <g key={i}>
              <circle
                cx={x}
                cy={y}
                r="17"
                stroke={reached ? accent : "#3f5147"}
                strokeWidth="6"
                fill="#f7f4e8"
              />
              <text
                x={x}
                y={y + (i % 2 ? 85 : -52)}
                textAnchor="middle"
                fontWeight="720"
                fontSize="44"
                fill="#203831"
              >
                {stops?.[i] ?? defaults.stops[i]}
              </text>
            </g>
          );
        })}
        <circle
          cx={current.x}
          cy={current.y}
          fill={accent}
          r={37 + 9 * Math.sin(p * 34)}
          opacity=".25"
        />
        <circle cx={current.x} cy={current.y} fill={accent} r="13" />
      </svg>
    </AbsoluteFill>
  );
};
