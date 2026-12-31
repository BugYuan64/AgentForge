import type React from "react";
import { AbsoluteFill, Easing, interpolate, useCurrentFrame, useVideoConfig } from "remotion";
import {
  COMPONENT_PROP_SCHEMAS,
  type Shot,
  type SubtitleStyle,
} from "../../../shared/contracts/index.js";
import type { CustomShotProps } from "../primitives/index.js";
import type { ThemeTokens } from "../themes.js";
import { DataVizShot } from "./DataVizShot.js";
import { MarketingCardShot } from "./MarketingCardShot.js";
import { Model3DShowcaseShot } from "./Model3DShowcaseShot.js";
import { MotionPosterShot } from "./MotionPosterShot.js";
import { useShotCaptions } from "./storyboardCaptions.js";
import { CinematicImpactLayer, ShotTransition } from "./storyboardTransitions.js";
import { TechExplainerShot } from "./TechExplainerShot.js";
import { TitleCardShot } from "./TitleCardShot.js";
import { UiDemoShot } from "./UiDemoShot.js";
import { VideoClipShot } from "./VideoClipShot.js";

const clamp = { extrapolateLeft: "clamp", extrapolateRight: "clamp" } as const;

export function resolveAsset(
  assets: CustomShotProps["assetDataUris"],
  id?: string,
): string | undefined {
  return assets && id && Object.hasOwn(assets, id) ? assets[id] : undefined;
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

export const ShotContent: React.FC<{
  assetDataUris?: CustomShotProps["assetDataUris"];
  customShotRenderers?: Record<string, React.ComponentType<CustomShotProps>>;
  shot: Shot;
  theme: ThemeTokens;
}> = ({ shot, theme, assetDataUris, customShotRenderers }) => {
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

export const ShotFrame: React.FC<
  React.PropsWithChildren<{
    shot: Shot;
    theme: ThemeTokens;
    from: number;
    total: number;
    showProgressBar: boolean;
    subtitleStyle?: SubtitleStyle;
    resolvedCaptionsUri?: string;
    suppressSubtitleCues?: boolean;
    exitTransitionOverlap?: number;
    skipEnterEdge?: boolean;
    skipExitEdge?: boolean;
  }>
> = ({
  shot,
  theme,
  from,
  total,
  showProgressBar,
  subtitleStyle,
  resolvedCaptionsUri,
  suppressSubtitleCues = false,
  exitTransitionOverlap = 0,
  skipEnterEdge,
  skipExitEdge,
  children,
}) => {
  const { width, height, fps } = useVideoConfig();
  const frame = useCurrentFrame();
  const scale = Math.min(width, height) / 1080;
  const captions = useShotCaptions({
    shot,
    theme,
    subtitleStyle,
    resolvedCaptionsUri,
    suppressSubtitleCues,
    exitTransitionOverlap,
    frame,
    fps,
    scale,
    isPortrait: height > width,
  });

  const ann = shot.sideAnnotation;
  const annotationStart = ann?.startFrame ?? 0;
  const annotationEnd = ann?.endFrame ?? shot.durationInFrames;
  const mask = shot.endingMaskOverlay;
  const progress = frame / Math.max(1, shot.durationInFrames - 1);
  const maskProgress = mask
    ? mask.solidAtFraction <= mask.startFraction
      ? 1
      : interpolate(progress, [mask.startFraction, mask.solidAtFraction], [0, 1], {
          ...clamp,
          easing: Easing.inOut(Easing.quad),
        })
    : 0;
  const maskColor = mask?.color ?? "#FFFFFF";
  const maskFill = interpolate(maskProgress, [0.5, 1], [0, 100], clamp);

  return (
    <AbsoluteFill
      style={{
        overflow: "hidden",
        background: theme.bg,
        display: "grid",
        gridTemplateRows: captions.showBar ? "minmax(0, 1fr) auto" : "minmax(0, 1fr)",
      }}
    >
      <div style={{ position: "relative", overflow: "hidden", minHeight: 0, minWidth: 0 }}>
        <ShotTransition
          transition={shot.transition}
          duration={shot.durationInFrames}
          skipEnterEdge={skipEnterEdge}
          skipExitEdge={skipExitEdge}
        >
          <CinematicImpactLayer shot={shot}>{children}</CinematicImpactLayer>
          {ann && frame >= annotationStart && frame < annotationEnd && (
            <div
              style={{
                position: "absolute",
                top: "4%",
                ...(ann.position === "top_right" ? { right: "4%" } : { left: "4%" }),
                writingMode: ann.orientation === "vertical" ? "vertical-rl" : "horizontal-tb",
                display: "flex",
                flexDirection: ann.orientation === "vertical" ? "column" : "row",
                alignItems: "flex-start",
                gap: 8 * scale,
                maxWidth: "92%",
                maxHeight: "92%",
                overflowWrap: "anywhere",
                opacity: Math.min(1, (frame - annotationStart) / 4, (annotationEnd - frame) / 4),
                color: ann.accentColor ?? "#E84A4A",
                fontFamily: theme.fontDisplay,
                fontSize: 28 * scale,
                fontWeight: 700,
                textShadow: "0 1px 2px #0b0d12, 0 2px 6px #0b0d12",
                pointerEvents: "none",
              }}
            >
              <span>{ann.text}</span>
              {ann.secondaryText && <span style={{ fontSize: "0.7em" }}>{ann.secondaryText}</span>}
            </div>
          )}
          {mask && progress >= mask.startFraction && (
            <AbsoluteFill
              style={{
                justifyContent: "center",
                alignItems: "center",
                pointerEvents: "none",
                opacity: interpolate(maskProgress, [0, 0.5, 1], [0, 0.45, 1], clamp),
              }}
            >
              <div
                style={{
                  maxWidth: "90%",
                  textAlign: "center",
                  overflowWrap: "anywhere",
                  fontFamily: theme.fontDisplay,
                  fontSize: 112 * scale,
                  fontWeight: 900,
                  color: `color-mix(in srgb, transparent, ${maskColor} ${maskFill}%)`,
                  WebkitTextStroke: `${Math.max(1, 2 * scale)}px ${maskColor}`,
                  textShadow: `0 0 ${18 * scale}px ${maskColor}`,
                }}
              >
                {mask.text}
              </div>
            </AbsoluteFill>
          )}
        </ShotTransition>
        {captions.overlay}
        {captions.cinemaClean}
      </div>
      {captions.bar}
      {showProgressBar && <ProgressBar from={from} total={total} theme={theme} />}
    </AbsoluteFill>
  );
};
