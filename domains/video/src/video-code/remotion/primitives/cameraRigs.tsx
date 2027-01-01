import {
  type CSSProperties,
  createContext,
  type FC,
  type ReactNode,
  useContext,
  useId,
  useMemo,
} from "react";
import { AbsoluteFill, Easing, useCurrentFrame, useVideoConfig } from "remotion";
import type { CameraMotionBlurPolicy } from "../../../../../../platform/contracts/prompt.js";

export type TrackingCameraEasing =
  | "linear"
  | "ease_out"
  | "ease_in_out"
  | "overshoot"
  | "bezier_arc";

export interface TrackingCameraKeyframe {
  frame: number;
  x?: number;
  y?: number;
  z?: number;
  pitchDeg?: number;
  yawDeg?: number;
  rollDeg?: number;
  fovPx?: number;
  /** Timing into this keyframe. */
  easing?: TrackingCameraEasing;
  bezier?: [number, number, number, number];
}

export interface TrackingCameraShake {
  startFrame: number;
  durationFrames: number;
  amplitudePx: number;
  frequencyHz?: number;
}

type TrackingCameraPose = Required<Omit<TrackingCameraKeyframe, "frame" | "easing" | "bezier">>;

export interface TrackingCameraSample extends TrackingCameraPose {
  scale: number;
  vx: number;
  vy: number;
  vz: number;
  speed: number;
  bankRollDeg: number;
  motionBlurPx: number;
  motionBlurAngleDeg: number;
}

export interface SampleTrackingCameraOptions {
  lagFrames?: number;
  shakes?: readonly TrackingCameraShake[];
  motionBlurPolicy?: CameraMotionBlurPolicy;
  motionBlurScale?: number;
  maxMotionBlurPx?: number;
  bankStrength?: number;
  maxBankDeg?: number;
  defaultFovPx?: number;
}

const DEFAULT_FOV_PX = 1000;
const DEFAULT_BEZIER = [0.22, 1, 0.36, 1] as const;

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const clamp01 = (value: number) => clamp(value, 0, 1);
const smoothstep = (t: number) => t * t * (3 - 2 * t);

function cubicCoordinate(t: number, p1: number, p2: number): number {
  return ((1 - t) ** 2 * p1 * 3 + (1 - t) * t * p2 * 3 + t * t) * t;
}

export function sampleCubicBezier1D(
  t: number,
  p1x: number,
  p1y: number,
  p2x: number,
  p2y: number,
): number {
  const target = clamp01(t);
  if (target === 0 || target === 1) return target;

  const x1 = clamp01(p1x);
  const x2 = clamp01(p2x);
  let lower = 0;
  let upper = 1;
  let u = target;
  for (let i = 0; i < 32; i++) {
    const error = cubicCoordinate(u, x1, x2) - target;
    if (Math.abs(error) < 1e-9) break;
    if (error > 0) upper = u;
    else lower = u;
    const slope = 3 * ((1 - u) ** 2 * x1 + 2 * (1 - u) * u * (x2 - x1) + u * u * (1 - x2));
    const next = slope > 1e-7 ? u - error / slope : u;
    u = next > lower && next < upper ? next : (lower + upper) / 2;
  }
  return clamp01(cubicCoordinate(u, p1y, p2y));
}

const trackingEasing = {
  linear: Easing.linear,
  ease_out: Easing.out(Easing.cubic),
  ease_in_out: Easing.inOut(Easing.cubic),
  overshoot: Easing.out(Easing.back(1.2)),
};

function createTrackingTimeline(keyframes: readonly TrackingCameraKeyframe[], fovPx: number) {
  const neutral: TrackingCameraPose = {
    x: 0,
    y: 0,
    z: 0,
    pitchDeg: 0,
    yawDeg: 0,
    rollDeg: 0,
    fovPx,
  };
  const timeline = new Map<number, TrackingCameraKeyframe>();
  for (const keyframe of [...keyframes].sort((a, b) => a.frame - b.frame)) {
    const prior = timeline.get(keyframe.frame);
    timeline.set(keyframe.frame, {
      frame: keyframe.frame,
      x: keyframe.x ?? prior?.x,
      y: keyframe.y ?? prior?.y,
      z: keyframe.z ?? prior?.z,
      pitchDeg: keyframe.pitchDeg ?? prior?.pitchDeg,
      yawDeg: keyframe.yawDeg ?? prior?.yawDeg,
      rollDeg: keyframe.rollDeg ?? prior?.rollDeg,
      fovPx: keyframe.fovPx ?? prior?.fovPx,
      easing: keyframe.easing ?? prior?.easing,
      bezier: keyframe.bezier ?? prior?.bezier,
    });
  }

  let pose = neutral;
  const poses = Array.from(timeline.values(), (keyframe) => {
    pose = {
      x: keyframe.x ?? pose.x,
      y: keyframe.y ?? pose.y,
      z: keyframe.z ?? pose.z,
      pitchDeg: keyframe.pitchDeg ?? pose.pitchDeg,
      yawDeg: keyframe.yawDeg ?? pose.yawDeg,
      rollDeg: keyframe.rollDeg ?? pose.rollDeg,
      fovPx: Math.max(1, keyframe.fovPx ?? pose.fovPx),
    };
    return { ...keyframe, pose };
  });

  return {
    firstFrame: poses[0]?.frame ?? 0,
    lastFrame: poses[poses.length - 1]?.frame ?? 0,
    sample(time: number): TrackingCameraPose {
      const index = poses.findIndex((keyframe) => keyframe.frame > time);
      const to = poses[index];
      if (!to) return poses[poses.length - 1]?.pose ?? neutral;
      const from = poses[index - 1];
      if (!from) return to.pose;
      const t = (time - from.frame) / (to.frame - from.frame);
      const easing = to.easing ?? "linear";
      const bezier: readonly [number, number, number, number] = to.bezier ?? DEFAULT_BEZIER;
      const progress =
        easing === "bezier_arc" ? sampleCubicBezier1D(t, ...bezier) : trackingEasing[easing](t);
      const mix = (key: keyof TrackingCameraPose) =>
        from.pose[key] + (to.pose[key] - from.pose[key]) * progress;
      return {
        x: mix("x"),
        y: mix("y"),
        z: mix("z"),
        pitchDeg: mix("pitchDeg"),
        yawDeg: mix("yawDeg"),
        rollDeg: mix("rollDeg"),
        fovPx: Math.max(1, mix("fovPx")),
      };
    },
  };
}

const blurExposure = { none: 0, subtle_180deg: 0.5, directional_whip: 0.9, radial_rush: 1.35 };

function sampleTrackingTimeline(
  frame: number,
  fps: number,
  timeline: ReturnType<typeof createTrackingTimeline>,
  defaultFovPx: number,
  {
    lagFrames = 0,
    shakes = [],
    motionBlurPolicy = "none",
    motionBlurScale = 1,
    maxMotionBlurPx = 24,
    bankStrength = 0.35,
    maxBankDeg = 12,
  }: SampleTrackingCameraOptions,
): TrackingCameraSample {
  const time = frame - Math.max(0, lagFrames);
  const pose = timeline.sample(time);
  const { firstFrame, lastFrame } = timeline;
  const lower = clamp(time - 0.5, firstFrame, lastFrame);
  const upper = clamp(time + 0.5, firstFrame, lastFrame);
  const delta = time >= firstFrame && time <= lastFrame ? upper - lower : 0;
  // Differentiate the tracking path itself so a shake onset does not spike velocity-based effects.
  const before = delta > 0 ? timeline.sample(lower) : pose;
  const after = delta > 0 ? timeline.sample(upper) : pose;
  const vx = (after.x - before.x) / (delta || 1);
  const vy = (after.y - before.y) / (delta || 1);
  const vz = (after.z - before.z) / (delta || 1);
  const speed = Math.hypot(vx, vy, vz);
  const bankLimit = Math.max(0, maxBankDeg);

  let { x, y } = pose;
  for (const { startFrame, durationFrames, amplitudePx, frequencyHz = 9 } of shakes) {
    const age = frame - startFrame;
    if (age < 0 || age >= durationFrames) continue;
    const amplitude = amplitudePx * (1 - age / durationFrames) ** 2;
    const phase = (2 * Math.PI * frequencyHz * age) / Math.max(1, fps);
    x += amplitude * Math.cos(phase + startFrame * 2.4);
    y += amplitude * Math.sin(phase * 1.37 + startFrame * 1.7 + 0.6);
  }

  return {
    ...pose,
    x,
    y,
    scale: defaultFovPx / Math.max(defaultFovPx * 0.2, defaultFovPx + pose.z),
    vx,
    vy,
    vz,
    speed,
    bankRollDeg: clamp(vx * bankStrength, -bankLimit, bankLimit),
    motionBlurPx:
      speed < 0.05
        ? 0
        : clamp(
            speed * blurExposure[motionBlurPolicy] * motionBlurScale,
            0,
            Math.max(0, maxMotionBlurPx),
          ),
    motionBlurAngleDeg: (Math.atan2(vy, vx) * 180) / Math.PI,
  };
}

export function sampleTrackingCamera(
  frame: number,
  fps: number,
  keyframes: readonly TrackingCameraKeyframe[],
  options: SampleTrackingCameraOptions = {},
): TrackingCameraSample {
  const fov = Math.max(1, options.defaultFovPx ?? DEFAULT_FOV_PX);
  return sampleTrackingTimeline(frame, fps, createTrackingTimeline(keyframes, fov), fov, options);
}

export interface DepthLayerProjectionInput {
  z: number;
  camX?: number;
  camY?: number;
  camZ?: number;
  fov?: number;
  focalZ?: number;
  dofBlurFactor?: number;
  maxDofBlurPx?: number;
}

export interface DepthLayerProjection {
  effectiveZ: number;
  scale: number;
  translateX: number;
  translateY: number;
  dofBlurPx: number;
  zIndex: number;
  opacity: number;
}

export function computeDepthLayerProjection({
  z,
  camX = 0,
  camY = 0,
  camZ = 0,
  fov = 6,
  focalZ = 0,
  dofBlurFactor = 0,
  maxDofBlurPx = 18,
}: DepthLayerProjectionInput): DepthLayerProjection {
  const effectiveZ = z - camZ;
  const denom = Math.max(fov * 0.2, fov + effectiveZ);
  const scale = fov / denom;
  return {
    effectiveZ,
    scale,
    translateX: -camX * scale,
    translateY: -camY * scale,
    dofBlurPx: clamp(Math.abs(z - focalZ) * dofBlurFactor, 0, Math.max(0, maxDofBlurPx)),
    zIndex: Math.round(1000 - z * 100),
    opacity: smoothstep(clamp01((effectiveZ / fov + 0.8) / 0.08)),
  };
}

export interface LensGeometryInput {
  progress: number;
  radiusPct?: number;
  minRadiusPct?: number;
  maxRadiusPct?: number;
  refractionStrength?: number;
  zoomFactor?: number;
  centerXPct?: number;
  centerYPct?: number;
}

export interface LensGeometry {
  radiusPct: number;
  centerXPct: number;
  centerYPct: number;
  innerScale: number;
  highlightOffsetPct: number;
  rimOpacity: number;
  refractionPx: number;
}

export function computeLensGeometry({
  progress,
  radiusPct,
  minRadiusPct = 2,
  maxRadiusPct = 150,
  refractionStrength = 1,
  zoomFactor = 1.25,
  centerXPct = 50,
  centerYPct = 50,
}: LensGeometryInput): LensGeometry {
  const p = clamp01(progress);
  const minRadius = Math.max(0, minRadiusPct);
  const maxRadius = Math.max(minRadius, maxRadiusPct);
  const eased = smoothstep(p);
  const strength = Math.max(0, refractionStrength);
  return {
    radiusPct: clamp(
      radiusPct ?? minRadius + (maxRadius - minRadius) * eased,
      minRadius,
      maxRadius,
    ),
    centerXPct: clamp(centerXPct, 0, 100),
    centerYPct: clamp(centerYPct, 0, 100),
    innerScale: 1 + (Math.max(0.01, zoomFactor) - 1) * eased,
    highlightOffsetPct: 6 * eased,
    rimOpacity: (0.25 + 0.5 * Math.sin(Math.PI * p)) * Math.min(1, strength),
    refractionPx: strength * (1 + 5 * Math.sin(Math.PI * p)),
  };
}

export const TrackingCameraContext = createContext<TrackingCameraSample | null>(null);

export function useTrackingCamera(): TrackingCameraSample | null {
  return useContext(TrackingCameraContext);
}

export interface TrackingCameraRigProps extends Omit<SampleTrackingCameraOptions, "defaultFovPx"> {
  keyframes: readonly TrackingCameraKeyframe[];
  fovPx?: number;
  perspectivePx?: number;
  style?: CSSProperties;
  children: ReactNode;
}

export const TrackingCameraRig: FC<TrackingCameraRigProps> = ({
  keyframes,
  fovPx = DEFAULT_FOV_PX,
  perspectivePx,
  style,
  children,
  ...options
}) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const filterId = useId();
  const fov = Math.max(1, fovPx);
  const timeline = useMemo(() => createTrackingTimeline(keyframes, fov), [keyframes, fov]);
  const camera = sampleTrackingTimeline(frame, fps, timeline, fov, options);
  const blur = camera.motionBlurPx;
  const angle = (camera.motionBlurAngleDeg * Math.PI) / 180;
  const radial =
    options.motionBlurPolicy === "radial_rush" || Math.hypot(camera.vx, camera.vy) < 0.05;
  const blurX = radial ? blur * 0.7 : blur * Math.max(0.12, Math.abs(Math.cos(angle)));
  const blurY = radial ? blur * 0.7 : blur * Math.max(0.12, Math.abs(Math.sin(angle)));
  const perspective = Math.max(1, perspectivePx ?? camera.fovPx);
  const scale = camera.scale * (camera.fovPx / fov);

  return (
    <TrackingCameraContext.Provider value={camera}>
      <AbsoluteFill style={{ overflow: "hidden", ...style }}>
        {blur >= 0.35 && (
          <svg aria-hidden width={0} height={0} style={{ position: "absolute" }}>
            <defs>
              <filter
                id={filterId}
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
        <AbsoluteFill style={{ filter: blur >= 0.35 ? `url(#${filterId})` : undefined }}>
          <AbsoluteFill
            style={{
              transform: `perspective(${perspective}px) translate3d(${-camera.x}px, ${-camera.y}px, 0) rotateX(${camera.pitchDeg}deg) rotateY(${camera.yawDeg}deg) rotateZ(${camera.rollDeg + camera.bankRollDeg}deg) scale(${scale})`,
            }}
          >
            {children}
          </AbsoluteFill>
        </AbsoluteFill>
      </AbsoluteFill>
    </TrackingCameraContext.Provider>
  );
};

type DepthStageProjection = Omit<DepthLayerProjectionInput, "z" | "dofBlurFactor">;
const DepthParallaxContext = createContext<DepthStageProjection>({});

export interface DepthParallaxStageProps extends DepthStageProjection {
  perspectivePx?: number;
  style?: CSSProperties;
  children: ReactNode;
}

export const DepthParallaxStage: FC<DepthParallaxStageProps> = ({
  camX,
  camY,
  camZ,
  fov = 6,
  focalZ,
  maxDofBlurPx,
  perspectivePx,
  style,
  children,
}) => {
  const camera = useTrackingCamera();
  const depthFov = Math.max(0.01, fov);
  return (
    <DepthParallaxContext.Provider
      value={{
        camX: camX ?? camera?.x,
        camY: camY ?? camera?.y,
        // Tracking uses pixel depth away from the lens. The stage uses world units toward its layers.
        camZ: camZ ?? (camera ? (-camera.z / camera.fovPx) * depthFov : 0),
        fov: depthFov,
        focalZ,
        maxDofBlurPx,
      }}
    >
      <AbsoluteFill
        style={{ isolation: "isolate", overflow: "hidden", perspective: perspectivePx, ...style }}
      >
        {children}
      </AbsoluteFill>
    </DepthParallaxContext.Provider>
  );
};

export interface DepthLayerProps {
  z: number;
  dofBlurFactor?: number;
  opacity?: number;
  style?: CSSProperties;
  children: ReactNode;
}

export const DepthLayer: FC<DepthLayerProps> = ({
  z,
  dofBlurFactor,
  opacity = 1,
  style,
  children,
}) => {
  const stage = useContext(DepthParallaxContext);
  const projection = computeDepthLayerProjection({ ...stage, z, dofBlurFactor });
  return (
    <AbsoluteFill
      style={{
        ...style,
        transform: `translate3d(${projection.translateX}px, ${projection.translateY}px, 0) scale(${projection.scale})`,
        zIndex: projection.zIndex,
        opacity: clamp01(opacity) * projection.opacity,
        filter: projection.dofBlurPx >= 0.15 ? `blur(${projection.dofBlurPx}px)` : style?.filter,
      }}
    >
      {children}
    </AbsoluteFill>
  );
};

export interface DropletOrPortalLensProps extends Omit<LensGeometryInput, "progress"> {
  progress?: number;
  shape?: "droplet" | "circle" | "arch";
  rimColor?: string;
  highlightColor?: string;
  backdrop?: ReactNode;
  style?: CSSProperties;
  children?: ReactNode;
}

const lensPaths = {
  droplet: {
    rim: "M0 -1 C0.1 -0.84 0.9 -0.27 0.9 0.27 A0.9 0.77 0 0 1 -0.9 0.27 C-0.9 -0.27 -0.1 -0.84 0 -1 Z",
    highlight: "M-0.16 -0.66 C-0.39 -0.46 -0.66 -0.17 -0.7 0.1",
  },
  circle: {
    rim: "M0 -1 A1 1 0 1 1 0 1 A1 1 0 1 1 0 -1 Z",
    highlight: "M-0.82 -0.11 A0.83 0.83 0 0 1 -0.2 -0.8",
  },
  arch: {
    rim: "M-0.9 1 V-0.1 A0.9 0.9 0 0 1 0.9 -0.1 V1 Z",
    highlight: "M-0.74 -0.1 A0.74 0.74 0 0 1 -0.15 -0.83",
  },
};

export const DropletOrPortalLens: FC<DropletOrPortalLensProps> = ({
  progress,
  shape = "droplet",
  rimColor = "rgba(216, 238, 246, 0.85)",
  highlightColor = "rgba(255, 255, 255, 0.9)",
  backdrop,
  style,
  children,
  ...geometryOptions
}) => {
  const frame = useCurrentFrame();
  const { width, height, durationInFrames } = useVideoConfig();
  const id = useId();
  const geometry = computeLensGeometry({
    ...geometryOptions,
    progress: progress ?? frame / Math.max(1, durationInFrames - 1),
  });
  const radius = (Math.hypot(width, height) / 2) * (geometry.radiusPct / 100);
  const cx = geometry.centerXPct / 100;
  const cy = geometry.centerYPct / 100;
  const { rim, highlight } = lensPaths[shape];

  return (
    <AbsoluteFill style={{ overflow: "hidden", ...style }}>
      {backdrop}
      <AbsoluteFill style={{ clipPath: `url(#${id})` }}>
        <AbsoluteFill
          style={{
            transformOrigin: `${geometry.centerXPct}% ${geometry.centerYPct}%`,
            transform: `scale(${geometry.innerScale})`,
          }}
        >
          {children}
        </AbsoluteFill>
      </AbsoluteFill>
      <svg
        aria-hidden
        viewBox={`0 0 ${width} ${height}`}
        width="100%"
        height="100%"
        style={{ position: "absolute", inset: 0, pointerEvents: "none" }}
      >
        <defs>
          <clipPath id={id} clipPathUnits="objectBoundingBox">
            <path
              d={rim}
              transform={`translate(${cx} ${cy}) scale(${radius / width} ${radius / height})`}
            />
          </clipPath>
        </defs>
        <g
          transform={`translate(${cx * width} ${cy * height}) scale(${radius})`}
          opacity={geometry.rimOpacity}
          fill="none"
        >
          <path
            d={rim}
            stroke={rimColor}
            strokeWidth={geometry.refractionPx}
            vectorEffect="non-scaling-stroke"
          />
          <path
            d={highlight}
            transform={`translate(${geometry.highlightOffsetPct / 100} 0)`}
            stroke={highlightColor}
            strokeWidth={1 + geometry.refractionPx * 0.55}
            strokeLinecap="round"
            vectorEffect="non-scaling-stroke"
          />
        </g>
      </svg>
    </AbsoluteFill>
  );
};
