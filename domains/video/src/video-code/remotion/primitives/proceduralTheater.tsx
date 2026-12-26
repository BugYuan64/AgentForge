import { interpolatePath } from "@remotion/paths";
import { type CSSProperties, type ReactNode, useLayoutEffect, useMemo, useRef } from "react";
import { AbsoluteFill, Easing, interpolate, useCurrentFrame, useVideoConfig } from "remotion";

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
  const sc = zoom[0] + (zoom[1] - zoom[0]) * t;
  const rot = rotateDeg[0] + (rotateDeg[1] - rotateDeg[0]) * t;

  return (
    <AbsoluteFill style={{ overflow: "hidden", ...style }}>
      <AbsoluteFill
        style={{
          transformOrigin: `${focusX}% ${focusY}%`,
          transform: `translate(${tx.toFixed(2)}px, ${ty.toFixed(2)}px) scale(${sc.toFixed(4)}) rotate(${rot.toFixed(2)}deg)`,
        }}
      >
        {children}
      </AbsoluteFill>
    </AbsoluteFill>
  );
}
