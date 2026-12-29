import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import type { CancelSignal } from "@remotion/renderer";
import { z } from "zod";
import {
  RenderJobSchema as BaseRenderJobSchema,
  type ProjectState,
  type RenderArtifactRecord,
  type Shot,
  type StillImageFormat,
  type Storyboard,
  type VideoCodec,
} from "../../shared/contracts/index.js";

export const AudioMixSummarySchema = z.object({
  enableCompositionAudio: z.boolean(),
  sourceClipsUnmuted: z.number().int().nonnegative(),
  sourceClipsActuallyIncluded: z.number().int().nonnegative(),
  sfxCuesCount: z.number().int().nonnegative(),
  bgmTracksCount: z.number().int().nonnegative(),
});

export type AudioMixSummary = z.infer<typeof AudioMixSummarySchema>;

export const RenderJobSchema = BaseRenderJobSchema.extend({
  artifact: BaseRenderJobSchema.shape.artifact
    .unwrap()
    .extend({ audioMixSummary: AudioMixSummarySchema.optional() })
    .optional(),
});

export type RenderJob = z.infer<typeof RenderJobSchema>;

export interface VideoRenderResult {
  artifact: RenderArtifactRecord & { audioMixSummary?: AudioMixSummary };
  absolutePath: string;
}

export interface RenderProgressUpdate {
  phase: RenderJob["phase"];
  progress: number;
  renderedFrames: number;
  totalFrames: number;
  segmented?: boolean;
  cachedSegments?: number;
  totalSegments?: number;
}

export interface RenderOptions {
  segmented?: boolean | "auto";
  concurrency?: number;
  segmentMaxRetries?: number;
  browserRecycleEverySegments?: number;
  force?: boolean;
  scale?: number;
  browserExecutablePath?: string;
  repoRoot?: string;
  ensureAudioTrack?: boolean;
  codec?: VideoCodec;
  normalizeLoudness?: boolean;
  lutId?: string;
  transparent?: boolean;
  /** When true on final renders, requires a matching preview_sheet receipt for the current contentHash. */
  requireVerifiedPreview?: boolean;
  /** Optional minimum/exact sampleMode required on the verified preview receipt. */
  requiredSampleMode?: "mid" | "tri" | "seam";
  /** Optional expected storyboard/contentHash key for the current project state on final renders. */
  expectedPreviewHash?: string;
  onProgress?: (update: RenderProgressUpdate) => void;
  cancelSignal?: CancelSignal;
}

export interface AsyncRenderJobOptions extends RenderOptions {
  /** Runs once after a newly started job completes and its output path is persisted. */
  onJobCompleted?: (job: RenderJob) => void;
}

export interface PlannedRenderSegment {
  index: number;
  kind: "shot_core" | "transition_seam";
  startFrame: number;
  endFrame: number;
  frameCount: number;
  shotIds: string[];
}

export interface PreviewSheetOptions {
  sampleMode?: "mid" | "tri" | "seam";
  scale?: number;
  columns?: number;
  maxShots?: number;
  lutId?: string;
  force?: boolean;
  browserExecutablePath?: string;
  repoRoot?: string;
  cancelSignal?: CancelSignal;
}

export interface PreviewSheetTarget {
  shotId: string;
  title: string;
  localFrame: number;
  globalFrame: number;
  tag: "open" | "mid" | "end";
}

export interface PreviewSheetResult {
  absolutePath: string;
  relativePath: string;
  inputHash: string;
  width: number;
  height: number;
  fps: number;
  columns: number;
  rows: number;
  tiles: PreviewSheetTarget[];
  durationMs: number;
  cacheHit: boolean;
}

export interface RenderStillOptions {
  frame?: number;
  frames?: number[];
  scale?: number;
  force?: boolean;
  imageFormat?: StillImageFormat;
  transparent?: boolean;
  browserExecutablePath?: string;
  repoRoot?: string;
}

export interface ShotStill {
  frame: number;
  artifact: RenderArtifactRecord;
  absolutePath: string;
}

export interface AudioClip {
  kind: "narration" | "bgm" | "sfx";
  assetId: string;
  startFrame: number;
  durationInFrames: number;
  volume: number;
  loop?: boolean;
  fadeInSec?: number;
  fadeOutSec?: number;
  sourceTrimStartSec?: number;
  sourceTrimEndSec?: number;
  duckUnderWindowsSec?: Array<{ startSec: number; endSec: number }>;
  duckFactor?: number;
  duckCuesSec?: Array<{ startSec: number; endSec: number; gainDb: number }>;
  trimDurationSec?: number;
}

export interface CustomShotSource {
  id: string;
  filename: string;
  sha256: string;
}

export interface ActiveRenderJobEntry {
  job: RenderJob;
  cancel: () => void;
  cancelled: boolean;
  formatKey: string;
}

export interface LoopbackAssetServer {
  assetUrls: Record<string, string>;
  close: () => Promise<void>;
}

export interface VerifiedPreviewReceipt {
  previewContentKey: string;
  sheetRelativePath: string;
  sheetSha256?: string;
  sampleMode: "mid" | "tri" | "seam";
  scale: number;
  verifiedAt: string;
}

export type EffectiveMasteringMode =
  | "broadcast_lufs14"
  | "music_preserve"
  | "music_preserve_boosted";

export interface SegmentProgress {
  segmented: true;
  cachedSegments: number;
  totalSegments: number;
}

// Keep the renderer's previous execFile timeout and output limit.
export const rendererFfmpegOptions = { timeoutMs: 0, maxBuffer: 1024 * 1024 };
export const sampleRate = 48_000;
export const renderColorSpace = "bt709";

export const TEMPLATE_ASSET_PROP_KEYS = [
  "assetId",
  "productAssetId",
  "modelAssetId",
  "blueprintAssetId",
  "screenAssetId",
  "backdropAssetId",
  "hdriAssetId",
  "videoAssetId",
] as const;

export const VIDEO_EXTENSIONS: Record<VideoCodec, string> = {
  h264: "mp4",
  vp9: "webm",
  prores: "mov",
  gif: "gif",
};

export const MUX_AUDIO_CODECS = { h264: "aac", vp9: "libopus", prores: "pcm_s16le" } as const;

export function renderFormat(options?: RenderOptions) {
  const codec = options?.codec ?? "h264";
  if (options?.lutId && codec !== "h264") throw new Error("LUT grading requires the h264 codec");
  const colorSpace: typeof renderColorSpace | undefined =
    codec === "gif" ? undefined : renderColorSpace;
  return {
    codec,
    colorSpace,
    lutId: options?.lutId,
    transparent: options?.transparent === true && (codec === "vp9" || codec === "prores"),
    normalizeLoudness: options?.normalizeLoudness === true && codec !== "gif",
  };
}

export function renderScale(scale = 1): number {
  if (!Number.isFinite(scale) || scale <= 0 || scale > 16) {
    throw new Error("Render scale must be greater than 0 and at most 16");
  }
  return scale;
}

export function fmtNum(value: number): string {
  if (!Number.isFinite(value) || Math.abs(value) < 1e-6) return "0";
  return Number(value.toFixed(4)).toString();
}

export function resolveRenderConcurrency(requested?: number): number {
  if (typeof requested === "number" && Number.isFinite(requested) && requested >= 1) {
    return Math.floor(requested);
  }
  return Math.min(4, Math.max(1, Math.floor(os.cpus().length / 2)));
}

export function scaledH264Dimension(dimension: number, scale: number): number {
  // Remotion reduces the composition dimension until the scaled H.264 dimension is even.
  let scaled = Math.round(dimension * scale);
  while (scaled % 2 !== 0) {
    dimension -= 1;
    scaled = Math.round(dimension * scale);
  }
  return scaled;
}

export function isUnmutedVideoClip(shot: Shot): boolean {
  if (shot.props.muted === true) return false;
  if (shot.kind === "template" && shot.componentId === "video_clip") return true;
  return (
    shot.kind === "custom" &&
    typeof shot.props.videoAssetId === "string" &&
    shot.props.videoAssetId.trim().length > 0
  );
}

export function isVideoClipAudioUnmuted(shot: Shot, diffusionTrack: boolean): boolean {
  return isUnmutedVideoClip(shot) && (diffusionTrack || shot.props.muted === false);
}

export function resolveCompositionAudio(storyboard: Storyboard, codec: VideoCodec): boolean {
  return (
    codec !== "gif" &&
    (storyboard.enableCompositionAudio ??
      (storyboard.productionTrack === "diffusion_cinema" &&
        storyboard.shots.some(
          (shot) =>
            isUnmutedVideoClip(shot) ||
            (shot.kind === "custom" &&
              shot.visualDriver?.startsWith("diffusion_") === true &&
              shot.props.muted !== true),
        )))
  );
}

export function shouldSegment(
  storyboard: Storyboard,
  totalFrames: number,
  options?: RenderOptions,
  shot?: Shot,
): boolean {
  const { codec, transparent } = renderFormat(options);
  return (
    !shot &&
    codec === "h264" &&
    !transparent &&
    !resolveCompositionAudio(storyboard, codec) &&
    storyboard.shots.length >= 2 &&
    (options?.segmented === true || (options?.segmented !== false && totalFrames >= 120))
  );
}

export function writeAtomicJson(filename: string, value: unknown): void {
  const temp = `${filename}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify(value), { flag: "wx" });
    fs.renameSync(temp, filename);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

export function readJson(filename: string): unknown {
  if (!fs.lstatSync(filename, { throwIfNoEntry: false })?.isFile()) return undefined;
  try {
    return JSON.parse(fs.readFileSync(filename, "utf8"));
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    switch ((error as NodeJS.ErrnoException).code) {
      case "EPERM":
        return true;
      case "ESRCH":
        return false;
      default:
        throw error;
    }
  }
}

export type { ProjectState, RenderArtifactRecord, Shot, StillImageFormat, Storyboard, VideoCodec };
