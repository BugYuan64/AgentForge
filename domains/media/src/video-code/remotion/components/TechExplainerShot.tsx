import { type FC, Fragment } from "react";
import { AbsoluteFill, Easing, interpolate, useCurrentFrame, useVideoConfig } from "remotion";
import type { TechExplainerProps } from "../../../shared/contracts/index.js";
import type { ThemeTokens } from "../themes.js";

const reveal = {
  extrapolateLeft: "clamp",
  extrapolateRight: "clamp",
  easing: Easing.out(Easing.cubic),
} as const;

const Diagram: FC<{
  nodes: TechExplainerProps["diagramNodes"];
  scale: number;
  theme: ThemeTokens;
}> = ({ nodes, scale, theme }) => {
  const frame = useCurrentFrame();
  const { fps, durationInFrames } = useVideoConfig();
  const timing = Math.max(1, Math.min(fps, durationInFrames - 1));
  const tones = {
    default: theme.text,
    accent: theme.accent,
    success: theme.success,
    warning: theme.warning,
  };
  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        justifyContent: "center",
        minWidth: 0,
        minHeight: 0,
        gap: 3 * scale,
      }}
    >
      {nodes.map((node, index) => {
        const start = timing * (0.05 + (index / nodes.length) * 0.47);
        const progress = interpolate(frame, [start, start + timing * 0.26], [0, 1], reveal);
        const labelLength = [...node.label].length;
        const detailLength = node.detail ? [...node.detail].length : 0;
        return (
          <Fragment key={index}>
            {index > 0 && (
              <div
                aria-hidden
                style={{
                  height: 18 * scale,
                  alignSelf: "center",
                  display: "grid",
                  placeItems: "center",
                  flexShrink: 0,
                  color: theme.accent,
                  fontSize: 22 * scale,
                  lineHeight: 0.8,
                  opacity: progress,
                }}
              >
                ↓
              </div>
            )}
            <div
              style={{
                display: "grid",
                gridTemplateColumns: node.detail ? "1fr 1fr" : "1fr",
                alignItems: "center",
                flex: "1 1 0",
                maxHeight: (nodes.length > 4 ? 92 : 115) * scale,
                minHeight: 0,
                containerType: "size",
                overflowWrap: "anywhere",
                gap: 12 * scale,
                border: `1px solid ${theme.border}`,
                borderLeft: `${4 * scale}px solid ${tones[node.tone]}`,
                borderRadius: 6 * scale,
                background: theme.surface,
                padding: `${(nodes.length > 4 ? 5 : 10) * scale}px ${12 * scale}px`,
                opacity: progress,
                translate: `${(1 - progress) * -10 * scale}px 0`,
              }}
            >
              <strong
                style={{
                  minWidth: 0,
                  fontSize: `min(${24 * scale}px, ${node.detail ? 46 : 95}cqw, ${136 / Math.sqrt(labelLength)}cqmin)`,
                  lineHeight: 1.12,
                  color: tones[node.tone],
                }}
              >
                {node.label}
              </strong>
              {node.detail && (
                <span
                  style={{
                    minWidth: 0,
                    fontSize: `min(${18 * scale}px, ${122 / Math.sqrt(detailLength)}cqmin)`,
                    lineHeight: 1.16,
                    color: theme.textMuted,
                  }}
                >
                  {node.detail}
                </span>
              )}
            </div>
          </Fragment>
        );
      })}
    </div>
  );
};

const codeToken =
  /(\/\/.*|#[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b(?:const|let|var|export|import|from|as|return|async|await|function|class|interface|type|if|else|def|in|new|null|undefined|true|false)\b|\b\d+(?:\.\d+)?\b)/g;

const CodeWindow: FC<{
  snippet: NonNullable<TechExplainerProps["codeSnippet"]>;
  scale: number;
  theme: ThemeTokens;
}> = ({ snippet, scale, theme }) => {
  const frame = useCurrentFrame();
  const { fps, durationInFrames } = useVideoConfig();
  const timing = Math.max(1, Math.min(fps * 1.12, durationInFrames - 1));
  const longestLine = Math.max(
    1,
    ...snippet.lines.map((line) =>
      [...line.replace(/\t/g, "    ")].reduce(
        (length, char) => length + (/[^\x00-\xff]/u.test(char) ? 2 : 1),
        0,
      ),
    ),
  );
  return (
    <section
      aria-label="Code snippet"
      style={{
        minWidth: 0,
        minHeight: 0,
        display: "flex",
        flexDirection: "column",
        alignSelf: "stretch",
        background: theme.bgAlt,
        border: `1px solid ${theme.border}`,
        borderRadius: 12 * scale,
        overflow: "hidden",
        fontFamily: theme.fontMono,
      }}
    >
      <header
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 12 * scale,
          borderBottom: `1px solid ${theme.border}`,
          padding: `${11 * scale}px ${15 * scale}px`,
          background: theme.surface,
          fontSize: 16 * scale,
          color: theme.textMuted,
          overflowWrap: "anywhere",
        }}
      >
        <strong style={{ color: theme.text }}>{snippet.filename}</strong>
        <span style={{ color: theme.accent }}>{snippet.language}</span>
      </header>
      <div
        style={{
          flex: 1,
          minHeight: 0,
          containerType: "size",
          padding: `${9 * scale}px ${10 * scale}px`,
        }}
      >
        <div
          style={{
            fontSize: `min(${24 * scale}px, ${145 / (longestLine + 5)}cqw, ${82 / snippet.lines.length}cqh)`,
            lineHeight: 1.26,
          }}
        >
          {snippet.lines.map((line, index) => {
            const start = timing * (0.12 + (index / snippet.lines.length) * 0.57);
            const opacity = interpolate(frame, [start, start + timing * 0.22], [0.06, 1], reveal);
            const highlighted = snippet.highlightLines.includes(index + 1);
            return (
              <div
                key={index}
                style={{
                  display: "grid",
                  gridTemplateColumns: "3ch minmax(0, 1fr)",
                  gap: "1ch",
                  whiteSpace: "pre",
                  tabSize: 4,
                  opacity,
                  borderLeft: `${2 * scale}px solid ${highlighted ? theme.accent : "transparent"}`,
                  background: highlighted ? theme.accentSoft : "transparent",
                  padding: "0.04em 0.5ch",
                }}
              >
                <span
                  aria-hidden
                  style={{ color: theme.textMuted, textAlign: "right", userSelect: "none" }}
                >
                  {index + 1}
                </span>
                <code style={{ font: "inherit" }}>
                  {line.split(codeToken).map((token, tokenIndex) => {
                    let color = theme.text;
                    if (tokenIndex % 2 === 1) {
                      if (/^(\/\/|#)/.test(token)) color = theme.textMuted;
                      else if (/^["'`]/.test(token)) color = theme.success;
                      else if (/^\d/.test(token)) color = theme.warning;
                      else color = theme.accent;
                    }
                    return (
                      <span key={tokenIndex} style={{ color }}>
                        {token}
                      </span>
                    );
                  })}
                </code>
              </div>
            );
          })}
        </div>
      </div>
    </section>
  );
};

export const TechExplainerShot: FC<{ props: TechExplainerProps; theme: ThemeTokens }> = ({
  props,
  theme,
}) => {
  const { width, height } = useVideoConfig();
  const scale = Math.min(width, height) / 1080;
  const portrait = width / height < 0.85;
  const hasDiagram = props.diagramNodes.length > 0;
  const bulletColumns = portrait ? 1 : Math.min(3, Math.max(1, props.bullets.length));
  const hasBoth = hasDiagram && Boolean(props.codeSnippet);
  return (
    <AbsoluteFill
      style={{
        boxSizing: "border-box",
        overflow: "hidden",
        display: "grid",
        gridTemplateRows: "auto minmax(0, 1fr) auto",
        gap: 24 * scale,
        padding: 52 * scale,
        color: theme.text,
        background: theme.bg,
        fontFamily: theme.fontSans,
      }}
    >
      <header style={{ display: "grid", gap: 10 * scale, overflowWrap: "anywhere" }}>
        <div
          style={{
            color: theme.accent,
            fontFamily: theme.fontMono,
            fontSize: 17 * scale,
            fontWeight: 800,
            letterSpacing: "0.09em",
          }}
        >
          {props.chapter}
        </div>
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
        {props.summary && (
          <p style={{ margin: 0, fontSize: 23 * scale, lineHeight: 1.3, color: theme.textMuted }}>
            {props.summary}
          </p>
        )}
      </header>
      <div
        style={{
          display: "grid",
          minHeight: 0,
          minWidth: 0,
          alignContent: hasDiagram || props.codeSnippet ? "stretch" : "center",
          gap: 22 * scale,
          gridTemplateColumns:
            hasBoth && !portrait ? "minmax(0, 0.9fr) minmax(0, 1.3fr)" : "minmax(0, 1fr)",
          gridTemplateRows:
            hasBoth && portrait ? "minmax(0, 1fr) minmax(0, 1fr)" : "minmax(0, 1fr)",
        }}
      >
        {hasDiagram && <Diagram nodes={props.diagramNodes} scale={scale} theme={theme} />}
        {props.codeSnippet && (
          <CodeWindow snippet={props.codeSnippet} scale={scale} theme={theme} />
        )}
      </div>
      {props.bullets.length > 0 && (
        <ul
          style={{
            gridRow: 3,
            boxSizing: "border-box",
            display: "grid",
            gridTemplateColumns: `repeat(${bulletColumns}, minmax(0, 1fr))`,
            gap: 9 * scale,
            padding: 0,
            paddingTop: 14 * scale,
            margin: 0,
            listStyle: "none",
            borderTop: `1px solid ${theme.border}`,
            fontSize: 19 * scale,
            lineHeight: 1.25,
          }}
        >
          {props.bullets.map((bullet, index) => (
            <li key={index} style={{ display: "flex", gap: 7 * scale, overflowWrap: "anywhere" }}>
              <span aria-hidden style={{ color: theme.accent }}>
                ›
              </span>
              <span style={{ minWidth: 0 }}>{bullet}</span>
            </li>
          ))}
        </ul>
      )}
    </AbsoluteFill>
  );
};
