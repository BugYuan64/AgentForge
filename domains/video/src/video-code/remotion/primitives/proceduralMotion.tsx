import {
  type CSSProperties,
  type ReactNode,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  AbsoluteFill,
  Easing,
  interpolate,
  spring,
  useCurrentFrame,
  useVideoConfig,
} from "remotion";
import * as THREE from "three";
import { useAudioEnergy } from "./index.js";

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function hexToRgbVec3(hex: string): [number, number, number] {
  const clean = hex.replace("#", "").trim();
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) return [0.9, 0.72, 0.32];
  return [
    Number.parseInt(clean.slice(0, 2), 16) / 255,
    Number.parseInt(clean.slice(2, 4), 16) / 255,
    Number.parseInt(clean.slice(4, 6), 16) / 255,
  ];
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ============================================================================
// 1. Multi-Phase Internal Shot Choreography (`useShotPhases` / `BeatChoreographyStage`)
// ============================================================================

export type ShotPhaseEasing = "linear" | "ease_in" | "ease_out" | "ease_in_out" | "back_out";

export interface ShotPhaseSpec {
  id: string;
  startFraction: number;
  endFraction: number;
  easing?: ShotPhaseEasing;
}

export interface ShotPhaseItemState {
  active: boolean;
  entered: boolean;
  completed: boolean;
  progress: number;
  eased: number;
}

export interface ShotPhaseState {
  activeId: string;
  activeIndex: number;
  progress: number;
  phases: Record<string, ShotPhaseItemState>;
}

function applyPhaseEasing(t: number, easing: ShotPhaseEasing = "ease_in_out"): number {
  const x = clamp01(t);
  switch (easing) {
    case "linear":
      return x;
    case "ease_in":
      return Easing.in(Easing.cubic)(x);
    case "ease_out":
      return Easing.out(Easing.cubic)(x);
    case "back_out":
      return Easing.out(Easing.back(1.45))(x);
    case "ease_in_out":
      return Easing.inOut(Easing.cubic)(x);
  }
}

/**
 * Splits any shot (especially 5-10s narrative/breathing holds) into deterministic,
 * continuous internal choreography stages (e.g., enter -> develop -> climax -> exit).
 */
export function useShotPhases(phases: readonly ShotPhaseSpec[]): ShotPhaseState {
  const frame = useCurrentFrame();
  const { durationInFrames } = useVideoConfig();
  const progress = clamp01(frame / Math.max(1, durationInFrames - 1));
  const map: Record<string, ShotPhaseItemState> = {};
  let activeId = phases[0]?.id ?? "phase-0";
  let activeIndex = 0;

  for (let i = 0; i < phases.length; i++) {
    const spec = phases[i]!;
    const span = Math.max(0.0001, spec.endFraction - spec.startFraction);
    const localProgress = clamp01((progress - spec.startFraction) / span);
    const entered = progress >= spec.startFraction;
    const completed = progress >= spec.endFraction;
    const active =
      progress >= spec.startFraction &&
      (progress < spec.endFraction || (i === phases.length - 1 && progress <= 1));
    if (active) {
      activeId = spec.id;
      activeIndex = i;
    }
    map[spec.id] = {
      active,
      entered,
      completed,
      progress: localProgress,
      eased: applyPhaseEasing(localProgress, spec.easing),
    };
  }

  return { activeId, activeIndex, progress, phases: map };
}

export interface BeatChoreographyStageProps {
  phases: readonly ShotPhaseSpec[];
  children: (state: ShotPhaseState) => ReactNode;
  style?: CSSProperties;
}

export function BeatChoreographyStage({ phases, children, style }: BeatChoreographyStageProps) {
  const state = useShotPhases(phases);
  return <AbsoluteFill style={style}>{children(state)}</AbsoluteFill>;
}

// ============================================================================
// 2. Full-Frame Opaque Generative WebGL Worlds (`GenerativeWorldShader`)
// ============================================================================

export type GenerativeWorldShaderId =
  | "aurora-silk-flow"
  | "raymarch-prism-tunnel"
  | "audio-ripple-moire"
  | "liquid-gold-marble"
  | "starfield-nebula-warp"
  | "editorial-halftone-wave";

const GEN_VERT = `attribute vec2 a_pos; void main() { gl_Position = vec4(a_pos, 0.0, 1.0); }`;

export const GENERATIVE_WORLD_SHADERS: Record<GenerativeWorldShaderId, string> = {
  "aurora-silk-flow": `precision highp float;
uniform vec2 u_resolution;
uniform float u_time;
uniform float u_progress;
uniform float u_beatEnergy;
uniform float u_kick;
uniform float u_vocal;
uniform float u_hihat;
uniform vec3 u_colorA;
uniform vec3 u_colorB;
uniform vec3 u_colorC;
void main() {
  vec2 uv = gl_FragCoord.xy / u_resolution;
  vec2 p = uv * 2.0 - 1.0;
  p.x *= u_resolution.x / max(u_resolution.y, 1.0);
  float t = u_time * 0.55;
  float ribbon1 = sin(p.x * 2.4 + t + sin(p.y * 2.8 - t * 0.7)) * 0.5 + 0.5;
  float ribbon2 = cos(p.y * 3.1 - t * 1.1 + sin(p.x * 2.0 + u_progress * 3.14)) * 0.5 + 0.5;
  float fold = smoothstep(0.18, 0.92, ribbon1 * 0.62 + ribbon2 * 0.48);
  float crest = pow(max(0.0, 1.0 - abs(p.y - (ribbon1 - 0.5) * 0.95)), 4.0) * (0.45 + 0.75 * u_beatEnergy);
  vec3 col = mix(u_colorA * 0.55, u_colorB, fold * 0.82);
  col = mix(col, u_colorC, clamp(crest + ribbon2 * 0.28 * u_vocal, 0.0, 1.0));
  float vig = 1.0 - 0.34 * dot(p * 0.52, p * 0.52);
  gl_FragColor = vec4(clamp(col * vig, 0.0, 1.0), 1.0);
}`,
  "raymarch-prism-tunnel": `precision highp float;
uniform vec2 u_resolution;
uniform float u_time;
uniform float u_progress;
uniform float u_beatEnergy;
uniform float u_kick;
uniform float u_vocal;
uniform float u_hihat;
uniform vec3 u_colorA;
uniform vec3 u_colorB;
uniform vec3 u_colorC;
void main() {
  vec2 uv = gl_FragCoord.xy / u_resolution;
  vec2 p = uv * 2.0 - 1.0;
  p.x *= u_resolution.x / max(u_resolution.y, 1.0);
  float a = atan(p.y, p.x);
  float r = max(length(p), 0.025);
  float depth = 0.62 / r + u_time * (1.2 + 0.45 * u_kick) + u_progress * 2.0;
  float sides = 6.0;
  float poly = cos(floor(0.5 + a / (6.28318 / sides)) * (6.28318 / sides) - a) * r;
  float rings = abs(fract(depth * 0.65) - 0.5);
  float wire = smoothstep(0.06, 0.012, rings) * smoothstep(0.06, 0.45, r);
  float facets = 0.5 + 0.5 * sin(a * sides + depth * 1.4);
  vec3 col = mix(u_colorA * 0.38, u_colorB * 0.85, facets * smoothstep(1.3, 0.15, poly));
  col += u_colorC * wire * (0.7 + 0.85 * u_beatEnergy);
  col += u_colorC * exp(-r * 3.8) * (0.35 + 0.65 * u_kick);
  gl_FragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}`,
  "audio-ripple-moire": `precision highp float;
uniform vec2 u_resolution;
uniform float u_time;
uniform float u_progress;
uniform float u_beatEnergy;
uniform float u_kick;
uniform float u_vocal;
uniform float u_hihat;
uniform vec3 u_colorA;
uniform vec3 u_colorB;
uniform vec3 u_colorC;
void main() {
  vec2 uv = gl_FragCoord.xy / u_resolution;
  vec2 p = uv * 2.0 - 1.0;
  p.x *= u_resolution.x / max(u_resolution.y, 1.0);
  vec2 c1 = vec2(sin(u_time * 0.7) * 0.42, cos(u_time * 0.5) * 0.25);
  vec2 c2 = -c1 * 0.85;
  float w1 = sin(length(p - c1) * (18.0 + 6.0 * u_kick) - u_time * 3.6);
  float w2 = sin(length(p - c2) * (16.0 + 5.0 * u_vocal) - u_time * 3.1 + 1.5);
  float inter = 0.5 + 0.5 * (w1 * w2);
  float contour = smoothstep(0.72, 0.96, inter);
  vec3 col = mix(u_colorA * 0.45, u_colorB * 0.9, inter * 0.72);
  col = mix(col, u_colorC, contour * (0.65 + 0.45 * u_beatEnergy));
  gl_FragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}`,
  "liquid-gold-marble": `precision highp float;
uniform vec2 u_resolution;
uniform float u_time;
uniform float u_progress;
uniform float u_beatEnergy;
uniform float u_kick;
uniform float u_vocal;
uniform float u_hihat;
uniform vec3 u_colorA;
uniform vec3 u_colorB;
uniform vec3 u_colorC;
void main() {
  vec2 uv = gl_FragCoord.xy / u_resolution;
  vec2 p = uv * 2.0 - 1.0;
  p.x *= u_resolution.x / max(u_resolution.y, 1.0);
  float t = u_time * 0.45;
  for (int i = 1; i < 5; ++i) {
    float fi = float(i);
    p.x += (0.32 / fi) * sin(fi * 2.2 * p.y + t + u_progress * 2.0);
    p.y += (0.32 / fi) * cos(fi * 2.0 * p.x - t * 0.85);
  }
  float vein = abs(sin(p.x * 3.2 + p.y * 2.4));
  float seam = pow(1.0 - vein, 5.5) * (0.72 + 0.65 * u_beatEnergy);
  float body = 0.5 + 0.5 * cos(p.x * 1.6 - p.y * 1.4);
  vec3 col = mix(u_colorA * 0.42, u_colorB * 0.78, body);
  col = mix(col, u_colorC, clamp(seam, 0.0, 1.0));
  gl_FragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}`,
  "starfield-nebula-warp": `precision highp float;
uniform vec2 u_resolution;
uniform float u_time;
uniform float u_progress;
uniform float u_beatEnergy;
uniform float u_kick;
uniform float u_vocal;
uniform float u_hihat;
uniform vec3 u_colorA;
uniform vec3 u_colorB;
uniform vec3 u_colorC;
float hash21(vec2 p) {
  vec3 q = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973));
  q += dot(q, q.yzx + 33.33);
  return fract((q.x + q.y) * q.z);
}
void main() {
  vec2 uv = gl_FragCoord.xy / u_resolution;
  vec2 p = uv * 2.0 - 1.0;
  p.x *= u_resolution.x / max(u_resolution.y, 1.0);
  float cloud = 0.5 + 0.5 * sin(p.x * 2.2 + u_time * 0.4) * cos(p.y * 2.6 - u_time * 0.35);
  vec3 col = mix(u_colorA * 0.35, u_colorB * 0.75, cloud * smoothstep(1.5, 0.1, length(p)));
  for (int layer = 0; layer < 3; ++layer) {
    float fl = float(layer) + 1.0;
    vec2 g = p * (3.5 * fl) + vec2(u_time * 0.18 * fl, u_progress * 1.2 * fl);
    vec2 id = floor(g);
    vec2 gv = fract(g) - 0.5;
    float h = hash21(id + fl * 17.3);
    vec2 off = vec2(h - 0.5, fract(h * 19.7) - 0.5) * 0.62;
    float d = length(gv - off);
    float star = smoothstep(0.085, 0.008, d) * (0.55 + 0.7 * u_hihat + 0.4 * sin(u_time * 3.0 + h * 12.0));
    col += mix(u_colorC, vec3(1.0), 0.5) * star * (0.45 / fl);
  }
  col += u_colorC * exp(-length(p) * 2.4) * (0.2 + 0.45 * u_beatEnergy);
  gl_FragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}`,
  "editorial-halftone-wave": `precision highp float;
uniform vec2 u_resolution;
uniform float u_time;
uniform float u_progress;
uniform float u_beatEnergy;
uniform float u_kick;
uniform float u_vocal;
uniform float u_hihat;
uniform vec3 u_colorA;
uniform vec3 u_colorB;
uniform vec3 u_colorC;
void main() {
  vec2 uv = gl_FragCoord.xy / u_resolution;
  vec2 grid = uv * vec2(46.0, 26.0);
  vec2 cell = fract(grid) - 0.5;
  vec2 cid = floor(grid) / vec2(46.0, 26.0);
  float wave = 0.5 + 0.5 * sin(cid.x * 8.5 - u_time * 2.2 + cos(cid.y * 5.2 + u_progress * 4.0));
  float rad = 0.12 + 0.28 * wave * (0.75 + 0.45 * u_beatEnergy);
  float dotMask = smoothstep(rad + 0.05, rad - 0.04, length(cell));
  vec3 bg = mix(u_colorA, u_colorB * 0.45, cid.y);
  vec3 ink = mix(u_colorB, u_colorC, wave);
  vec3 col = mix(bg, ink, dotMask * 0.88);
  gl_FragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}`,
};

export interface GenerativeWorldShaderProps {
  preset?: GenerativeWorldShaderId;
  fragmentSource?: string;
  palette?: [string, string, string];
  speed?: number;
  beatReactive?: boolean;
  scaleFactor?: number;
  style?: CSSProperties;
}

/** Full-frame opaque generative WebGL world canvas (primary visual surface for pure-code motion design). */
export function GenerativeWorldShader({
  preset = "aurora-silk-flow",
  fragmentSource,
  palette = ["#0B1020", "#D4AF37", "#E85D4A"],
  speed = 1,
  beatReactive = true,
  scaleFactor = 0.65,
  style,
}: GenerativeWorldShaderProps) {
  const frame = useCurrentFrame();
  const { width, height, fps, durationInFrames } = useVideoConfig();
  const audio = useAudioEnergy();
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const resources = useRef<{
    gl: WebGLRenderingContext;
    prog: WebGLProgram;
    vs: WebGLShader;
    fs: WebGLShader;
    buf: WebGLBuffer;
    uRes: WebGLUniformLocation | null;
    uT: WebGLUniformLocation | null;
    uP: WebGLUniformLocation | null;
    uB: WebGLUniformLocation | null;
    uKick: WebGLUniformLocation | null;
    uVocal: WebGLUniformLocation | null;
    uHihat: WebGLUniformLocation | null;
    uColorA: WebGLUniformLocation | null;
    uColorB: WebGLUniformLocation | null;
    uColorC: WebGLUniformLocation | null;
  } | null>(null);
  const [failedShaderCode, setFailedShaderCode] = useState<string | null>(null);

  const shaderCode = useMemo(
    () => fragmentSource ?? GENERATIVE_WORLD_SHADERS[preset],
    [fragmentSource, preset],
  );
  const rgbA = useMemo(() => hexToRgbVec3(palette[0]), [palette]);
  const rgbB = useMemo(() => hexToRgbVec3(palette[1]), [palette]);
  const rgbC = useMemo(() => hexToRgbVec3(palette[2]), [palette]);

  const webglFailed = failedShaderCode === shaderCode;
  const beatEnergy = beatReactive ? clamp01(Math.max(audio.beatPulse, audio.kick)) : 0;
  const kick = beatReactive ? clamp01(audio.kick) : 0;
  const vocal = beatReactive ? clamp01(audio.vocal) : 0;
  const hihat = beatReactive ? clamp01(audio.hihat) : 0;
  const uTime = (frame / fps) * speed;
  const uProgress = clamp01(frame / Math.max(1, durationInFrames - 1));
  const factor = Math.max(0.25, Math.min(1, scaleFactor));
  const scaledW = Math.max(240, Math.round(width * factor));
  const scaledH = Math.max(135, Math.round(height * factor));

  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const gl = canvas.getContext("webgl", {
      alpha: false,
      antialias: false,
      preserveDrawingBuffer: true,
    });
    if (!gl) {
      setFailedShaderCode(shaderCode);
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
    const vs = compile(gl.VERTEX_SHADER, GEN_VERT);
    const fs = compile(gl.FRAGMENT_SHADER, shaderCode);
    if (!vs || !fs) {
      if (vs) gl.deleteShader(vs);
      if (fs) gl.deleteShader(fs);
      setFailedShaderCode(shaderCode);
      return;
    }
    const prog = gl.createProgram();
    if (!prog) {
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      setFailedShaderCode(shaderCode);
      return;
    }
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      gl.deleteProgram(prog);
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      setFailedShaderCode(shaderCode);
      return;
    }

    const buf = gl.createBuffer();
    if (!buf) {
      gl.deleteProgram(prog);
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      setFailedShaderCode(shaderCode);
      return;
    }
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

    resources.current = {
      gl,
      prog,
      vs,
      fs,
      buf,
      uRes: gl.getUniformLocation(prog, "u_resolution"),
      uT: gl.getUniformLocation(prog, "u_time"),
      uP: gl.getUniformLocation(prog, "u_progress"),
      uB: gl.getUniformLocation(prog, "u_beatEnergy"),
      uKick: gl.getUniformLocation(prog, "u_kick"),
      uVocal: gl.getUniformLocation(prog, "u_vocal"),
      uHihat: gl.getUniformLocation(prog, "u_hihat"),
      uColorA: gl.getUniformLocation(prog, "u_colorA"),
      uColorB: gl.getUniformLocation(prog, "u_colorB"),
      uColorC: gl.getUniformLocation(prog, "u_colorC"),
    };
    setFailedShaderCode(null);

    return () => {
      resources.current = null;
      gl.deleteBuffer(buf);
      gl.deleteProgram(prog);
      gl.deleteShader(vs);
      gl.deleteShader(fs);
    };
  }, [shaderCode]);

  // A shader change replaces the cached resources even when the frame is unchanged.
  // biome-ignore lint/correctness/useExhaustiveDependencies: shaderCode invalidates the WebGL resources
  useLayoutEffect(() => {
    if (!resources.current) return;
    const { gl, prog, buf, uRes, uT, uP, uB, uKick, uVocal, uHihat, uColorA, uColorB, uColorC } =
      resources.current;
    // biome-ignore lint/correctness/useHookAtTopLevel: WebGLRenderingContext.useProgram is not a React hook
    gl.useProgram(prog);
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.viewport(0, 0, scaledW, scaledH);
    gl.uniform2f(uRes, scaledW, scaledH);
    gl.uniform1f(uT, uTime);
    gl.uniform1f(uP, uProgress);
    gl.uniform1f(uB, beatEnergy);
    gl.uniform1f(uKick, kick);
    gl.uniform1f(uVocal, vocal);
    gl.uniform1f(uHihat, hihat);
    gl.uniform3f(uColorA, ...rgbA);
    gl.uniform3f(uColorB, ...rgbB);
    gl.uniform3f(uColorC, ...rgbC);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
  }, [
    scaledW,
    scaledH,
    uTime,
    uProgress,
    beatEnergy,
    shaderCode,
    kick,
    vocal,
    hihat,
    rgbA,
    rgbB,
    rgbC,
  ]);

  if (webglFailed) {
    const shiftX = 50 + Math.sin(uTime * 0.9) * 26;
    const shiftY = 48 + Math.cos(uTime * 0.7) * 22;
    return (
      <AbsoluteFill
        style={{
          background: `radial-gradient(ellipse 72% 58% at ${shiftX}% ${shiftY}%, ${palette[1]}88, transparent 68%), radial-gradient(ellipse 64% 52% at ${100 - shiftX}% ${100 - shiftY}%, ${palette[2]}66, transparent 65%), linear-gradient(135deg, ${palette[0]}, #060812)`,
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
// 3. Deterministic Canvas 2D Generative Stage (`ProceduralCanvasStage`)
// ============================================================================

export type ProceduralCanvasPreset =
  | "flow_ribbons"
  | "audio_spectrum_ring"
  | "constellation_network"
  | "kinetic_particles";

export interface ProceduralCanvasDrawState {
  frame: number;
  fps: number;
  width: number;
  height: number;
  progress: number;
  timeSec: number;
  kick: number;
  vocal: number;
  hihat: number;
  beatPulse: number;
  palette: [string, string, string];
  seed: number;
}

export interface ProceduralCanvasStageProps {
  preset?: ProceduralCanvasPreset;
  palette?: [string, string, string];
  density?: number;
  seed?: number;
  speed?: number;
  backgroundColor?: string;
  draw?: (ctx: CanvasRenderingContext2D, state: ProceduralCanvasDrawState) => void;
  opacity?: number;
  style?: CSSProperties;
}

function drawCanvasPreset(
  ctx: CanvasRenderingContext2D,
  preset: ProceduralCanvasPreset,
  state: ProceduralCanvasDrawState,
  density: number,
  speed: number,
): void {
  const { width, height, timeSec, kick, vocal, hihat, beatPulse, palette, seed } = state;
  const rng = mulberry32(seed * 9973 + 17);
  const t = timeSec * speed;
  const energy = Math.max(beatPulse, kick * 0.9);
  const cx = width * 0.5;
  const cy = height * 0.5;
  const scale = Math.min(width, height) / 1080;

  if (preset === "flow_ribbons") {
    const count = Math.max(6, Math.round(14 * density));
    for (let i = 0; i < count; i++) {
      const yBase = (height / (count + 1)) * (i + 1);
      const phase = rng() * Math.PI * 2;
      const amp = (28 + rng() * 56) * scale * (0.8 + 0.55 * energy);
      const freq = 0.0022 + rng() * 0.0025;
      ctx.beginPath();
      for (let x = 0; x <= width; x += 24) {
        const y =
          yBase +
          Math.sin(x * freq + t * (1.2 + (i % 3) * 0.35) + phase) * amp +
          Math.cos(x * freq * 1.9 - t * 0.8 + i) * (amp * 0.35);
        if (x === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.strokeStyle = i % 3 === 0 ? palette[2] : i % 2 === 0 ? palette[1] : palette[0];
      ctx.globalAlpha = 0.25 + (i % 4) * 0.14 + 0.15 * vocal;
      ctx.lineWidth = (1.6 + (i % 3) * 1.2 + energy * 1.4) * scale;
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
    return;
  }

  if (preset === "audio_spectrum_ring") {
    const bars = Math.max(24, Math.round(64 * density));
    const baseRadius = 210 * scale * (1 + 0.08 * energy);
    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(t * 0.22);
    for (let i = 0; i < bars; i++) {
      const angle = (i / bars) * Math.PI * 2;
      const wave =
        0.35 +
        0.65 *
          Math.abs(Math.sin(angle * 3 + t * 2.4) * 0.55 + Math.cos(angle * 7 - t * 3.1) * 0.45);
      const len = (36 + wave * 155 * (0.65 + 0.85 * energy + 0.35 * hihat)) * scale;
      const x0 = Math.cos(angle) * baseRadius;
      const y0 = Math.sin(angle) * baseRadius;
      const x1 = Math.cos(angle) * (baseRadius + len);
      const y1 = Math.sin(angle) * (baseRadius + len);
      ctx.beginPath();
      ctx.moveTo(x0, y0);
      ctx.lineTo(x1, y1);
      ctx.strokeStyle = i % 4 === 0 ? palette[2] : palette[1];
      ctx.globalAlpha = 0.55 + 0.4 * wave;
      ctx.lineWidth = Math.max(2, 4.2 * scale);
      ctx.lineCap = "round";
      ctx.stroke();
    }
    ctx.beginPath();
    ctx.arc(0, 0, baseRadius * 0.84, 0, Math.PI * 2);
    ctx.strokeStyle = palette[1];
    ctx.globalAlpha = 0.38;
    ctx.lineWidth = 2 * scale;
    ctx.stroke();
    ctx.restore();
    ctx.globalAlpha = 1;
    return;
  }

  if (preset === "constellation_network") {
    const nodeCount = Math.max(16, Math.round(42 * density));
    const nodes: Array<{ x: number; y: number; r: number }> = [];
    for (let i = 0; i < nodeCount; i++) {
      const bx = rng() * width;
      const by = rng() * height;
      const vx = (rng() - 0.5) * 90 * scale;
      const vy = (rng() - 0.5) * 90 * scale;
      const x = (((bx + vx * t + Math.sin(t + i) * 28 * scale) % width) + width) % width;
      const y = (((by + vy * t + Math.cos(t * 0.8 + i) * 28 * scale) % height) + height) % height;
      nodes.push({ x, y, r: (2.6 + rng() * 3.8 + energy * 2.4) * scale });
    }
    const maxDist = 240 * scale;
    for (let i = 0; i < nodes.length; i++) {
      for (let j = i + 1; j < nodes.length; j++) {
        const dx = nodes[i]!.x - nodes[j]!.x;
        const dy = nodes[i]!.y - nodes[j]!.y;
        const dist = Math.hypot(dx, dy);
        if (dist > maxDist) continue;
        ctx.beginPath();
        ctx.moveTo(nodes[i]!.x, nodes[i]!.y);
        ctx.lineTo(nodes[j]!.x, nodes[j]!.y);
        ctx.strokeStyle = palette[1];
        ctx.globalAlpha = (1 - dist / maxDist) * (0.42 + 0.35 * vocal);
        ctx.lineWidth = 1.4 * scale;
        ctx.stroke();
      }
    }
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i]!;
      ctx.beginPath();
      ctx.arc(n.x, n.y, n.r, 0, Math.PI * 2);
      ctx.fillStyle = i % 5 === 0 ? palette[2] : palette[1];
      ctx.globalAlpha = 0.85;
      ctx.fill();
    }
    ctx.globalAlpha = 1;
    return;
  }

  // kinetic_particles
  const pCount = Math.max(24, Math.round(96 * density));
  for (let i = 0; i < pCount; i++) {
    const orbitR = (80 + rng() * 480) * scale * (1 + 0.14 * energy);
    const baseAngle = rng() * Math.PI * 2;
    const angularSpeed = (0.25 + rng() * 0.85) * (i % 2 === 0 ? 1 : -1);
    const angle = baseAngle + t * angularSpeed;
    const x = cx + Math.cos(angle) * orbitR * 1.35;
    const y = cy + Math.sin(angle * 1.15) * orbitR * 0.78;
    const r = (2.2 + rng() * 5.8) * scale * (1 + 0.35 * beatPulse);
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fillStyle = i % 3 === 0 ? palette[2] : palette[1];
    ctx.globalAlpha = 0.3 + 0.6 * rng();
    ctx.fill();
  }
  ctx.globalAlpha = 1;
}

/** Deterministic frame-driven Canvas 2D motion stage for flow fields, audio spectra, and particle choreography. */
export function ProceduralCanvasStage({
  preset = "flow_ribbons",
  palette = ["#0D111A", "#F4C95D", "#4EE2EC"],
  density = 1,
  seed = 7,
  speed = 1,
  backgroundColor,
  draw,
  opacity = 1,
  style,
}: ProceduralCanvasStageProps) {
  const frame = useCurrentFrame();
  const { width, height, fps, durationInFrames } = useVideoConfig();
  const audio = useAudioEnergy();
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const progress = clamp01(frame / Math.max(1, durationInFrames - 1));
  const timeSec = frame / fps;

  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.clearRect(0, 0, width, height);
    if (backgroundColor) {
      ctx.fillStyle = backgroundColor;
      ctx.fillRect(0, 0, width, height);
    }
    const state: ProceduralCanvasDrawState = {
      frame,
      fps,
      width,
      height,
      progress,
      timeSec,
      kick: clamp01(audio.kick),
      vocal: clamp01(audio.vocal),
      hihat: clamp01(audio.hihat),
      beatPulse: clamp01(audio.beatPulse),
      palette,
      seed,
    };
    if (draw) draw(ctx, state);
    else drawCanvasPreset(ctx, preset, state, density, speed);
  }, [
    frame,
    fps,
    width,
    height,
    progress,
    timeSec,
    audio.kick,
    audio.vocal,
    audio.hihat,
    audio.beatPulse,
    palette,
    seed,
    density,
    speed,
    backgroundColor,
    preset,
    draw,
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
        opacity: clamp01(opacity),
        ...style,
      }}
    />
  );
}

// ============================================================================
// 4. SVG Geometric Shape Morphing & Staggered Path Draw (`MorphingVectorStage`)
// ============================================================================

export type MorphShapeKind =
  | "circle"
  | "triangle"
  | "diamond"
  | "hexagon"
  | "star"
  | "wave_ring"
  | "prism_frame";

const MORPH_VERTICES = 48;

function sampleRegularPolygon(sides: number, rotationRad = -Math.PI / 2): Array<[number, number]> {
  const corners: Array<[number, number]> = [];
  for (let i = 0; i < sides; i++) {
    const a = rotationRad + (i / sides) * Math.PI * 2;
    corners.push([Math.cos(a), Math.sin(a)]);
  }
  const pts: Array<[number, number]> = [];
  for (let i = 0; i < MORPH_VERTICES; i++) {
    const pos = (i / MORPH_VERTICES) * sides;
    const seg = Math.floor(pos) % sides;
    const frac = pos - Math.floor(pos);
    const a = corners[seg]!;
    const b = corners[(seg + 1) % sides]!;
    pts.push([a[0] + (b[0] - a[0]) * frac, a[1] + (b[1] - a[1]) * frac]);
  }
  return pts;
}

function buildShapeVertices(kind: MorphShapeKind): Array<[number, number]> {
  switch (kind) {
    case "circle":
      return Array.from({ length: MORPH_VERTICES }, (_, i) => {
        const a = -Math.PI / 2 + (i / MORPH_VERTICES) * Math.PI * 2;
        return [Math.cos(a), Math.sin(a)] as [number, number];
      });
    case "triangle":
      return sampleRegularPolygon(3);
    case "diamond":
      return sampleRegularPolygon(4, 0);
    case "hexagon":
      return sampleRegularPolygon(6);
    case "prism_frame":
      return sampleRegularPolygon(4, Math.PI / 4).map(([x, y]) => [x * 1.25, y * 0.78]);
    case "star": {
      const spikes = 12;
      const pts: Array<[number, number]> = [];
      for (let i = 0; i < MORPH_VERTICES; i++) {
        const pos = (i / MORPH_VERTICES) * spikes;
        const idx = Math.floor(pos) % spikes;
        const frac = pos - Math.floor(pos);
        const r0 = idx % 2 === 0 ? 1.0 : 0.46;
        const r1 = (idx + 1) % 2 === 0 ? 1.0 : 0.46;
        const a0 = -Math.PI / 2 + (idx / spikes) * Math.PI * 2;
        const a1 = -Math.PI / 2 + ((idx + 1) / spikes) * Math.PI * 2;
        const p0: [number, number] = [Math.cos(a0) * r0, Math.sin(a0) * r0];
        const p1: [number, number] = [Math.cos(a1) * r1, Math.sin(a1) * r1];
        pts.push([p0[0] + (p1[0] - p0[0]) * frac, p0[1] + (p1[1] - p0[1]) * frac]);
      }
      return pts;
    }
    case "wave_ring":
      return Array.from({ length: MORPH_VERTICES }, (_, i) => {
        const a = -Math.PI / 2 + (i / MORPH_VERTICES) * Math.PI * 2;
        const r = 0.86 + 0.18 * Math.sin(a * 8);
        return [Math.cos(a) * r, Math.sin(a) * r] as [number, number];
      });
  }
}

export interface MorphingVectorStageProps {
  shapes?: MorphShapeKind[];
  strokePaths?: string[];
  strokeColor?: string;
  fillColor?: string;
  glowColor?: string;
  strokeWidth?: number;
  echoRings?: number;
  beatReactive?: boolean;
  rotateDeg?: [number, number];
  scaleRange?: [number, number];
  style?: CSSProperties;
}

/** Smooth SVG geometric shape morphing + concentric echo rings + staggered path choreography. */
export function MorphingVectorStage({
  shapes = ["circle", "hexagon", "star", "prism_frame"],
  strokePaths = [],
  strokeColor = "#F4C95D",
  fillColor = "rgba(244, 201, 93, 0.08)",
  glowColor = "#F4C95D",
  strokeWidth = 3.5,
  echoRings = 3,
  beatReactive = true,
  rotateDeg = [0, 75],
  scaleRange = [0.85, 1.08],
  style,
}: MorphingVectorStageProps) {
  const frame = useCurrentFrame();
  const { durationInFrames, width, height } = useVideoConfig();
  const audio = useAudioEnergy();
  const progress = clamp01(frame / Math.max(1, durationInFrames - 1));
  const energy = beatReactive ? clamp01(Math.max(audio.beatPulse, audio.kick)) : 0;

  const shapeSets = useMemo(
    () =>
      (shapes.length > 0 ? shapes : (["circle", "hexagon"] as MorphShapeKind[])).map(
        buildShapeVertices,
      ),
    [shapes],
  );
  const segCount = Math.max(1, shapeSets.length - 1);
  const scaledPos = progress * segCount;
  const segIdx = Math.min(segCount - 1, Math.floor(scaledPos));
  const localT = Easing.inOut(Easing.cubic)(clamp01(scaledPos - segIdx));
  const fromPts = shapeSets[segIdx]!;
  const toPts = shapeSets[Math.min(shapeSets.length - 1, segIdx + 1)]!;

  const cx = width * 0.5;
  const cy = height * 0.5;
  const radius = Math.min(width, height) * 0.27;
  const rot = rotateDeg[0] + (rotateDeg[1] - rotateDeg[0]) * progress;
  const baseScale = scaleRange[0] + (scaleRange[1] - scaleRange[0]) * progress + energy * 0.075;

  const polygonPoints = fromPts
    .map(([x0, y0], idx) => {
      const [x1, y1] = toPts[idx]!;
      const x = cx + (x0 + (x1 - x0) * localT) * radius;
      const y = cy + (y0 + (y1 - y0) * localT) * radius;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");

  return (
    <AbsoluteFill style={{ pointerEvents: "none", ...style }}>
      <svg aria-hidden width={width} height={height} viewBox={`0 0 ${width} ${height}`}>
        <g
          transform={`translate(${cx} ${cy}) rotate(${rot.toFixed(2)}) scale(${baseScale.toFixed(3)}) translate(${-cx} ${-cy})`}
          style={{ filter: `drop-shadow(0 0 ${14 + energy * 16}px ${glowColor}77)` }}
        >
          {Array.from({ length: Math.max(0, echoRings) }, (_, idx) => {
            const ringScale = 1 + (idx + 1) * 0.16 + energy * 0.04 * (idx + 1);
            return (
              <polygon
                key={`echo-${idx}`}
                points={polygonPoints}
                fill="none"
                stroke={strokeColor}
                strokeWidth={Math.max(1, strokeWidth * (0.65 - idx * 0.14))}
                strokeOpacity={Math.max(0.08, 0.34 - idx * 0.09)}
                transform={`translate(${cx} ${cy}) scale(${ringScale.toFixed(3)}) translate(${-cx} ${-cy})`}
              />
            );
          })}
          <polygon
            points={polygonPoints}
            fill={fillColor}
            stroke={strokeColor}
            strokeWidth={strokeWidth}
            strokeLinejoin="round"
          />
        </g>
        {strokePaths.map((d, idx) => {
          const staggerStart = idx * 0.08;
          const drawP = Easing.out(Easing.cubic)(clamp01((progress - staggerStart) / 0.55));
          return (
            <path
              key={`stroke-${idx}`}
              d={d}
              fill="none"
              stroke={strokeColor}
              strokeWidth={strokeWidth}
              strokeLinecap="round"
              pathLength={100}
              strokeDasharray="100"
              strokeDashoffset={(1 - drawP) * 100}
              opacity={0.9}
            />
          );
        })}
      </svg>
    </AbsoluteFill>
  );
}

// ============================================================================
// 5. Declarative Three.js 3D Motion-Design Stage (`Procedural3DStage`)
// ============================================================================

export type Procedural3DPreset =
  | "prism_monoliths"
  | "orbital_rings"
  | "audio_wave_grid"
  | "corridor_flythrough";

export interface Procedural3DStageProps {
  preset?: Procedural3DPreset;
  palette?: [string, string, string];
  speed?: number;
  beatReactive?: boolean;
  cameraFov?: number;
  backgroundAlpha?: number;
  style?: CSSProperties;
}

/** Zero-asset declarative Three.js 3D geometric motion stage with deterministic CSS/SVG fallback. */
export function Procedural3DStage({
  preset = "prism_monoliths",
  palette = ["#0B1020", "#E8B949", "#4CC9F0"],
  speed = 1,
  beatReactive = true,
  cameraFov = 46,
  backgroundAlpha = 1,
  style,
}: Procedural3DStageProps) {
  const frame = useCurrentFrame();
  const { width, height, fps, durationInFrames } = useVideoConfig();
  const audio = useAudioEnergy();
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const stage = useRef<{
    renderer: THREE.WebGLRenderer;
    scene: THREE.Scene;
    camera: THREE.PerspectiveCamera;
    update: (time: number, progress: number, energy: number) => void;
    dispose: () => void;
    width: number;
    height: number;
  } | null>(null);
  const [failedStageKey, setFailedStageKey] = useState<string | null>(null);
  const [backgroundColor, primaryColor, accentColor] = palette;
  const stageKey = JSON.stringify([
    preset,
    backgroundColor,
    primaryColor,
    accentColor,
    cameraFov,
    backgroundAlpha,
  ]);

  const progress = clamp01(frame / Math.max(1, durationInFrames - 1));
  const t = (frame / fps) * speed;
  const energy = beatReactive ? clamp01(Math.max(audio.beatPulse, audio.kick)) : 0;
  const scaledW = Math.max(320, Math.round(width * 0.65));
  const scaledH = Math.max(180, Math.round(height * 0.65));

  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    let renderer: THREE.WebGLRenderer | null = null;
    const geometries: THREE.BufferGeometry[] = [];
    const materials: THREE.Material[] = [];
    const dispose = () => {
      stage.current = null;
      for (const geometry of geometries) geometry.dispose();
      for (const material of materials) material.dispose();
      renderer?.dispose();
      renderer = null;
      geometries.length = 0;
      materials.length = 0;
    };

    try {
      renderer = new THREE.WebGLRenderer({
        canvas,
        alpha: backgroundAlpha < 1,
        antialias: true,
        preserveDrawingBuffer: true,
      });
      renderer.setClearColor(backgroundColor, clamp01(backgroundAlpha));

      const scene = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera(cameraFov, 1, 0.1, 120);
      const ambient = new THREE.AmbientLight(0xffffff, 0.55);
      const key = new THREE.DirectionalLight(primaryColor);
      key.position.set(6, 9, 8);
      const rim = new THREE.PointLight(accentColor, 1, 35);
      rim.position.set(-6, -3, 5);
      scene.add(ambient, key, rim);

      const primaryMat = new THREE.MeshStandardMaterial({
        color: primaryColor,
        metalness: 0.72,
        roughness: 0.22,
        emissive: primaryColor,
      });
      const accentMat = new THREE.MeshStandardMaterial({
        color: accentColor,
        metalness: 0.58,
        roughness: 0.18,
        emissive: accentColor,
      });
      materials.push(primaryMat, accentMat);

      const animateMeshes: Array<(time: number, energy: number) => void> = [];
      let animateCamera: (time: number, progress: number) => void;
      if (preset === "prism_monoliths") {
        const geo = new THREE.OctahedronGeometry(0.95, 0);
        geometries.push(geo);
        for (let i = 0; i < 12; i++) {
          const baseAngle = (i / 12) * Math.PI * 2;
          const rad = 3.2 + (i % 3) * 1.1;
          const mesh = new THREE.Mesh(geo, i % 3 === 0 ? accentMat : primaryMat);
          scene.add(mesh);
          animateMeshes.push((time, beatEnergy) => {
            const angle = baseAngle + time * 0.35;
            mesh.position.set(
              Math.cos(angle) * rad,
              Math.sin(time * 1.1 + i) * 1.15,
              Math.sin(angle) * rad - 2.0,
            );
            mesh.scale.set(0.65, 1.45 + 0.35 * Math.sin(time * 2 + i) + beatEnergy * 0.35, 0.65);
            mesh.rotation.set(time * 0.4 + i, time * 0.65 + i * 0.5, 0);
          });
        }
        animateCamera = (_time, phase) => {
          camera.position.set(
            Math.sin(phase * Math.PI * 1.2) * 3.5,
            1.4 - phase * 1.2,
            8.8 - phase * 2.4,
          );
          camera.lookAt(0, 0, -1.5);
        };
      } else if (preset === "orbital_rings") {
        for (let i = 0; i < 6; i++) {
          const geo = new THREE.TorusGeometry(1.4 + i * 0.62, 0.06 + (i % 2) * 0.03, 14, 72);
          geometries.push(geo);
          const mesh = new THREE.Mesh(geo, i % 2 === 0 ? primaryMat : accentMat);
          scene.add(mesh);
          animateMeshes.push((time, beatEnergy) => {
            mesh.rotation.set(time * 0.55 + i * 0.7, time * 0.4 + i * 0.5, i * 0.4);
            mesh.scale.setScalar(1 + beatEnergy * 0.09);
          });
        }
        animateCamera = (time, phase) => {
          camera.position.set(
            Math.sin(time * 0.45) * 2.5,
            Math.cos(time * 0.35) * 1.8,
            9.2 - phase * 2.2,
          );
          camera.lookAt(0, 0, 0);
        };
      } else if (preset === "audio_wave_grid") {
        const geo = new THREE.BoxGeometry(0.42, 0.42, 0.42);
        geometries.push(geo);
        for (let gx = -4; gx <= 4; gx++) {
          for (let gz = -4; gz <= 4; gz++) {
            const dist = Math.hypot(gx, gz);
            const mesh = new THREE.Mesh(geo, (gx + gz) % 3 === 0 ? accentMat : primaryMat);
            mesh.position.set(gx * 0.78, 0, gz * 0.78 - 1.5);
            scene.add(mesh);
            animateMeshes.push((time, beatEnergy) => {
              const h =
                0.5 + Math.max(0, Math.sin(dist * 0.9 - time * 3.2)) * (1.8 + beatEnergy * 1.8);
              mesh.position.y = h * 0.5 - 1.2;
              mesh.scale.y = h * 2.0;
            });
          }
        }
        animateCamera = (_time, phase) => {
          camera.position.set(Math.sin(phase * 1.6) * 5.2, 4.6 - phase * 1.1, 7.6);
          camera.lookAt(0, -0.3, -1.5);
        };
      } else {
        // corridor_flythrough
        const geo = new THREE.TorusGeometry(2.6, 0.09, 6, 6);
        geometries.push(geo);
        for (let i = 0; i < 14; i++) {
          const mesh = new THREE.Mesh(geo, i % 2 === 0 ? primaryMat : accentMat);
          scene.add(mesh);
          animateMeshes.push((time, beatEnergy) => {
            mesh.position.z = -((i * 2.6 - ((time * 4.5) % 2.6)) % 36);
            mesh.rotation.z = i * 0.22 + time * 0.25;
            mesh.scale.setScalar(1 + beatEnergy * 0.08);
          });
        }
        animateCamera = (time) => {
          camera.position.set(Math.sin(time * 0.8) * 0.45, Math.cos(time * 0.6) * 0.35, 3.2);
          camera.lookAt(0, 0, -14);
        };
      }

      stage.current = {
        renderer,
        scene,
        camera,
        width: 0,
        height: 0,
        update(time, phase, beatEnergy) {
          key.intensity = 2.4 + beatEnergy * 1.4;
          rim.intensity = 3.0 + beatEnergy * 1.8;
          primaryMat.emissiveIntensity = 0.14 + beatEnergy * 0.25;
          accentMat.emissiveIntensity = 0.22 + beatEnergy * 0.35;
          for (const animate of animateMeshes) animate(time, beatEnergy);
          animateCamera(time, phase);
        },
        dispose,
      };
      setFailedStageKey(null);
    } catch {
      dispose();
      setFailedStageKey(stageKey);
    }
    return dispose;
  }, [preset, backgroundColor, primaryColor, accentColor, cameraFov, backgroundAlpha, stageKey]);

  useLayoutEffect(() => {
    const current = stage.current;
    if (!current) return;
    const { renderer, scene, camera } = current;
    try {
      if (current.width !== scaledW || current.height !== scaledH) {
        renderer.setSize(scaledW, scaledH, false);
        camera.aspect = scaledW / scaledH;
        camera.updateProjectionMatrix();
        current.width = scaledW;
        current.height = scaledH;
      }
      current.update(t, progress, energy);
      renderer.render(scene, camera);
    } catch {
      current.dispose();
      setFailedStageKey(stageKey);
    }
  }, [scaledW, scaledH, t, progress, energy, stageKey]);

  if (failedStageKey === stageKey) {
    return (
      <AbsoluteFill
        style={{
          background: backgroundAlpha >= 1 ? palette[0] : "transparent",
          alignItems: "center",
          justifyContent: "center",
          perspective: 900,
          ...style,
        }}
      >
        <div
          style={{
            width: 360,
            height: 360,
            border: `3px solid ${palette[1]}`,
            boxShadow: `0 0 42px ${palette[2]}55`,
            transform: `rotateX(${28 + progress * 30}deg) rotateY(${progress * 180}deg) scale(${1 + energy * 0.12})`,
          }}
        />
      </AbsoluteFill>
    );
  }

  return (
    <canvas
      key={backgroundAlpha < 1 ? "transparent" : "opaque"}
      ref={canvasRef}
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
// 6. Hero-Grade Editorial & Kinetic Typography (`EditorialKineticStage`)
// ============================================================================

export type EditorialKineticMode =
  | "split_mask"
  | "stagger_physics"
  | "kinetic_wall"
  | "grid_callout";

export interface EditorialKineticStageProps {
  headline: string;
  subline?: string;
  eyebrow?: string;
  metrics?: Array<{ label: string; value: string }>;
  mode?: EditorialKineticMode;
  accentColor?: string;
  inkColor?: string;
  surfaceColor?: string;
  fontDisplay?: string;
  fontMono?: string;
  enterFrame?: number;
  beatReactive?: boolean;
  style?: CSSProperties;
}

/** Hero-grade Swiss / editorial kinetic typography where typography and grids act as the visual centerpiece. */
export function EditorialKineticStage({
  headline,
  subline,
  eyebrow,
  metrics = [],
  mode = "split_mask",
  accentColor = "#F4C95D",
  inkColor = "#F8FAFC",
  surfaceColor = "rgba(8, 12, 22, 0.84)",
  fontDisplay = "system-ui, -apple-system, sans-serif",
  fontMono = "ui-monospace, monospace",
  enterFrame = 0,
  beatReactive = true,
  style,
}: EditorialKineticStageProps) {
  const frame = useCurrentFrame();
  const { fps, width, height } = useVideoConfig();
  const audio = useAudioEnergy();
  const scale = Math.min(width, height) / 1080;
  const localFrame = Math.max(0, frame - enterFrame);
  const energy = beatReactive ? clamp01(Math.max(audio.beatPulse, audio.kick)) : 0;

  const reveal = spring({
    frame: localFrame,
    fps,
    config: { damping: 16, stiffness: 135, mass: 0.85 },
  });

  if (mode === "kinetic_wall") {
    const drift = interpolate(localFrame, [0, 180], [0, -320], { extrapolateRight: "extend" });
    return (
      <AbsoluteFill
        style={{ overflow: "hidden", justifyContent: "center", alignItems: "center", ...style }}
      >
        <div
          aria-hidden
          style={{
            position: "absolute",
            inset: "-20%",
            display: "flex",
            flexDirection: "column",
            justifyContent: "center",
            gap: 24 * scale,
            transform: "rotate(-9deg)",
            opacity: 0.14 + energy * 0.08,
            pointerEvents: "none",
          }}
        >
          {[0, 1, 2, 3].map((row) => (
            <div
              key={row}
              style={{
                whiteSpace: "nowrap",
                fontFamily: fontDisplay,
                fontSize: 132 * scale,
                fontWeight: 900,
                letterSpacing: "0.06em",
                color: row % 2 === 0 ? inkColor : accentColor,
                transform: `translateX(${(row % 2 === 0 ? 1 : -1) * drift}px)`,
              }}
            >
              {`${headline}  ·  ${headline}  ·  ${headline}  ·  ${headline}`}
            </div>
          ))}
        </div>
        <div
          style={{
            position: "relative",
            padding: `${36 * scale}px ${58 * scale}px`,
            background: surfaceColor,
            backdropFilter: "blur(12px)",
            border: `2px solid ${accentColor}`,
            boxShadow: "0 18px 54px rgba(0,0,0,0.68)",
            transform: `scale(${0.86 + 0.14 * reveal + energy * 0.04})`,
            textAlign: "center",
            maxWidth: "82%",
          }}
        >
          {eyebrow && (
            <div
              style={{
                fontFamily: fontMono,
                fontSize: 25 * scale,
                fontWeight: 700,
                letterSpacing: "0.22em",
                textTransform: "uppercase",
                color: accentColor,
                textShadow: "0 2px 10px rgba(0,0,0,0.85)",
                marginBottom: 12 * scale,
              }}
            >
              {eyebrow}
            </div>
          )}
          <div
            style={{
              fontFamily: fontDisplay,
              fontSize: 88 * scale,
              fontWeight: 900,
              color: inkColor,
              lineHeight: 1.06,
            }}
          >
            {headline}
          </div>
          {subline && (
            <div
              style={{
                fontFamily: fontDisplay,
                fontSize: 30 * scale,
                color: `${inkColor}cc`,
                marginTop: 16 * scale,
              }}
            >
              {subline}
            </div>
          )}
        </div>
      </AbsoluteFill>
    );
  }

  if (mode === "stagger_physics") {
    const tokens = headline.includes(" ") ? headline.split(/\s+/) : [...headline];
    return (
      <AbsoluteFill
        style={{
          justifyContent: "center",
          alignItems: "center",
          padding: `0 ${96 * scale}px`,
          background:
            "radial-gradient(ellipse 68% 42% at 50% 50%, rgba(6,10,20,0.74) 0%, rgba(6,10,20,0.34) 55%, transparent 82%)",
          ...style,
        }}
      >
        {eyebrow && (
          <div
            style={{
              fontFamily: fontMono,
              fontSize: 26 * scale,
              fontWeight: 700,
              letterSpacing: "0.22em",
              color: accentColor,
              textShadow: "0 2px 14px rgba(0,0,0,0.92)",
              marginBottom: 18 * scale,
              opacity: clamp01(localFrame / 10),
            }}
          >
            {eyebrow}
          </div>
        )}
        <div
          style={{
            display: "flex",
            flexWrap: "wrap",
            justifyContent: "center",
            gap: headline.includes(" ") ? 20 * scale : 8 * scale,
            maxWidth: "86%",
          }}
        >
          {tokens.map((tok, idx) => {
            const sp = spring({
              frame: Math.max(0, localFrame - idx * 3),
              fps,
              config: { damping: 14, stiffness: 150, mass: 0.75 },
            });
            return (
              <span
                key={`${tok}-${idx}`}
                style={{
                  display: "inline-block",
                  fontFamily: fontDisplay,
                  fontSize: 96 * scale,
                  fontWeight: 900,
                  color: idx % 3 === 1 ? accentColor : inkColor,
                  opacity: clamp01(sp * 1.4),
                  transform: `translateY(${(1 - sp) * 64 * scale}px) scale(${0.76 + 0.24 * sp + energy * 0.03})`,
                }}
              >
                {tok}
              </span>
            );
          })}
        </div>
        {subline && (
          <div
            style={{
              marginTop: 28 * scale,
              fontFamily: fontDisplay,
              fontSize: 32 * scale,
              color: `${inkColor}d8`,
              opacity: clamp01((localFrame - 12) / 14),
            }}
          >
            {subline}
          </div>
        )}
      </AbsoluteFill>
    );
  }

  if (mode === "grid_callout") {
    return (
      <AbsoluteFill
        style={{
          justifyContent: "center",
          padding: `${80 * scale}px ${112 * scale}px`,
          ...style,
        }}
      >
        <div
          style={{
            borderTop: `3px solid ${accentColor}`,
            borderBottom: `1px solid ${inkColor}44`,
            padding: `${38 * scale}px ${44 * scale}px`,
            background: surfaceColor,
            backdropFilter: "blur(12px)",
            boxShadow: "0 18px 54px rgba(0,0,0,0.68)",
          }}
        >
          {eyebrow && (
            <div
              style={{
                fontFamily: fontMono,
                fontSize: 25 * scale,
                fontWeight: 700,
                color: accentColor,
                letterSpacing: "0.2em",
                textShadow: "0 2px 10px rgba(0,0,0,0.85)",
                marginBottom: 14 * scale,
              }}
            >
              {eyebrow}
            </div>
          )}
          <div
            style={{
              fontFamily: fontDisplay,
              fontSize: 78 * scale,
              fontWeight: 850,
              color: inkColor,
              lineHeight: 1.08,
              clipPath: `inset(0 ${(1 - clamp01(reveal)) * 100}% 0 0)`,
            }}
          >
            {headline}
          </div>
          {subline && (
            <div
              style={{
                fontFamily: fontDisplay,
                fontSize: 28 * scale,
                color: `${inkColor}cc`,
                marginTop: 14 * scale,
                opacity: clamp01((localFrame - 8) / 12),
              }}
            >
              {subline}
            </div>
          )}
          {metrics.length > 0 && (
            <div
              style={{
                display: "grid",
                gridTemplateColumns: `repeat(${Math.min(4, metrics.length)}, minmax(0, 1fr))`,
                gap: 24 * scale,
                marginTop: 32 * scale,
              }}
            >
              {metrics.slice(0, 4).map((m, idx) => {
                const mProg = clamp01((localFrame - (10 + idx * 5)) / 12);
                return (
                  <div
                    key={m.label}
                    style={{
                      borderLeft: `3px solid ${accentColor}`,
                      paddingLeft: 16 * scale,
                      opacity: mProg,
                      transform: `translateY(${(1 - mProg) * 18 * scale}px)`,
                    }}
                  >
                    <div
                      style={{
                        fontFamily: fontMono,
                        fontSize: 42 * scale,
                        fontWeight: 800,
                        color: accentColor,
                      }}
                    >
                      {m.value}
                    </div>
                    <div
                      style={{
                        fontFamily: fontDisplay,
                        fontSize: 22 * scale,
                        color: `${inkColor}bb`,
                      }}
                    >
                      {m.label}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </AbsoluteFill>
    );
  }

  // Default: split_mask
  const ruleWidth = clamp01(reveal) * 100;
  return (
    <AbsoluteFill
      style={{
        justifyContent: "center",
        alignItems: "flex-start",
        padding: `0 ${120 * scale}px`,
        background:
          "linear-gradient(90deg, rgba(6,10,20,0.82) 0%, rgba(6,10,20,0.52) 48%, transparent 82%)",
        ...style,
      }}
    >
      {eyebrow && (
        <div
          style={{
            fontFamily: fontMono,
            fontSize: 26 * scale,
            fontWeight: 700,
            letterSpacing: "0.22em",
            color: accentColor,
            textShadow: "0 2px 14px rgba(0,0,0,0.92)",
            marginBottom: 16 * scale,
            opacity: clamp01(localFrame / 10),
          }}
        >
          {eyebrow}
        </div>
      )}
      <div style={{ overflow: "hidden" }}>
        <div
          style={{
            fontFamily: fontDisplay,
            fontSize: 94 * scale,
            fontWeight: 900,
            color: inkColor,
            lineHeight: 1.05,
            textShadow: "0 4px 22px rgba(0,0,0,0.88)",
            transform: `translateY(${(1 - reveal) * 115}%) scale(${1 + energy * 0.025})`,
            transformOrigin: "left center",
          }}
        >
          {headline}
        </div>
      </div>
      <div
        style={{
          height: 5 * scale,
          width: `${ruleWidth}%`,
          maxWidth: 680 * scale,
          background: accentColor,
          margin: `${22 * scale}px 0`,
        }}
      />
      {subline && (
        <div style={{ overflow: "hidden" }}>
          <div
            style={{
              fontFamily: fontDisplay,
              fontSize: 34 * scale,
              fontWeight: 600,
              color: `${inkColor}ec`,
              textShadow: "0 2px 14px rgba(0,0,0,0.92)",
              transform: `translateY(${(1 - clamp01((localFrame - 8) / 14)) * -105}%)`,
            }}
          >
            {subline}
          </div>
        </div>
      )}
    </AbsoluteFill>
  );
}
