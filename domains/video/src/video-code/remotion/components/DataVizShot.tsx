import type React from "react";
import { AbsoluteFill, Easing, interpolate, useCurrentFrame, useVideoConfig } from "remotion";
import type { DataVizProps } from "../../../shared/contracts/index.js";
import type { ThemeTokens } from "../themes.js";

const animationOptions = {
  extrapolateLeft: "clamp",
  extrapolateRight: "clamp",
  easing: Easing.out(Easing.cubic),
} as const;
const clamp = { extrapolateLeft: "clamp", extrapolateRight: "clamp" } as const;
const formatNumber = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });

function formatValue(value: number, unit: string, exact = false): string {
  const magnitude = Math.abs(value);
  const number = exact
    ? String(value)
    : magnitude !== 0 && (magnitude < 0.01 || magnitude >= 1e9)
      ? value.toExponential(2)
      : formatNumber.format(value);
  return unit ? `${number}${unit === "%" ? "" : " "}${unit}` : number;
}

const Chart: React.FC<{ props: DataVizProps; scale: number; theme: ThemeTokens }> = ({
  props,
  scale,
  theme,
}) => {
  const frame = useCurrentFrame();
  const { fps, durationInFrames, width, height } = useVideoConfig();
  const timing = Math.max(1, Math.min(fps * 1.15, durationInFrames - 1));
  const progress = interpolate(frame, [0, timing], [0, 1], animationOptions);
  const { series, chartType, unit } = props;
  const peak = Math.max(...series.map(({ value }) => Math.abs(value))) || 1;
  const normalized = series.map(({ value }) => value / peak);
  const min = Math.min(0, ...normalized);
  const max = normalized.every((value) => value === 0) ? 1 : Math.max(0, ...normalized);
  const position = (value: number) => ((value - min) / (max - min)) * 100;
  const zero = position(0);
  const gridlines = [0, 25, 50, 75, 100];

  if (chartType === "leaderboard") {
    const ranked = [...series].sort((left, right) => right.value - left.value);
    const dense = ranked.length > 5;
    return (
      <ol
        style={{
          display: "grid",
          gridTemplateRows: `repeat(${ranked.length}, minmax(0, 1fr))`,
          minHeight: 0,
          gap: 7 * scale,
          padding: 0,
          margin: 0,
          listStyle: "none",
        }}
      >
        {ranked.map((point, index) => {
          const end = position((point.value / peak) * progress);
          const color = point.highlight ? theme.accent : theme.textMuted;
          return (
            <li
              key={index}
              style={{
                display: "grid",
                gridTemplateColumns: `${39 * scale}px minmax(0, 1.2fr) minmax(0, 1.45fr) minmax(0, 0.95fr)`,
                gap: 12 * scale,
                alignItems: "center",
                minHeight: 0,
                padding: `0 ${11 * scale}px`,
                border: `1px solid ${point.highlight ? theme.accent : theme.border}`,
                background: point.highlight ? theme.accentSoft : theme.surface,
                borderRadius: 8 * scale,
              }}
            >
              <span
                aria-label={`Rank ${index + 1}`}
                style={{
                  display: "grid",
                  placeItems: "center",
                  width: 33 * scale,
                  height: 29 * scale,
                  borderRadius: 5 * scale,
                  background: point.highlight ? theme.accent : theme.surfaceMuted,
                  color: point.highlight ? theme.accentText : theme.text,
                  fontFamily: theme.fontMono,
                  fontSize: 15 * scale,
                  fontWeight: 800,
                }}
              >
                {index + 1}
              </span>
              <div
                style={{
                  minWidth: 0,
                  overflowWrap: "anywhere",
                  lineHeight: 1.12,
                  fontSize: (dense ? 15 : 18) * scale,
                }}
              >
                <strong>{point.label}</strong>
                {point.note && (
                  <div
                    style={{
                      marginTop: 3 * scale,
                      color: theme.textMuted,
                      fontSize: (dense ? 11 : 13) * scale,
                    }}
                  >
                    {point.note}
                  </div>
                )}
              </div>
              <div
                aria-hidden
                style={{
                  position: "relative",
                  height: 13 * scale,
                  borderRadius: 4 * scale,
                  background: theme.surfaceMuted,
                }}
              >
                {gridlines.slice(1, -1).map((tick) => (
                  <div
                    key={tick}
                    style={{
                      position: "absolute",
                      insetBlock: 0,
                      left: `${tick}%`,
                      borderLeft: `1px solid ${theme.border}`,
                    }}
                  />
                ))}
                <div
                  style={{
                    position: "absolute",
                    left: `${Math.min(zero, end)}%`,
                    width: `${Math.abs(zero - end)}%`,
                    insetBlock: 0,
                    borderRadius: 4 * scale,
                    background: color,
                  }}
                />
              </div>
              <strong
                style={{
                  color: point.highlight ? theme.accent : theme.text,
                  textAlign: "right",
                  fontFamily: theme.fontMono,
                  fontSize: (dense ? 14 : 17) * scale,
                  lineHeight: 1.15,
                  overflowWrap: "anywhere",
                }}
              >
                {formatValue(point.value * progress, unit, frame >= timing)}
              </strong>
            </li>
          );
        })}
      </ol>
    );
  }

  const points = normalized.map((value, index) => ({
    x: ((index + 0.5) / series.length) * 100,
    y: 100 - position(value),
  }));
  const path = points.map(({ x, y }, index) => `${index === 0 ? "M" : "L"} ${x} ${y}`).join(" ");
  let pathDistance = 0;
  const pointDistances = points.map(({ x, y }, index) => {
    const previous = points[index - 1];
    if (previous) pathDistance += Math.hypot(x - previous.x, y - previous.y);
    return pathDistance;
  });
  const lineProgress = interpolate(frame, [0, timing * 0.92], [0, 1], clamp);
  const columns = width / height < 1.2 ? Math.min(4, series.length) : series.length;
  return (
    <div
      style={{
        minHeight: 0,
        display: "grid",
        gridTemplateRows: "minmax(0, 1fr) auto",
        gap: 16 * scale,
      }}
    >
      <div
        style={{
          minHeight: 0,
          display: "grid",
          gridTemplateColumns: `${56 * scale}px minmax(0, 1fr)`,
          gap: 12 * scale,
          boxSizing: "border-box",
          padding: `${20 * scale}px ${18 * scale}px`,
          border: `1px solid ${theme.border}`,
          borderRadius: 12 * scale,
          background: theme.bgAlt,
        }}
      >
        <div
          aria-hidden
          style={{
            position: "relative",
            color: theme.textMuted,
            fontFamily: theme.fontMono,
            fontSize: 13 * scale,
            textAlign: "right",
          }}
        >
          {gridlines.map((tick) => (
            <span
              key={tick}
              style={{ position: "absolute", right: 0, bottom: `${tick}%`, translate: "0 50%" }}
            >
              {formatValue((min * (1 - tick / 100) + max * (tick / 100)) * peak, "")}
            </span>
          ))}
        </div>
        <div style={{ position: "relative", minWidth: 0, minHeight: 0 }}>
          {gridlines.map((tick) => (
            <div
              aria-hidden
              key={tick}
              style={{
                position: "absolute",
                left: 0,
                right: 0,
                bottom: `${tick}%`,
                borderBottom: `1px solid ${theme.border}`,
              }}
            />
          ))}
          {zero > 0 && zero < 100 && (
            <div
              aria-hidden
              style={{
                position: "absolute",
                left: 0,
                right: 0,
                bottom: `${zero}%`,
                borderBottom: `1px dashed ${theme.textMuted}`,
              }}
            />
          )}
          {chartType === "bar" ? (
            points.map(({ x }, index) => {
              const point = series[index]!;
              const end = position((point.value / peak) * progress);
              const color = point.highlight ? theme.accent : theme.textMuted;
              return (
                <div
                  key={index}
                  aria-hidden
                  style={{
                    position: "absolute",
                    left: `${x}%`,
                    bottom: `${Math.min(zero, end)}%`,
                    width: `${Math.min(13, 65 / series.length)}%`,
                    height: `${Math.abs(zero - end)}%`,
                    translate: "-50% 0",
                    borderRadius:
                      point.value < 0
                        ? `0 0 ${6 * scale}px ${6 * scale}px`
                        : `${6 * scale}px ${6 * scale}px 0 0`,
                    background: color,
                    opacity: point.highlight ? 1 : 0.72,
                  }}
                />
              );
            })
          ) : (
            <>
              <svg
                aria-hidden
                viewBox="0 0 100 100"
                preserveAspectRatio="none"
                style={{ position: "absolute", width: "100%", height: "100%", overflow: "visible" }}
              >
                <path
                  d={path}
                  pathLength={1}
                  fill="none"
                  stroke={theme.accent}
                  strokeWidth={Math.max(1, 3 * scale)}
                  vectorEffect="non-scaling-stroke"
                  strokeLinejoin="round"
                  strokeDasharray="1 1"
                  strokeDashoffset={1 - lineProgress}
                />
              </svg>
              {points.map(({ x, y }, index) => {
                const highlighted = series[index]!.highlight;
                const radius = scale * (highlighted ? 7 : 4);
                const start = (pointDistances[index]! / pathDistance) * timing * 0.92;
                return (
                  <div
                    key={index}
                    aria-hidden
                    style={{
                      position: "absolute",
                      left: `${x}%`,
                      top: `${y}%`,
                      width: radius * 2,
                      height: radius * 2,
                      boxSizing: "border-box",
                      translate: "-50% -50%",
                      borderRadius: "50%",
                      opacity: interpolate(frame, [start, start + timing * 0.08], [0, 1], clamp),
                      background: highlighted ? theme.accent : theme.bgAlt,
                      border: `${Math.max(1, 2 * scale)}px solid ${theme.accent}`,
                    }}
                  />
                );
              })}
            </>
          )}
        </div>
      </div>
      <div
        style={{
          display: "grid",
          gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
          gap: 8 * scale,
        }}
      >
        {series.map((point, index) => (
          <div
            key={index}
            style={{
              minWidth: 0,
              padding: `${7 * scale}px ${10 * scale}px`,
              background: point.highlight ? theme.accentSoft : theme.surface,
              borderTop: `2px solid ${point.highlight ? theme.accent : theme.border}`,
              color: theme.text,
              lineHeight: 1.12,
              overflowWrap: "anywhere",
            }}
          >
            <div style={{ fontSize: 15 * scale }}>{point.label}</div>
            <strong
              style={{
                display: "block",
                marginTop: 4 * scale,
                fontSize: 21 * scale,
                fontFamily: theme.fontMono,
                color: point.highlight ? theme.accent : theme.text,
              }}
            >
              {formatValue(point.value * progress, unit, frame >= timing)}
            </strong>
            {point.note && (
              <div style={{ marginTop: 3 * scale, fontSize: 13 * scale, color: theme.textMuted }}>
                {point.note}
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
};

export const DataVizShot: React.FC<{ props: DataVizProps; theme: ThemeTokens }> = ({
  props,
  theme,
}) => {
  const { width, height } = useVideoConfig();
  const scale = Math.min(width, height) / 1080;
  return (
    <AbsoluteFill
      style={{
        boxSizing: "border-box",
        display: "grid",
        gridTemplateRows: "auto minmax(0, 1fr) auto",
        padding: 52 * scale,
        gap: 20 * scale,
        overflow: "hidden",
        color: theme.text,
        fontFamily: theme.fontSans,
        background: `linear-gradient(155deg, ${theme.bg}, ${theme.bgAlt})`,
      }}
    >
      <header style={{ display: "grid", gap: 8 * scale, overflowWrap: "anywhere" }}>
        <div
          aria-hidden
          style={{ background: theme.accent, width: 46 * scale, height: 4 * scale }}
        />
        <h1
          style={{
            margin: 0,
            fontFamily: theme.fontDisplay,
            fontSize: 56 * scale,
            fontWeight: 850,
            lineHeight: 1.06,
            letterSpacing: "-0.035em",
          }}
        >
          {props.title}
        </h1>
        {props.subtitle && (
          <p style={{ margin: 0, color: theme.textMuted, fontSize: 23 * scale, lineHeight: 1.25 }}>
            {props.subtitle}
          </p>
        )}
      </header>
      <Chart props={props} theme={theme} scale={scale} />
      {props.footerNote && (
        <p
          style={{
            margin: 0,
            color: theme.textMuted,
            fontSize: 17 * scale,
            lineHeight: 1.2,
            overflowWrap: "anywhere",
          }}
        >
          {props.footerNote}
        </p>
      )}
    </AbsoluteFill>
  );
};
