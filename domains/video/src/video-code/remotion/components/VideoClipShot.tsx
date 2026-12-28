import type { CSSProperties, FC } from "react";
import { useMemo } from "react";
import {
  AbsoluteFill,
  Freeze,
  Loop,
  OffthreadVideo,
  Sequence,
  useCurrentFrame,
  useVideoConfig,
} from "remotion";
import type { VideoClipProps } from "../../../shared/contracts/index.js";
import {
  computeAudioSilenceGain,
  computeFrameEnvelopeOpacity,
  computeLetterboxBarPx,
  computePanCropTransform,
} from "../primitives/cinemaPost.js";
import { BeatImpactStack, KineticText, MotionStage, useSpringMotion } from "../primitives/index.js";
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
              justifyContent: centered ? "center" : "left",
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

interface ResolvedSubclipRange {
  start: number;
  end: number;
  duration: number;
  trimStartSec: number;
  trimEndSec?: number;
  cropRect?: VideoClipProps["cropRect"];
  focalPoint?: VideoClipProps["focalPoint"];
  playbackRate: number;
  zoomPunch?: number;
  flashOnCut?: boolean;
}

function resolveActiveSubclip(
  props: VideoClipProps,
  frame: number,
  shotDuration: number,
): { active: ResolvedSubclipRange; index: number; localFrame: number } | undefined {
  const list = props.subclips;
  if (!list || list.length === 0) return undefined;
  const ranges: ResolvedSubclipRange[] = [];
  let cursor = 0;
  for (let i = 0; i < list.length; i++) {
    const item = list[i]!;
    const isLast = i === list.length - 1;
    const duration =
      isLast && props.endBehavior !== "loop"
        ? Math.max(item.durationInFrames, shotDuration - cursor)
        : item.durationInFrames;
    ranges.push({
      start: cursor,
      end: cursor + duration,
      duration,
      trimStartSec: item.trimStartSec,
      trimEndSec: item.trimEndSec,
      cropRect: item.cropRect ?? props.cropRect,
      focalPoint: item.focalPoint ?? props.focalPoint,
      playbackRate: item.playbackRate ?? props.playbackRate,
      zoomPunch: item.zoomPunch,
      flashOnCut: item.flashOnCut,
    });
    cursor += duration;
  }
  const effectiveFrame =
    props.endBehavior === "loop" && cursor > 0
      ? ((frame % cursor) + cursor) % cursor
      : Math.max(0, Math.min(cursor - 1, frame));
  const index = Math.max(
    0,
    ranges.findIndex((r) => effectiveFrame >= r.start && effectiveFrame < r.end),
  );
  const active = ranges[index] ?? ranges[ranges.length - 1]!;
  return { active, index, localFrame: Math.max(0, effectiveFrame - active.start) };
}

export const VideoClipShot: FC<{
  props: VideoClipProps;
  theme: ThemeTokens;
  resolvedVideoSrc?: string;
}> = ({ props, theme, resolvedVideoSrc }) => {
  const { width, height, fps, durationInFrames } = useVideoConfig();
  const frame = useCurrentFrame();
  const scale = Math.min(width, height) / 1080;
  const src = resolvedVideoSrc ?? props.videoSrc;
  const accent = props.accentColor ?? theme.accent;
  const cinema = props.frameStyle === "cinema";
  const device = props.frameStyle === "device";
  const framed = cinema || device;
  const filter = buildColorGradeFilter(props.colorGrade);
  const letterboxBarPx = computeLetterboxBarPx(width, height, props.letterboxAspect);
  const panCropTransform = computePanCropTransform(
    frame,
    durationInFrames,
    letterboxBarPx,
    props.panCrop,
  );
  const volumeProp = useMemo(() => {
    if (!props.audioSilenceWindow) return props.volume;
    return (f: number) =>
      computeAudioSilenceGain(
        f,
        fps,
        props.volume,
        props.muted,
        props.audioSilenceWindow,
        props.silenceFadeSec,
      );
  }, [props.audioSilenceWindow, props.volume, props.muted, props.silenceFadeSec, fps]);
  const tcOpacity = props.timecodeStamp
    ? computeFrameEnvelopeOpacity(
        frame,
        durationInFrames,
        0.9,
        props.timecodeStamp.fadeInStartFrame ?? 18,
        props.timecodeStamp.fadeInEndFrame ?? 42,
        props.timecodeStamp.fadeOutStartFrame ?? Math.max(42, durationInFrames - 42),
        props.timecodeStamp.fadeOutEndFrame ?? Math.max(43, durationInFrames - 12),
      )
    : 0;
  const endTitleOpacity = props.endTitleCard
    ? computeFrameEnvelopeOpacity(
        frame,
        durationInFrames,
        0.95,
        props.endTitleCard.fadeInStartFrame ?? Math.max(0, Math.round(durationInFrames * 0.35)),
        props.endTitleCard.fadeInEndFrame ?? Math.max(1, Math.round(durationInFrames * 0.52)),
        props.endTitleCard.fadeOutStartFrame,
        props.endTitleCard.fadeOutEndFrame,
        props.endTitleCard.holdToEnd !== false,
      )
    : 0;
  const grainOpacity = props.filmGrainOpacity ?? 0;

  const renderVideoLayer = () => {
    if (!src) {
      return (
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
      );
    }

    const sub = resolveActiveSubclip(props, frame, durationInFrames);
    const crop = sub ? sub.active.cropRect : props.cropRect;
    const focal = sub ? sub.active.focalPoint : props.focalPoint;
    const trimStartSec = sub ? sub.active.trimStartSec : props.trimStartSec;
    const trimEndSec = sub ? sub.active.trimEndSec : props.trimEndSec;
    const playbackRate = sub ? sub.active.playbackRate : props.playbackRate;

    const objectPosition = focal
      ? `${Math.round(focal.x * 1000) / 10}% ${Math.round(focal.y * 1000) / 10}%`
      : "50% 50%";
    const startFrom = Math.round(trimStartSec * fps);
    const effectiveEndSec =
      trimEndSec !== undefined && trimEndSec > trimStartSec
        ? trimEndSec
        : props.sourceDurationSec !== undefined && props.sourceDurationSec > trimStartSec
          ? props.sourceDurationSec
          : undefined;
    const endAt =
      trimEndSec !== undefined && trimEndSec > trimStartSec
        ? Math.round(trimEndSec * fps)
        : undefined;
    const segmentFrames =
      effectiveEndSec !== undefined
        ? Math.max(1, Math.round(((effectiveEndSec - trimStartSec) / playbackRate) * fps))
        : undefined;
    const entranceScale =
      sub?.active.zoomPunch && sub.active.zoomPunch > 0
        ? 1 + sub.active.zoomPunch * Math.exp(-sub.localFrame * 0.4)
        : 1;

    const baseTransforms: string[] = [];
    if (crop) baseTransforms.push(`translate(${-crop.x * 100}%, ${-crop.y * 100}%)`);
    if (entranceScale > 1.0005) baseTransforms.push(`scale(${entranceScale.toFixed(4)})`);

    // Apply colorGrade strictly on the video element so overlay typography remains ungraded.
    const videoStyle: CSSProperties = crop
      ? {
          width: `${100 / crop.width}%`,
          height: `${100 / crop.height}%`,
          transform: baseTransforms.join(" "),
          transformOrigin: "top left",
          objectFit: "fill",
          ...(filter ? { filter } : {}),
        }
      : {
          width: "100%",
          height: "100%",
          objectFit: props.fit,
          objectPosition,
          ...(entranceScale > 1.0005
            ? { transform: `scale(${entranceScale.toFixed(4)})`, transformOrigin: "center" }
            : {}),
          ...(filter ? { filter } : {}),
        };

    const rawVideo = (
      <OffthreadVideo
        src={src}
        startFrom={startFrom}
        endAt={endAt}
        playbackRate={playbackRate}
        muted={props.muted}
        volume={volumeProp}
        style={
          panCropTransform
            ? {
                position: "absolute",
                top: 0,
                left: 0,
                width: "100%",
                height: "100%",
                objectFit: props.fit,
                transformOrigin: "0 0",
                transform: panCropTransform,
                ...(filter ? { filter } : {}),
              }
            : videoStyle
        }
      />
    );

    let videoContent: React.ReactNode = rawVideo;
    if (sub) {
      videoContent = (
        <Sequence
          key={`sub-${sub.index}-${sub.active.start}`}
          from={sub.active.start}
          durationInFrames={sub.active.duration}
          layout="none"
        >
          {rawVideo}
        </Sequence>
      );
    } else if (props.endBehavior === "loop" && segmentFrames) {
      videoContent = <Loop durationInFrames={segmentFrames}>{rawVideo}</Loop>;
    } else if (props.endBehavior === "freeze_last" && segmentFrames) {
      videoContent = (
        <Freeze frame={segmentFrames - 1} active={frame >= segmentFrames}>
          {rawVideo}
        </Freeze>
      );
    }

    const { flipX, flipY, zoom = 1, panX = 0, panY = 0 } = props;
    if (flipX || flipY || zoom !== 1 || panX !== 0 || panY !== 0) {
      const scaleX = flipX ? -zoom : zoom;
      const scaleY = flipY ? -zoom : zoom;
      // Clip the crop in source coordinates before transforming the framed video.
      videoContent = (
        <AbsoluteFill
          style={{
            overflow: "hidden",
            transform: `translate(${panX * 100}%, ${panY * 100}%) scale(${scaleX}, ${scaleY})`,
          }}
        >
          {videoContent}
        </AbsoluteFill>
      );
    }

    const cutFlashOpacity =
      sub && sub.active.flashOnCut === true && sub.localFrame < 4
        ? 0.55 * (1 - sub.localFrame / 4)
        : 0;

    const wrapped = (
      <AbsoluteFill style={{ overflow: "hidden" }}>
        {videoContent}
        {cutFlashOpacity > 0.01 && (
          <AbsoluteFill
            aria-hidden
            style={{
              background: "#ffffff",
              opacity: cutFlashOpacity,
              pointerEvents: "none",
            }}
          />
        )}
      </AbsoluteFill>
    );

    return props.beatImpact?.enabled === true ? (
      <BeatImpactStack
        enabled
        zoomPunch={props.beatImpact.zoomPunch}
        flashOpacity={props.beatImpact.flashOpacity}
        rgbSplitPx={props.beatImpact.rgbSplitPx}
        shakePx={props.beatImpact.shakePx}
        useAudioEnergy={props.beatImpact.useAudioEnergy}
      >
        {wrapped}
      </BeatImpactStack>
    ) : (
      wrapped
    );
  };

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
              {renderVideoLayer()}
              {grainOpacity > 0.001 && (
                <svg
                  aria-hidden
                  viewBox="0 0 256 256"
                  preserveAspectRatio="none"
                  style={{
                    position: "absolute",
                    inset: 0,
                    width: "100%",
                    height: "100%",
                    opacity: grainOpacity,
                    mixBlendMode: "overlay",
                    pointerEvents: "none",
                  }}
                >
                  <filter id={`vc-grain-${frame % 12}`}>
                    <feTurbulence
                      type="fractalNoise"
                      baseFrequency="0.85"
                      numOctaves="2"
                      seed={(frame % 12) + 1}
                    />
                    <feColorMatrix type="saturate" values="0" />
                  </filter>
                  <rect width="100%" height="100%" filter={`url(#vc-grain-${frame % 12})`} />
                </svg>
              )}
              {letterboxBarPx > 0 && (
                <>
                  <div
                    aria-hidden
                    style={{
                      position: "absolute",
                      top: 0,
                      left: 0,
                      right: 0,
                      height: letterboxBarPx,
                      background: "#000000",
                      pointerEvents: "none",
                    }}
                  />
                  <div
                    aria-hidden
                    style={{
                      position: "absolute",
                      bottom: 0,
                      left: 0,
                      right: 0,
                      height: letterboxBarPx,
                      background: "#000000",
                      pointerEvents: "none",
                    }}
                  />
                </>
              )}
              {props.timecodeStamp && tcOpacity > 0.005 && (
                <div
                  style={{
                    position: "absolute",
                    left: Math.round(48 * scale),
                    bottom: letterboxBarPx + Math.round(28 * scale),
                    color: props.timecodeStamp.color ?? "#E8ECF0",
                    fontFamily: theme.fontMono,
                    fontSize: Math.round((props.timecodeStamp.fontSizePx ?? 22) * scale),
                    letterSpacing: "0.08em",
                    opacity: tcOpacity,
                    textShadow: "0 1px 6px rgba(0,0,0,0.7)",
                    pointerEvents: "none",
                  }}
                >
                  {props.timecodeStamp.text}
                </div>
              )}
              {props.endTitleCard && endTitleOpacity > 0.005 && (
                <AbsoluteFill
                  style={{
                    alignItems: "center",
                    justifyContent: "center",
                    pointerEvents: "none",
                    opacity: endTitleOpacity,
                    background:
                      "radial-gradient(circle at 50% 50%, rgba(0,0,0,0.28), transparent 62%)",
                  }}
                >
                  <div
                    style={{ display: "grid", gap: Math.round(14 * scale), textAlign: "center" }}
                  >
                    <div
                      style={{
                        color: "#F2F5F7",
                        fontFamily: theme.fontDisplay,
                        fontSize: Math.round(68 * scale),
                        letterSpacing: "0.18em",
                        textShadow: "0 2px 18px rgba(0,0,0,0.65)",
                      }}
                    >
                      {props.endTitleCard.title}
                    </div>
                    {props.endTitleCard.subtitle && (
                      <div
                        style={{
                          color: "#D8E0E6",
                          fontFamily: theme.fontMono,
                          fontSize: Math.round(22 * scale),
                          letterSpacing: "0.12em",
                          textShadow: "0 1px 8px rgba(0,0,0,0.75)",
                        }}
                      >
                        {props.endTitleCard.subtitle}
                      </div>
                    )}
                  </div>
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
