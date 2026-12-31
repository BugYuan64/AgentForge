import { type Caption, createTikTokStyleCaptions, type TikTokPage } from "@remotion/captions";
import type React from "react";
import { useMemo } from "react";
import { AbsoluteFill, Easing, interpolate, useCurrentFrame, useVideoConfig } from "remotion";
import {
  DEFAULT_EMPHASIS_PALETTE,
  type LyricStylePreset,
  parseSubtitleMarkup,
  type Shot,
  type SubtitleCue,
  type SubtitleSpan,
  type SubtitleStyle,
} from "../../../shared/contracts/index.js";
import { KineticLyricStage } from "../primitives/index.js";
import { resolveSubtitleFontFamily, type ThemeTokens } from "../themes.js";

const clamp = { extrapolateLeft: "clamp", extrapolateRight: "clamp" } as const;

type StyledCaption = Caption & {
  tone?: string;
  color?: string;
  position?: SubtitleCue["position"];
};

function decodeCaptionPayload(uri: string | undefined): StyledCaption[] {
  if (!uri || !/^data:application\/json(?:;[^,]*)?,/i.test(uri)) return [];
  const comma = uri.indexOf(",");
  if (comma === -1) return [];
  const meta = uri.slice(0, comma);
  const payload = uri.slice(comma + 1);
  try {
    let text: string;
    if (/;base64/i.test(meta)) {
      const binary = atob(payload.replace(/\s+/g, ""));
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
      }
      text = new TextDecoder("utf-8").decode(bytes);
    } else {
      text = decodeURIComponent(payload);
    }
    const parsed = JSON.parse(text) as { captions?: unknown } | unknown[];
    const list = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed?.captions)
        ? parsed.captions
        : [];
    return list
      .filter(
        (item): item is StyledCaption =>
          typeof item === "object" &&
          item !== null &&
          typeof (item as Caption).text === "string" &&
          typeof (item as Caption).startMs === "number" &&
          typeof (item as Caption).endMs === "number",
      )
      .map((item) => {
        const { position, ...raw } = item;
        return {
          ...raw,
          ...(position === "top" || position === "bottom" || position === "center"
            ? { position }
            : {}),
          ...(typeof raw.tone === "string" && raw.tone.length > 0 ? { tone: raw.tone } : {}),
          ...(typeof raw.color === "string" && /^#[0-9a-fA-F]{6}$/.test(raw.color)
            ? { color: raw.color }
            : {}),
        };
      });
  } catch {
    return [];
  }
}

export function normalizeCaptionsForPaging(captions: Caption[]): Caption[] {
  if (captions.length < 2) return captions;
  // Remotion uses a leading space to recognize a new word at a page boundary.
  const cjk = /[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/;
  return captions.map((caption, index) =>
    index > 0 && !/^\s/.test(caption.text) && cjk.test(caption.text)
      ? { ...caption, text: ` ${caption.text}` }
      : caption,
  );
}

type EmphasisGradients = SubtitleStyle["emphasisGradients"];

type SubtitlePaint = {
  strokeWidth: number;
  strokeColor: string;
  textShadow?: string;
};

type SubtitleRenderProps = SubtitlePaint & {
  text?: string;
  spans?: SubtitleSpan[];
  baseColor: string;
  fontSize: number;
  baseFontWeight: number;
  emphasisPalette?: Record<string, string>;
  emphasisGradients?: EmphasisGradients;
};

function toneValue<T>(values: Record<string, T> | undefined, tone: string | undefined) {
  return values && tone && Object.hasOwn(values, tone) ? values[tone] : undefined;
}

function SubtitleSpanText({
  text,
  gradient,
  style,
  strokeWidth,
  strokeColor,
  textShadow,
}: SubtitlePaint & {
  text: string;
  gradient?: SubtitleSpan["gradient"];
  style: React.CSSProperties;
}) {
  const paint = {
    WebkitTextStroke: `${strokeWidth}px ${strokeColor}`,
    paintOrder: "stroke fill",
    textShadow,
  } as const;
  if (!gradient) return <span style={{ ...style, ...paint }}>{text}</span>;

  const [top, bottom] = gradient;
  return (
    <span
      style={{
        ...style,
        position: "relative",
        display: "inline-block",
        maxWidth: "100%",
        whiteSpace: "pre-wrap",
      }}
    >
      <span aria-hidden style={{ ...paint, color: "transparent" }}>
        {text}
      </span>
      <span
        style={{
          position: "absolute",
          inset: 0,
          backgroundImage: `linear-gradient(180deg, ${top} 0%, ${bottom} 100%)`,
          WebkitBackgroundClip: "text",
          backgroundClip: "text",
          color: "transparent",
          WebkitTextFillColor: "transparent",
          textShadow: "none",
        }}
      >
        {text}
      </span>
    </span>
  );
}

const RichSubtitleText: React.FC<SubtitleRenderProps> = ({
  text,
  spans,
  baseColor,
  fontSize,
  baseFontWeight,
  emphasisPalette,
  emphasisGradients,
  ...paint
}) => {
  const parsedSpans = useMemo(
    () => spans ?? parseSubtitleMarkup(text ?? "", emphasisPalette, emphasisGradients),
    [emphasisGradients, emphasisPalette, spans, text],
  );
  if (parsedSpans.length === 0) return <>{text ?? null}</>;
  return (
    <>
      {parsedSpans.map((span, idx) => (
        <SubtitleSpanText
          key={`${span.text}-${idx}`}
          text={span.text}
          gradient={span.gradient ?? toneValue(emphasisGradients, span.tone)}
          style={{
            color:
              span.color ??
              toneValue(emphasisPalette, span.tone) ??
              toneValue(DEFAULT_EMPHASIS_PALETTE, span.tone) ??
              baseColor,
            fontWeight: span.bold ? Math.min(900, baseFontWeight + 150) : baseFontWeight,
            ...(span.scale && span.scale !== 1 ? { fontSize: fontSize * span.scale } : {}),
            ...(span.strike
              ? { textDecoration: "line-through", textDecorationThickness: "0.1em", opacity: 0.72 }
              : {}),
          }}
          {...paint}
        />
      ))}
    </>
  );
};

type WeightedToken = {
  color?: string;
  gradient?: SubtitleSpan["gradient"];
};

function buildWeightedTokens(
  currentPage: TikTokPage,
  captions: readonly StyledCaption[],
  palette: Record<string, string>,
  gradients: EmphasisGradients,
): WeightedToken[] {
  const captionMap = new Map<string, StyledCaption[]>();
  for (const caption of captions) {
    const key = `${Math.round(caption.startMs)}:${Math.round(caption.endMs)}`;
    const list = captionMap.get(key);
    if (list) list.push(caption);
    else captionMap.set(key, [caption]);
  }
  const cursorByKey = new Map<string, number>();
  const byText = new Map<string, StyledCaption[]>();
  for (const caption of captions) {
    const normalized = caption.text.trim();
    const list = byText.get(normalized);
    if (list) list.push(caption);
    else byText.set(normalized, [caption]);
  }
  const textCursor = new Map<string, number>();
  return currentPage.tokens.map((token) => {
    const key = `${Math.round(token.fromMs)}:${Math.round(token.toMs)}`;
    const candidates = captionMap.get(key);
    const cursor = cursorByKey.get(key) ?? 0;
    let match = candidates?.[cursor] ?? (candidates?.length === 1 ? candidates[0] : undefined);
    if (candidates && match) cursorByKey.set(key, cursor + 1);
    if (!match) {
      const normalized = token.text.trim();
      const textCandidates = byText.get(normalized);
      const textIndex = textCursor.get(normalized) ?? 0;
      match = textCandidates?.[textIndex];
      if (textCandidates && match) textCursor.set(normalized, textIndex + 1);
    }
    return {
      color: match?.color ?? toneValue(palette, match?.tone),
      gradient: toneValue(gradients, match?.tone),
    };
  });
}

const WordLevelCaptionsText: React.FC<
  SubtitlePaint & {
    currentPage: TikTokPage;
    nowMs: number;
    highlightColor: string;
    baseColor: string;
    baseFontWeight: number;
    tokens: WeightedToken[];
  }
> = ({ currentPage, nowMs, highlightColor, baseColor, baseFontWeight, tokens, ...paint }) => {
  return (
    <>
      {currentPage.tokens.map((token, idx) => {
        const active = nowMs >= token.fromMs && nowMs <= token.toMs;
        const weighted = tokens[idx];
        return (
          <SubtitleSpanText
            key={`${token.fromMs}-${idx}`}
            text={token.text}
            gradient={weighted?.gradient}
            style={{
              color: weighted?.color ?? (active ? highlightColor : baseColor),
              fontWeight: active ? Math.max(800, baseFontWeight) : baseFontWeight,
            }}
            {...paint}
          />
        );
      })}
    </>
  );
};

export function useShotCaptions({
  shot,
  theme,
  subtitleStyle,
  resolvedCaptionsUri,
  suppressSubtitleCues,
  exitTransitionOverlap,
  frame,
  fps,
  scale,
  isPortrait,
}: {
  shot: Shot;
  theme: ThemeTokens;
  subtitleStyle?: SubtitleStyle;
  resolvedCaptionsUri?: string;
  suppressSubtitleCues: boolean;
  exitTransitionOverlap: number;
  frame: number;
  fps: number;
  scale: number;
  isPortrait: boolean;
}) {
  const effectiveSubtitleStyle = useMemo<SubtitleStyle | undefined>(
    () =>
      shot.subtitleStyleOverride
        ? { ...subtitleStyle, ...shot.subtitleStyleOverride }
        : subtitleStyle,
    [shot.subtitleStyleOverride, subtitleStyle],
  );
  const policy = shot.subtitlePolicy ?? "inherit";
  const mode = policy === "hidden" ? "hidden" : (effectiveSubtitleStyle?.mode ?? "bar");
  const subtitle = shot.subtitle?.trim();
  const subtitleCues = suppressSubtitleCues ? undefined : shot.subtitleCues;
  const hasSubtitleCues = Array.isArray(subtitleCues);
  const activeCue = useMemo<SubtitleCue | undefined>(
    () => subtitleCues?.find((cue) => frame >= cue.startFrame && frame < cue.endFrame),
    [frame, subtitleCues],
  );
  const captions = useMemo(() => decodeCaptionPayload(resolvedCaptionsUri), [resolvedCaptionsUri]);
  const { pages } = useMemo(
    () =>
      createTikTokStyleCaptions({
        captions: normalizeCaptionsForPaging(captions),
        combineTokensWithinMilliseconds: 1400,
      }),
    [captions],
  );
  const nowMs = (frame / fps) * 1000;
  const currentPage = pages.find(
    (page) => nowMs >= page.startMs && nowMs < page.startMs + page.durationMs,
  );
  const emphasisPalette = effectiveSubtitleStyle?.emphasisPalette;
  const emphasisGradients = effectiveSubtitleStyle?.emphasisGradients;
  const palette = useMemo(
    () => ({ ...DEFAULT_EMPHASIS_PALETTE, ...(emphasisPalette ?? {}) }),
    [emphasisPalette],
  );
  const weightedTokens = useMemo(
    () =>
      currentPage ? buildWeightedTokens(currentPage, captions, palette, emphasisGradients) : [],
    [captions, currentPage, emphasisGradients, palette],
  );
  const showCue = Boolean(activeCue);
  const showTimedCaptions = !showCue && Boolean(currentPage);
  const showStaticSubtitle =
    !showCue &&
    !showTimedCaptions &&
    !hasSubtitleCues &&
    captions.length === 0 &&
    Boolean(subtitle);
  const showHidden = mode === "hidden";
  const showBar =
    !showHidden &&
    mode === "bar" &&
    (showCue || (!hasSubtitleCues && (captions.length > 0 || Boolean(subtitle))));
  const showOverlay =
    !showHidden &&
    mode === "overlay" &&
    Boolean(showCue || (!hasSubtitleCues && (captions.length > 0 ? currentPage : subtitle)));
  const showCinemaClean =
    !showHidden && mode === "cinema_clean" && (showCue || showStaticSubtitle || showTimedCaptions);
  const exitFrame = shot.durationInFrames - exitTransitionOverlap;
  const overlayOpacity =
    exitTransitionOverlap > 0
      ? interpolate(frame, [Math.max(0, exitFrame - 6), Math.max(1, exitFrame)], [1, 0], clamp)
      : undefined;
  const defaultFontSize = mode === "cinema_clean" ? (isPortrait ? 46 : 40) : isPortrait ? 38 : 32;
  const policyScale =
    effectiveSubtitleStyle?.fontSize !== undefined
      ? 1
      : policy === "hero_quote"
        ? 1.28
        : policy === "minimal"
          ? 0.9
          : 1;
  const fontSize = (effectiveSubtitleStyle?.fontSize ?? defaultFontSize) * policyScale * scale;
  const highlightColor = effectiveSubtitleStyle?.highlightColor ?? theme.accent;
  const baseColor =
    effectiveSubtitleStyle?.baseColor ?? (mode === "cinema_clean" ? "#F8F4EC" : "#ffffff");
  const baseFontWeight = effectiveSubtitleStyle?.fontWeight ?? 650;
  const fontFamily = resolveSubtitleFontFamily(effectiveSubtitleStyle?.fontFamily, theme);
  const defaultStrokeWidth = mode === "cinema_clean" ? (policy === "minimal" ? 1.0 : 1.4) : 0;
  const strokeWidth = (effectiveSubtitleStyle?.strokeWidth ?? defaultStrokeWidth) * scale;
  const strokeColor = effectiveSubtitleStyle?.strokeColor ?? "rgba(0,0,0,0.82)";
  const textShadow =
    effectiveSubtitleStyle?.textShadow ??
    (mode === "cinema_clean"
      ? "0 3px 14px rgba(0,0,0,0.9), 0 1px 3px rgba(0,0,0,0.95)"
      : undefined);
  const letterSpacing =
    effectiveSubtitleStyle?.letterSpacing ?? (mode === "cinema_clean" ? "0.04em" : undefined);
  const paint = { strokeWidth, strokeColor, textShadow };
  const defaultBottomOffset =
    mode === "cinema_clean"
      ? isPortrait
        ? 160
        : 56
      : mode === "overlay"
        ? isPortrait
          ? 120
          : 40
        : 30;
  const bottomOffset = (effectiveSubtitleStyle?.bottomOffset ?? defaultBottomOffset) * scale;
  const cueScale = activeCue?.scale ?? 1;
  const cueFontSize = fontSize * cueScale;
  const cueStart = activeCue?.startFrame ?? 0;
  const cueEnd = activeCue?.endFrame ?? 0;
  const cueFadeIn =
    activeCue && frame >= cueStart ? interpolate(frame - cueStart, [0, 4], [0, 1], clamp) : 1;
  const cueFadeOut =
    activeCue && frame < cueEnd ? interpolate(cueEnd - frame, [0, 4], [0, 1], clamp) : 1;
  const cueOpacity = Math.max(0, Math.min(cueFadeIn, cueFadeOut));
  const cleanExitOpacity =
    exitTransitionOverlap > 0
      ? interpolate(frame, [Math.max(0, exitFrame - 4), Math.max(1, exitFrame)], [1, 0], clamp)
      : 1;
  const cuePosition =
    activeCue?.position ??
    effectiveSubtitleStyle?.position ??
    (policy === "hero_quote" ? "center" : "bottom");

  const renderTextBody = (text: string | undefined, size: number) => (
    <RichSubtitleText
      text={text}
      baseColor={baseColor}
      fontSize={size}
      baseFontWeight={baseFontWeight}
      emphasisPalette={emphasisPalette}
      emphasisGradients={emphasisGradients}
      {...paint}
    />
  );

  const backdropPreset =
    activeCue?.backdropPreset ?? effectiveSubtitleStyle?.backdropPreset ?? "none";
  const karaokeEnabled = activeCue?.karaokeSweep ?? effectiveSubtitleStyle?.karaokeSweep ?? false;
  const karaokeBaseColor = effectiveSubtitleStyle?.karaokeBaseColor ?? baseColor;
  const karaokeHighlightColor = effectiveSubtitleStyle?.karaokeHighlightColor ?? highlightColor;
  const accentStripeColor = effectiveSubtitleStyle?.accentStripeColor ?? highlightColor;
  const karaokeProgress = activeCue
    ? Math.max(0, Math.min(1, (frame - cueStart) / Math.max(1, cueEnd - cueStart)))
    : 0;

  const renderEditCorrectionChip = (cue: SubtitleCue, size: number) => {
    const corr = cue.editCorrection;
    if (!corr) return null;
    const triggerFrame = cue.startFrame + corr.triggerOffsetFrames;
    const localAge = frame - triggerFrame;
    const strikeProgress = Math.max(0, Math.min(1, localAge / 5));
    const popProgress =
      localAge < 0
        ? 0
        : Math.max(
            0,
            Math.min(
              1,
              interpolate(localAge, [0, 6], [0, 1], {
                ...clamp,
                easing: Easing.out(Easing.back(1.6)),
              }),
            ),
          );
    const strikeColor = corr.strikeColor ?? "#E04A32";
    const replacementColor = corr.replacementColor ?? "#FFD166";
    return (
      <div
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: 10 * scale,
          marginLeft: 12 * scale,
          verticalAlign: "middle",
        }}
      >
        <span
          style={{
            position: "relative",
            display: "inline-block",
            opacity: 1 - strikeProgress * 0.35,
          }}
        >
          <span>{corr.from}</span>
          <span
            aria-hidden
            style={{
              position: "absolute",
              left: -2 * scale,
              top: "52%",
              height: Math.max(2, size * 0.09),
              width: `calc(${Math.round(strikeProgress * 100)}% + ${4 * scale}px)`,
              background: strikeColor,
              transform: "rotate(-8deg)",
              transformOrigin: "left center",
              borderRadius: 2,
            }}
          />
        </span>
        {localAge >= 0 && (
          <span
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 6 * scale,
              padding: `${2 * scale}px ${10 * scale}px`,
              borderRadius: 8 * scale,
              background: "rgba(18, 20, 28, 0.92)",
              border: `1.5px solid ${replacementColor}`,
              color: replacementColor,
              fontWeight: 800,
              fontSize: size * 0.92,
              transform: `translateY(${(1 - popProgress) * -10 * scale}px) scale(${0.75 + popProgress * 0.25})`,
              opacity: Math.min(1, popProgress * 1.25),
            }}
          >
            {corr.badge ? (
              <span style={{ fontSize: "0.62em", opacity: 0.85, letterSpacing: "0.06em" }}>
                {corr.badge}
              </span>
            ) : null}
            <span>{corr.to}</span>
          </span>
        )}
      </div>
    );
  };

  const renderCueBody = (cue: SubtitleCue, size: number) => {
    const rawBody = cue.spans ? (
      <RichSubtitleText
        spans={cue.spans}
        baseColor={karaokeEnabled ? karaokeBaseColor : baseColor}
        fontSize={size}
        baseFontWeight={baseFontWeight}
        emphasisPalette={emphasisPalette}
        emphasisGradients={emphasisGradients}
        {...paint}
      />
    ) : cue.text ? (
      renderTextBody(cue.text, size)
    ) : null;
    const content =
      karaokeEnabled && cue.text ? (
        <span style={{ position: "relative", display: "inline-block", whiteSpace: "pre-wrap" }}>
          <span
            style={{
              color: karaokeBaseColor,
              WebkitTextStroke: `${strokeWidth}px ${strokeColor}`,
              paintOrder: "stroke fill",
              textShadow,
            }}
          >
            {cue.text}
          </span>
          <span
            aria-hidden
            style={{
              position: "absolute",
              inset: 0,
              color: karaokeHighlightColor,
              clipPath: `inset(0 ${(1 - karaokeProgress) * 100}% 0 0)`,
              WebkitTextStroke: `${strokeWidth}px ${strokeColor}`,
              paintOrder: "stroke fill",
              textShadow,
              pointerEvents: "none",
            }}
          >
            {cue.text}
          </span>
        </span>
      ) : (
        rawBody
      );
    const backdropStyle: React.CSSProperties =
      backdropPreset === "ticket"
        ? {
            display: "inline-block",
            padding: `${10 * scale}px ${26 * scale}px`,
            background: "rgba(18, 16, 22, 0.88)",
            border: `2px dashed ${accentStripeColor}`,
            borderRadius: 6 * scale,
            boxShadow: `0 0 0 ${3 * scale}px rgba(18,16,22,0.88), 0 8px 24px rgba(0,0,0,0.45)`,
          }
        : backdropPreset === "ribbon"
          ? {
              display: "inline-block",
              padding: `${9 * scale}px ${28 * scale}px`,
              background: "rgba(10, 12, 18, 0.86)",
              borderLeft: `${6 * scale}px solid ${accentStripeColor}`,
              borderBottom: `${3 * scale}px solid ${accentStripeColor}`,
              transform: "skewX(-6deg)",
              boxShadow: "0 8px 24px rgba(0,0,0,0.45)",
            }
          : backdropPreset === "glass_pill"
            ? {
                display: "inline-block",
                padding: `${9 * scale}px ${26 * scale}px`,
                background: "rgba(12, 16, 24, 0.68)",
                border: `1px solid ${theme.border}`,
                borderRadius: 999 * scale,
                backdropFilter: "blur(8px)",
                boxShadow: "0 8px 24px rgba(0,0,0,0.38)",
              }
            : {};
    return (
      <>
        {cue.kicker ? (
          <div
            style={{
              color: effectiveSubtitleStyle?.highlightColor ?? palette.accent ?? theme.accent,
              fontSize: Math.max(11 * scale, size * 0.42),
              fontWeight: 700,
              letterSpacing: "0.16em",
              textTransform: "uppercase",
              marginBottom: Math.max(4 * scale, size * 0.14),
              opacity: 0.92,
              textShadow,
              WebkitTextStroke: `${strokeWidth}px ${strokeColor}`,
              paintOrder: "stroke fill",
            }}
          >
            {cue.kicker}
          </div>
        ) : null}
        <div style={backdropStyle}>
          <span
            style={
              backdropPreset === "ribbon"
                ? { display: "inline-block", transform: "skewX(6deg)" }
                : undefined
            }
          >
            {content}
            {renderEditCorrectionChip(cue, size)}
          </span>
        </div>
      </>
    );
  };

  const currentContent = activeCue ? (
    renderCueBody(activeCue, cueFontSize)
  ) : currentPage ? (
    <WordLevelCaptionsText
      currentPage={currentPage}
      nowMs={nowMs}
      highlightColor={highlightColor}
      baseColor={baseColor}
      baseFontWeight={baseFontWeight}
      tokens={weightedTokens}
      {...paint}
    />
  ) : showStaticSubtitle ? (
    renderTextBody(subtitle, fontSize)
  ) : null;

  const captionBody =
    currentContent ?? (hasSubtitleCues ? null : captions.length > 0 ? "\u00a0" : subtitle);

  return {
    showBar,
    overlay: showOverlay && (
      <div
        style={{
          position: "absolute",
          left: 48 * scale,
          right: 48 * scale,
          bottom: bottomOffset,
          opacity: overlayOpacity,
          display: "flex",
          justifyContent: "center",
          pointerEvents: "none",
          zIndex: 20,
        }}
      >
        <div
          style={{
            maxWidth: "86%",
            background: "rgba(8, 11, 18, 0.78)",
            border: `1px solid ${theme.border}`,
            borderRadius: 12 * scale,
            backdropFilter: "blur(8px)",
            color: baseColor,
            padding: `${10 * scale}px ${26 * scale}px`,
            textAlign: "center",
            fontFamily,
            fontSize,
            fontWeight: baseFontWeight,
            lineHeight: 1.3,
            boxShadow: "0 8px 28px rgba(0,0,0,0.45)",
            overflowWrap: "anywhere",
          }}
        >
          {captionBody}
        </div>
      </div>
    ),
    cinemaClean: showCinemaClean && (
      <div
        style={{
          position: "absolute",
          left: 48 * scale,
          right: 48 * scale,
          ...(cuePosition === "top"
            ? { top: Math.max(48 * scale, bottomOffset) }
            : cuePosition === "center"
              ? { top: "50%", transform: "translateY(-50%)" }
              : { bottom: bottomOffset }),
          opacity: cueOpacity * cleanExitOpacity,
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "center",
          textAlign: "center",
          pointerEvents: "none",
          zIndex: 20,
        }}
      >
        <div
          style={{
            maxWidth: "88%",
            color: baseColor,
            fontFamily,
            fontSize: activeCue ? cueFontSize : fontSize,
            fontWeight: baseFontWeight,
            letterSpacing,
            lineHeight: 1.28,
            overflowWrap: "anywhere",
          }}
        >
          {captionBody}
        </div>
      </div>
    ),
    bar: showBar && (
      <div
        style={{
          background: "#0b0c0f",
          color: baseColor,
          padding: `${11 * scale}px ${45 * scale}px ${13 * scale + 3}px`,
          textAlign: "center",
          fontFamily,
          fontSize,
          fontWeight: baseFontWeight,
          lineHeight: 1.25,
          overflowWrap: "anywhere",
          opacity: overlayOpacity,
        }}
      >
        {captionBody}
      </div>
    ),
  };
}

const LyricCaption: React.FC<{
  caption: StyledCaption;
  preset?: LyricStylePreset;
  theme: ThemeTokens;
  fps: number;
  scale: number;
  effectiveFrame: number;
  frameOffset: number;
  positioned?: boolean;
}> = ({ caption, preset, theme, fps, scale, effectiveFrame, frameOffset, positioned = false }) => {
  const text = caption.text.trim();
  const startFrame = Math.floor((caption.startMs / 1000) * fps);
  const endFrame = Math.max(startFrame + 1, Math.ceil((caption.endMs / 1000) * fps));
  const topVoice = caption.position === "top";
  const Container = positioned ? "div" : AbsoluteFill;
  if (!topVoice && preset === "cinema_letterbox") {
    const fadeIn = Math.min(1, Math.max(0, (effectiveFrame - startFrame) / 4));
    const fadeOut = Math.min(1, Math.max(0, (endFrame - effectiveFrame) / 4));
    const alpha = Math.min(fadeIn, fadeOut);
    return (
      <Container
        style={{
          pointerEvents: "none",
          zIndex: 35,
          justifyContent: "flex-end",
          alignItems: "center",
          ...(positioned ? { width: "100%", maxHeight: "100%", overflow: "hidden" } : {}),
        }}
      >
        <div
          style={{
            boxSizing: "border-box",
            width: "100%",
            height: Math.round(120 * scale),
            backgroundColor: "#000000",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            paddingLeft: "6%",
            paddingRight: "6%",
          }}
        >
          <div
            style={{
              fontFamily: theme.fontDisplay,
              fontSize: Math.round(38 * scale),
              fontWeight: 600,
              color: "#F6F2E9",
              letterSpacing: "0.06em",
              textAlign: "center",
              opacity: alpha,
              textShadow: "0 2px 6px rgba(0,0,0,0.85)",
              ...(positioned ? { whiteSpace: "pre-line", overflowWrap: "anywhere" } : {}),
            }}
          >
            {positioned ? text.replaceAll("||", "\n") : text}
          </div>
        </div>
      </Container>
    );
  }
  if (positioned || preset === "paper_ticket" || preset === "bilingual_anime") {
    const [secondaryLine, primaryLine] =
      positioned || preset === "bilingual_anime"
        ? text.split(/\r?\n|\|\|/, 2).map((line) => line.trim())
        : [text];
    const outlinedText: React.CSSProperties = {
      WebkitTextStroke: `${Math.max(1, 3 * scale)}px #080a10`,
      paintOrder: "stroke fill",
      textShadow: "0 2px 4px rgba(8, 10, 16, 0.95)",
    };
    return (
      <Container
        style={{
          pointerEvents: "none",
          zIndex: 35,
          alignItems: "center",
          ...(positioned
            ? {
                display: "flex",
                justifyContent: "center",
              }
            : {
                justifyContent: "flex-end",
                paddingBottom: Math.round(52 * scale),
              }),
          fontFamily: theme.fontDisplay,
          textAlign: "center",
        }}
      >
        {!topVoice && preset === "paper_ticket" ? (
          <div
            style={{
              maxWidth: "88%",
              background: "rgba(16, 20, 30, 0.78)",
              border: "1px solid rgba(255, 247, 230, 0.36)",
              borderRadius: Math.round(10 * scale),
              padding: `${Math.round(10 * scale)}px ${Math.round(28 * scale)}px`,
              backdropFilter: "blur(6px)",
              color: "#FFF7E6",
              fontSize: 38 * scale,
              fontWeight: 700,
              lineHeight: 1.2,
              textShadow: "0 2px 6px rgba(0, 0, 0, 0.85)",
              overflowWrap: "anywhere",
              ...(positioned ? { whiteSpace: "pre-line" } : {}),
            }}
          >
            {positioned ? text.replaceAll("||", "\n") : text}
          </div>
        ) : (
          <div style={{ maxWidth: "88%", overflowWrap: "anywhere", lineHeight: 1.2 }}>
            {primaryLine && (
              <div
                style={{
                  ...outlinedText,
                  ...(topVoice ? { fontFamily: "Georgia, serif", fontStyle: "italic" } : {}),
                  fontSize: 22 * scale,
                  letterSpacing: "0.08em",
                  color: "#EAE6DC",
                }}
              >
                {secondaryLine}
              </div>
            )}
            <div
              style={{
                ...outlinedText,
                ...(topVoice ? { fontFamily: theme.fontSans } : {}),
                fontSize: 38 * scale,
                fontWeight: 700,
                color: "#FFFFFF",
              }}
            >
              {primaryLine || secondaryLine}
            </div>
          </div>
        )}
      </Container>
    );
  }
  const mode = preset === "karaoke_poster" ? "drop" : "verse";
  return (
    <KineticLyricStage
      text={text}
      startFrame={startFrame - frameOffset}
      endFrame={endFrame - frameOffset}
      fontFamily={theme.fontDisplay}
      accentColor={theme.accent}
      baseColor={theme.text}
      forceMode={mode}
      style={{ zIndex: 35 }}
    />
  );
};

export const AutoKineticLyricsLayer: React.FC<{
  captionsUri?: string;
  preset?: LyricStylePreset;
  theme: ThemeTokens;
  fps: number;
  hiddenRanges?: ReadonlyArray<{ startFrame: number; endFrame: number }>;
  frameOffset?: number;
}> = ({ captionsUri, preset, theme, fps, hiddenRanges, frameOffset = 0 }) => {
  const frame = useCurrentFrame();
  const { height } = useVideoConfig();
  const captions = useMemo(() => decodeCaptionPayload(captionsUri), [captionsUri]);
  const effectiveFrame = frame + frameOffset;
  if (hiddenRanges?.some((r) => effectiveFrame >= r.startFrame && effectiveFrame < r.endFrame))
    return null;
  const nowMs = (effectiveFrame / Math.max(1, fps)) * 1000;
  const activeList = captions.filter((c) => nowMs >= c.startMs && nowMs < c.endMs && c.text.trim());
  const voices = activeList.flatMap<StyledCaption & { inlineSplit?: boolean }>((caption) => {
    const delimiter = caption.position === undefined ? caption.text.indexOf("@@@") : -1;
    if (delimiter === -1) return [caption];
    const split: (StyledCaption & { inlineSplit: boolean })[] = [
      {
        ...caption,
        text: caption.text.slice(0, delimiter).trim(),
        position: "top",
        inlineSplit: true,
      },
      {
        ...caption,
        text: caption.text.slice(delimiter + 3).trim(),
        position: "bottom",
        inlineSplit: true,
      },
    ];
    return split.filter((voice) => voice.text);
  });
  const top = voices.find((voice) => voice.position === "top");
  const center = voices.find((voice) => voice.position === "center");
  const bottom =
    voices.find((voice) => voice.position === "bottom") ?? voices.find((voice) => !voice.position);
  if (!top && !center && !bottom) return null;

  const scale = height / 1080;
  const captionProps = { preset, theme, fps, scale, effectiveFrame, frameOffset };
  if (!top && !center && bottom && !bottom.inlineSplit) {
    return <LyricCaption caption={bottom} {...captionProps} />;
  }

  return (
    <AbsoluteFill
      style={{
        display: "grid",
        height: "auto",
        gridTemplateRows: center ? "repeat(3, minmax(0, 1fr))" : "repeat(2, minmax(0, 1fr))",
        top: Math.round((top?.inlineSplit ? 48 : 44) * scale),
        bottom: bottom?.inlineSplit ? 0 : Math.round(48 * scale),
        paddingBottom: bottom?.inlineSplit ? Math.round(52 * scale) : undefined,
        pointerEvents: "none",
        zIndex: 35,
      }}
    >
      <div style={{ display: "grid", alignItems: "start", overflow: "hidden" }}>
        {top && <LyricCaption caption={top} {...captionProps} positioned />}
      </div>
      {center && (
        <div style={{ display: "grid", alignItems: "center", overflow: "hidden" }}>
          <LyricCaption caption={center} {...captionProps} positioned />
        </div>
      )}
      <div style={{ display: "grid", alignItems: "end", overflow: "hidden" }}>
        {bottom && <LyricCaption caption={bottom} {...captionProps} positioned />}
      </div>
    </AbsoluteFill>
  );
};
