import type {
  TransitionPresentation,
  TransitionPresentationComponentProps,
} from "@remotion/transitions";
import { fade } from "@remotion/transitions/fade";
import { slide } from "@remotion/transitions/slide";
import type React from "react";
import { type CSSProperties, type FC, type PropsWithChildren, type ReactNode, useId } from "react";
import { AbsoluteFill, Easing, interpolate, useCurrentFrame, useVideoConfig } from "remotion";
import type { Shot, TransitionType } from "../../../shared/contracts/index.js";
import {
  AtmosphericParticles,
  DropletOrPortalLens,
  ProceduralBorderFrame,
  TextureOverlay,
  VolumetricLightBloom,
} from "../primitives/index.js";

const easeOut = {
  extrapolateLeft: "clamp",
  extrapolateRight: "clamp",
  easing: Easing.out(Easing.cubic),
} as const;

const clamp = { extrapolateLeft: "clamp", extrapolateRight: "clamp" } as const;

const unitProgress = (progress: number) => Math.max(0, Math.min(1, progress));

// Fade in and out with the transition velocity, with no filter work at settled frames.
function velocityEnvelope(progress: number): number {
  if (progress <= 0.02 || progress >= 0.98) return 0;
  return Math.sin((Math.PI * (progress - 0.02)) / 0.96) ** 2;
}

const TransitionMotionLayer: FC<
  PropsWithChildren<{
    blurX?: number;
    blurY?: number;
    halo?: number;
    style?: CSSProperties;
  }>
> = ({ blurX = 0, blurY = 0, halo = 0, style, children }) => {
  const id = useId();
  const hasBlur = blurX > 0 || blurY > 0;
  return (
    <AbsoluteFill style={{ overflow: "hidden" }}>
      <AbsoluteFill style={{ ...style, filter: hasBlur ? `url(#${id})` : style?.filter }}>
        {children}
      </AbsoluteFill>
      {hasBlur && (
        <svg aria-hidden width={0} height={0} style={{ position: "absolute" }}>
          <defs>
            <filter
              id={id}
              x="-20%"
              y="-20%"
              width="140%"
              height="140%"
              colorInterpolationFilters="sRGB"
            >
              <feGaussianBlur stdDeviation={`${blurX} ${blurY}`} edgeMode="duplicate" />
            </filter>
          </defs>
        </svg>
      )}
      {halo > 0 && (
        <AbsoluteFill
          style={{
            opacity: halo,
            pointerEvents: "none",
            background: "radial-gradient(circle, transparent 40%, rgba(8, 9, 13, 0.55) 100%)",
          }}
        />
      )}
    </AbsoluteFill>
  );
};

const ZoomTransitionComponent: FC<TransitionPresentationComponentProps<Record<string, never>>> = ({
  children,
  presentationDirection,
  presentationProgress,
}) => {
  const isEntering = presentationDirection === "entering";
  const opacity = isEntering ? presentationProgress : 1 - presentationProgress;
  const scale = isEntering
    ? interpolate(presentationProgress, [0, 1], [0.94, 1], clamp)
    : interpolate(presentationProgress, [0, 1], [1, 1.06], clamp);
  return (
    <TransitionMotionLayer
      halo={0.22 * velocityEnvelope(presentationProgress)}
      style={{
        opacity,
        transform: `scale(${scale})`,
        transformOrigin: "center",
      }}
    >
      {children}
    </TransitionMotionLayer>
  );
};

function zoomPresentation(): TransitionPresentation<Record<string, never>> {
  return {
    component: ZoomTransitionComponent,
    props: {},
  };
}

const WhipPanTransitionComponent: FC<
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
    <TransitionMotionLayer
      blurX={5 * velocityEnvelope(presentationProgress)}
      blurY={0.35 * velocityEnvelope(presentationProgress)}
      style={{
        transform: `translateX(${translate}%) scaleX(${stretch})`,
        transformOrigin: isEntering ? "left center" : "right center",
      }}
    >
      {children}
    </TransitionMotionLayer>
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

type SpatialTransition = Extract<
  TransitionType,
  "portal_push" | "lens_dive" | "tiny_planet" | "radial_rush" | "reverse_ink_mask"
>;

function smoothProgress(progress: number): number {
  const p = unitProgress(progress);
  return p * p * (3 - 2 * p);
}

export function computeSpatialTransitionMetrics(transition: TransitionType, progress: number) {
  const p = unitProgress(progress);
  const eased = smoothProgress(p);
  const pulse = velocityEnvelope(p);
  const metrics = {
    progress: p,
    reveal: eased,
    radiusPct: 0,
    outgoingScale: 1,
    incomingScale: 1,
    rotationDeg: 0,
    blurPx: 0,
    warpPx: 0,
    displacement: 0,
    stretch: 1,
    halo: 0,
  };

  switch (transition) {
    case "portal_push":
      return {
        ...metrics,
        radiusPct: (110 * Math.expm1(1.65 * eased)) / Math.expm1(1.65),
        outgoingScale: 1.75 ** eased,
        incomingScale: 1.3 ** (1 - eased),
        blurPx: 9 * pulse,
        halo: 0.44 * pulse,
      };
    case "lens_dive":
      return {
        ...metrics,
        radiusPct: 175 * eased,
        outgoingScale: 1 + 0.12 * eased,
        incomingScale: 1 + 0.25 * pulse,
        halo: pulse,
      };
    case "tiny_planet":
      return {
        ...metrics,
        outgoingScale: 1 + 0.45 * pulse,
        incomingScale: 1 + 0.6 * pulse,
        rotationDeg: 26 * pulse,
        warpPx: 64 * pulse,
        halo: 0.75 * pulse,
      };
    case "radial_rush":
      return {
        ...metrics,
        reveal: smoothProgress((p - 0.32) / 0.36),
        outgoingScale: 1 + 0.1 * pulse,
        incomingScale: 1 + 0.1 * pulse,
        blurPx: 22 * pulse,
        stretch: 1 + 0.14 * pulse,
        halo: 0.24 * pulse,
      };
    case "reverse_ink_mask":
      return { ...metrics, radiusPct: 108 * (1 - eased), displacement: 0.14 * pulse };
    default:
      return metrics;
  }
}

// The displacement map stores a radial squeeze and a tangential offset in its red and green channels.
function createPolarDisplacementMap(): string {
  const size = 24;
  const pixels: string[] = [];
  for (let row = 0; row < size; row++) {
    for (let column = 0; column < size; column++) {
      const x = (2 * (column + 0.5)) / size - 1;
      const y = (2 * (row + 0.5)) / size - 1;
      const radius = Math.hypot(x, y);
      const twist = Math.max(0, 1 - radius / 1.4);
      const squeeze = 0.75 * Math.sin(Math.PI * Math.min(1, radius));
      const red = Math.round(128 + 127 * (squeeze * x - 1.4 * twist * y));
      const green = Math.round(128 + 127 * (squeeze * y + 1.4 * twist * x));
      pixels.push(
        `<rect x="${column}" y="${row}" width="1" height="1" fill="rgb(${red},${green},128)"/>`,
      );
    }
  }
  return `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" preserveAspectRatio="none" shape-rendering="crispEdges">${pixels.join("")}</svg>`)}`;
}

const polarDisplacementMap = createPolarDisplacementMap();

const SpatialTransitionLayer: FC<
  PropsWithChildren<{
    transition: SpatialTransition;
    direction: "entering" | "exiting";
    progress: number;
    standalone?: boolean;
  }>
> = ({ transition, direction, progress, standalone = false, children }) => {
  const id = useId();
  const { width, height } = useVideoConfig();
  const entering = direction === "entering";
  const m = computeSpatialTransitionMetrics(transition, progress);
  const active = m.progress > 0 && m.progress < 1;
  const style: CSSProperties = {};
  let blurX = 0;
  let blurY = 0;
  let halo = 0;
  let extra: ReactNode;

  switch (transition) {
    case "portal_push": {
      const clip = entering || standalone;
      const aperture = entering ? m.radiusPct : 110 - m.radiusPct;
      style.opacity = clip && aperture <= 0 ? 0 : 1;
      if (clip && aperture < 100) style.clipPath = `circle(${aperture}% at 50% 50%)`;
      style.transform = `scale(${entering ? m.incomingScale : m.outgoingScale})`;
      // A circular window in the overlay preserves a sharp center during the push.
      if (m.halo > 0 && (entering || standalone)) {
        extra = (
          <AbsoluteFill
            style={{
              opacity: m.halo,
              pointerEvents: "none",
              maskImage: `radial-gradient(circle, transparent ${aperture}%, black ${aperture + 8}%)`,
              backdropFilter: `blur(${m.blurPx}px)`,
              background: "radial-gradient(circle, transparent 35%, rgba(9, 12, 18, 0.6) 100%)",
            }}
          />
        );
      }
      break;
    }
    case "lens_dive": {
      const clear = !entering && !standalone;
      const aperture = clear ? 175 : entering ? m.radiusPct : 175 - m.radiusPct;
      return (
        <DropletOrPortalLens
          shape="droplet"
          minRadiusPct={0}
          maxRadiusPct={175}
          radiusPct={aperture}
          progress={1}
          refractionStrength={clear ? 0 : m.halo * 1.2}
          zoomFactor={clear ? m.outgoingScale : m.incomingScale}
          style={{ opacity: aperture <= 0 ? 0 : 1 }}
        >
          {children}
        </DropletOrPortalLens>
      );
    }
    case "tiny_planet": {
      const rotation = (entering ? -1 : 1) * m.rotationDeg;
      const radians = (m.rotationDeg * Math.PI) / 180;
      const cover =
        Math.cos(radians) + Math.max(width / height, height / width) * Math.sin(radians);
      const warp = m.warpPx * (Math.min(width, height) / 1080);
      const scale =
        (entering ? m.incomingScale : m.outgoingScale) *
        (cover + (2 * warp) / Math.min(width, height));
      style.transform = `scale(${scale}) rotate(${rotation}deg)`;
      style.opacity = entering ? m.reveal : standalone ? 1 - m.reveal : 1;
      halo = entering || standalone ? m.halo : 0;
      if (warp > 0) {
        style.filter = `url(#${id})`;
        extra = (
          <svg aria-hidden width={0} height={0} style={{ position: "absolute" }}>
            <defs>
              <filter
                id={id}
                x="0%"
                y="0%"
                width="100%"
                height="100%"
                colorInterpolationFilters="sRGB"
              >
                <feImage
                  href={polarDisplacementMap}
                  x="0%"
                  y="0%"
                  width="100%"
                  height="100%"
                  preserveAspectRatio="none"
                />
                <feGaussianBlur
                  stdDeviation={Math.min(width, height) / 100}
                  edgeMode="duplicate"
                  result="polar-field"
                />
                <feDisplacementMap
                  in="SourceGraphic"
                  in2="polar-field"
                  scale={warp}
                  xChannelSelector="R"
                  yChannelSelector="G"
                />
              </filter>
            </defs>
          </svg>
        );
      }
      break;
    }
    case "radial_rush":
      style.transform = `scale(${entering ? m.incomingScale : m.outgoingScale}) scaleX(${m.stretch})`;
      style.opacity = entering ? m.reveal : standalone ? 1 - m.reveal : 1;
      blurX = m.blurPx;
      blurY = 0.45 * m.blurPx;
      halo = entering || standalone ? m.halo : 0;
      break;
    case "reverse_ink_mask": {
      if (!entering && !standalone) break;
      if (!active) {
        style.opacity = entering ? m.progress : 1 - m.progress;
        break;
      }
      const radius = (Math.hypot(width, height) * m.radiusPct) / 200;
      style.maskImage = `url(#${id}-ink-mask)`;
      extra = (
        <svg aria-hidden width={0} height={0} style={{ position: "absolute" }}>
          <defs>
            <filter
              id={id}
              x="0"
              y="0"
              width={width}
              height={height}
              filterUnits="userSpaceOnUse"
              colorInterpolationFilters="sRGB"
            >
              <feTurbulence
                type="fractalNoise"
                baseFrequency="0.012"
                numOctaves={3}
                seed={19}
                result="ink-grain"
              />
              <feDisplacementMap
                in="SourceGraphic"
                in2="ink-grain"
                scale={m.displacement * Math.min(width, height)}
                xChannelSelector="R"
                yChannelSelector="G"
              />
            </filter>
            <mask
              id={`${id}-ink-mask`}
              maskUnits="userSpaceOnUse"
              x="0"
              y="0"
              width={width}
              height={height}
              style={{ maskType: "luminance" }}
            >
              {entering && <rect width={width} height={height} fill="white" />}
              <circle
                cx={width / 2}
                cy={height / 2}
                r={radius}
                fill={entering ? "black" : "white"}
                filter={`url(#${id})`}
              />
            </mask>
          </defs>
        </svg>
      );
      break;
    }
  }

  return (
    <AbsoluteFill style={{ overflow: "hidden" }}>
      <TransitionMotionLayer style={style} blurX={blurX} blurY={blurY} halo={halo}>
        {children}
      </TransitionMotionLayer>
      {extra}
    </AbsoluteFill>
  );
};

function spatialPresentation(
  transition: SpatialTransition,
): TransitionPresentation<Record<string, never>> {
  return {
    component: ({ children, presentationDirection, presentationProgress }) => (
      <SpatialTransitionLayer
        transition={transition}
        direction={presentationDirection}
        progress={presentationProgress}
      >
        {children}
      </SpatialTransitionLayer>
    ),
    props: {},
  };
}

export function getTransitionPresentation(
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
    case "portal_push":
    case "lens_dive":
    case "tiny_planet":
    case "radial_rush":
    case "reverse_ink_mask":
      return spatialPresentation(transition);
    default:
      return fade() as unknown as TransitionPresentation<Record<string, never>>;
  }
}

export const ShotTransition: React.FC<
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
  const linearEnter = skipEnterEdge ? 1 : interpolate(frame, [0, edge], [0, 1], clamp);
  const linearExit = skipExitEdge ? 1 : interpolate(lastFrame - frame, [0, edge], [0, 1], clamp);
  const edgeVelocity = velocityEnvelope(Math.min(linearEnter, linearExit));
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
      return (
        <TransitionMotionLayer
          halo={0.22 * edgeVelocity}
          style={{ scale: 1 + (enter - exit) * 0.055, opacity: 0.55 + 0.45 * visibility }}
        >
          {children}
        </TransitionMotionLayer>
      );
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
      return (
        <TransitionMotionLayer blurX={5 * edgeVelocity} blurY={0.35 * edgeVelocity} style={style}>
          {children}
        </TransitionMotionLayer>
      );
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
    case "portal_push":
    case "lens_dive":
    case "tiny_planet":
    case "radial_rush":
    case "reverse_ink_mask": {
      const exiting = linearExit < 1 && linearEnter >= 1;
      return (
        <SpatialTransitionLayer
          transition={transition}
          direction={exiting ? "exiting" : "entering"}
          progress={exiting ? 1 - linearExit : linearEnter}
          standalone
        >
          {children}
        </SpatialTransitionLayer>
      );
    }
  }
  return (
    <AbsoluteFill style={style}>
      {children}
      {transitionExtra}
    </AbsoluteFill>
  );
};

export const CinematicImpactLayer: React.FC<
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
