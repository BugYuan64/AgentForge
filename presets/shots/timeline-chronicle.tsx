/** A horizontal milestone sequence with an advancing beam. */
import type { FC } from "react";
import { useVideoConfig } from "remotion";
import {
  type CustomShotProps,
  MotionStage,
  type TimelineMilestone,
  TimelineTrack,
} from "videocreator/primitives";

const defaultItems: TimelineMilestone[] = [
  { year: "1957", label: "Sputnik 1", detail: "First artificial satellite" },
  { year: "1961", label: "Vostok 1", detail: "First human spaceflight" },
  { year: "1969", label: "Apollo 11", detail: "First crewed Moon landing", highlight: true },
];

function isMilestone(value: unknown): value is TimelineMilestone {
  if (!value || typeof value !== "object") return false;
  const item = value as Partial<TimelineMilestone>;
  return (
    typeof item.year === "string" &&
    typeof item.label === "string" &&
    (item.detail === undefined || typeof item.detail === "string") &&
    (item.highlight === undefined || typeof item.highlight === "boolean")
  );
}

export const CustomShot: FC<CustomShotProps> = ({ shot, theme }) => {
  const { width, height } = useVideoConfig();
  const scale = Math.min(width, height) / 1080;
  const { title, subtitle, items } = shot.props;
  const milestones = Array.isArray(items) ? items.filter(isMilestone).slice(0, 6) : defaultItems;
  return (
    <MotionStage theme={theme} padding={0}>
      <div
        style={{
          position: "absolute",
          inset: 0,
          background: `linear-gradient(160deg, ${theme.bg}, ${theme.bgAlt})`,
        }}
      />
      <section
        style={{
          position: "absolute",
          inset: "7% 7% 21%",
          display: "flex",
          flexDirection: "column",
          justifyContent: "center",
          gap: 68 * scale,
        }}
      >
        <header style={{ textAlign: "center" }}>
          <h1
            style={{
              margin: 0,
              fontFamily: theme.fontDisplay,
              fontSize: 76 * scale,
              lineHeight: 1.05,
            }}
          >
            {typeof title === "string" ? title : "From orbit to the Moon"}
          </h1>
          <p
            style={{ margin: `${15 * scale}px 0 0`, fontSize: 25 * scale, color: theme.textMuted }}
          >
            {typeof subtitle === "string" ? subtitle : "Three milestones in early spaceflight"}
          </p>
        </header>
        <TimelineTrack
          theme={theme}
          items={milestones.length ? milestones : defaultItems}
          durationInFrames={shot.durationInFrames}
        />
      </section>
    </MotionStage>
  );
};
