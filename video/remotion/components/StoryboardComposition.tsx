import { type Caption, createTikTokStyleCaptions } from "@remotion/captions";
import {
  linearTiming,
  type TransitionPresentation,
  type TransitionPresentationComponentProps,
  TransitionSeries,
} from "@remotion/transitions";
import { fade } from "@remotion/transitions/fade";
import { slide } from "@remotion/transitions/slide";
import React, { useMemo } from "react";
import {
  AbsoluteFill,
  Easing,
  interpolate,
  Sequence,
  useCurrentFrame,
  useDelayRender,
  useVideoConfig,
} from "remotion";
import {
  COMPONENT_PROP_SCHEMAS,
  type CustomShot,
  computeShotTimeline,
  type Shot,
  type Storyboard,
  type SubtitleStyle,
  type TransitionType,
  totalStoryboardFrames,
} from "../../contracts/index.js";
import { getTheme, type ThemeTokens } from "../themes.js";
import { DataVizShot } from "./DataVizShot.js";
import { MarketingCardShot } from "./MarketingCardShot.js";
import { Model3DShowcaseShot } from "./Model3DShowcaseShot.js";
import { MotionPosterShot } from "./MotionPosterShot.js";
import { TechExplainerShot } from "./TechExplainerShot.js";
import { TitleCardShot } from "./TitleCardShot.js";
import { UiDemoShot } from "./UiDemoShot.js";
import { VideoClipShot } from "./VideoClipShot.js";

export interface CustomShotProps {
  shot: CustomShot;
  theme: ThemeTokens;
  assetDataUris?: Record<string, string>;
}

export interface StoryboardCompositionProps {
  storyboard: Storyboard;
  assetDataUris?: Record<string, string>;
  activeShotId?: string;
  customShotRenderers?: Record<string, React.ComponentType<CustomShotProps>>;
}

const easeOut = {
  extrapolateLeft: "clamp",
  extrapolateRight: "clamp",
  easing: Easing.out(Easing.cubic),
} as const;

const clamp = { extrapolateLeft: "clamp", extrapolateRight: "clamp" } as const;

function resolveAsset(
  assets: StoryboardCompositionProps["assetDataUris"],
  id?: string,
): string | undefined {
  return assets && id && Object.hasOwn(assets, id) ? assets[id] : undefined;
}

function decodeCaptionPayload(uri: string | undefined): Caption[] {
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
    return list.filter(
      (item): item is Caption =>
        typeof item === "object" &&
        item !== null &&
        typeof (item as Caption).text === "string" &&
        typeof (item as Caption).startMs === "number" &&
        typeof (item as Caption).endMs === "number",
    );
  } catch {
    return [];
  }
}

const ZoomTransitionComponent: React.FC<
  TransitionPresentationComponentProps<Record<string, never>>
> = ({ children, presentationDirection, presentationProgress }) => {
  const isEntering = presentationDirection === "entering";
  const opacity = isEntering ? presentationProgress : 1 - presentationProgress;
  const scale = isEntering
    ? interpolate(presentationProgress, [0, 1], [0.94, 1], clamp)
    : interpolate(presentationProgress, [0, 1], [1, 1.06], clamp);
  return (
    <AbsoluteFill
      style={{
        opacity,
        transform: `scale(${scale})`,
        transformOrigin: "center",
      }}
    >
      {children}
    </AbsoluteFill>
  );
};

function zoomPresentation(): TransitionPresentation<Record<string, never>> {
  return {
    component: ZoomTransitionComponent,
    props: {},
  };
}

function getTransitionPresentation(
  transition: TransitionType,
): TransitionPresentation<Record<string, never>> {
  switch (transition) {
    case "slide_left":
      return slide({ direction: "from-right" }) as unknown as TransitionPresentation<
        Record<string, never>
      >;
    case "zoom":
      return zoomPresentation();
    default:
      return fade() as unknown as TransitionPresentation<Record<string, never>>;
  }
}

const CustomShotPlaceholder: React.FC<CustomShotProps> = ({ shot, theme }) => {
  const { width, height } = useVideoConfig();
  const scale = Math.min(width, height) / 1080;
  return (
    <AbsoluteFill
      style={{
        boxSizing: "border-box",
        alignItems: "center",
        justifyContent: "center",
        padding: 60 * scale,
        background: theme.bgAlt,
        color: theme.text,
        fontFamily: theme.fontSans,
      }}
    >
      <section
        style={{
          width: "100%",
          maxWidth: 880 * scale,
          boxSizing: "border-box",
          display: "grid",
          gap: 16 * scale,
          padding: 32 * scale,
          border: `1px solid ${theme.border}`,
          borderTop: `${4 * scale}px solid ${theme.accent}`,
          borderRadius: 12 * scale,
          background: theme.surface,
          overflowWrap: "anywhere",
        }}
      >
        <div
          style={{
            color: theme.accent,
            fontFamily: theme.fontMono,
            fontSize: 17 * scale,
            fontWeight: 700,
          }}
        >
          Custom shot · renderer unavailable
        </div>
        <h1
          style={{
            margin: 0,
            fontSize: 53 * scale,
            fontFamily: theme.fontDisplay,
            lineHeight: 1.07,
          }}
        >
          {shot.title}
        </h1>
        <code style={{ color: theme.textMuted, fontFamily: theme.fontMono, fontSize: 22 * scale }}>
          {shot.customFile}
        </code>
      </section>
    </AbsoluteFill>
  );
};

const ShotContent: React.FC<
  Pick<StoryboardCompositionProps, "assetDataUris" | "customShotRenderers"> & {
    shot: Shot;
    theme: ThemeTokens;
  }
> = ({ shot, theme, assetDataUris, customShotRenderers }) => {
  if (shot.kind === "custom") {
    const Renderer =
      customShotRenderers && Object.hasOwn(customShotRenderers, shot.id)
        ? (customShotRenderers[shot.id] ?? CustomShotPlaceholder)
        : CustomShotPlaceholder;
    return <Renderer shot={shot} theme={theme} assetDataUris={assetDataUris} />;
  }

  // Storyboard validation checks the raw props but keeps their authored shape.
  // Parse the component schema here to apply defaults before rendering.
  switch (shot.componentId) {
    case "title_card": {
      const props = COMPONENT_PROP_SCHEMAS.title_card.parse(shot.props);
      return (
        <TitleCardShot
          props={props}
          theme={theme}
          resolvedBackdropSrc={resolveAsset(assetDataUris, props.backdropAssetId)}
        />
      );
    }
    case "ui_demo": {
      const props = COMPONENT_PROP_SCHEMAS.ui_demo.parse(shot.props);
      return (
        <UiDemoShot
          props={props}
          theme={theme}
          resolvedImageSrc={resolveAsset(assetDataUris, props.assetId)}
        />
      );
    }
    case "tech_explainer":
      return (
        <TechExplainerShot
          props={COMPONENT_PROP_SCHEMAS.tech_explainer.parse(shot.props)}
          theme={theme}
        />
      );
    case "data_viz":
      return (
        <DataVizShot props={COMPONENT_PROP_SCHEMAS.data_viz.parse(shot.props)} theme={theme} />
      );
    case "motion_poster": {
      const props = COMPONENT_PROP_SCHEMAS.motion_poster.parse(shot.props);
      return (
        <MotionPosterShot
          props={props}
          theme={theme}
          resolvedBackdropSrc={resolveAsset(assetDataUris, props.backdropAssetId)}
        />
      );
    }
    case "model_3d_showcase": {
      const props = COMPONENT_PROP_SCHEMAS.model_3d_showcase.parse(shot.props);
      return (
        <Model3DShowcaseShot
          props={props}
          theme={theme}
          resolvedModelSrc={resolveAsset(assetDataUris, props.modelAssetId)}
          resolvedBlueprintSrc={resolveAsset(assetDataUris, props.blueprintAssetId)}
          resolvedScreenSrc={resolveAsset(assetDataUris, props.screenAssetId)}
          resolvedHdriSrc={resolveAsset(assetDataUris, props.hdriAssetId)}
          dracoDecoderPath={resolveAsset(assetDataUris, "__draco_decoder_path__")}
        />
      );
    }
    case "video_clip": {
      const props = COMPONENT_PROP_SCHEMAS.video_clip.parse(shot.props);
      return (
        <VideoClipShot
          props={props}
          theme={theme}
          resolvedVideoSrc={resolveAsset(assetDataUris, props.videoAssetId)}
        />
      );
    }
    case "marketing_card": {
      const props = COMPONENT_PROP_SCHEMAS.marketing_card.parse(shot.props);
      return (
        <MarketingCardShot
          props={props}
          theme={theme}
          resolvedImageSrc={resolveAsset(assetDataUris, props.productAssetId)}
        />
      );
    }
  }
};

const ShotTransition: React.FC<
  React.PropsWithChildren<{
    transition: TransitionType;
    duration: number;
    skipEnterEdge?: boolean;
    skipExitEdge?: boolean;
  }>
> = ({ transition, duration, skipEnterEdge = false, skipExitEdge = false, children }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  if (transition === "cut" || (skipEnterEdge && skipExitEdge)) {
    return <AbsoluteFill>{children}</AbsoluteFill>;
  }
  const lastFrame = duration - 1;
  const edge = Math.max(1, Math.min(fps * 0.23, lastFrame / 4));
  const enter = skipEnterEdge ? 1 : interpolate(frame, [0, edge], [0, 1], easeOut);
  const exit = skipExitEdge ? 1 : interpolate(lastFrame - frame, [0, edge], [0, 1], easeOut);
  const visibility = Math.min(enter, exit);
  const style: React.CSSProperties = {};
  switch (transition) {
    case "fade":
      style.opacity = visibility;
      break;
    case "slide_left":
      style.translate = `${(exit - enter) * 7}% 0`;
      style.opacity = 0.55 + 0.45 * visibility;
      break;
    case "zoom":
      style.scale = 1 + (enter - exit) * 0.055;
      style.opacity = 0.55 + 0.45 * visibility;
      break;
  }
  return <AbsoluteFill style={style}>{children}</AbsoluteFill>;
};

const ProgressBar: React.FC<{ from: number; total: number; theme: ThemeTokens }> = ({
  from,
  total,
  theme,
}) => {
  const frame = useCurrentFrame();
  const progress = interpolate(from + frame, [0, Math.max(1, total - 1)], [0, 100], clamp);
  return (
    <div
      aria-hidden
      style={{
        position: "absolute",
        left: 0,
        right: 0,
        bottom: 0,
        height: 3,
        background: theme.border,
        pointerEvents: "none",
      }}
    >
      <div style={{ height: "100%", width: `${progress}%`, background: theme.accent }} />
    </div>
  );
};

const WordLevelCaptionsText: React.FC<{
  captions: Caption[];
  highlightColor: string;
}> = ({ captions, highlightColor }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const { pages } = useMemo(
    () =>
      createTikTokStyleCaptions({
        captions,
        combineTokensWithinMilliseconds: 1400,
      }),
    [captions],
  );
  const nowMs = (frame / fps) * 1000;
  const currentPage = pages.find(
    (page) => nowMs >= page.startMs && nowMs < page.startMs + page.durationMs,
  );
  if (!currentPage) return null;
  return (
    <>
      {currentPage.tokens.map((token, idx) => {
        const active = nowMs >= token.fromMs && nowMs <= token.toMs;
        return (
          <span
            key={`${token.fromMs}-${idx}`}
            style={{
              color: active ? highlightColor : "#ffffff",
              fontWeight: active ? 800 : 650,
            }}
          >
            {token.text}
          </span>
        );
      })}
    </>
  );
};

const ShotFrame: React.FC<
  React.PropsWithChildren<{
    shot: Shot;
    theme: ThemeTokens;
    from: number;
    total: number;
    subtitleStyle?: SubtitleStyle;
    resolvedCaptionsUri?: string;
    skipEnterEdge?: boolean;
    skipExitEdge?: boolean;
  }>
> = ({
  shot,
  theme,
  from,
  total,
  subtitleStyle,
  resolvedCaptionsUri,
  skipEnterEdge,
  skipExitEdge,
  children,
}) => {
  const { width, height } = useVideoConfig();
  const scale = Math.min(width, height) / 1080;
  const mode = subtitleStyle?.mode ?? "bar";
  const subtitle = shot.subtitle?.trim();
  const captions = useMemo(() => decodeCaptionPayload(resolvedCaptionsUri), [resolvedCaptionsUri]);
  const hasCaptionContent = captions.length > 0 || Boolean(subtitle);
  const showBar = mode === "bar" && hasCaptionContent;
  const showOverlay = mode === "overlay" && hasCaptionContent;
  const fontSize = (subtitleStyle?.fontSize ?? 24) * scale;
  const highlightColor = subtitleStyle?.highlightColor ?? theme.accent;
  const bottomOffset = (subtitleStyle?.bottomOffset ?? 30) * scale;

  const captionBody =
    captions.length > 0 ? (
      <WordLevelCaptionsText captions={captions} highlightColor={highlightColor} />
    ) : (
      subtitle
    );

  return (
    <AbsoluteFill
      style={{
        overflow: "hidden",
        background: theme.bg,
        display: "grid",
        gridTemplateRows: showBar ? "minmax(0, 1fr) auto" : "minmax(0, 1fr)",
      }}
    >
      <div style={{ position: "relative", overflow: "hidden", minHeight: 0, minWidth: 0 }}>
        <ShotTransition
          transition={shot.transition}
          duration={shot.durationInFrames}
          skipEnterEdge={skipEnterEdge}
          skipExitEdge={skipExitEdge}
        >
          {children}
        </ShotTransition>
        {showOverlay && (
          <div
            style={{
              position: "absolute",
              left: 48 * scale,
              right: 48 * scale,
              bottom: bottomOffset,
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
                color: "#fff",
                padding: `${10 * scale}px ${26 * scale}px`,
                textAlign: "center",
                fontFamily: theme.fontSans,
                fontSize,
                fontWeight: 650,
                lineHeight: 1.3,
                boxShadow: "0 8px 28px rgba(0,0,0,0.45)",
                overflowWrap: "anywhere",
              }}
            >
              {captionBody}
            </div>
          </div>
        )}
      </div>
      {showBar && (
        <div
          style={{
            background: "#0b0c0f",
            color: "#fff",
            padding: `${11 * scale}px ${45 * scale}px ${13 * scale + 3}px`,
            textAlign: "center",
            fontFamily: theme.fontSans,
            fontSize,
            fontWeight: 650,
            lineHeight: 1.25,
            overflowWrap: "anywhere",
          }}
        >
          {captionBody}
        </div>
      )}
      <ProgressBar from={from} total={total} theme={theme} />
    </AbsoluteFill>
  );
};

// Remotion captures the first frame immediately. Hold it until the project font is usable.
function useProjectFont(
  id: string | undefined,
  assets: StoryboardCompositionProps["assetDataUris"],
) {
  const family = `VCFont${React.useId().replace(/[^a-z0-9]/gi, "")}`;
  const url = resolveAsset(assets, id);
  const { delayRender, continueRender, cancelRender } = useDelayRender();
  React.useLayoutEffect(() => {
    if (!id) return;
    if (!url) return cancelRender(new Error(`Missing project font '${id}'`));
    const handle = delayRender(`Loading project font ${id}`);
    const font = new FontFace(family, `url(${JSON.stringify(url)})`);
    let pending = true;
    font
      .load()
      .then((loaded) => {
        if (!pending) return;
        document.fonts.add(loaded);
        pending = false;
        continueRender(handle);
      })
      .catch((error) => {
        if (pending) cancelRender(error);
      });
    return () => {
      if (pending) continueRender(handle);
      pending = false;
      document.fonts.delete(font);
    };
  }, [id, url, family, delayRender, continueRender, cancelRender]);
  return id ? `"${family}", ` : "";
}

export const StoryboardComposition: React.FC<StoryboardCompositionProps> = ({
  storyboard,
  assetDataUris,
  activeShotId,
  customShotRenderers,
}) => {
  const display = useProjectFont(storyboard.fontAssetId, assetDataUris);
  const mono = useProjectFont(storyboard.monoFontAssetId, assetDataUris);
  const base = getTheme(storyboard.theme);
  const theme = {
    ...base,
    fontSans: display + base.fontSans,
    fontDisplay: display + base.fontDisplay,
    fontMono: mono + base.fontMono,
  };
  const activeShot =
    activeShotId === undefined
      ? undefined
      : (storyboard.shots.find((shot) => shot.id === activeShotId) ?? storyboard.shots[0]);

  if (activeShot) {
    return (
      <AbsoluteFill style={{ background: theme.bg }}>
        <Sequence
          key={activeShot.id}
          name={activeShot.title}
          from={0}
          durationInFrames={activeShot.durationInFrames}
        >
          <ShotFrame
            shot={activeShot}
            theme={theme}
            from={0}
            total={activeShot.durationInFrames}
            subtitleStyle={storyboard.subtitleStyle}
            resolvedCaptionsUri={resolveAsset(assetDataUris, activeShot.captionAssetId)}
          >
            <ShotContent
              shot={activeShot}
              theme={theme}
              assetDataUris={assetDataUris}
              customShotRenderers={customShotRenderers}
            />
          </ShotFrame>
        </Sequence>
      </AbsoluteFill>
    );
  }

  const timeline = computeShotTimeline(storyboard);
  const total = totalStoryboardFrames(storyboard);
  const useCrossShotTransitions = timeline.some((entry) => entry.overlapWithPrev > 0);

  if (useCrossShotTransitions) {
    return (
      <AbsoluteFill style={{ background: theme.bg }}>
        <TransitionSeries>
          {timeline.map((entry, index) => {
            const { shot, startFrame, overlapWithPrev } = entry;
            const nextOverlap = timeline[index + 1]?.overlapWithPrev ?? 0;
            return (
              <React.Fragment key={shot.id}>
                {overlapWithPrev > 0 && (
                  <TransitionSeries.Transition
                    timing={linearTiming({ durationInFrames: overlapWithPrev })}
                    presentation={getTransitionPresentation(shot.transition)}
                  />
                )}
                <TransitionSeries.Sequence
                  name={shot.title}
                  durationInFrames={shot.durationInFrames}
                >
                  <ShotFrame
                    shot={shot}
                    theme={theme}
                    from={startFrame}
                    total={total}
                    subtitleStyle={storyboard.subtitleStyle}
                    resolvedCaptionsUri={resolveAsset(assetDataUris, shot.captionAssetId)}
                    skipEnterEdge={overlapWithPrev > 0}
                    skipExitEdge={nextOverlap > 0}
                  >
                    <ShotContent
                      shot={shot}
                      theme={theme}
                      assetDataUris={assetDataUris}
                      customShotRenderers={customShotRenderers}
                    />
                  </ShotFrame>
                </TransitionSeries.Sequence>
              </React.Fragment>
            );
          })}
        </TransitionSeries>
      </AbsoluteFill>
    );
  }

  return (
    <AbsoluteFill style={{ background: theme.bg }}>
      {timeline.map(({ shot, startFrame }) => (
        <Sequence
          key={shot.id}
          name={shot.title}
          from={startFrame}
          durationInFrames={shot.durationInFrames}
        >
          <ShotFrame
            shot={shot}
            theme={theme}
            from={startFrame}
            total={total}
            subtitleStyle={storyboard.subtitleStyle}
            resolvedCaptionsUri={resolveAsset(assetDataUris, shot.captionAssetId)}
          >
            <ShotContent
              shot={shot}
              theme={theme}
              assetDataUris={assetDataUris}
              customShotRenderers={customShotRenderers}
            />
          </ShotFrame>
        </Sequence>
      ))}
    </AbsoluteFill>
  );
};
