/** A rule table with staggered rows and semantic status badges. */
import type { FC } from "react";
import {
  type CustomShotProps,
  MotionStage,
  RuleMatrixCard,
  type RuleMatrixRow,
} from "videocreator/primitives";

const defaultColumns = ["Requirement", "Measured"];
const defaultRows: RuleMatrixRow[] = [
  { label: "Body text", cells: ["4.5:1", "7.2:1"], status: "pass" },
  { label: "Large text", cells: ["3:1", "3.0:1"], status: "pass" },
  { label: "Control outline", cells: ["3:1", "2.1:1"], status: "fail" },
];

function isRuleRow(value: unknown): value is RuleMatrixRow {
  if (!value || typeof value !== "object") return false;
  const row = value as Partial<RuleMatrixRow>;
  return (
    typeof row.label === "string" &&
    Array.isArray(row.cells) &&
    row.cells.every((cell) => typeof cell === "string") &&
    (row.status === undefined || ["pass", "warn", "fail", "accent"].includes(row.status))
  );
}

export const CustomShot: FC<CustomShotProps> = ({ shot, theme }) => {
  const { title, subtitle, columns, rows } = shot.props;
  const headings = Array.isArray(columns)
    ? columns.filter((column): column is string => typeof column === "string").slice(0, 4)
    : defaultColumns;
  const rules = Array.isArray(rows) ? rows.filter(isRuleRow).slice(0, 6) : defaultRows;
  return (
    <MotionStage theme={theme} padding={0}>
      <div
        style={{
          position: "absolute",
          inset: 0,
          background: `linear-gradient(145deg, ${theme.bg}, ${theme.bgAlt})`,
        }}
      />
      <div
        style={{
          position: "absolute",
          inset: "7% 8% 21%",
          display: "flex",
          flexDirection: "column",
          justifyContent: "center",
        }}
      >
        <RuleMatrixCard
          theme={theme}
          title={typeof title === "string" ? title : "Contrast checks"}
          subtitle={
            typeof subtitle === "string" ? subtitle : "WCAG AA thresholds for three UI elements"
          }
          columns={headings.length ? headings : defaultColumns}
          rows={rules.length ? rules : defaultRows}
          durationInFrames={shot.durationInFrames}
        />
      </div>
    </MotionStage>
  );
};
