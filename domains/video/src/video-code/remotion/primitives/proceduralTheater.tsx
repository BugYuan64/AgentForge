import { interpolatePath } from "@remotion/paths";
import { type CSSProperties, type ReactNode, useId, useLayoutEffect, useMemo, useRef } from "react";
import {
  AbsoluteFill,
  Easing,
  interpolate,
  spring,
  useCurrentFrame,
  useVideoConfig,
} from "remotion";

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ============================================================================
// 1. Cached Procedural Surface Texture Pattern (`createProceduralTexturePattern`)
// ============================================================================

export type ProceduralTextureKind = "paper_grain" | "linen_weave" | "ink_wash" | "halftone_fine";

export interface ProceduralTextureOptions {
  seed?: number;
  baseColor?: string;
  accentColor?: string;
  intensity?: number;
  tileSize?: number;
}

const textureTileCache = new Map<string, HTMLCanvasElement>();

/**
 * Generates and caches a deterministic offscreen texture tile (<0.5ms/frame reuse)
 * for paper-cut, linen, sumi ink wash, or fine print halftone surfaces.
 */
export function createProceduralTexturePattern(
  ctx: CanvasRenderingContext2D,
  kind: ProceduralTextureKind,
  options: ProceduralTextureOptions = {},
): CanvasPattern | null {
  if (typeof document === "undefined") return null;
  const seed = Math.round(options.seed ?? 42);
  const baseColor = options.baseColor ?? "rgba(255,248,236,0)";
  const accentColor = options.accentColor ?? "#f4e6d0";
  const intensity = clamp01(options.intensity ?? 0.24);
  const tileSize = Math.max(32, Math.min(256, Math.round(options.tileSize ?? 96)));
  const cacheKey = `${kind}|${seed}|${baseColor}|${accentColor}|${intensity.toFixed(3)}|${tileSize}`;

  let tile = textureTileCache.get(cacheKey);
  if (!tile) {
    tile = document.createElement("canvas");
    tile.width = tileSize;
    tile.height = tileSize;
    const tctx = tile.getContext("2d");
    if (!tctx) return null;

    if (baseColor && baseColor !== "transparent") {
      tctx.fillStyle = baseColor;
      tctx.fillRect(0, 0, tileSize, tileSize);
    }

    const rand = mulberry32(seed);
    tctx.save();
    if (kind === "paper_grain") {
      const specks = Math.round(tileSize * tileSize * 0.14);
      for (let i = 0; i < specks; i++) {
        const x = rand() * tileSize;
        const y = rand() * tileSize;
        const r = 0.45 + rand() * 1.15;
        tctx.globalAlpha = intensity * (0.25 + rand() * 0.65);
        tctx.fillStyle = i % 3 === 0 ? accentColor : "rgba(18, 16, 20, 0.7)";
        tctx.fillRect(x, y, r, r);
      }
      tctx.strokeStyle = accentColor;
      tctx.lineWidth = 0.6;
      for (let i = 0; i < Math.round(tileSize * 0.45); i++) {
        const x = rand() * tileSize;
        const y = rand() * tileSize;
        const len = 4 + rand() * 14;
        const ang = rand() * Math.PI * 2;
        tctx.globalAlpha = intensity * 0.35;
        tctx.beginPath();
        tctx.moveTo(x, y);
        tctx.lineTo(x + Math.cos(ang) * len, y + Math.sin(ang) * len);
        tctx.stroke();
      }
    } else if (kind === "linen_weave") {
      const step = Math.max(4, Math.round(tileSize / 16));
      tctx.strokeStyle = accentColor;
      tctx.lineWidth = 1;
      for (let y = 0; y < tileSize; y += step) {
        tctx.globalAlpha = intensity * (0.35 + 0.35 * rand());
        tctx.beginPath();
        tctx.moveTo(0, y + 0.5);
        tctx.lineTo(tileSize, y + 0.5);
        tctx.stroke();
      }
      for (let x = 0; x < tileSize; x += step) {
        tctx.globalAlpha = intensity * (0.25 + 0.3 * rand());
        tctx.beginPath();
        tctx.moveTo(x + 0.5, 0);
        tctx.lineTo(x + 0.5, tileSize);
        tctx.stroke();
      }
    } else if (kind === "ink_wash") {
      for (let i = 0; i < 18; i++) {
        const cx = rand() * tileSize;
        const cy = rand() * tileSize;
        const rad = tileSize * (0.14 + rand() * 0.28);
        const grad = tctx.createRadialGradient(cx, cy, 0, cx, cy, rad);
        grad.addColorStop(0, accentColor);
        grad.addColorStop(1, "rgba(0,0,0,0)");
        tctx.globalAlpha = intensity * (0.18 + rand() * 0.25);
        tctx.fillStyle = grad;
        tctx.beginPath();
        tctx.arc(cx, cy, rad, 0, Math.PI * 2);
        tctx.fill();
      }
    } else {
      const step = Math.max(5, Math.round(tileSize / 14));
      tctx.fillStyle = accentColor;
      for (let y = 0; y < tileSize; y += step) {
        for (let x = 0; x < tileSize; x += step) {
          const offset = (Math.floor(y / step) % 2) * (step * 0.5);
          const r = step * (0.14 + 0.1 * rand());
          tctx.globalAlpha = intensity * (0.35 + 0.35 * rand());
          tctx.beginPath();
          tctx.arc((x + offset) % tileSize, y, r, 0, Math.PI * 2);
          tctx.fill();
        }
      }
    }
    tctx.restore();

    if (textureTileCache.size > 64) {
      const firstKey = textureTileCache.keys().next().value;
      if (firstKey) textureTileCache.delete(firstKey);
    }
    textureTileCache.set(cacheKey, tile);
  }

  return ctx.createPattern(tile, "repeat");
}

// ============================================================================
// 2. Real Glyph Pixel Sampling & Particle Typography (`sampleGlyphParticles` / `drawParticleGlyphs`)
// ============================================================================

export interface GlyphParticlePoint {
  x: number;
  y: number;
  weight: number;
}

export interface SampleGlyphParticlesOptions {
  font?: string;
  width?: number;
  height?: number;
  step?: number;
  maxParticles?: number;
}

export interface DrawParticleGlyphsOptions {
  color?: string;
  glowColor?: string;
  scatterRadius?: number;
  particleRadius?: number;
  seed?: number;
  strokeBoost?: number;
  backdropAlpha?: number;
  originX?: number;
  originY?: number;
}

const glyphSampleCache = new Map<string, GlyphParticlePoint[]>();

/**
 * Samples real Unicode (CJK + Latin) glyph pixels onto an offscreen canvas once and caches
 * deterministic coordinates for firefly/ember scatter-to-glyph typography choreography.
 */
export function sampleGlyphParticles(
  text: string,
  options: SampleGlyphParticlesOptions = {},
): GlyphParticlePoint[] {
  const clean = text.trim();
  if (!clean) return [];
  const width = Math.max(120, Math.min(2400, Math.round(options.width ?? 960)));
  const height = Math.max(60, Math.min(800, Math.round(options.height ?? 220)));
  const font = options.font ?? '700 104px "Noto Serif SC", "Songti SC", Georgia, serif';
  const step = Math.max(2, Math.min(14, Math.round(options.step ?? 4)));
  const maxParticles = Math.max(64, Math.min(8000, Math.round(options.maxParticles ?? 2400)));
  const cacheKey = `${clean}|${font}|${width}x${height}|${step}|${maxParticles}`;

  const cached = glyphSampleCache.get(cacheKey);
  if (cached) return cached;

  if (typeof document === "undefined") {
    // Deterministic headless fallback when DOM canvas is absent
    const fallback: GlyphParticlePoint[] = [];
    const rand = mulberry32(clean.length * 131 + 7);
    const count = Math.min(maxParticles, Math.max(48, clean.length * 24));
    for (let i = 0; i < count; i++) {
      fallback.push({
        x: width * (0.15 + 0.7 * rand()),
        y: height * (0.3 + 0.4 * rand()),
        weight: 0.7 + 0.3 * rand(),
      });
    }
    return fallback;
  }

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) return [];

  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = "#ffffff";
  ctx.font = font;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(clean, width / 2, height / 2, width * 0.92);

  const img = ctx.getImageData(0, 0, width, height).data;
  const rawPoints: GlyphParticlePoint[] = [];
  for (let y = 0; y < height; y += step) {
    for (let x = 0; x < width; x += step) {
      const alpha = img[(y * width + x) * 4 + 3] ?? 0;
      if (alpha > 96) {
        rawPoints.push({ x, y, weight: alpha / 255 });
      }
    }
  }

  let points = rawPoints;
  if (rawPoints.length > maxParticles) {
    const stride = rawPoints.length / maxParticles;
    points = Array.from({ length: maxParticles }, (_, idx) => rawPoints[Math.floor(idx * stride)]!);
  }

  if (glyphSampleCache.size > 48) {
    const firstKey = glyphSampleCache.keys().next().value;
    if (firstKey) glyphSampleCache.delete(firstKey);
  }
  glyphSampleCache.set(cacheKey, points);
  return points;
}

/**
 * Draws glyph particles converging from deterministic ambient scatter into crisp illuminated strokes
 * with a soft dark readability cushion (`backdropAlpha`) and core highlight boost.
 */
export function drawParticleGlyphs(
  ctx: CanvasRenderingContext2D,
  points: ReadonlyArray<GlyphParticlePoint>,
  progress: number,
  options: DrawParticleGlyphsOptions = {},
): void {
  if (points.length === 0) return;
  const p = clamp01(progress);
  const eased = Easing.out(Easing.cubic)(p);
  const color = options.color ?? "#fff4dc";
  const glowColor = options.glowColor ?? "#f4b95a";
  const scatterRadius = options.scatterRadius ?? 120;
  const particleRadius = options.particleRadius ?? 2.1;
  const strokeBoost = clamp01(options.strokeBoost ?? 0.65);
  const backdropAlpha = clamp01(options.backdropAlpha ?? 0.34);
  const ox = options.originX ?? 0;
  const oy = options.originY ?? 0;
  const rand = mulberry32(Math.round(options.seed ?? 99));

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const pt of points) {
    if (pt.x < minX) minX = pt.x;
    if (pt.x > maxX) maxX = pt.x;
    if (pt.y < minY) minY = pt.y;
    if (pt.y > maxY) maxY = pt.y;
  }

  ctx.save();
  if (backdropAlpha > 0.01 && Number.isFinite(minX)) {
    const cx = ox + (minX + maxX) * 0.5;
    const cy = oy + (minY + maxY) * 0.5;
    const rx = Math.max(80, (maxX - minX) * 0.65);
    const ry = Math.max(44, (maxY - minY) * 0.9);
    const grad = ctx.createRadialGradient(cx, cy, 0, cx, cy, Math.max(rx, ry));
    grad.addColorStop(0, `rgba(6, 8, 16, ${(backdropAlpha * eased).toFixed(3)})`);
    grad.addColorStop(1, "rgba(6, 8, 16, 0)");
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
    ctx.fill();
  }

  const scatter = 1 - eased;
  for (let i = 0; i < points.length; i++) {
    const pt = points[i]!;
    const angle = rand() * Math.PI * 2;
    const dist = (0.3 + 0.7 * rand()) * scatterRadius * scatter;
    const driftY = Math.sin(angle * 2 + p * 6) * 8 * scatter;
    const x = ox + pt.x + Math.cos(angle) * dist;
    const y = oy + pt.y + Math.sin(angle) * dist + driftY;
    const r = particleRadius * (0.75 + 0.45 * pt.weight) * (1 + scatter * 0.45);

    ctx.globalAlpha = clamp01(0.25 + 0.75 * eased) * pt.weight;
    ctx.fillStyle = glowColor;
    ctx.beginPath();
    ctx.arc(x, y, r * 1.45, 0, Math.PI * 2);
    ctx.fill();

    ctx.globalAlpha = clamp01(0.45 + 0.55 * eased * (0.5 + 0.5 * strokeBoost)) * pt.weight;
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(x, y, r * 0.85, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
}

// ============================================================================
// 3. True Single-Pass Canvas Depth Stage (`LayeredDepthCanvas`)
// ============================================================================

export interface LayeredDepthEnv {
  width: number;
  height: number;
  frame: number;
  fps: number;
  progress: number;
  depth: number;
}

export interface DepthCanvasLayerSpec {
  id: string;
  /** Depth factor: 0 = far sky/horizon, 1 = midground hero plane, >1 = foreground framing. */
  depth: number;
  draw: (ctx: CanvasRenderingContext2D, env: LayeredDepthEnv) => void;
}

export interface LayeredDepthCanvasProps {
  width?: number;
  height?: number;
  cameraX?: number;
  cameraY?: number;
  zoom?: number;
  layers: ReadonlyArray<DepthCanvasLayerSpec>;
  lightSource?: {
    x: number;
    y: number;
    radius: number;
    color: string;
    intensity?: number;
  };
  textureOverlay?: "none" | ProceduralTextureKind;
  textureIntensity?: number;
  style?: CSSProperties;
}

/**
 * Pure procedural Canvas 2D multi-depth stage with genuine inter-layer occlusion,
 * depth-projected camera motion, local radial point-light attenuation, and cached surface grain.
 */
export function LayeredDepthCanvas({
  width: propWidth,
  height: propHeight,
  cameraX = 0,
  cameraY = 0,
  zoom = 1,
  layers,
  lightSource,
  textureOverlay = "none",
  textureIntensity = 0.16,
  style,
}: LayeredDepthCanvasProps) {
  const frame = useCurrentFrame();
  const { width: vidW, height: vidH, fps, durationInFrames } = useVideoConfig();
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const width = propWidth ?? vidW;
  const height = propHeight ?? vidH;
  const progress = clamp01(frame / Math.max(1, durationInFrames - 1));
  const sortedLayers = useMemo(() => [...layers].sort((a, b) => a.depth - b.depth), [layers]);

  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    ctx.clearRect(0, 0, width, height);
    for (const layer of sortedLayers) {
      ctx.save();
      const layerScale = 1 + (zoom - 1) * (0.35 + layer.depth * 0.65);
      const tx = -cameraX * layer.depth;
      const ty = -cameraY * layer.depth;
      ctx.translate(width * 0.5 + tx, height * 0.5 + ty);
      ctx.scale(layerScale, layerScale);
      ctx.translate(-width * 0.5, -height * 0.5);
      layer.draw(ctx, { width, height, frame, fps, progress, depth: layer.depth });
      ctx.restore();
    }

    if (lightSource && lightSource.radius > 0) {
      ctx.save();
      ctx.globalCompositeOperation = "screen";
      ctx.globalAlpha = clamp01(lightSource.intensity ?? 0.42);
      const grad = ctx.createRadialGradient(
        lightSource.x,
        lightSource.y,
        0,
        lightSource.x,
        lightSource.y,
        lightSource.radius,
      );
      grad.addColorStop(0, lightSource.color);
      grad.addColorStop(1, "rgba(0,0,0,0)");
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, width, height);
      ctx.restore();
    }

    if (textureOverlay !== "none") {
      const pattern = createProceduralTexturePattern(ctx, textureOverlay, {
        intensity: textureIntensity,
        seed: 73,
      });
      if (pattern) {
        ctx.save();
        ctx.globalCompositeOperation = "overlay";
        ctx.fillStyle = pattern;
        ctx.fillRect(0, 0, width, height);
        ctx.restore();
      }
    }
  }, [
    width,
    height,
    cameraX,
    cameraY,
    zoom,
    sortedLayers,
    lightSource,
    textureOverlay,
    textureIntensity,
    frame,
    fps,
    progress,
  ]);

  return (
    <canvas
      ref={canvasRef}
      width={width}
      height={height}
      style={{
        position: "absolute",
        inset: 0,
        width: "100%",
        height: "100%",
        ...style,
      }}
    />
  );
}

// ============================================================================
// 4. Procedural Transition Mask & Edge Sparks (`drawProceduralTransitionMask`)
// ============================================================================

export type ProceduralTransitionMaskKind =
  | "torn_ember"
  | "ink_bloom"
  | "harmonic_rift"
  | "curtain_slash";

export interface ProceduralTransitionMaskOptions {
  kind?: ProceduralTransitionMaskKind;
  seed?: number;
  edgeColor?: string;
  glowColor?: string;
  emberCount?: number;
  fillColor?: string;
}

/**
 * Renders deterministic harmonic-tear, ink-bloom, rift, or slash reveal edges with
 * additive glowing rim energy and deterministic trailing debris particles.
 */
export function drawProceduralTransitionMask(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  progress: number,
  options: ProceduralTransitionMaskOptions = {},
): void {
  const p = clamp01(progress);
  if (p <= 0.001 || p >= 0.999) return;
  const kind = options.kind ?? "torn_ember";
  const seed = Math.round(options.seed ?? 19);
  const edgeColor = options.edgeColor ?? "#ff9e4a";
  const glowColor = options.glowColor ?? "#ffd98a";
  const fillColor = options.fillColor ?? "#090c14";
  const emberCount = Math.max(0, Math.min(80, Math.round(options.emberCount ?? 26)));
  const rand = mulberry32(seed);

  ctx.save();
  if (kind === "ink_bloom") {
    const maxR = Math.hypot(width, height) * 0.65;
    const baseR = maxR * p;
    const cx = width * 0.5;
    const cy = height * 0.5;
    ctx.beginPath();
    const steps = 64;
    for (let i = 0; i <= steps; i++) {
      const a = (i / steps) * Math.PI * 2;
      const wobble = 1 + 0.14 * Math.sin(a * 5 + seed) + 0.07 * Math.cos(a * 9 - p * 4);
      const r = baseR * wobble;
      const x = cx + Math.cos(a) * r;
      const y = cy + Math.sin(a) * r;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.closePath();
    ctx.fillStyle = fillColor;
    ctx.fill();
    ctx.lineWidth = 6;
    ctx.strokeStyle = edgeColor;
    ctx.stroke();
  } else {
    const frontX = width * p;
    const steps = 42;
    const pts: Array<[number, number]> = [];
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const y = t * height;
      const jag =
        kind === "curtain_slash"
          ? (t - 0.5) * width * 0.16
          : (Math.sin(t * 17 + seed) * 24 +
              Math.cos(t * 37 + p * 8) * 11 +
              (kind === "harmonic_rift" ? Math.sin(t * 7) * 32 : 0)) *
            Math.sin(p * Math.PI);
      pts.push([frontX + jag, y]);
    }
    ctx.beginPath();
    ctx.moveTo(0, 0);
    for (const [x, y] of pts) ctx.lineTo(x, y);
    ctx.lineTo(0, height);
    ctx.closePath();
    ctx.fillStyle = fillColor;
    ctx.fill();

    ctx.globalCompositeOperation = "screen";
    ctx.beginPath();
    for (let i = 0; i < pts.length; i++) {
      const [x, y] = pts[i]!;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.lineWidth = 10;
    ctx.strokeStyle = edgeColor;
    ctx.globalAlpha = 0.45 * Math.sin(p * Math.PI);
    ctx.stroke();

    ctx.lineWidth = 2.6;
    ctx.strokeStyle = glowColor;
    ctx.globalAlpha = 0.9 * Math.sin(p * Math.PI);
    ctx.stroke();

    for (let i = 0; i < emberCount; i++) {
      const sample = pts[Math.floor(rand() * pts.length)]!;
      const dx = (rand() - 0.25) * 65 * Math.sin(p * Math.PI);
      const dy = (rand() - 0.5) * 44;
      const r = 1.2 + rand() * 3.1;
      ctx.globalAlpha = (0.35 + 0.65 * rand()) * Math.sin(p * Math.PI);
      ctx.fillStyle = i % 2 === 0 ? glowColor : edgeColor;
      ctx.beginPath();
      ctx.arc(sample[0] + dx, sample[1] + dy, r, 0, Math.PI * 2);
      ctx.fill();
    }
  }
  ctx.restore();
}

// ============================================================================
// 5. Continuous SVG Path Morphing (`MorphPath2D`)
// ============================================================================

export interface MorphPath2DProps {
  paths: ReadonlyArray<string>;
  progress?: number;
  viewBox?: string;
  strokeColor?: string;
  fillColor?: string;
  strokeWidth?: number;
  glowColor?: string;
  style?: CSSProperties;
}

/** Smoothly morphs across 2+ arbitrary SVG paths using `@remotion/paths` (`interpolatePath`). */
export function MorphPath2D({
  paths,
  progress,
  viewBox,
  strokeColor = "#f4c95d",
  fillColor = "rgba(244, 201, 93, 0.12)",
  strokeWidth = 3.5,
  glowColor,
  style,
}: MorphPath2DProps) {
  const frame = useCurrentFrame();
  const { width, height, durationInFrames } = useVideoConfig();
  const effectiveProgress = clamp01(progress ?? frame / Math.max(1, durationInFrames - 1));

  const morphedD = useMemo(() => {
    if (paths.length === 0) return "";
    if (paths.length === 1) return paths[0]!;
    const segCount = paths.length - 1;
    const scaled = effectiveProgress * segCount;
    const idx = Math.min(segCount - 1, Math.floor(scaled));
    const localT = Easing.inOut(Easing.cubic)(clamp01(scaled - idx));
    try {
      return interpolatePath(localT, paths[idx]!, paths[idx + 1]!);
    } catch {
      return localT < 0.5 ? paths[idx]! : paths[idx + 1]!;
    }
  }, [paths, effectiveProgress]);

  if (!morphedD) return null;

  return (
    <AbsoluteFill style={{ pointerEvents: "none", ...style }}>
      <svg aria-hidden width={width} height={height} viewBox={viewBox ?? `0 0 ${width} ${height}`}>
        <path
          d={morphedD}
          fill={fillColor}
          stroke={strokeColor}
          strokeWidth={strokeWidth}
          strokeLinecap="round"
          strokeLinejoin="round"
          style={glowColor ? { filter: `drop-shadow(0 0 12px ${glowColor})` } : undefined}
        />
      </svg>
    </AbsoluteFill>
  );
}

// ============================================================================
// 6. Deterministic 2D World Camera Rig (`ProceduralCamera2D`)
// ============================================================================

export interface ProceduralCamera2DProps {
  panX?: [number, number];
  panY?: [number, number];
  zoom?: [number, number];
  zoomCurve?: "linear" | "exponential";
  perspectivePx?: number;
  tiltXDeg?: [number, number];
  tiltYDeg?: [number, number];
  rotateDeg?: [number, number];
  focusX?: number;
  focusY?: number;
  shakeAmplitude?: number;
  style?: CSSProperties;
  children?: ReactNode;
}

/** World-space 2D camera transform (push, pull, pan, focus anchor, deterministic micro-shake). */
export function ProceduralCamera2D({
  panX = [0, 0],
  panY = [0, 0],
  zoom = [1, 1.06],
  zoomCurve = "linear",
  perspectivePx,
  tiltXDeg,
  tiltYDeg,
  rotateDeg = [0, 0],
  focusX = 50,
  focusY = 50,
  shakeAmplitude = 0,
  style,
  children,
}: ProceduralCamera2DProps) {
  const frame = useCurrentFrame();
  const { durationInFrames } = useVideoConfig();
  const t = interpolate(frame, [0, Math.max(1, durationInFrames - 1)], [0, 1], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
    easing: Easing.inOut(Easing.cubic),
  });

  const shakeX = shakeAmplitude > 0 ? Math.sin(frame * 1.73) * shakeAmplitude : 0;
  const shakeY = shakeAmplitude > 0 ? Math.cos(frame * 2.19) * shakeAmplitude * 0.75 : 0;
  const tx = panX[0] + (panX[1] - panX[0]) * t + shakeX;
  const ty = panY[0] + (panY[1] - panY[0]) * t + shakeY;
  const sc =
    zoomCurve === "exponential" && zoom[0] > 0 && zoom[1] > 0
      ? zoom[0] * (zoom[1] / zoom[0]) ** t
      : zoom[0] + (zoom[1] - zoom[0]) * t;
  const rot = rotateDeg[0] + (rotateDeg[1] - rotateDeg[0]) * t;
  let perspectiveTransform = "";
  if (perspectivePx !== undefined || tiltXDeg || tiltYDeg) {
    const [startX, endX] = tiltXDeg ?? [0, 0];
    const [startY, endY] = tiltYDeg ?? [0, 0];
    const rx = startX + (endX - startX) * t;
    const ry = startY + (endY - startY) * t;
    perspectiveTransform = ` perspective(${perspectivePx ?? 1100}px) rotateX(${rx.toFixed(2)}deg) rotateY(${ry.toFixed(2)}deg)`;
  }

  return (
    <AbsoluteFill style={{ overflow: "hidden", ...style }}>
      <AbsoluteFill
        style={{
          transformOrigin: `${focusX}% ${focusY}%`,
          transform: `translate(${tx.toFixed(2)}px, ${ty.toFixed(2)}px) scale(${sc.toFixed(4)}) rotate(${rot.toFixed(2)}deg)${perspectiveTransform}`,
        }}
      >
        {children}
      </AbsoluteFill>
    </AbsoluteFill>
  );
}

export type CinematicFramingKind =
  | "window_interior"
  | "moon_gate"
  | "archway_portal"
  | "foreground_foliage"
  | "polaroid_card"
  | "puddle_ripple_portal"
  | "frame_within_frame";

export interface CinematicFramingMaskProps {
  kind: CinematicFramingKind;
  color?: string;
  accentColor?: string;
  opacity?: number;
  parallaxPx?: number;
  insetPct?: number;
  seed?: number;
  style?: CSSProperties;
  children?: ReactNode;
}

/** Foreground geometry in units of one percent of the composition height. */
export function CinematicFramingMask({
  kind,
  color = "#17191c",
  accentColor = kind === "polaroid_card" ? "#f1e4cf" : "#c2c9cc",
  opacity = 1,
  parallaxPx = 6,
  insetPct = 9,
  seed = 42,
  style,
  children,
}: CinematicFramingMaskProps) {
  const frame = useCurrentFrame();
  const { width, height, durationInFrames } = useVideoConfig();
  const apertureId = useId();
  const progress = clamp01(frame / Math.max(1, durationInFrames - 1));
  const sway = (Math.sin(progress * Math.PI * 2) * parallaxPx * 100) / height;
  const halfWidth = (50 * width) / height;
  const inset = Math.max(2, Math.min(32, insetPct));
  const x = halfWidth * (1 - inset / 50);
  const y = 50 - inset;
  const extent = 2 * (halfWidth + 50) + Math.abs(sway);
  const outerPath = `M${-extent} ${-extent} H${extent} V${extent} H${-extent} Z`;
  let aperture = "";
  let detail: ReactNode;

  switch (kind) {
    case "window_interior": {
      aperture = `M${-x} ${-y} H${x} V${y - 4} H${-x} Z`;
      detail = (
        <g clipPath={`url(#${apertureId})`}>
          <path
            d={`M${-x * 0.23} ${-y} L${-x * 0.17} ${y} H${-x * 0.08} L${-x * 0.14} ${-y} Z`}
            fill={accentColor}
            opacity={0.1}
          />
          <path
            d={`M${-x * 0.55} ${-y} l-2 10 M${x * 0.24} ${-y * 0.8} l-3 14 M${x * 0.65} ${y * 0.1} l-2 9`}
            stroke={accentColor}
            opacity={0.22}
            strokeWidth={0.3}
          />
          <path d={`M0 ${-y} V${y} M${-x} ${-y * 0.55} H${x}`} stroke={color} strokeWidth={2.2} />
          <path d={`M${-x} ${y - 4.5} H${x}`} stroke={accentColor} opacity={0.45} />
        </g>
      );
      break;
    }
    case "moon_gate": {
      const radius = Math.min(x, y);
      aperture = `M${-radius} 0 a${radius} ${radius} 0 1 0 ${2 * radius} 0 a${radius} ${radius} 0 1 0 ${-2 * radius} 0 Z`;
      detail = (
        <circle
          cy={0}
          r={radius + 1.6}
          fill="none"
          stroke={accentColor}
          strokeWidth={0.25}
          opacity={0.45}
        />
      );
      break;
    }
    case "archway_portal": {
      const arch = (side: number, top: number, bottom: number) =>
        `M${-side} ${bottom} V${-top * 0.1} Q${-side} ${-top * 0.66} 0 ${-top} Q${side} ${-top * 0.66} ${side} ${-top * 0.1} V${bottom} Z`;
      const side = Math.min(x, y * 1.35);
      aperture = arch(side, y, y + 3);
      detail = (
        <g fill="none" stroke={accentColor} opacity={0.4}>
          <path d={arch(side + 2, y + 2, y + 6)} strokeWidth={0.45} />
          <path
            d={`M0 ${-y - 2} v-3 M${-side - 2} 0 h-4 M${side + 2} 0 h4 M${-side - 2} ${y / 2} h-4 M${side + 2} ${y / 2} h4`}
            strokeWidth={0.55}
          />
        </g>
      );
      break;
    }
    case "foreground_foliage": {
      const random = mulberry32(seed);
      detail = [1, -1].map((side) => (
        <g key={side} transform={`translate(${-side * halfWidth} -50) scale(${side} 1)`}>
          <path d="M-5 39 Q8 23 34 2 Q22 21 -5 44 Z" fill={color} />
          {Array.from({ length: 16 }, (_, index) => {
            const leafX = index * 2;
            const leafY = 34 - index * 1.9;
            const angle = (index % 2 === 0 ? -80 : 24) + random() * 46;
            const length = 5 + random() * 12;
            return (
              <path
                key={leafX}
                d={`M0 0 Q${length * 0.35} -5 ${length} 0 Q${length * 0.48} 5 0 0 Z`}
                transform={`translate(${leafX} ${leafY}) rotate(${angle})`}
                fill={color}
                stroke={accentColor}
                strokeOpacity={0.16}
                strokeWidth={0.2}
              />
            );
          })}
        </g>
      ));
      break;
    }
    case "polaroid_card": {
      const photoX = Math.min(x * 0.86, y * 1.12);
      const photoY = y * 0.76;
      aperture = `M${-photoX} ${-photoY - 3} H${photoX} V${photoY - 3} H${-photoX} Z`;
      detail = (
        <path
          d={`M${-photoX - 3} ${-photoY - 6} H${photoX + 3} V${photoY + 5} H${-photoX - 3} Z ${aperture}`}
          fill={accentColor}
          fillRule="evenodd"
        />
      );
      break;
    }
    case "puddle_ripple_portal": {
      const poolX = Math.min(x, y * 2.4);
      const poolY = y * 0.64;
      aperture = `M${-poolX} 3 C${-poolX * 0.94} ${-poolY * 1.2} ${-poolX * 0.3} ${-poolY * 0.55} 0 ${-poolY} S${poolX * 1.05} ${-poolY * 0.75} ${poolX} 3 S${poolX * 0.18} ${poolY * 1.35} 0 ${poolY} S${-poolX * 1.08} ${poolY * 0.8} ${-poolX} 3 Z`;
      detail = (
        <g clipPath={`url(#${apertureId})`} fill="none" stroke={accentColor}>
          {[0, 0.25, 0.5, 0.75].map((offset) => {
            const phase = (progress + offset) % 1;
            return (
              <ellipse
                key={offset}
                rx={poolX * (0.12 + phase)}
                ry={poolY * (0.12 + phase)}
                opacity={Math.sin(phase * Math.PI) * 0.43}
                strokeWidth={0.42}
              />
            );
          })}
        </g>
      );
      break;
    }
    case "frame_within_frame": {
      aperture = `M${-x} ${-y} H${x} V${y} H${-x} Z`;
      detail = (
        <g fill="none" stroke={accentColor} opacity={0.5}>
          <rect x={-x - 1.5} y={-y - 1.5} width={2 * x + 3} height={2 * y + 3} strokeWidth={0.28} />
          <path
            d={`M${-x + 4} ${-y - 3} h-7 v7 M${x - 4} ${-y - 3} h7 v7 M${-x + 4} ${y + 3} h-7 v-7 M${x - 4} ${y + 3} h7 v-7`}
            strokeWidth={0.65}
          />
        </g>
      );
      break;
    }
  }

  return (
    <AbsoluteFill style={{ overflow: "hidden", ...style }}>
      {children}
      <svg
        aria-hidden="true"
        viewBox={`${-halfWidth} -50 ${halfWidth * 2} 100`}
        style={{
          position: "absolute",
          inset: 0,
          width: "100%",
          height: "100%",
          pointerEvents: "none",
        }}
      >
        <g
          opacity={clamp01(opacity)}
          transform={`translate(${sway} 0) rotate(${kind === "polaroid_card" ? -5 + sway * 0.2 : 0})`}
        >
          {aperture && (
            <>
              <defs>
                <clipPath id={apertureId}>
                  <path d={aperture} />
                </clipPath>
              </defs>
              <path
                d={`${outerPath} ${aperture}`}
                fill={color}
                fillRule="evenodd"
                opacity={kind === "polaroid_card" ? 0.85 : 1}
              />
              {kind !== "polaroid_card" && (
                <path d={aperture} fill="none" stroke={accentColor} strokeWidth={0.65} />
              )}
            </>
          )}
          {detail}
        </g>
      </svg>
    </AbsoluteFill>
  );
}

export type DiegeticStoryHudKind =
  | "gauge"
  | "counter"
  | "choice_box"
  | "status_badge"
  | "speech_box";

export type DiegeticStoryHudVariant =
  | "pixel_rpg"
  | "editorial_minimal"
  | "cinema_hud"
  | "handwritten_note";

export interface DiegeticStoryHudProps {
  kind: DiegeticStoryHudKind;
  variant?: DiegeticStoryHudVariant;
  label?: string;
  value?: number;
  fromValue?: number;
  toValue?: number;
  unit?: string;
  options?: readonly string[];
  selectedIndex?: number;
  text?: string;
  position?: "top_left" | "top_right" | "bottom_left" | "bottom_right" | "top_center" | "center";
  startFrame?: number;
  endFrame?: number;
  bgColor?: string;
  borderColor?: string;
  textColor?: string;
  accentColor?: string;
  fontFamily?: string;
  style?: CSSProperties;
}

const hudPositions: Record<NonNullable<DiegeticStoryHudProps["position"]>, CSSProperties> = {
  top_left: { top: "6%", left: "5%" },
  top_right: { top: "6%", right: "5%" },
  bottom_left: { bottom: "6%", left: "5%" },
  bottom_right: { bottom: "6%", right: "5%" },
  top_center: { top: "6%", left: "50%", translate: "-50% 0" },
  center: { top: "50%", left: "50%", translate: "-50% -50%" },
};

const hudVariants: Record<DiegeticStoryHudVariant, CSSProperties> = {
  editorial_minimal: { fontFamily: "system-ui, sans-serif", borderRadius: 8 },
  cinema_hud: { fontFamily: "monospace", borderRadius: 2, letterSpacing: "0.07em" },
  handwritten_note: { fontFamily: "cursive", borderRadius: 3, rotate: "-2deg" },
  pixel_rpg: { fontFamily: "monospace", borderWidth: 3, borderStyle: "double" },
};

/** Palette-driven story overlay. Gauge values are normalized, and counters use raw units. */
export function DiegeticStoryHud({
  kind,
  variant = "editorial_minimal",
  label,
  value,
  fromValue,
  toValue,
  unit,
  options = [],
  selectedIndex = 0,
  text,
  position = "bottom_left",
  startFrame = 0,
  endFrame,
  bgColor = "rgba(16, 16, 16, 0.88)",
  borderColor = "rgba(255, 255, 255, 0.42)",
  textColor = "#f5f5f5",
  accentColor = textColor,
  fontFamily,
  style,
}: DiegeticStoryHudProps) {
  const frame = useCurrentFrame();
  const { fps, width, height } = useVideoConfig();
  const elapsed = frame - startFrame;
  if (elapsed < 0 || (endFrame !== undefined && frame > endFrame)) return null;

  const entry = spring({ frame: elapsed, fps, config: { damping: 17, stiffness: 190 } });
  const fadeFrames = Math.max(1, Math.min(fps * 0.18, ((endFrame ?? Infinity) - startFrame) / 3));
  const fadeIn = clamp01((elapsed + 1) / fadeFrames);
  const fadeOut = endFrame === undefined ? 1 : clamp01((endFrame - frame + 1) / fadeFrames);
  const valueFrames = Math.max(1, Math.min(fps * 0.7, (endFrame ?? Infinity) - startFrame));
  const target = toValue ?? value ?? fromValue ?? 0;
  const initial = fromValue ?? value ?? (toValue === undefined ? target : 0);
  const current = interpolate(elapsed, [0, valueFrames], [initial, target], {
    extrapolateRight: "clamp",
    easing: Easing.out(Easing.cubic),
  });
  const size = Math.max(12, Math.min(width, height) * 0.024);
  let content: ReactNode;

  switch (kind) {
    case "gauge": {
      const fill = clamp01(current);
      content = (
        <>
          <div style={{ display: "flex", justifyContent: "space-between", gap: "1em" }}>
            {label && <span>{label}</span>}
            <span style={{ fontVariantNumeric: "tabular-nums" }}>
              {Math.round(fill * 100)}
              {unit ?? "%"}
            </span>
          </div>
          <div style={{ width: "100%", height: "0.35em", background: borderColor }}>
            <div style={{ width: `${fill * 100}%`, height: "100%", background: accentColor }} />
          </div>
        </>
      );
      break;
    }
    case "counter":
      content = (
        <>
          {label && <div>{label}</div>}
          <strong
            style={{ color: accentColor, fontSize: "1.5em", fontVariantNumeric: "tabular-nums" }}
          >
            {Math.round(current)}
            {unit && ` ${unit}`}
          </strong>
        </>
      );
      break;
    case "choice_box": {
      const cursorVisible = Math.floor(elapsed / Math.max(1, fps * 0.32)) % 2 === 0;
      content = (
        <>
          {label && <strong>{label}</strong>}
          {options.map((option, index) => {
            const selected = index === selectedIndex;
            return (
              <div
                key={`${index}:${option}`}
                style={{
                  display: "flex",
                  gap: "0.45em",
                  color: selected ? accentColor : textColor,
                }}
              >
                <span
                  aria-hidden="true"
                  style={{
                    width: "1em",
                    flexShrink: 0,
                    opacity: selected && cursorVisible ? 1 : 0,
                  }}
                >
                  ▸
                </span>
                <span>{option}</span>
              </div>
            );
          })}
        </>
      );
      break;
    }
    case "status_badge":
      content = (
        <div style={{ display: "flex", alignItems: "center", gap: "0.5em" }}>
          <span
            aria-hidden="true"
            style={{
              width: "0.45em",
              height: "0.45em",
              flexShrink: 0,
              background: accentColor,
              borderRadius: "50%",
            }}
          />
          {label && <strong>{label}</strong>}
          {text && <span>{text}</span>}
        </div>
      );
      break;
    case "speech_box": {
      const speech = text ?? "";
      const words = Array.from(speech.matchAll(/\S+/g));
      const revealFrames = Math.max(
        1,
        Math.min((words.length - 1) * fps * 0.12, (endFrame ?? Infinity) - startFrame),
      );
      const wordIndex = Math.floor(clamp01(elapsed / revealFrames) * Math.max(0, words.length - 1));
      const word = words[wordIndex];
      const visibleLength = word ? word.index + word[0].length : speech.length;
      content = (
        <>
          {label && <strong style={{ color: accentColor }}>{label}</strong>}
          <div style={{ whiteSpace: "pre-wrap" }}>
            {speech.slice(0, visibleLength)}
            <span style={{ visibility: "hidden" }}>{speech.slice(visibleLength)}</span>
          </div>
        </>
      );
      break;
    }
  }

  return (
    <div
      style={{
        position: "absolute",
        ...hudPositions[position],
        display: "grid",
        gap: "0.35em",
        minWidth: kind === "gauge" ? "10em" : undefined,
        maxWidth: "60%",
        boxSizing: "border-box",
        overflowWrap: "anywhere",
        padding: "0.55em 0.8em",
        fontSize: size,
        lineHeight: 1.3,
        background: bgColor,
        color: textColor,
        border: `1px solid ${borderColor}`,
        ...hudVariants[variant],
        fontFamily: fontFamily ?? hudVariants[variant].fontFamily,
        transform: `translateY(${(1 - entry) * size * 0.45}px) scale(${0.92 + entry * 0.08})`,
        opacity: fadeIn * fadeOut,
        ...style,
      }}
    >
      {content}
    </div>
  );
}
