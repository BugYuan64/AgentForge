import {
  type CSSProperties,
  type ReactNode,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { AbsoluteFill, Easing, interpolate, useCurrentFrame, useVideoConfig } from "remotion";
import type { UnifiedLookPreset } from "../../../shared/contracts/project.js";
import { useAudioEnergy, useBeatGrid, useBeatPulse } from "./index.js";

export type MvBuiltinShaderId =
  | "light-leak-warm"
  | "chromatic-hit"
  | "film-halation"
  | "bokeh-drift"
  | "radial-zoom-blur";

/** Compact WebGL 1.00 fragment shaders matching presets/shaders/*.glsl for live Remotion compositing. */
export const MV_BUILTIN_SHADERS: Record<MvBuiltinShaderId, string> = {
  "light-leak-warm": `precision highp float;
uniform vec2 u_resolution;
uniform float u_time;
uniform float u_progress;
uniform float u_beatEnergy;
void main() {
  vec2 uv = gl_FragCoord.xy / u_resolution;
  float sweep = 0.5 + 0.45 * sin(u_time * 0.72 + u_progress * 3.14159);
  float d1 = length((uv - vec2(sweep, 0.28 + 0.15 * cos(u_time * 0.5))) * vec2(1.0, 1.4));
  float d2 = length((uv - vec2(1.0 - sweep * 0.85, 0.78)) * vec2(1.15, 1.25));
  float pulse = 0.65 + 0.75 * u_beatEnergy;
  vec3 color = (vec3(1.0, 0.46, 0.14) * exp(-d1 * 3.2) * 0.78 + vec3(1.0, 0.82, 0.36) * exp(-d2 * 3.8) * 0.52) * pulse;
  gl_FragColor = vec4(clamp(color, 0.0, 1.0), clamp(length(color) * 0.85, 0.0, 0.92));
}`,
  "chromatic-hit": `precision highp float;
uniform vec2 u_resolution;
uniform float u_time;
uniform float u_progress;
uniform float u_beatEnergy;
void main() {
  vec2 uv = gl_FragCoord.xy / u_resolution;
  vec2 p = uv - 0.5;
  p.x *= u_resolution.x / max(u_resolution.y, 1.0);
  float r = length(p);
  float ringPos = 0.22 + 0.55 * fract(u_time * 0.6 + u_progress * 0.4);
  float ringR = exp(-abs(r - ringPos - 0.018 * u_beatEnergy) * 26.0);
  float ringG = exp(-abs(r - ringPos) * 28.0);
  float ringB = exp(-abs(r - ringPos + 0.018 * u_beatEnergy) * 26.0);
  float edge = smoothstep(0.32, 0.98, r);
  vec3 color = vec3(ringR, ringG * 0.88, ringB) * (0.28 + 0.85 * u_beatEnergy) + vec3(0.95 * edge * 0.35, 0.08 * edge, 0.98 * edge * 0.42) * u_beatEnergy;
  gl_FragColor = vec4(clamp(color, 0.0, 1.0), clamp((ringR + ringG + ringB) * 0.28 + edge * u_beatEnergy * 0.45, 0.0, 0.85));
}`,
  "film-halation": `precision highp float;
uniform vec2 u_resolution;
uniform float u_time;
uniform float u_progress;
uniform float u_beatEnergy;
void main() {
  vec2 uv = gl_FragCoord.xy / u_resolution;
  float breathe = 0.82 + 0.18 * sin(u_time * 1.4) + 0.35 * u_beatEnergy;
  float topGlow = exp(-pow(uv.y - 0.95, 2.0) * 14.0) * exp(-pow(uv.x - 0.5, 2.0) * 2.2);
  float sideLeft = exp(-pow(uv.x, 2.0) * 16.0);
  float sideRight = exp(-pow(uv.x - 1.0, 2.0) * 16.0);
  vec3 color = (vec3(1.0, 0.28, 0.12) * (sideLeft + sideRight) * 0.42 + vec3(1.0, 0.54, 0.24) * topGlow * 0.48) * breathe;
  gl_FragColor = vec4(clamp(color, 0.0, 1.0), clamp(length(color) * 0.72, 0.0, 0.75));
}`,
  "bokeh-drift": `precision highp float;
uniform vec2 u_resolution;
uniform float u_time;
uniform float u_progress;
uniform float u_beatEnergy;
float hash21(vec2 p) {
  vec3 q = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973));
  q += dot(q, q.yzx + 33.33);
  return fract((q.x + q.y) * q.z);
}
void main() {
  vec2 uv = gl_FragCoord.xy / u_resolution;
  float aspect = u_resolution.x / max(u_resolution.y, 1.0);
  vec3 color = vec3(0.0);
  for (int i = 0; i < 8; ++i) {
    float fi = float(i);
    float seed = hash21(vec2(fi * 1.7, fi * 3.1));
    vec2 center = vec2(fract(seed * 2.13 + u_time * (0.02 + 0.015 * seed)), fract(hash21(vec2(fi, 9.2)) + u_time * (0.03 + 0.02 * (1.0 - seed))));
    vec2 diff = uv - center;
    diff.x *= aspect;
    float radius = 0.045 + 0.055 * hash21(vec2(fi, 4.7)) + 0.014 * u_beatEnergy;
    float disc = smoothstep(radius, radius * 0.62, length(diff));
    vec3 tint = mix(vec3(1.0, 0.84, 0.46), vec3(0.45, 0.82, 1.0), hash21(vec2(fi, 14.3)));
    color += tint * disc * (0.16 + 0.18 * u_beatEnergy);
  }
  gl_FragColor = vec4(clamp(color, 0.0, 1.0), clamp(length(color) * 0.8, 0.0, 0.82));
}`,
  "radial-zoom-blur": `precision highp float;
uniform vec2 u_resolution;
uniform float u_time;
uniform float u_progress;
uniform float u_beatEnergy;
float hash11(float p) {
  p = fract(p * 0.1031);
  p *= p + 33.33;
  p *= p + p;
  return fract(p);
}
void main() {
  vec2 uv = gl_FragCoord.xy / u_resolution;
  vec2 p = uv - 0.5;
  p.x *= u_resolution.x / max(u_resolution.y, 1.0);
  float r = length(p);
  float spokes = floor((atan(p.y, p.x) + 3.1415926) * 26.0);
  float streak = smoothstep(0.66, 0.98, hash11(spokes + floor(u_time * 12.0))) * smoothstep(0.24, 0.88, r);
  float strength = streak * (0.18 + 0.82 * u_beatEnergy);
  vec3 color = mix(vec3(0.95, 0.97, 1.0), vec3(1.0, 0.82, 0.42), hash11(spokes * 1.9)) * strength;
  gl_FragColor = vec4(clamp(color, 0.0, 1.0), clamp(strength * 0.72, 0.0, 0.78));
}`,
};

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

export interface BeatImpactStackProps {
  children: ReactNode;
  enabled?: boolean;
  beatFrames?: number[];
  zoomPunch?: number;
  flashOpacity?: number;
  rgbSplitPx?: number;
  shakePx?: number;
  useAudioEnergy?: boolean;
  accentColor?: string;
  style?: CSSProperties;
}

/** Beat-reactive impact stack: zoom punch, bloom flash, chromatic edge split & micro-shake. */
export function BeatImpactStack({
  children,
  enabled = true,
  beatFrames,
  zoomPunch = 0.06,
  flashOpacity = 0.22,
  rgbSplitPx = 6,
  shakePx = 4,
  useAudioEnergy: readEnergy = true,
  accentColor = "#fff6e0",
  style,
}: BeatImpactStackProps) {
  const frame = useCurrentFrame();
  const grid = useBeatGrid();
  const fallbackPulse = useBeatPulse(undefined, 1);
  const energy = useAudioEnergy();

  if (!enabled) {
    return <AbsoluteFill style={style}>{children}</AbsoluteFill>;
  }

  const globalFrame = frame + (grid.shotOffsetFrame ?? 0);
  let impact = readEnergy ? Math.max(energy.beatPulse, energy.kick * 0.85) : fallbackPulse;
  if (beatFrames?.length) {
    let prev: number | undefined;
    for (const bf of beatFrames) {
      if (bf <= globalFrame) prev = bf;
      else break;
    }
    impact = prev !== undefined ? Math.exp(-(globalFrame - prev) * 0.45) : 0;
  }
  impact = clamp01(impact);

  const scale = 1 + zoomPunch * impact;
  const tx = Math.sin(globalFrame * 2.7) * shakePx * impact;
  const ty = Math.cos(globalFrame * 3.4) * shakePx * 0.7 * impact;
  const flash = clamp01(flashOpacity * impact * impact);
  const split = rgbSplitPx * impact;

  return (
    <AbsoluteFill style={{ overflow: "hidden", ...style }}>
      <AbsoluteFill
        style={{
          transform: `translate(${tx}px, ${ty}px) scale(${scale})`,
          transformOrigin: "center center",
        }}
      >
        {children}
      </AbsoluteFill>
      {split > 0.25 && (
        <AbsoluteFill
          aria-hidden
          style={{
            pointerEvents: "none",
            boxShadow: `inset ${split}px 0 ${split * 2.2}px rgba(255,48,96,0.36), inset ${-split}px 0 ${split * 2.2}px rgba(32,210,255,0.36)`,
            mixBlendMode: "screen",
          }}
        />
      )}
      {flash > 0.005 && (
        <AbsoluteFill
          aria-hidden
          style={{
            pointerEvents: "none",
            background: `radial-gradient(ellipse at 50% 45%, ${accentColor}, transparent 75%)`,
            opacity: flash,
            mixBlendMode: "screen",
          }}
        />
      )}
    </AbsoluteFill>
  );
}

export interface LayeredParallaxSceneProps {
  background?: ReactNode;
  midground?: ReactNode;
  foreground?: ReactNode;
  panX?: [number, number];
  panY?: [number, number];
  zoom?: [number, number];
  focusDepth?: [number, number];
  maxBlurPx?: number;
  rimGlowColor?: string;
  rimGlowOpacity?: number;
  children?: ReactNode;
}

/** 2.5D layered depth stage with parallax multipliers, dynamic rack-focus blur, and rim glow. */
export function LayeredParallaxScene({
  background,
  midground,
  foreground,
  panX = [-18, 18],
  panY = [0, 0],
  zoom = [1.02, 1.09],
  focusDepth = [1, 1],
  maxBlurPx = 6,
  rimGlowColor = "#ffd98c",
  rimGlowOpacity = 0.22,
  children,
}: LayeredParallaxSceneProps) {
  const frame = useCurrentFrame();
  const { durationInFrames } = useVideoConfig();
  const t = interpolate(frame, [0, Math.max(1, durationInFrames - 1)], [0, 1], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
    easing: Easing.inOut(Easing.cubic),
  });
  const baseX = panX[0] + (panX[1] - panX[0]) * t;
  const baseY = panY[0] + (panY[1] - panY[0]) * t;
  const baseZoom = zoom[0] + (zoom[1] - zoom[0]) * t;
  const currentFocus = focusDepth[0] + (focusDepth[1] - focusDepth[0]) * t;

  const layers: Array<{ key: string; node: ReactNode; factor: number; depth: number }> = [
    { key: "bg", node: background, factor: 0.35, depth: 0 },
    { key: "mg", node: midground, factor: 1.0, depth: 1 },
    { key: "fg", node: foreground, factor: 1.45, depth: 2 },
  ];

  return (
    <AbsoluteFill style={{ overflow: "hidden" }}>
      {layers.map(({ key, node, factor, depth }) => {
        if (!node) return null;
        const blur = Math.max(0, Math.abs(depth - currentFocus) * maxBlurPx * 0.55);
        const s = 1 + (baseZoom - 1) * factor;
        return (
          <AbsoluteFill
            key={key}
            style={{
              transform: `translate(${baseX * factor}px, ${baseY * factor}px) scale(${s})`,
              transformOrigin: "center center",
              ...(blur > 0.15 ? { filter: `blur(${blur.toFixed(2)}px)` } : {}),
            }}
          >
            {node}
          </AbsoluteFill>
        );
      })}
      {rimGlowOpacity > 0.01 && (
        <AbsoluteFill
          aria-hidden
          style={{
            pointerEvents: "none",
            background: `radial-gradient(ellipse 68% 42% at 50% 10%, ${rimGlowColor}, transparent 72%)`,
            opacity: rimGlowOpacity,
            mixBlendMode: "screen",
          }}
        />
      )}
      {children}
    </AbsoluteFill>
  );
}

export interface WebGLShaderLayerProps {
  preset?: MvBuiltinShaderId;
  fragmentSource?: string;
  opacity?: number;
  blendMode?: CSSProperties["mixBlendMode"];
  beatReactive?: boolean;
  speed?: number;
  style?: CSSProperties;
}

const VERT_SRC = `attribute vec2 a_pos; void main() { gl_Position = vec4(a_pos, 0.0, 1.0); }`;

/** Live beat-reactive WebGL 1.00 fragment shader overlay with deterministic CSS fallback. */
export function WebGLShaderLayer({
  preset = "light-leak-warm",
  fragmentSource,
  opacity = 0.55,
  blendMode = "screen",
  beatReactive = true,
  speed = 1,
  style,
}: WebGLShaderLayerProps) {
  const frame = useCurrentFrame();
  const { width, height, fps, durationInFrames } = useVideoConfig();
  const audio = useAudioEnergy();
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [webglFailed, setWebglFailed] = useState(false);

  const shaderCode = useMemo(
    () => fragmentSource ?? MV_BUILTIN_SHADERS[preset],
    [fragmentSource, preset],
  );
  const beatEnergy = beatReactive ? clamp01(Math.max(audio.beatPulse, audio.kick)) : 0;
  const uTime = (frame / fps) * speed;
  const uProgress = clamp01(frame / Math.max(1, durationInFrames - 1));
  const scaledW = Math.max(160, Math.round(width * 0.5));
  const scaledH = Math.max(90, Math.round(height * 0.5));

  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const gl = canvas.getContext("webgl", {
      alpha: true,
      antialias: false,
      premultipliedAlpha: false,
      preserveDrawingBuffer: true,
    });
    if (!gl) {
      setWebglFailed(true);
      return;
    }
    const compile = (type: number, source: string) => {
      const shader = gl.createShader(type);
      if (!shader) return null;
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
        gl.deleteShader(shader);
        return null;
      }
      return shader;
    };
    const vs = compile(gl.VERTEX_SHADER, VERT_SRC);
    const fs = compile(gl.FRAGMENT_SHADER, shaderCode);
    if (!vs || !fs) {
      if (vs) gl.deleteShader(vs);
      if (fs) gl.deleteShader(fs);
      setWebglFailed(true);
      return;
    }
    const prog = gl.createProgram();
    if (!prog) {
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      setWebglFailed(true);
      return;
    }
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      gl.deleteProgram(prog);
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      setWebglFailed(true);
      return;
    }

    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]),
      gl.STATIC_DRAW,
    );
    // biome-ignore lint/correctness/useHookAtTopLevel: WebGLRenderingContext.useProgram is not a React hook
    gl.useProgram(prog);
    const posLoc = gl.getAttribLocation(prog, "a_pos");
    gl.enableVertexAttribArray(posLoc);
    gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0);

    gl.viewport(0, 0, scaledW, scaledH);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    const uRes = gl.getUniformLocation(prog, "u_resolution");
    const uT = gl.getUniformLocation(prog, "u_time");
    const uP = gl.getUniformLocation(prog, "u_progress");
    const uB = gl.getUniformLocation(prog, "u_beatEnergy");
    if (uRes) gl.uniform2f(uRes, scaledW, scaledH);
    if (uT) gl.uniform1f(uT, uTime);
    if (uP) gl.uniform1f(uP, uProgress);
    if (uB) gl.uniform1f(uB, beatEnergy);
    gl.drawArrays(gl.TRIANGLES, 0, 6);

    return () => {
      gl.deleteBuffer(buf);
      gl.deleteProgram(prog);
      gl.deleteShader(vs);
      gl.deleteShader(fs);
    };
  }, [shaderCode, scaledW, scaledH, uTime, uProgress, beatEnergy]);

  if (webglFailed) {
    const cx = 50 + 28 * Math.sin(uTime * 0.8);
    const fallbackBg =
      preset === "chromatic-hit"
        ? `radial-gradient(circle at 50% 50%, transparent 45%, rgba(255,48,96,${0.25 * beatEnergy + 0.1}) 78%, rgba(56,192,255,${0.32 * beatEnergy + 0.12}) 100%)`
        : preset === "bokeh-drift"
          ? `radial-gradient(circle at ${cx}% 35%, rgba(255,214,120,0.42), transparent 28%), radial-gradient(circle at ${100 - cx}% 68%, rgba(110,208,255,0.34), transparent 32%)`
          : `radial-gradient(ellipse 64% 52% at ${cx}% 38%, rgba(255,148,58,${0.48 + 0.3 * beatEnergy}), transparent 72%)`;
    return (
      <AbsoluteFill
        aria-hidden
        style={{
          pointerEvents: "none",
          background: fallbackBg,
          opacity: clamp01(opacity),
          mixBlendMode: blendMode,
          ...style,
        }}
      />
    );
  }

  return (
    <canvas
      ref={canvasRef}
      width={scaledW}
      height={scaledH}
      aria-hidden
      style={{
        position: "absolute",
        inset: 0,
        width: "100%",
        height: "100%",
        pointerEvents: "none",
        opacity: clamp01(opacity),
        mixBlendMode: blendMode,
        ...style,
      }}
    />
  );
}

export interface KineticLyricStageProps {
  text: string;
  kicker?: string;
  startFrame?: number;
  endFrame?: number;
  fontFamily?: string;
  accentColor?: string;
  baseColor?: string;
  editCorrection?: {
    from: string;
    to: string;
    triggerOffsetFrames?: number;
    badge?: string;
  };
  forceMode?: "verse" | "pre_drop" | "drop";
  style?: CSSProperties;
}

/** Section-adaptive lyric choreography switching cleanly between verse, pre_drop, and drop styles. */
export function KineticLyricStage({
  text,
  kicker,
  startFrame = 0,
  endFrame,
  fontFamily,
  accentColor = "#ffd875",
  baseColor = "#faf7f0",
  editCorrection,
  forceMode,
  style,
}: KineticLyricStageProps) {
  const frame = useCurrentFrame();
  const { durationInFrames, width, height } = useVideoConfig();
  const audio = useAudioEnergy();
  const effectiveEnd = endFrame ?? durationInFrames;
  if (frame < startFrame || frame >= effectiveEnd) return null;

  const scale = Math.min(width, height) / 1080;
  const localFrame = frame - startFrame;
  const span = Math.max(1, effectiveEnd - startFrame);
  const progress = clamp01(localFrame / span);
  const mode: "verse" | "pre_drop" | "drop" =
    forceMode ??
    (audio.sectionRole === "pre_drop"
      ? "pre_drop"
      : audio.isDropWindow || audio.sectionRole === "cold_open"
        ? "drop"
        : "verse");
  const fadeIn = clamp01(localFrame / 5);
  const fadeOut = clamp01((effectiveEnd - frame) / 5);
  const alpha = Math.min(fadeIn, fadeOut);

  if (mode === "verse") {
    return (
      <AbsoluteFill
        style={{
          pointerEvents: "none",
          justifyContent: "flex-end",
          alignItems: "center",
          paddingBottom: 56 * scale,
          background:
            "linear-gradient(to top, rgba(8,10,18,0.68) 0%, rgba(8,10,18,0.18) 26%, transparent 48%)",
          opacity: alpha,
          ...style,
        }}
      >
        {kicker && (
          <div
            style={{
              fontFamily,
              fontSize: 22 * scale,
              color: accentColor,
              letterSpacing: "0.14em",
              marginBottom: 8 * scale,
              fontWeight: 600,
              textShadow: "0 2px 10px rgba(0,0,0,0.7)",
            }}
          >
            {kicker}
          </div>
        )}
        <div
          style={{
            fontFamily,
            fontSize: 44 * scale,
            fontWeight: 650,
            color: baseColor,
            letterSpacing: "0.04em",
            textShadow: "0 3px 16px rgba(0,0,0,0.9), 0 1px 3px rgba(0,0,0,0.95)",
            textAlign: "center",
            maxWidth: "86%",
          }}
        >
          {text}
        </div>
      </AbsoluteFill>
    );
  }

  if (mode === "pre_drop") {
    const trig = editCorrection?.triggerOffsetFrames ?? Math.floor(span * 0.4);
    const strikeP = clamp01((localFrame - trig) / 6);
    const popP = interpolate(localFrame - trig, [0, 7], [0, 1], {
      extrapolateLeft: "clamp",
      extrapolateRight: "clamp",
      easing: Easing.out(Easing.back(1.7)),
    });
    return (
      <AbsoluteFill
        style={{
          pointerEvents: "none",
          justifyContent: "center",
          alignItems: "center",
          background:
            "radial-gradient(ellipse 68% 44% at 50% 50%, rgba(8,10,18,0.52), rgba(8,10,18,0.08) 70%)",
          opacity: alpha,
          ...style,
        }}
      >
        <div
          style={{
            display: "flex",
            flexWrap: "wrap",
            alignItems: "center",
            justifyContent: "center",
            gap: 14 * scale,
            fontFamily,
            fontSize: 58 * scale,
            fontWeight: 800,
            color: baseColor,
            textShadow: "0 4px 20px rgba(0,0,0,0.85)",
          }}
        >
          <span>{text}</span>
          {editCorrection && (
            <span style={{ display: "inline-flex", alignItems: "center", gap: 12 * scale }}>
              <span style={{ position: "relative", opacity: 1 - strikeP * 0.4 }}>
                {editCorrection.from}
                <span
                  aria-hidden
                  style={{
                    position: "absolute",
                    left: -4 * scale,
                    top: "52%",
                    height: 6 * scale,
                    width: `${Math.round(strikeP * 108)}%`,
                    background: "#e83f44",
                    transform: "rotate(-7deg)",
                    transformOrigin: "left center",
                  }}
                />
              </span>
              {localFrame >= trig && (
                <span
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 8 * scale,
                    padding: `${4 * scale}px ${16 * scale}px`,
                    borderRadius: 10 * scale,
                    border: `2px solid ${accentColor}`,
                    background: "rgba(18,16,28,0.88)",
                    color: accentColor,
                    transform: `translateY(${(1 - popP) * -14 * scale}px) scale(${0.72 + 0.28 * popP})`,
                  }}
                >
                  {editCorrection.badge && (
                    <span style={{ fontSize: "0.52em", opacity: 0.85 }}>
                      {editCorrection.badge}
                    </span>
                  )}
                  <span>{editCorrection.to}</span>
                </span>
              )}
            </span>
          )}
        </div>
      </AbsoluteFill>
    );
  }

  // Drop / Chorus / Cold Open poster-scale karaoke bounce
  const bounce = 1 + 0.065 * Math.max(audio.beatPulse, audio.kick * 0.85);
  return (
    <AbsoluteFill
      style={{
        pointerEvents: "none",
        justifyContent: "flex-end",
        alignItems: "center",
        paddingBottom: 78 * scale,
        opacity: alpha,
        ...style,
      }}
    >
      <div
        style={{
          position: "relative",
          fontFamily,
          fontSize: 72 * scale,
          fontWeight: 900,
          letterSpacing: "0.05em",
          transform: `scale(${bounce})`,
          transformOrigin: "center bottom",
          textAlign: "center",
          maxWidth: "90%",
          filter: `drop-shadow(0 0 ${14 * scale}px ${accentColor}55)`,
        }}
      >
        <span
          style={{
            color: `${baseColor}b8`,
            WebkitTextStroke: `${2.2 * scale}px rgba(10,12,20,0.88)`,
            paintOrder: "stroke fill",
          }}
        >
          {text}
        </span>
        <span
          aria-hidden
          style={{
            position: "absolute",
            inset: 0,
            color: accentColor,
            clipPath: `inset(0 ${(1 - progress) * 100}% 0 0)`,
            WebkitTextStroke: `${2.2 * scale}px rgba(10,12,20,0.88)`,
            paintOrder: "stroke fill",
          }}
        >
          {text}
        </span>
      </div>
    </AbsoluteFill>
  );
}

export interface UnifiedLookLayerProps {
  preset?: UnifiedLookPreset;
  intensity?: number;
}

const LOOK_PRESET_CONFIG: Record<
  Exclude<UnifiedLookPreset, "none">,
  {
    tint: string;
    blend: CSSProperties["mixBlendMode"];
    grain: number;
    vignette: number;
    halation?: string;
  }
> = {
  film_warm: {
    tint: "linear-gradient(160deg, rgba(255,180,108,0.22), rgba(52,32,20,0.18))",
    blend: "soft-light",
    grain: 0.14,
    vignette: 0.36,
    halation: "rgba(255,122,64,0.22)",
  },
  cinema_noir: {
    tint: "linear-gradient(180deg, rgba(16,24,42,0.32), rgba(8,10,16,0.36))",
    blend: "multiply",
    grain: 0.18,
    vignette: 0.56,
  },
  dreamy_halation: {
    tint: "radial-gradient(ellipse at 50% 25%, rgba(255,196,176,0.26), rgba(88,68,140,0.16) 72%)",
    blend: "screen",
    grain: 0.1,
    vignette: 0.28,
    halation: "rgba(255,134,96,0.28)",
  },
  neon_cyber: {
    tint: "linear-gradient(125deg, rgba(0,224,255,0.22), rgba(255,44,148,0.2))",
    blend: "soft-light",
    grain: 0.12,
    vignette: 0.44,
    halation: "rgba(180,68,255,0.2)",
  },
  papercraft_grain: {
    tint: "linear-gradient(180deg, rgba(232,212,172,0.22), rgba(146,112,72,0.16))",
    blend: "multiply",
    grain: 0.24,
    vignette: 0.3,
  },
};

/** Cross-shot cohesive finishing pass blending mixed plates and code overlays into one optical medium. */
export function UnifiedLookLayer({ preset = "none", intensity = 0.65 }: UnifiedLookLayerProps) {
  const frame = useCurrentFrame();
  if (!preset || preset === "none") return null;
  const cfg = LOOK_PRESET_CONFIG[preset];
  const k = clamp01(intensity);
  const grainSeed = Math.floor(frame / 2) % 23;

  return (
    <AbsoluteFill aria-hidden style={{ pointerEvents: "none", zIndex: 40 }}>
      <AbsoluteFill style={{ background: cfg.tint, mixBlendMode: cfg.blend, opacity: k }} />
      {cfg.halation && (
        <AbsoluteFill
          style={{
            background: `radial-gradient(ellipse 92% 48% at 50% 0%, ${cfg.halation}, transparent 72%)`,
            mixBlendMode: "screen",
            opacity: k * 0.85,
          }}
        />
      )}
      <svg
        aria-hidden
        width="100%"
        height="100%"
        style={{ position: "absolute", inset: 0, opacity: cfg.grain * k, mixBlendMode: "overlay" }}
      >
        <defs>
          <filter id={`vc-look-grain-${preset}`}>
            <feTurbulence
              type="fractalNoise"
              baseFrequency={preset === "papercraft_grain" ? "0.72" : "0.9"}
              numOctaves="2"
              seed={grainSeed}
            />
            <feColorMatrix type="saturate" values="0" />
          </filter>
        </defs>
        <rect width="100%" height="100%" filter={`url(#vc-look-grain-${preset})`} />
      </svg>
      <AbsoluteFill
        style={{
          background: `radial-gradient(ellipse at 50% 50%, transparent 56%, rgba(4,6,12,${(cfg.vignette * k).toFixed(3)}) 100%)`,
        }}
      />
    </AbsoluteFill>
  );
}
