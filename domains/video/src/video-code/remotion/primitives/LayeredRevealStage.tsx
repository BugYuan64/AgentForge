import { getBoundingBox, parsePath, reduceInstructions } from "@remotion/paths";
import { type CSSProperties, type FC, type ReactNode, useId, useMemo } from "react";
import { AbsoluteFill, Img, useCurrentFrame, useVideoConfig } from "remotion";
import type { RevealChoreography, RevealLayerSpec } from "../../../shared/contracts/project.js";

type SweepAxis = NonNullable<RevealLayerSpec["sweepAxis"]>;
type Polygon = NonNullable<RevealLayerSpec["polygon"]>;

const sweepAxes: Record<SweepAxis, true> = {
  left_to_right: true,
  right_to_left: true,
  top_to_bottom: true,
  bottom_to_top: true,
  center_out: true,
};

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

export function easeOutExpo(t: number): number {
  return t <= 0 ? 0 : t >= 1 ? 1 : 1 - 2 ** (-10 * t);
}

export function computeRevealLayerOpacity(
  localTimeSec: number,
  tOnSec: number,
  attackFrames: number,
  fps: number,
): number {
  const attackSec = Math.max(1, attackFrames) / Math.max(1, fps);
  if (localTimeSec >= tOnSec + attackSec) return 1;
  return easeOutExpo((localTimeSec - tOnSec) / attackSec);
}

export function computeRevealIgnitionPulse(
  localTimeSec: number,
  tOnSec: number,
  pulseStrength: number,
  durationSec = 0.22,
): number {
  const elapsed = localTimeSec - tOnSec;
  if (elapsed <= 0 || localTimeSec >= tOnSec + durationSec) return 0;
  const progress = elapsed / durationSec;
  const peak = 0.12;
  const decay = (progress - peak) / (1 - peak);
  const decayEnd = Math.exp(-5);
  const envelope =
    progress < peak ? progress / peak : (Math.exp(-5 * decay) - decayEnd) / (1 - decayEnd);
  return clamp01(pulseStrength) * clamp01(envelope);
}

export function computeSdfSweepClipPath(progress: number, axis: SweepAxis, featherPct = 0): string {
  const t = clamp01(progress);
  const coverage = t + Math.min(t, 1 - t) * clamp01(featherPct / 100);
  const remaining = `${Number(((1 - coverage) * 100).toFixed(6))}%`;
  switch (axis) {
    case "left_to_right":
      return `inset(0 ${remaining} 0 0)`;
    case "right_to_left":
      return `inset(0 0 0 ${remaining})`;
    case "top_to_bottom":
      return `inset(0 0 ${remaining} 0)`;
    case "bottom_to_top":
      return `inset(${remaining} 0 0 0)`;
    case "center_out":
      // CSS circle percentages use the normalized diagonal, so this reaches all four corners.
      return `circle(${coverage * Math.SQRT1_2 * 100}% at 50% 50%)`;
  }
}

function getPolygonGeometry(points: Polygon) {
  if (points.length < 3 || points.some(([x, y]) => !Number.isFinite(x) || !Number.isFinite(y))) {
    return undefined;
  }
  const xs = points.map(([x]) => x);
  const ys = points.map(([, y]) => y);
  const x1 = Math.min(...xs);
  const x2 = Math.max(...xs);
  const y1 = Math.min(...ys);
  const y2 = Math.max(...ys);
  if (x1 >= 1 || y1 >= 1 || x2 <= 0 || y2 <= 0) return undefined;

  let twiceArea = 0;
  const edges: string[] = [];
  for (const [index, [x, y]] of points.entries()) {
    const [nextX, nextY] = points[(index + 1) % points.length]!;
    twiceArea += x * nextY - y * nextX;
    if (x !== nextX || y !== nextY) {
      edges.push([`${x},${y}`, `${nextX},${nextY}`].sort().join(">"));
    }
  }
  const area = Math.abs(twiceArea) / 2;
  const boundsArea = (x2 - x1) * (y2 - y1);
  const fillsFrame = x1 <= 0 && y1 <= 0 && x2 >= 1 && y2 >= 1 && Math.abs(area - boundsArea) < 1e-9;
  if (area <= 1e-9 || fillsFrame) return undefined;
  return { signature: `polygon:${edges.sort().join(";")}`, boundsArea };
}

function getSvgGeometry(path: string) {
  if (!/^[Mm][MmZzLlHhVvCcSsQqTtAaEe\d+.,\s-]*$/.test(path)) return undefined;
  try {
    const instructions = reduceInstructions(parsePath(path));
    const { x1, y1, x2, y2, width, height } = getBoundingBox(path);
    // Support normalized coordinates and paths authored against a 0–100 view box.
    const scale = x1 >= -0.2 && y1 >= -0.2 && x2 <= 1.2 && y2 <= 1.2 ? 1 : 0.01;
    if (
      !Number.isFinite(width * height) ||
      width <= 0 ||
      height <= 0 ||
      x1 * scale >= 1 ||
      y1 * scale >= 1 ||
      x2 <= 0 ||
      y2 <= 0
    ) {
      return undefined;
    }

    const edges = instructions.slice(1, instructions.at(-1)?.type === "Z" ? -1 : undefined);
    const start = instructions[0];
    if (start?.type === "M" && edges.every((instruction) => instruction.type === "L")) {
      const points: Polygon = [start, ...edges].map(({ x, y }) => [x * scale, y * scale]);
      const polygon = getPolygonGeometry(points);
      return polygon && { scale, signature: polygon.signature };
    }

    return { scale, signature: `path:${scale}:${JSON.stringify(instructions)}` };
  } catch {
    return undefined;
  }
}

/** @internal Resolve the first usable mask using the same precedence in rendering and QC. */
export function resolveRevealMask(
  layer: RevealLayerSpec,
  resolveAsset: (id: string) => string | undefined = (id) => id,
  maxPolygonBoundsArea = Infinity,
) {
  if (layer.maskSource === "sdf_sweep") {
    const axis = layer.sweepAxis;
    return axis && Object.hasOwn(sweepAxes, axis)
      ? { kind: "sweep" as const, axis, signature: `sweep:${axis}` }
      : undefined;
  }

  const usesAsset = layer.maskSource === "png_alpha" || layer.maskSource === "non_sky_gate";
  const assetId = layer.maskAssetId?.trim();
  const uri = usesAsset && assetId ? resolveAsset(assetId) : undefined;
  if (uri) return { kind: "asset" as const, uri, signature: `asset:${assetId}` };

  if ((layer.maskSource === "polygon" || usesAsset) && layer.polygon) {
    const geometry = getPolygonGeometry(layer.polygon);
    if (geometry && geometry.boundsArea < maxPolygonBoundsArea) {
      return { kind: "polygon" as const, points: layer.polygon, signature: geometry.signature };
    }
  }
  if (layer.maskSource === "svg_path" || usesAsset) {
    const path = layer.svgPath?.trim();
    const geometry = path ? getSvgGeometry(path) : undefined;
    if (path && geometry) return { kind: "path" as const, path, ...geometry };
  }
  return undefined;
}

export function isNonTrivialRevealLayer(layer: RevealLayerSpec): boolean {
  return resolveRevealMask(layer) !== undefined;
}

function getLocalImageSrc(src: string | undefined): string | undefined {
  const uri = src?.replace(/[\t\n\r]/g, "").trim();
  if (!uri || uri.startsWith("//") || uri.includes("\\")) return undefined;
  if (!/^[a-z][a-z\d+.-]*:/i.test(uri) || /^(?:data:image\/|blob:)/i.test(uri)) return uri;
  return /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:[/?#]|$)/i.test(uri)
    ? uri
    : undefined;
}

const imageStyle: CSSProperties = { width: "100%", height: "100%", objectFit: "cover" };

export interface LayeredRevealStageProps {
  src: string;
  choreography: RevealChoreography;
  assetDataUris?: Record<string, string>;
  zoomFrom?: number;
  zoomTo?: number;
  panX?: [number, number];
  panY?: [number, number];
  ignitionTint?: string;
  style?: CSSProperties;
}

export const LayeredRevealStage: FC<LayeredRevealStageProps> = ({
  src,
  choreography,
  assetDataUris,
  zoomFrom = 1,
  zoomTo = 1.03,
  panX = [0, 0],
  panY = [0, 0],
  ignitionTint = "#ffd28a",
  style,
}) => {
  const frame = useCurrentFrame();
  const { fps, width, height, durationInFrames } = useVideoConfig();
  const id = useId();
  const layers = useMemo(
    () =>
      [...choreography.layers]
        .sort((a, b) => a.order - b.order || a.tOnSec - b.tOnSec)
        .map((layer) => ({
          layer,
          mask: resolveRevealMask(layer, (assetId) => getLocalImageSrc(assetDataUris?.[assetId])),
        })),
    [choreography.layers, assetDataUris],
  );
  const imageSrc = getLocalImageSrc(src);
  if (!imageSrc) return null;

  const localTimeSec = frame / fps;
  const progress = clamp01(frame / Math.max(1, durationInFrames - 1));
  const cameraEase = progress * progress * (3 - 2 * progress);
  const zoom = zoomFrom + (zoomTo - zoomFrom) * cameraEase;
  const x = panX[0] + (panX[1] - panX[0]) * cameraEase;
  const y = panY[0] + (panY[1] - panY[0]) * cameraEase;
  const { baseGrade, baseExposure, baseContrast } = choreography;
  const baseFilter =
    baseGrade === "low_key"
      ? `saturate(0.28) brightness(${baseExposure ?? 0.56}) contrast(${baseContrast ?? 1.24})`
      : `grayscale(1) brightness(${baseExposure ?? 0.62}) contrast(${baseContrast ?? 1.22})`;

  return (
    <AbsoluteFill style={{ ...style, overflow: "hidden", isolation: "isolate" }}>
      <AbsoluteFill style={{ transform: `translate(${x}px, ${y}px) scale(${zoom})` }}>
        <Img src={imageSrc} style={{ ...imageStyle, filter: baseFilter }} />
        {layers.map(({ layer, mask }, index) => {
          const { tOnSec, attackFrames, sweepDurationFrames, edgeFeatherPx, ignitionPulse } = layer;
          const opacity = computeRevealLayerOpacity(localTimeSec, tOnSec, attackFrames, fps);
          if (!mask || opacity <= 0.001) return null;

          const maskId = `${id}-reveal-${index}`;
          const maskRef = `url(#${maskId})`;
          const pulse = computeRevealIgnitionPulse(localTimeSec, tOnSec, ignitionPulse);
          let clipping: CSSProperties;
          let definition: ReactNode;
          if (mask.kind === "sweep") {
            const sweepFrames = sweepDurationFrames ?? Math.max(8, attackFrames * 2);
            const sweepProgress = ((localTimeSec - tOnSec) * fps) / sweepFrames;
            clipping = { clipPath: computeSdfSweepClipPath(sweepProgress, mask.axis) };
          } else if (mask.kind === "asset") {
            const maskImage = `url(${JSON.stringify(mask.uri)})`;
            clipping = {
              maskImage,
              WebkitMaskImage: maskImage,
              maskSize: "100% 100%",
              WebkitMaskSize: "100% 100%",
              maskRepeat: "no-repeat",
              WebkitMaskRepeat: "no-repeat",
            };
          } else {
            const shape =
              mask.kind === "polygon" ? (
                <polygon points={mask.points.map(([px, py]) => `${px},${py}`).join(" ")} />
              ) : (
                <path d={mask.path} transform={`scale(${mask.scale})`} />
              );
            if (mask.kind === "polygon" && edgeFeatherPx > 0.5) {
              const filterId = `${maskId}-feather`;
              clipping = { maskImage: maskRef, WebkitMaskImage: maskRef };
              definition = (
                <>
                  <filter
                    id={filterId}
                    filterUnits="userSpaceOnUse"
                    x="-1"
                    y="-1"
                    width="3"
                    height="3"
                  >
                    <feGaussianBlur
                      stdDeviation={`${edgeFeatherPx / width} ${edgeFeatherPx / height}`}
                    />
                  </filter>
                  <mask
                    id={maskId}
                    maskUnits="objectBoundingBox"
                    maskContentUnits="objectBoundingBox"
                    x="0"
                    y="0"
                    width="1"
                    height="1"
                  >
                    <g fill="white" filter={`url(#${filterId})`}>
                      {shape}
                    </g>
                  </mask>
                </>
              );
            } else {
              clipping = { clipPath: maskRef };
              definition = (
                <clipPath id={maskId} clipPathUnits="objectBoundingBox">
                  {shape}
                </clipPath>
              );
            }
          }

          return (
            <AbsoluteFill key={maskId}>
              {definition && (
                <svg aria-hidden width="0" height="0" style={{ position: "absolute" }}>
                  <defs>{definition}</defs>
                </svg>
              )}
              <AbsoluteFill style={{ ...clipping, opacity }}>
                <Img src={imageSrc} style={imageStyle} />
              </AbsoluteFill>
              {pulse > 0.002 && (
                <AbsoluteFill
                  style={{
                    ...clipping,
                    backgroundColor: ignitionTint,
                    mixBlendMode: "screen",
                    opacity: pulse,
                  }}
                />
              )}
            </AbsoluteFill>
          );
        })}
      </AbsoluteFill>
    </AbsoluteFill>
  );
};
