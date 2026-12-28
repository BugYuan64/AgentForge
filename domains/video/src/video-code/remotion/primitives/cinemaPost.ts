export type CinemaLetterboxAspect = "2.39:1" | "2.35:1" | "2.00:1";

export interface CinemaPanCropSpec {
  scale: number;
  startXY: readonly [number, number];
  endXY?: readonly [number, number];
}

const LETTERBOX_RATIOS: Record<CinemaLetterboxAspect, number> = {
  "2.39:1": 2.39,
  "2.35:1": 2.35,
  "2.00:1": 2.0,
};

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

/**
 * Returns the pixel height of each symmetric top/bottom matte bar to frame `width x height`
 * into the target cinema aspect ratio (e.g. 1920x1080 @ 2.39:1 -> 138px top & bottom).
 */
export function computeLetterboxBarPx(
  width: number,
  height: number,
  aspect?: CinemaLetterboxAspect,
): number {
  if (!aspect || width <= 0 || height <= 0) return 0;
  const targetRatio = LETTERBOX_RATIOS[aspect];
  const visibleHeight = width / targetRatio;
  if (visibleHeight >= height) return 0;
  return Math.max(0, Math.round((height - visibleHeight) / 2));
}

/**
 * Computes per-frame audio gain applying an optional shot-level silence window with cosine-free
 * linear fade-in/out ramps so `<OffthreadVideo volume={fn}>` hits exact zero inside `[s0, s1)`.
 */
export function computeAudioSilenceGain(
  frame: number,
  fps: number,
  baseVolume: number,
  muted: boolean,
  silenceWindow?: readonly [number, number],
  silenceFadeSec = 0.22,
): number {
  if (muted || baseVolume <= 0) return 0;
  if (!silenceWindow || !(fps > 0)) return baseVolume;
  const [s0, s1] = silenceWindow;
  if (!(s1 > s0)) return baseVolume;
  const sec = frame / fps;
  if (sec >= s0 && sec < s1) return 0;
  const fade = Math.max(0.01, silenceFadeSec);
  if (sec >= s0 - fade && sec < s0) {
    return baseVolume * clamp01((s0 - sec) / fade);
  }
  if (sec >= s1 && sec < s1 + fade) {
    return baseVolume * clamp01((sec - s1) / fade);
  }
  return baseVolume;
}

/**
 * Computes CSS `translate3d(...) scale(...)` transform for smooth asymmetric pan/crop
 * reframing within the visible letterboxed region.
 */
export function computePanCropTransform(
  frame: number,
  durationInFrames: number,
  barPx: number,
  panCrop?: CinemaPanCropSpec,
): string | undefined {
  if (!panCrop || panCrop.scale <= 1.001) return undefined;
  const [x0, y0] = panCrop.startXY;
  const [x1, y1] = panCrop.endXY ?? panCrop.startXY;
  const t = durationInFrames > 1 ? clamp01(frame / (durationInFrames - 1)) : 0;
  const eased = 0.5 - 0.5 * Math.cos(Math.PI * t);
  const cx = x0 + (x1 - x0) * eased;
  const cy = y0 + (y1 - y0) * eased;
  const tx = -cx * panCrop.scale;
  const ty = barPx - cy * panCrop.scale;
  return `translate3d(${tx.toFixed(2)}px, ${ty.toFixed(2)}px, 0) scale(${panCrop.scale.toFixed(4)})`;
}

/**
 * Computes clamped fade-in / hold / fade-out opacity for timecodes or ending titles.
 */
export function computeFrameEnvelopeOpacity(
  frame: number,
  durationInFrames: number,
  peakOpacity: number,
  fadeInStartFrame: number,
  fadeInEndFrame: number,
  fadeOutStartFrame?: number,
  fadeOutEndFrame?: number,
  holdToEnd = false,
): number {
  if (frame < fadeInStartFrame) return 0;
  let alpha = 1;
  if (fadeInEndFrame > fadeInStartFrame && frame < fadeInEndFrame) {
    alpha = clamp01((frame - fadeInStartFrame) / (fadeInEndFrame - fadeInStartFrame));
  }
  if (!holdToEnd && fadeOutStartFrame !== undefined && fadeOutStartFrame < durationInFrames) {
    const outEnd = fadeOutEndFrame ?? fadeOutStartFrame + 1;
    if (frame >= outEnd) return 0;
    if (frame > fadeOutStartFrame && outEnd > fadeOutStartFrame) {
      alpha = Math.min(alpha, clamp01((outEnd - frame) / (outEnd - fadeOutStartFrame)));
    }
  }
  return Math.max(0, Math.min(1, peakOpacity * alpha));
}
