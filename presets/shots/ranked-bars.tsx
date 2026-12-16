/** A rank race. Categories keep their identity and briefly cross lanes when their values swap order. */
import type { FC } from "react";
import { AbsoluteFill, Easing, interpolate, useCurrentFrame, useVideoConfig } from "remotion";
import type { ThemeTokens } from "videocreator/primitives";

const defaults = {
  title: "Energy mix",
  labels: ["Solar", "Wind", "Hydro", "Gas"],
  startValues: [7, 19, 32, 42],
  endValues: [39, 28, 18, 15],
  unit: "%",
  accent: "#72e8b5",
};
type Input = {
  shot: { durationInFrames: number; props: Partial<typeof defaults> };
  theme: ThemeTokens;
};

export const CustomShot: FC<Input> = ({ shot, theme }) => {
  const { width, height } = useVideoConfig();
  const frame = useCurrentFrame();
  const { title, labels, startValues, endValues, unit, accent } = { ...defaults, ...shot.props };
  const factor = Math.min(width, height) / 1080;
  const p = interpolate(
    frame,
    [0, 0.08, 0.9, 1].map((n) => n * (shot.durationInFrames - 1)),
    [0, 0, 1, 1],
    { easing: Easing.inOut(Easing.cubic) },
  );
  const metric = (list: number[], fallback: number[]) =>
    fallback.map((sample, i) => (Number.isFinite(list?.[i]) ? Math.max(0, list[i]!) : sample));
  const before = metric(startValues, defaults.startValues);
  const after = metric(endValues, defaults.endValues);
  const maximum = Math.max(1, ...before, ...after);
  const values = before.map((start, i) => start + (after[i]! - start) * p);
  const row = (height > width ? 243 : 149) * factor;
  const colors = [accent, "#f5d69a", "#a9bafb", "#e9a0c1"];
  return (
    <AbsoluteFill
      style={{
        background: "#122520",
        fontFamily: theme.fontSans,
        alignItems: "center",
        justifyContent: "center",
        color: "#f3f8ed",
      }}
    >
      <section style={{ width: "83%" }}>
        <div
          style={{
            fontFamily: theme.fontDisplay,
            fontSize: 100 * factor,
            fontWeight: 700,
            letterSpacing: "-.052em",
            marginBottom: 60 * factor,
          }}
        >
          {title}
        </div>
        <div style={{ position: "relative", height: 4 * row }}>
          {values.map((value, i) => {
            // Find pairwise crossing times analytically. Duplicate data keeps a stable order.
            const rank = before.reduce((sum, other, j) => {
              if (i === j) return sum;
              const difference = before[i]! - other;
              const final = after[i]! - after[j]!;
              const initiallyBehind = difference < 0 || (difference === 0 && i > j);
              const finallyBehind = final < 0 || (final === 0 && i > j);
              if (initiallyBehind === finallyBehind) return sum + Number(initiallyBehind);
              const crossing = difference / (difference - final);
              return (
                sum +
                interpolate(
                  p,
                  [Math.max(0, crossing - 0.05), Math.min(1, crossing + 0.05)],
                  [Number(initiallyBehind), Number(finallyBehind)],
                  {
                    extrapolateLeft: "clamp",
                    extrapolateRight: "clamp",
                    easing: Easing.inOut(Easing.cubic),
                  },
                )
              );
            }, 0);
            return (
              <div
                key={i}
                style={{
                  position: "absolute",
                  top: rank * row,
                  width: "100%",
                  height: row * 0.78,
                  display: "flex",
                  alignItems: "center",
                  gap: 24 * factor,
                  background: "#122520",
                  fontSize: 43 * factor,
                }}
              >
                <div style={{ width: 188 * factor }}>{labels?.[i] ?? defaults.labels[i]}</div>
                <div
                  style={{
                    flex: 1,
                    background: "#223833",
                    height: 52 * factor,
                    borderRadius: 9 * factor,
                  }}
                >
                  <div
                    style={{
                      height: "100%",
                      width: `${(100 * value) / maximum}%`,
                      background: colors[i],
                      borderRadius: 9 * factor,
                    }}
                  />
                </div>
                <div
                  style={{ width: 148 * factor, fontFamily: theme.fontMono, textAlign: "right" }}
                >
                  {Math.round(value)}
                  {unit}
                </div>
              </div>
            );
          })}
        </div>
      </section>
    </AbsoluteFill>
  );
};
