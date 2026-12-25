/** Comparative bars on a common scale with an annotated target. */
import type { FC } from "react";
import { useVideoConfig } from "remotion";
import {
  type CustomShotProps,
  MetricCompareBar,
  type MetricCompareItem,
  MotionStage,
} from "videocreator/primitives";

const defaultItems: MetricCompareItem[] = [
  { label: "Site A", value: 62, delta: "-13 pp" },
  { label: "Site B", value: 87, highlight: true, delta: "+12 pp" },
  { label: "Site C", value: 73, delta: "-2 pp" },
];

function isMetricItem(value: unknown): value is MetricCompareItem {
  if (!value || typeof value !== "object") return false;
  const item = value as Partial<MetricCompareItem>;
  return (
    typeof item.label === "string" &&
    typeof item.value === "number" &&
    Number.isFinite(item.value) &&
    (item.highlight === undefined || typeof item.highlight === "boolean") &&
    (item.delta === undefined || typeof item.delta === "string")
  );
}

export const CustomShot: FC<CustomShotProps> = ({ shot, theme }) => {
  const { width, height } = useVideoConfig();
  const scale = Math.min(width, height) / 1080;
  const { title, subtitle, items, unit, target } = shot.props;
  const metrics = Array.isArray(items) ? items.filter(isMetricItem) : defaultItems;
  return (
    <MotionStage theme={theme} padding={0}>
      <div
        style={{
          position: "absolute",
          inset: 0,
          background: `linear-gradient(135deg, ${theme.bgAlt}, ${theme.bg})`,
        }}
      />
      <section
        style={{
          position: "absolute",
          inset: "7% 9% 21%",
          width: "82%",
          maxWidth: 1320 * scale,
          marginInline: "auto",
          display: "flex",
          flexDirection: "column",
          justifyContent: "center",
          gap: (metrics.length > 5 ? 20 : 37) * scale,
        }}
      >
        <header>
          <h1
            style={{
              margin: 0,
              fontFamily: theme.fontDisplay,
              fontSize: (metrics.length > 5 ? 54 : 73) * scale,
              lineHeight: 1.05,
            }}
          >
            {typeof title === "string" ? title : "Recovery by site"}
          </h1>
          <p
            style={{ margin: `${12 * scale}px 0 0`, fontSize: 24 * scale, color: theme.textMuted }}
          >
            {typeof subtitle === "string" ? subtitle : "Share of material recovered"}
          </p>
        </header>
        <MetricCompareBar
          theme={theme}
          items={metrics.length >= 2 ? metrics : defaultItems}
          unit={typeof unit === "string" ? unit : "%"}
          target={typeof target === "number" ? target : target === null ? undefined : 75}
          durationInFrames={shot.durationInFrames}
        />
      </section>
    </MotionStage>
  );
};
