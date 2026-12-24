import type { CSSProperties, FC } from "react";
import {
  AbsoluteFill,
  Freeze,
  Loop,
  OffthreadVideo,
  useCurrentFrame,
  useVideoConfig,
} from "remotion";
import type { VideoClipProps } from "../../../shared/contracts/index.js";
import { KineticText, MotionStage, useSpringMotion } from "../primitives/index.js";
import type { ThemeTokens } from "../themes.js";

function buildColorGradeFilter(grade: VideoClipProps["colorGrade"]): string | undefined {
  if (!grade) return undefined;
  const parts: string[] = [];
  if (grade.brightness !== undefined && Math.abs(grade.brightness - 1) > 1e-3) {
    parts.push(`brightness(${grade.brightness})`);
  }
  if (grade.contrast !== undefined && Math.abs(grade.contrast - 1) > 1e-3) {
    parts.push(`contrast(${grade.contrast})`);
  }
  if (grade.saturate !== undefined && Math.abs(grade.saturate - 1) > 1e-3) {
    parts.push(`saturate(${grade.saturate})`);
  }
  if (grade.sepia !== undefined && grade.sepia > 1e-3) {
    parts.push(`sepia(${grade.sepia})`);
  }
  if (grade.hueRotateDeg !== undefined && Math.abs(grade.hueRotateDeg) > 1e-3) {
    parts.push(`hue-rotate(${grade.hueRotateDeg}deg)`);
  }
  return parts.length > 0 ? parts.join(" ") : undefined;
}

const VideoOverlay: FC<{ props: VideoClipProps; theme: ThemeTokens }> = ({ props, theme }) => {
  const { width, height, fps, durationInFrames } = useVideoConfig();
  const reveal = useSpringMotion({
    damping: 22,
    durationInFrames: Math.min(Math.round(fps * 0.6), durationInFrames),
  });
  const { kicker, title, subtitle, badge, overlayPosition, dimOpacity } = props;
  if (overlayPosition === "none" || !(kicker || title || subtitle || badge)) return null;

  const accent = props.accentColor ?? theme.accent;
  const centered = overlayPosition === "center";
  const top = overlayPosition === "top_left";
  const label = kicker || badge;
  const titleSize = ((props.frameStyle === "cinema" ? 55 : 76) * Math.min(width, height)) / 1080;
  const scrimBackground = centered
    ? theme.bg
    : top
      ? `linear-gradient(to bottom, ${theme.bg} 0%, transparent 62%)`
      : `linear-gradient(to top, ${theme.bg} 0%, transparent 62%)`;
  const scrimOpacity = centered ? dimOpacity : Math.min(0.92, Math.max(0.32, dimOpacity * 2.1));

  return (
    <AbsoluteFill
      style={{
        boxSizing: "border-box",
        padding: "6cqmin",
        display: "flex",
        alignItems: centered ? "center" : "flex-start",
        justifyContent: centered ? "center" : top ? "flex-start" : "flex-end",
        pointerEvents: "none",
        color: theme.text,
        fontFamily: theme.fontSans,
        textAlign: centered ? "center" : "left",
        textShadow: `0 2px 12px ${theme.bg}cc`,
      }}
    >
      <AbsoluteFill aria-hidden style={{ background: scrimBackground, opacity: scrimOpacity }} />
      <div
        style={{
          position: "relative",
          width: "100%",
          maxWidth: "min(100%, 112cqmin)",
          display: "grid",
          gap: "1.35cqmin",
          opacity: reveal,
          transform: `translateY(${(1 - reveal) * 2}cqmin)`,
        }}
      >
        {label && (
          <div
            style={{
              display: "flex",
              flexWrap: "wrap",
              alignItems: "center",
              justifyContent: centered ? "center" : "flex-start",
              gap: "0.7em",
              color: accent,
              fontFamily: theme.fontMono,
              fontSize: "2cqmin",
              fontWeight: 700,
              letterSpacing: "0.08em",
            }}
          >
            {kicker && <span>{kicker}</span>}
            {badge && (
              <span
                style={{
                  border: `1px solid ${accent}`,
                  borderRadius: "0.3em",
                  padding: "0.25em 0.55em",
                  background: theme.bgAlt,
                  color: theme.text,
                }}
              >
                {badge}
              </span>
            )}
          </div>
        )}
        {title && (
          <KineticText
            lines={[title]}
            fontSize={titleSize}
            color={theme.text}
            fontFamily={theme.fontDisplay}
            align={centered ? "center" : "left"}
          />
        )}
        {subtitle && (
          <div style={{ fontSize: "2.85cqmin", lineHeight: 1.35, overflowWrap: "anywhere" }}>
            {subtitle}
          </div>
        )}
      </div>
    </AbsoluteFill>
  );
};

export const VideoClipShot: FC<{
  props: VideoClipProps;
  theme: ThemeTokens;
  resolvedVideoSrc?: string;
}> = ({ props, theme, resolvedVideoSrc }) => {
  const { width, height, fps } = useVideoConfig();
  const frame = useCurrentFrame();
  const scale = Math.min(width, height) / 1080;
  const src = resolvedVideoSrc ?? props.videoSrc;
  const accent = props.accentColor ?? theme.accent;
  const cinema = props.frameStyle === "cinema";
  const device = props.frameStyle === "device";
  const framed = cinema || device;
  const filter = buildColorGradeFilter(props.colorGrade);

  return (
    <MotionStage theme={theme} padding={0}>
      <AbsoluteFill
        style={{
          boxSizing: "border-box",
          background: framed
            ? `radial-gradient(ellipse at 50% 35%, ${theme.surfaceMuted}, ${theme.bg} 76%)`
            : theme.bg,
          padding: framed ? 56 * scale : 0,
        }}
      >
        <div
          style={{
            flex: 1,
            minHeight: 0,
            containerType: "size",
            display: "grid",
            placeItems: "center",
          }}
        >
          <div
            style={{
              width: cinema ? "min(100cqw, calc(100cqh * 16 / 9))" : "100%",
              height: cinema ? undefined : "100%",
              aspectRatio: cinema ? "16 / 9" : undefined,
              display: "flex",
              flexDirection: "column",
              boxSizing: "border-box",
              overflow: "hidden",
              background: theme.bgAlt,
              border: framed ? `1px solid ${theme.border}` : undefined,
              borderRadius: device ? 18 * scale : undefined,
              boxShadow: device ? `0 ${24 * scale}px ${76 * scale}px rgba(0,0,0,0.55)` : undefined,
            }}
          >
            {device && (
              <div
                aria-hidden
                style={{
                  display: "flex",
                  flexShrink: 0,
                  alignItems: "center",
                  gap: 7 * scale,
                  height: 38 * scale,
                  paddingInline: 15 * scale,
                  background: theme.surface,
                  borderBottom: `1px solid ${theme.border}`,
                }}
              >
                {[theme.textMuted, theme.border, theme.surfaceMuted].map((color, idx) => (
                  <span
                    key={`${idx}-${color}`}
                    style={{
                      width: 7 * scale,
                      height: 7 * scale,
                      borderRadius: "50%",
                      background: color,
                    }}
                  />
                ))}
              </div>
            )}
            <div
              style={{
                position: "relative",
                containerType: "size",
                flex: 1,
                minHeight: 0,
                overflow: "hidden",
              }}
            >
              {src ? (
                (() => {
                  const crop = props.cropRect;
                  const focal = props.focalPoint;
                  const objectPosition = focal
                    ? `${Math.round(focal.x * 1000) / 10}% ${Math.round(focal.y * 1000) / 10}%`
                    : "50% 50%";
                  const startFrom = Math.round(props.trimStartSec * fps);
                  const effectiveEndSec =
                    props.trimEndSec !== undefined && props.trimEndSec > props.trimStartSec
                      ? props.trimEndSec
                      : props.sourceDurationSec !== undefined &&
                          props.sourceDurationSec > props.trimStartSec
                        ? props.sourceDurationSec
                        : undefined;
                  const endAt =
                    props.trimEndSec !== undefined && props.trimEndSec > props.trimStartSec
                      ? Math.round(props.trimEndSec * fps)
                      : undefined;
                  const segmentFrames =
                    effectiveEndSec !== undefined
                      ? Math.max(
                          1,
                          Math.round(
                            ((effectiveEndSec - props.trimStartSec) / props.playbackRate) * fps,
                          ),
                        )
                      : undefined;
                  // Apply colorGrade strictly on the video element so overlay typography remains ungraded.
                  const videoStyle: CSSProperties = crop
                    ? {
                        width: `${100 / crop.width}%`,
                        height: `${100 / crop.height}%`,
                        transform: `translate(${-crop.x * 100}%, ${-crop.y * 100}%)`,
                        transformOrigin: "top left",
                        // Avoid double-zooming or letterboxing inside the expanded crop viewport.
                        objectFit: "fill",
                        ...(filter ? { filter } : {}),
                      }
                    : {
                        width: "100%",
                        height: "100%",
                        objectFit: props.fit,
                        objectPosition,
                        ...(filter ? { filter } : {}),
                      };
                  const videoNode = (
                    <OffthreadVideo
                      src={src}
                      startFrom={startFrom}
                      endAt={endAt}
                      playbackRate={props.playbackRate}
                      muted={props.muted}
                      volume={props.volume}
                      style={videoStyle}
                    />
                  );
                  if (props.endBehavior === "loop" && segmentFrames) {
                    return <Loop durationInFrames={segmentFrames}>{videoNode}</Loop>;
                  }
                  if (props.endBehavior === "freeze_last" && segmentFrames) {
                    return (
                      <Freeze frame={segmentFrames - 1} active={frame >= segmentFrames}>
                        {videoNode}
                      </Freeze>
                    );
                  }
                  return videoNode;
                })()
              ) : (
                <AbsoluteFill
                  style={{
                    alignItems: "center",
                    justifyContent: "center",
                    background: `radial-gradient(ellipse at center, ${accent}24, transparent 70%)`,
                    color: theme.text,
                    fontFamily: theme.fontMono,
                    fontSize: "3cqmin",
                  }}
                >
                  No video source
                </AbsoluteFill>
              )}
              {src && <VideoOverlay props={props} theme={theme} />}
            </div>
          </div>
        </div>
      </AbsoluteFill>
    </MotionStage>
  );
};
