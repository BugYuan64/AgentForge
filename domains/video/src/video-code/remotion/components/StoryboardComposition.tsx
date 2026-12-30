import { type Caption, createTikTokStyleCaptions, type TikTokPage } from "@remotion/captions";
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
  computeShotTimeline,
  DEFAULT_EMPHASIS_PALETTE,
  type LyricStylePreset,
  parseSubtitleMarkup,
  type Shot,
  type Storyboard,
  type SubtitleCue,
  type SubtitleSpan,
  type SubtitleStyle,
  type TransitionType,
  totalStoryboardFrames,
} from "../../../shared/contracts/index.js";
import {
  AtmosphericParticles,
  BeatGridProvider,
  type CustomShotProps,
  KineticLyricStage,
  ProceduralBorderFrame,
  TextureOverlay,
  UnifiedLookLayer,
  VolumetricLightBloom,
} from "../primitives/index.js";
import { resolveSubtitleFontFamily, resolveTheme, type ThemeTokens } from "../themes.js";
import { DataVizShot } from "./DataVizShot.js";
import { MarketingCardShot } from "./MarketingCardShot.js";
import { Model3DShowcaseShot } from "./Model3DShowcaseShot.js";
import { MotionPosterShot } from "./MotionPosterShot.js";
import { TechExplainerShot } from "./TechExplainerShot.js";
import { TitleCardShot } from "./TitleCardShot.js";
import { UiDemoShot } from "./UiDemoShot.js";
import { VideoClipShot } from "./VideoClipShot.js";

export type { CustomShotProps };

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

const WhipPanTransitionComponent: React.FC<
  TransitionPresentationComponentProps<Record<string, never>>
> = ({ children, presentationDirection, presentationProgress }) => {
  const isEntering = presentationDirection === "entering";
  const progress = interpolate(presentationProgress, [0, 1], [0, 1], {
    ...clamp,
    easing: Easing.inOut(Easing.cubic),
  });
  const translate = isEntering ? (progress - 1) * 100 : progress * 100;
  const stretch = 1 + 0.08 * Math.sin(Math.PI * presentationProgress);
  return (
    <AbsoluteFill
      style={{
        transform: `translateX(${translate}%) scaleX(${stretch})`,
        transformOrigin: isEntering ? "left center" : "right center",
      }}
    >
      {children}
    </AbsoluteFill>
  );
};

const FlashCutTransitionComponent: React.FC<
  TransitionPresentationComponentProps<Record<string, never>>
> = ({ children, presentationDirection, presentationProgress }) => {
  const isEntering = presentationDirection === "entering";
  const visible = isEntering ? presentationProgress >= 0.5 : presentationProgress < 0.5;
  const flash = (1 - Math.abs(2 * presentationProgress - 1)) ** 4;
  return (
    <AbsoluteFill>
      <AbsoluteFill style={{ opacity: visible ? 1 : 0 }}>{children}</AbsoluteFill>
      <AbsoluteFill
        style={{
          background: "#ffffff",
          opacity: flash * 0.9,
          pointerEvents: "none",
        }}
      />
    </AbsoluteFill>
  );
};

const WipeInkTransitionComponent: React.FC<
  TransitionPresentationComponentProps<Record<string, never>>
> = ({ children, presentationDirection, presentationProgress }) => {
  const isEntering = presentationDirection === "entering";
  if (!isEntering) {
    return <AbsoluteFill>{children}</AbsoluteFill>;
  }
  if (presentationProgress >= 0.999) {
    return <AbsoluteFill>{children}</AbsoluteFill>;
  }
  const soft = interpolate(presentationProgress, [0, 1], [0, 1], {
    ...clamp,
    easing: Easing.inOut(Easing.quad),
  });
  const topX = Math.min(100, soft * 108);
  const botX = Math.min(100, Math.max(0, soft * 108 - 8));
  const edge =
    presentationProgress <= 0 || presentationProgress >= 1
      ? 0
      : 1 - Math.abs(2 * presentationProgress - 1);
  const clip = `polygon(0 0, ${topX}% 0, ${botX}% 100%, 0 100%)`;
  return (
    <AbsoluteFill>
      <AbsoluteFill style={{ clipPath: clip }}>{children}</AbsoluteFill>
      <div
        style={{
          position: "absolute",
          top: "-10%",
          bottom: "-10%",
          left: `${Math.min(100, Math.max(0, (topX + botX) / 2))}%`,
          width: 4,
          background: "rgba(4, 4, 6, 0.88)",
          opacity: edge,
          transform: "skewX(-12deg)",
          pointerEvents: "none",
        }}
      />
    </AbsoluteFill>
  );
};

function whipPanPresentation(): TransitionPresentation<Record<string, never>> {
  return { component: WhipPanTransitionComponent, props: {} };
}

function flashCutPresentation(): TransitionPresentation<Record<string, never>> {
  return { component: FlashCutTransitionComponent, props: {} };
}

function wipeInkPresentation(): TransitionPresentation<Record<string, never>> {
  return { component: WipeInkTransitionComponent, props: {} };
}

const OcclusionWipeOverlay: React.FC<{
  children: React.ReactNode;
  isEntering: boolean;
  progress: number;
  coverExit?: boolean;
}> = ({ children, isEntering, progress, coverExit = false }) => {
  if (!isEntering && !coverExit) {
    return <AbsoluteFill>{children}</AbsoluteFill>;
  }

  const wallWidth = 24;
  const wallLeft = interpolate(progress, [0, 1], [100, -wallWidth], clamp);
  // Put the shot boundary beneath the solid part of the passing wall.
  const seam = Math.min(100, Math.max(0, wallLeft + wallWidth / 2));
  const clipPath = isEntering ? `inset(0 0 0 ${seam}%)` : `inset(0 ${100 - seam}% 0 0)`;
  return (
    <AbsoluteFill style={{ overflow: "hidden" }}>
      <AbsoluteFill style={{ clipPath }}>{children}</AbsoluteFill>
      <AbsoluteFill
        style={{
          left: `${wallLeft}%`,
          width: `${wallWidth}%`,
          background: "linear-gradient(to right, transparent, #0b0d12 25% 75%, transparent)",
          pointerEvents: "none",
        }}
      />
    </AbsoluteFill>
  );
};

const OcclusionWipeTransitionComponent: React.FC<
  TransitionPresentationComponentProps<Record<string, never>>
> = ({ children, presentationDirection, presentationProgress }) => (
  <OcclusionWipeOverlay
    isEntering={presentationDirection === "entering"}
    progress={presentationProgress}
  >
    {children}
  </OcclusionWipeOverlay>
);

function occlusionWipePresentation(): TransitionPresentation<Record<string, never>> {
  return { component: OcclusionWipeTransitionComponent, props: {} };
}

const ScrollWipeOverlay: React.FC<{
  children: React.ReactNode;
  isEntering: boolean;
  progress: number;
  coverExit?: boolean;
}> = ({ children, isEntering, progress, coverExit = false }) => {
  if (!isEntering && !coverExit) {
    return <AbsoluteFill>{children}</AbsoluteFill>;
  }

  const rollerHeight = 4;
  const rollerCenter = interpolate(progress, [0, 1], [-rollerHeight, 100 + rollerHeight], clamp);
  const seam = Math.min(100, Math.max(0, rollerCenter));
  const clipPath = isEntering ? `inset(0 0 ${100 - seam}% 0)` : `inset(${seam}% 0 0 0)`;
  return (
    <AbsoluteFill style={{ overflow: "hidden" }}>
      <AbsoluteFill style={{ clipPath }}>{children}</AbsoluteFill>
      <div
        style={{
          position: "absolute",
          top: `${rollerCenter - rollerHeight / 2}%`,
          left: 0,
          right: 0,
          height: `${rollerHeight}%`,
          background: "linear-gradient(#56301f, #d1a36b 22%, #9a603c 46%, #3b2018 95%)",
          boxShadow: "inset 0 2px rgba(255, 232, 184, 0.45), 0 4px 10px rgba(30, 16, 10, 0.5)",
          pointerEvents: "none",
        }}
      />
    </AbsoluteFill>
  );
};

const ScrollWipeTransitionComponent: React.FC<
  TransitionPresentationComponentProps<Record<string, never>>
> = ({ children, presentationDirection, presentationProgress }) => (
  <ScrollWipeOverlay
    isEntering={presentationDirection === "entering"}
    progress={interpolate(presentationProgress, [0, 1], [0, 1], easeOut)}
  >
    {children}
  </ScrollWipeOverlay>
);

function scrollWipePresentation(): TransitionPresentation<Record<string, never>> {
  return { component: ScrollWipeTransitionComponent, props: {} };
}

const PixelBlindsOverlay: React.FC<{
  children: React.ReactNode;
  isEntering: boolean;
  progress: number;
  coverExit?: boolean;
}> = ({ children, isEntering, progress, coverExit = false }) => {
  if (!isEntering && !coverExit) {
    return <AbsoluteFill>{children}</AbsoluteFill>;
  }

  const slatCount = 8;
  const slatHeight = 100 / slatCount;
  const stepCount = 24;
  const stagger = 0.32;
  const slats = Array.from({ length: slatCount }, (_, index) => {
    const delay = (index / (slatCount - 1)) * stagger;
    const reveal = interpolate(progress, [delay, 1 - (stagger - delay)], [0, stepCount], clamp);
    return { top: index * slatHeight, edge: (Math.floor(reveal) / stepCount) * 100 };
  });
  const fixedEdge = isEntering ? 0 : 100;
  const slatPoints = slats
    .map(({ top, edge }) => `${edge}% ${top}%, ${edge}% ${top + slatHeight}%`)
    .join(", ");
  const clipPath = `polygon(${fixedEdge}% 0%, ${slatPoints}, ${fixedEdge}% 100%)`;
  return (
    <AbsoluteFill style={{ overflow: "hidden" }}>
      <AbsoluteFill style={{ clipPath }}>{children}</AbsoluteFill>
      {slats.map(
        ({ top, edge }) =>
          edge > 0 &&
          edge < 100 && (
            <div
              key={top}
              style={{
                position: "absolute",
                top: `${top}%`,
                left: `${edge}%`,
                height: `${slatHeight}%`,
                width: "0.45%",
                transform: "translateX(-50%)",
                background: "linear-gradient(to right, #eee4cc 50%, #191722 50%)",
                pointerEvents: "none",
              }}
            />
          ),
      )}
    </AbsoluteFill>
  );
};

const PixelBlindsTransitionComponent: React.FC<
  TransitionPresentationComponentProps<Record<string, never>>
> = ({ children, presentationDirection, presentationProgress }) => (
  <PixelBlindsOverlay
    isEntering={presentationDirection === "entering"}
    progress={presentationProgress}
  >
    {children}
  </PixelBlindsOverlay>
);

function pixelBlindsPresentation(): TransitionPresentation<Record<string, never>> {
  return { component: PixelBlindsTransitionComponent, props: {} };
}

const CurtainTransitionComponent: React.FC<
  TransitionPresentationComponentProps<Record<string, never>>
> = ({ children, presentationDirection, presentationProgress }) => {
  const isEntering = presentationDirection === "entering";
  if (!isEntering) {
    return <AbsoluteFill>{children}</AbsoluteFill>;
  }
  const p = interpolate(presentationProgress, [0, 1], [0, 1], {
    ...clamp,
    easing: Easing.inOut(Easing.cubic),
  });
  const half = p * 50;
  return (
    <AbsoluteFill>
      <AbsoluteFill style={{ clipPath: `inset(0 ${50 - half}% 0 ${50 - half}%)` }}>
        {children}
      </AbsoluteFill>
      {p > 0.01 && p < 0.99 && (
        <>
          <div
            style={{
              position: "absolute",
              top: 0,
              bottom: 0,
              left: `${50 - half}%`,
              width: 3,
              background: "rgba(255, 224, 150, 0.85)",
              pointerEvents: "none",
            }}
          />
          <div
            style={{
              position: "absolute",
              top: 0,
              bottom: 0,
              right: `${50 - half}%`,
              width: 3,
              background: "rgba(255, 224, 150, 0.85)",
              pointerEvents: "none",
            }}
          />
        </>
      )}
    </AbsoluteFill>
  );
};

const IrisTransitionComponent: React.FC<
  TransitionPresentationComponentProps<Record<string, never>>
> = ({ children, presentationDirection, presentationProgress }) => {
  const isEntering = presentationDirection === "entering";
  if (!isEntering) {
    return <AbsoluteFill>{children}</AbsoluteFill>;
  }
  const radiusPct = interpolate(presentationProgress, [0, 1], [0, 145], {
    ...clamp,
    easing: Easing.inOut(Easing.cubic),
  });
  return (
    <AbsoluteFill>
      <AbsoluteFill style={{ clipPath: `circle(${radiusPct}% at 50% 50%)` }}>
        {children}
      </AbsoluteFill>
    </AbsoluteFill>
  );
};

const SteamCloudTransitionComponent: React.FC<
  TransitionPresentationComponentProps<Record<string, never>>
> = ({ children, presentationDirection, presentationProgress }) => {
  const isEntering = presentationDirection === "entering";
  const visible = isEntering ? presentationProgress >= 0.48 : presentationProgress < 0.48;
  const puff = Math.sin(Math.PI * presentationProgress);
  const drift = interpolate(presentationProgress, [0, 1], [-18, 18], clamp);
  return (
    <AbsoluteFill>
      <AbsoluteFill style={{ opacity: visible ? 1 : 0 }}>{children}</AbsoluteFill>
      <AbsoluteFill
        style={{
          pointerEvents: "none",
          opacity: Math.min(0.95, puff * 1.15),
          background: [
            `radial-gradient(ellipse 46% 38% at ${26 + drift}% 48%, rgba(250,247,240,0.92), transparent 72%)`,
            `radial-gradient(ellipse 52% 44% at ${52 - drift * 0.6}% 56%, rgba(242,238,230,0.95), transparent 74%)`,
            `radial-gradient(ellipse 48% 40% at ${76 + drift * 0.8}% 42%, rgba(252,250,246,0.9), transparent 72%)`,
          ].join(", "),
        }}
      />
    </AbsoluteFill>
  );
};

function curtainPresentation(): TransitionPresentation<Record<string, never>> {
  return { component: CurtainTransitionComponent, props: {} };
}

function irisPresentation(): TransitionPresentation<Record<string, never>> {
  return { component: IrisTransitionComponent, props: {} };
}

function steamCloudPresentation(): TransitionPresentation<Record<string, never>> {
  return { component: SteamCloudTransitionComponent, props: {} };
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
    case "whip_pan":
      return whipPanPresentation();
    case "flash_cut":
      return flashCutPresentation();
    case "wipe_ink":
      return wipeInkPresentation();
    case "occlusion_wipe":
      return occlusionWipePresentation();
    case "scroll_wipe":
      return scrollWipePresentation();
    case "pixel_blinds":
      return pixelBlindsPresentation();
    case "curtain":
      return curtainPresentation();
    case "iris":
      return irisPresentation();
    case "steam_cloud":
      return steamCloudPresentation();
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
  let transitionExtra: React.ReactNode = null;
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
    case "whip_pan": {
      const rawEnter = skipEnterEdge
        ? 1
        : interpolate(frame, [0, edge], [0, 1], { ...clamp, easing: Easing.inOut(Easing.cubic) });
      const rawExit = skipExitEdge
        ? 1
        : interpolate(lastFrame - frame, [0, edge], [0, 1], {
            ...clamp,
            easing: Easing.inOut(Easing.cubic),
          });
      const offset = (rawEnter - 1) * 100 + (1 - rawExit) * 100;
      const edgeProgress = Math.min(rawEnter, rawExit);
      if (edgeProgress < 0.999) {
        const stretch = 1 + 0.08 * Math.sin(Math.PI * (1 - edgeProgress));
        style.transform = `translateX(${offset}%) scaleX(${stretch})`;
        style.transformOrigin = "center";
      }
      break;
    }
    case "flash_cut": {
      const enterFlash = !skipEnterEdge
        ? interpolate(frame, [0, Math.min(4, edge)], [0.9, 0], clamp)
        : 0;
      const exitFlash = !skipExitEdge
        ? interpolate(lastFrame - frame, [0, Math.min(3, edge)], [0.85, 0], clamp)
        : 0;
      const flash = Math.max(enterFlash, exitFlash);
      if (flash > 0.001) {
        transitionExtra = (
          <AbsoluteFill style={{ background: "#ffffff", opacity: flash, pointerEvents: "none" }} />
        );
      }
      break;
    }
    case "wipe_ink": {
      if (visibility < 0.999) {
        const topX = Math.min(100, visibility * 108);
        const botX = Math.min(100, Math.max(0, visibility * 108 - 8));
        style.clipPath = `polygon(0 0, ${topX}% 0, ${botX}% 100%, 0 100%)`;
        transitionExtra = (
          <div
            style={{
              position: "absolute",
              top: "-10%",
              bottom: "-10%",
              left: `${Math.min(100, Math.max(0, (topX + botX) / 2))}%`,
              width: 4,
              background: "rgba(4, 4, 6, 0.88)",
              opacity: 1 - Math.abs(2 * visibility - 1),
              transform: "skewX(-12deg)",
              pointerEvents: "none",
            }}
          />
        );
      }
      break;
    }
    case "occlusion_wipe":
    case "scroll_wipe":
    case "pixel_blinds": {
      if (visibility < 1) {
        const isEntering = enter < 1;
        const progress =
          transition === "pixel_blinds"
            ? interpolate(isEntering ? frame : edge - (lastFrame - frame), [0, edge], [0, 1], clamp)
            : isEntering
              ? enter
              : 1 - exit;
        const Overlay =
          transition === "scroll_wipe"
            ? ScrollWipeOverlay
            : transition === "pixel_blinds"
              ? PixelBlindsOverlay
              : OcclusionWipeOverlay;
        return (
          <Overlay isEntering={isEntering} progress={progress} coverExit>
            {children}
          </Overlay>
        );
      }
      break;
    }
    case "curtain": {
      if (visibility < 0.999) {
        const half = visibility * 50;
        style.clipPath = `inset(0 ${50 - half}% 0 ${50 - half}%)`;
      }
      break;
    }
    case "iris": {
      if (visibility < 0.999) {
        style.clipPath = `circle(${visibility * 145}% at 50% 50%)`;
      }
      break;
    }
    case "steam_cloud": {
      if (visibility < 0.999) {
        const cloudOpacity = Math.min(0.95, (1 - visibility) * 1.15);
        transitionExtra = (
          <AbsoluteFill
            style={{
              pointerEvents: "none",
              opacity: cloudOpacity,
              background:
                "radial-gradient(ellipse 52% 44% at 32% 48%, rgba(250,247,240,0.92), transparent 72%), radial-gradient(ellipse 58% 48% at 68% 54%, rgba(242,238,230,0.92), transparent 74%)",
            }}
          />
        );
      }
      break;
    }
  }
  return (
    <AbsoluteFill style={style}>
      {children}
      {transitionExtra}
    </AbsoluteFill>
  );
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

const CinematicImpactLayer: React.FC<
  React.PropsWithChildren<{
    shot: Shot;
  }>
> = ({ shot, children }) => {
  const profile = shot.impactProfile;
  const frame = useCurrentFrame();
  const { width, height, fps } = useVideoConfig();
  if (!profile) return <>{children}</>;

  const scale = Math.min(width, height) / 1080;
  const energy = Math.min(5, Math.max(1, profile.energy ?? 3));
  const k = energy / 3;
  const duration = Math.max(1, shot.durationInFrames);
  const progress = Math.min(1, Math.max(0, frame / Math.max(1, duration - 1)));
  const eased = Easing.inOut(Easing.cubic)(progress);
  const t = frame / Math.max(1, fps);

  let zoom = 1;
  let tx = 0;
  let ty = 0;
  let rotDeg = 0;
  const cameraPreset = profile.cameraPreset ?? "none";

  switch (cameraPreset) {
    case "still_breathe": {
      const phase = 2 * Math.PI * 0.65 * t;
      zoom = 1 + 0.012 * k + 0.008 * k * Math.sin(phase);
      ty = -2.2 * k * scale * Math.sin(phase - Math.PI / 4);
      break;
    }
    case "slow_push": {
      zoom = 1 + 0.06 * k * eased;
      break;
    }
    case "dramatic_pull": {
      zoom = 1 + 0.09 * k * (1 - eased);
      break;
    }
    case "handheld_doc": {
      zoom = 1 + 0.03 * k;
      tx = (Math.sin(t * 2.3) * 3.5 + Math.sin(t * 5.7) * 1.4) * k * scale;
      ty = (Math.cos(t * 1.9) * 2.6 + Math.sin(t * 4.3) * 1.2) * k * scale;
      rotDeg = Math.sin(t * 1.4) * 0.35 * k;
      break;
    }
    case "hit_shake": {
      const peak = Math.min(
        duration - 1,
        Math.max(0, profile.peakFrame ?? Math.floor(duration * 0.5)),
      );
      const dt = frame - peak;
      const shakeDecay = dt >= 0 && dt < 12 ? Math.exp(-dt * 0.28) : 0;
      const pulse = dt >= -4 && dt <= 6 ? Math.exp(-((dt - 0) ** 2) / 10) : 0;
      zoom = 1 + 0.03 * k + 0.045 * k * pulse;
      if (shakeDecay > 0.001) {
        tx = Math.sin(dt * 3.1) * 7.5 * k * shakeDecay * scale;
        ty = Math.cos(dt * 4.3) * 5.0 * k * shakeDecay * scale;
        rotDeg = Math.sin(dt * 2.7) * 0.5 * k * shakeDecay;
      }
      break;
    }
    case "none":
      break;
  }

  const hasTransform =
    cameraPreset !== "none" || zoom !== 1 || tx !== 0 || ty !== 0 || rotDeg !== 0;
  const atmosphere = profile.atmospherePreset ?? "none";
  const showVignette =
    atmosphere !== "vignette" &&
    profile.vignetteStrength !== undefined &&
    profile.vignetteStrength > 0;
  const showLetterbox = atmosphere !== "cinema_letterbox" && profile.letterbox === true;
  const letterboxPx = Math.round(44 + energy * 8);

  return (
    <AbsoluteFill style={{ overflow: "hidden" }}>
      <AbsoluteFill
        style={
          hasTransform
            ? {
                transform: `translate(${tx}px, ${ty}px) scale(${zoom}) rotate(${rotDeg}deg)`,
                transformOrigin: "center",
              }
            : undefined
        }
      >
        {children}
      </AbsoluteFill>
      {atmosphere === "film_grain" && (
        <TextureOverlay preset="film_grain" opacity={Math.min(0.45, 0.14 + energy * 0.02)} />
      )}
      {atmosphere === "papyrus" && (
        <TextureOverlay preset="papyrus" opacity={Math.min(0.45, 0.16 + energy * 0.02)} />
      )}
      {atmosphere === "rice_paper" && (
        <TextureOverlay preset="rice_paper" opacity={Math.min(0.45, 0.16 + energy * 0.02)} />
      )}
      {atmosphere === "vignette" && (
        <TextureOverlay
          preset="vignette"
          opacity={Math.min(0.85, profile.vignetteStrength ?? 0.32 + energy * 0.06)}
        />
      )}
      {atmosphere === "dust_motes" && (
        <AtmosphericParticles preset="dust" count={28 + energy * 6} opacity={0.45} />
      )}
      {atmosphere === "embers" && (
        <AtmosphericParticles preset="embers" count={24 + energy * 8} opacity={0.62} />
      )}
      {atmosphere === "snow" && (
        <AtmosphericParticles preset="snow" count={32 + energy * 8} opacity={0.55} />
      )}
      {atmosphere === "volumetric_glow" && (
        <VolumetricLightBloom intensity={Math.min(0.65, 0.22 + energy * 0.05)} rays={3} />
      )}
      {atmosphere === "cinema_letterbox" && (
        <ProceduralBorderFrame style="cinema_letterbox" borderPx={letterboxPx} />
      )}
      {showVignette && (
        <TextureOverlay preset="vignette" opacity={Math.min(0.85, profile.vignetteStrength!)} />
      )}
      {showLetterbox && <ProceduralBorderFrame style="cinema_letterbox" borderPx={letterboxPx} />}
    </AbsoluteFill>
  );
};

const ShotFrame: React.FC<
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
  const isPortrait = height > width;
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
        {showOverlay && (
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
        )}
        {showCinemaClean && (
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
        )}
      </div>
      {showBar && (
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
      )}
      {showProgressBar && <ProgressBar from={from} total={total} theme={theme} />}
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

const AutoKineticLyricsLayer: React.FC<{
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

export const StoryboardComposition: React.FC<StoryboardCompositionProps> = ({
  storyboard,
  assetDataUris,
  activeShotId,
  customShotRenderers,
}) => {
  const display = useProjectFont(storyboard.fontAssetId, assetDataUris);
  const sans = useProjectFont(storyboard.sansFontAssetId, assetDataUris);
  const mono = useProjectFont(storyboard.monoFontAssetId, assetDataUris);
  const base = resolveTheme(storyboard.theme, storyboard.themeOverrides);
  const theme = {
    ...base,
    fontSans: (sans || display) + base.fontSans,
    fontDisplay: display + base.fontDisplay,
    fontMono: mono + base.fontMono,
  };
  const activeShot =
    activeShotId === undefined
      ? undefined
      : (storyboard.shots.find((shot) => shot.id === activeShotId) ?? storyboard.shots[0]);
  const lookLayer = storyboard.lookPreset && storyboard.lookPreset !== "none" && (
    <UnifiedLookLayer preset={storyboard.lookPreset} intensity={storyboard.lookIntensity} />
  );
  const defaultShowProgressBar =
    storyboard.lyricStylePreset !== "cinema_letterbox" &&
    storyboard.productionTrack !== "diffusion_cinema" &&
    storyboard.category !== "cinematic_short";
  const effectiveShowProgressBar = storyboard.showProgressBar ?? defaultShowProgressBar;
  const timeline = computeShotTimeline(storyboard);
  const globalLyricsUri = storyboard.lyricsAssetId
    ? resolveAsset(assetDataUris, storyboard.lyricsAssetId)
    : undefined;
  const showGlobalLyrics = Boolean(
    globalLyricsUri && (storyboard.lyricStylePreset || storyboard.subtitleStyle?.mode !== "hidden"),
  );
  const hiddenLyricRanges = timeline
    .filter(({ shot }) => shot.subtitlePolicy === "hidden")
    .map(({ shot, startFrame }) => ({
      startFrame,
      endFrame: startFrame + shot.durationInFrames,
    }));

  if (activeShot) {
    const activeEntry = timeline.find((entry) => entry.shot.id === activeShot.id);
    return (
      <AbsoluteFill style={{ background: theme.bg }}>
        <Sequence
          key={activeShot.id}
          name={activeShot.title}
          from={0}
          durationInFrames={activeShot.durationInFrames}
        >
          <BeatGridProvider
            value={{
              bpm: storyboard.beatBpm,
              phaseSec: storyboard.beatPhaseSec,
              beatFrames: storyboard.beatFrames,
              sections: storyboard.musicSections,
              energyEnvelope: storyboard.audioEnergyEnvelope,
              shotOffsetFrame: 0,
            }}
          >
            <ShotFrame
              shot={activeShot}
              theme={theme}
              from={0}
              total={activeShot.durationInFrames}
              showProgressBar={effectiveShowProgressBar}
              subtitleStyle={storyboard.subtitleStyle}
              resolvedCaptionsUri={resolveAsset(assetDataUris, activeShot.captionAssetId)}
              suppressSubtitleCues={showGlobalLyrics}
            >
              <ShotContent
                shot={activeShot}
                theme={theme}
                assetDataUris={assetDataUris}
                customShotRenderers={customShotRenderers}
              />
            </ShotFrame>
          </BeatGridProvider>
        </Sequence>
        {showGlobalLyrics && (
          <AutoKineticLyricsLayer
            captionsUri={globalLyricsUri}
            preset={storyboard.lyricStylePreset}
            theme={theme}
            fps={storyboard.fps}
            hiddenRanges={hiddenLyricRanges}
            frameOffset={activeEntry?.startFrame ?? 0}
          />
        )}
        {lookLayer}
      </AbsoluteFill>
    );
  }

  const total = totalStoryboardFrames(storyboard);
  const useCrossShotTransitions = timeline.some((entry) => entry.overlapWithPrev > 0);

  if (useCrossShotTransitions) {
    return (
      <AbsoluteFill style={{ background: theme.bg }}>
        <TransitionSeries>
          {timeline.map((entry, index) => {
            const { shot, startFrame, overlapWithPrev } = entry;
            const exitTransitionOverlap = timeline[index + 1]?.overlapWithPrev ?? 0;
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
                  <BeatGridProvider
                    value={{
                      bpm: storyboard.beatBpm,
                      phaseSec: storyboard.beatPhaseSec,
                      beatFrames: storyboard.beatFrames,
                      sections: storyboard.musicSections,
                      energyEnvelope: storyboard.audioEnergyEnvelope,
                      shotOffsetFrame: startFrame,
                    }}
                  >
                    <ShotFrame
                      shot={shot}
                      theme={theme}
                      from={startFrame}
                      total={total}
                      showProgressBar={effectiveShowProgressBar}
                      subtitleStyle={storyboard.subtitleStyle}
                      resolvedCaptionsUri={resolveAsset(assetDataUris, shot.captionAssetId)}
                      suppressSubtitleCues={showGlobalLyrics}
                      skipEnterEdge={overlapWithPrev > 0}
                      skipExitEdge={exitTransitionOverlap > 0}
                      exitTransitionOverlap={exitTransitionOverlap}
                    >
                      <ShotContent
                        shot={shot}
                        theme={theme}
                        assetDataUris={assetDataUris}
                        customShotRenderers={customShotRenderers}
                      />
                    </ShotFrame>
                  </BeatGridProvider>
                </TransitionSeries.Sequence>
              </React.Fragment>
            );
          })}
        </TransitionSeries>
        {showGlobalLyrics && (
          <BeatGridProvider
            value={{
              bpm: storyboard.beatBpm,
              phaseSec: storyboard.beatPhaseSec,
              beatFrames: storyboard.beatFrames,
              sections: storyboard.musicSections,
              energyEnvelope: storyboard.audioEnergyEnvelope,
              shotOffsetFrame: 0,
            }}
          >
            <AutoKineticLyricsLayer
              captionsUri={globalLyricsUri}
              preset={storyboard.lyricStylePreset}
              theme={theme}
              fps={storyboard.fps}
              hiddenRanges={hiddenLyricRanges}
            />
          </BeatGridProvider>
        )}
        {lookLayer}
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
          <BeatGridProvider
            value={{
              bpm: storyboard.beatBpm,
              phaseSec: storyboard.beatPhaseSec,
              beatFrames: storyboard.beatFrames,
              sections: storyboard.musicSections,
              energyEnvelope: storyboard.audioEnergyEnvelope,
              shotOffsetFrame: startFrame,
            }}
          >
            <ShotFrame
              shot={shot}
              theme={theme}
              from={startFrame}
              total={total}
              showProgressBar={effectiveShowProgressBar}
              subtitleStyle={storyboard.subtitleStyle}
              resolvedCaptionsUri={resolveAsset(assetDataUris, shot.captionAssetId)}
              suppressSubtitleCues={showGlobalLyrics}
            >
              <ShotContent
                shot={shot}
                theme={theme}
                assetDataUris={assetDataUris}
                customShotRenderers={customShotRenderers}
              />
            </ShotFrame>
          </BeatGridProvider>
        </Sequence>
      ))}
      {showGlobalLyrics && (
        <BeatGridProvider
          value={{
            bpm: storyboard.beatBpm,
            phaseSec: storyboard.beatPhaseSec,
            beatFrames: storyboard.beatFrames,
            sections: storyboard.musicSections,
            energyEnvelope: storyboard.audioEnergyEnvelope,
            shotOffsetFrame: 0,
          }}
        >
          <AutoKineticLyricsLayer
            captionsUri={globalLyricsUri}
            preset={storyboard.lyricStylePreset}
            theme={theme}
            fps={storyboard.fps}
            hiddenRanges={hiddenLyricRanges}
          />
        </BeatGridProvider>
      )}
      {lookLayer}
    </AbsoluteFill>
  );
};
