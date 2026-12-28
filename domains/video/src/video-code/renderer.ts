import { randomBytes } from "node:crypto";
import fs from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { bundle } from "@remotion/bundler";
import {
  type CancelSignal,
  type HeadlessBrowser,
  makeCancelSignal,
  openBrowser,
  renderMedia,
  renderStill,
  selectComposition,
} from "@remotion/renderer";
import { z } from "zod";
import {
  isToolDisabled,
  ResourceDisabledError,
} from "../../../../platform/config/runtimeContext.js";
import { isPathInsideDir } from "../../../../platform/core/projectRoots.js";
import { REMOTION_CHROMIUM_OPTIONS } from "../../../../platform/drivers/chromiumDriver.js";
import {
  resolveFfmpegBinary,
  resolveFilterComplexFileFlag,
  runFfmpeg,
} from "../../../../platform/drivers/ffmpegDriver.js";
import { withRenderLock } from "../../../../platform/roles/shared/renderLock.js";
import {
  type AudioMasteringMode,
  RenderJobSchema as BaseRenderJobSchema,
  computeShotTimeline,
  type ProjectState,
  type RenderArtifactRecord,
  type Shot,
  type StillImageFormat,
  type Storyboard,
  stripOpaqueLightSvgBackgrounds,
  totalStoryboardFrames,
  type VideoCodec,
} from "../shared/contracts/index.js";
import { computeDirectoryHash, sha256File, sha256Json, shortId } from "../shared/hash.js";
import type { IVideoWorkspace } from "../shared/interfaces.js";
import { assertShotCodePath, resolveContainedPath } from "../shared/paths.js";
import { resolveConfiguredBrowserExecutable } from "../shared/pluginRegistry.js";
import { findPreset, resolvePresetFile } from "../shared/presetCatalog.js";
import {
  composePreviewStrip,
  type PreviewStripReport,
  planBeatSampleFrames,
} from "./previewInspect.js";
import { probeMedia } from "./qc.js";

const AudioMixSummarySchema = z.object({
  enableCompositionAudio: z.boolean(),
  sourceClipsUnmuted: z.number().int().nonnegative(),
  sourceClipsActuallyIncluded: z.number().int().nonnegative(),
  sfxCuesCount: z.number().int().nonnegative(),
  bgmTracksCount: z.number().int().nonnegative(),
});

export type AudioMixSummary = z.infer<typeof AudioMixSummarySchema>;

const RenderJobSchema = BaseRenderJobSchema.extend({
  artifact: BaseRenderJobSchema.shape.artifact
    .unwrap()
    .extend({ audioMixSummary: AudioMixSummarySchema.optional() })
    .optional(),
});
type RenderJob = z.infer<typeof RenderJobSchema>;

interface VideoRenderResult {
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

export function isTransientSegmentBrowserError(error: unknown): boolean {
  const message =
    typeof error === "object" && error !== null && "message" in error ? error.message : error;
  return (
    typeof message === "string" &&
    /target closed|session closed|protocol error|browser has disconnected|page crashed|execution context was destroyed|cannot find context with specified id|socket hang up/i.test(
      message,
    )
  );
}

export async function renderSegmentWithRetry<T>({
  maxRetries = 2,
  signal,
  retryDelayMs,
  run,
  onRetryReset,
}: {
  maxRetries?: number;
  signal?: AbortSignal;
  retryDelayMs?: number;
  run: (attempt: number) => Promise<T>;
  onRetryReset?: (attempt: number, error: unknown) => Promise<void> | void;
}): Promise<T> {
  const retryLimit = Number.isFinite(maxRetries) ? Math.max(0, Math.floor(maxRetries)) : 2;
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    try {
      return await run(attempt);
    } catch (error) {
      if (signal?.aborted || attempt >= retryLimit || !isTransientSegmentBrowserError(error)) {
        throw error;
      }
      await onRetryReset?.(attempt, error);
      await delay(retryDelayMs ?? 300, undefined, { signal });
    }
  }
}

function resolveRenderConcurrency(requested?: number): number {
  if (typeof requested === "number" && Number.isFinite(requested) && requested >= 1) {
    return Math.floor(requested);
  }
  return Math.min(4, Math.max(1, Math.floor(os.cpus().length / 2)));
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

// Both endpoints are inclusive, just like Remotion's frameRange. Each seam belongs
// to the incoming shot and replaces the overlapping frames of both cores.
export function planRenderSegments(storyboard: Storyboard): PlannedRenderSegment[] {
  const timeline = computeShotTimeline(storyboard);
  const segments: PlannedRenderSegment[] = [];
  const append = (
    kind: PlannedRenderSegment["kind"],
    startFrame: number,
    endFrame: number,
    shotIds: string[],
  ) => {
    segments.push({
      index: segments.length,
      kind,
      startFrame,
      endFrame,
      frameCount: endFrame - startFrame + 1,
      shotIds,
    });
  };
  for (const [i, { shot, startFrame, overlapWithPrev }] of timeline.entries()) {
    const coreStart = startFrame + overlapWithPrev;
    if (overlapWithPrev > 0) {
      append("transition_seam", startFrame, coreStart - 1, [timeline[i - 1]!.shot.id, shot.id]);
    }
    const nextOverlap = timeline[i + 1]?.overlapWithPrev ?? 0;
    const coreEnd = startFrame + shot.durationInFrames - nextOverlap - 1;
    if (coreEnd >= coreStart) append("shot_core", coreStart, coreEnd, [shot.id]);
  }
  if (storyboard.shots.length <= 24) return segments;

  // Fast-cut projects would otherwise launch Chromium per shot core. Coalesce
  // contiguous non-seam cores into bounded chunks while keeping transition
  // seams exact and untouched.
  const coalesced: PlannedRenderSegment[] = [];
  let chunk: PlannedRenderSegment | undefined;
  const maxChunkFrames = 360;
  const flushChunk = () => {
    if (!chunk) return;
    chunk.index = coalesced.length;
    coalesced.push(chunk);
    chunk = undefined;
  };
  for (const segment of segments) {
    if (segment.kind === "transition_seam") {
      flushChunk();
      segment.index = coalesced.length;
      coalesced.push(segment);
      continue;
    }
    if (
      chunk &&
      segment.startFrame === chunk.endFrame + 1 &&
      segment.frameCount <= maxChunkFrames - chunk.frameCount
    ) {
      chunk.endFrame = segment.endFrame;
      chunk.frameCount = chunk.endFrame - chunk.startFrame + 1;
      chunk.shotIds.push(...segment.shotIds);
      continue;
    }
    flushChunk();
    chunk = { ...segment, shotIds: [...segment.shotIds] };
  }
  flushChunk();
  return coalesced;
}

export function computeSegmentCachePayload(
  storyboard: Storyboard,
  segment: PlannedRenderSegment,
  scale: number,
  dependencies?: {
    assetHashes?: ReadonlyArray<{ id: string; sha256: string | null }>;
    customShotHashes?: ReadonlyArray<{ id: string; sha256: string }>;
    sharedModulesHash?: string;
  },
) {
  const timeline = computeShotTimeline(storyboard);
  const entries = segment.shotIds.map((id) => timeline.find(({ shot }) => shot.id === id)!);
  const last = timeline.at(-1);
  const showProgressBar = storyboard.showProgressBar !== false;
  const timing =
    !showProgressBar && segment.kind === "shot_core" && entries.length === 1
      ? {
          localStartOffset: segment.startFrame - entries[0]!.startFrame,
          frameCount: segment.frameCount,
        }
      : {
          startFrame: segment.startFrame,
          endFrame: segment.endFrame,
          totalFrames: last ? last.startFrame + last.shot.durationInFrames : 0,
        };
  const {
    theme,
    themeOverrides,
    lookPreset,
    lookIntensity,
    lutId,
    width,
    height,
    fps,
    beatBpm,
    beatPhaseSec,
    beatFrames,
    audioEnergyEnvelope,
    styleBible,
    motionDesignBible,
    storyBlueprint,
    worldEngineSpec,
    fontAssetId,
    sansFontAssetId,
    monoFontAssetId,
    lyricsAssetId,
    lyricStylePreset,
    subtitleStyle,
  } = storyboard;
  return {
    version: 3,
    colorSpace: renderColorSpace,
    segmentKind: segment.kind,
    showProgressBar,
    ...timing,
    scale,
    theme,
    themeOverrides,
    lookPreset,
    lookIntensity,
    lutId,
    width,
    height,
    fps,
    beatBpm,
    beatPhaseSec,
    beatFrames,
    audioEnergyEnvelope: audioEnergyEnvelope && sha256Json(audioEnergyEnvelope),
    styleBible,
    motionDesignBible,
    storyBlueprint,
    worldEngineSpec,
    fontAssetId,
    sansFontAssetId,
    monoFontAssetId,
    ...(lyricsAssetId ? { lyricsAssetId } : {}),
    ...(lyricStylePreset ? { lyricStylePreset } : {}),
    subtitleStyle,
    shots: entries.map(({ shot }) => shot),
    ...dependencies,
  };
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

interface PreviewSheetTarget {
  shotId: string;
  title: string;
  localFrame: number;
  globalFrame: number;
  tag: "open" | "mid" | "end";
}

export function planPreviewSheetTargets(
  storyboard: Storyboard,
  options?: Pick<PreviewSheetOptions, "sampleMode" | "maxShots">,
): PreviewSheetTarget[] {
  const maxShots = options?.maxShots ?? 24;
  if (!Number.isSafeInteger(maxShots) || maxShots < 1) {
    throw new RangeError("Preview sheet maxShots must be a positive integer");
  }
  const timeline = computeShotTimeline(storyboard).slice(0, maxShots);
  const endpoints = (entry: (typeof timeline)[number], index: number) => {
    const { shot, startFrame, overlapWithPrev } = entry;
    const lastFrame = shot.durationInFrames - 1;
    const mid = Math.floor(shot.durationInFrames / 2);
    const nextOverlap = timeline[index + 1]?.overlapWithPrev ?? 0;
    // Sample outside cross-shot transitions and let standalone fades settle.
    const edge =
      shot.transition === "cut" ? 0 : Math.ceil(Math.min(storyboard.fps * 0.23, lastFrame / 4));
    const open = Math.min(mid, overlapWithPrev || edge);
    const end = Math.max(mid, lastFrame - (nextOverlap || edge));
    const target = (localFrame: number, tag: PreviewSheetTarget["tag"]): PreviewSheetTarget => ({
      shotId: shot.id,
      title: shot.title,
      localFrame,
      globalFrame: startFrame + localFrame,
      tag,
    });
    return { open: target(open, "open"), mid: target(mid, "mid"), end: target(end, "end") };
  };

  if (options?.sampleMode === "seam") {
    if (timeline.length === 0) return [];
    if (timeline.length === 1) {
      const single = endpoints(timeline[0]!, 0);
      return [single.open, single.end];
    }
    const pairs: PreviewSheetTarget[] = [];
    for (let i = 1; i < timeline.length; i++) {
      const prev = endpoints(timeline[i - 1]!, i - 1);
      const entry = timeline[i]!;
      const curr = endpoints(entry, i);
      pairs.push(prev.end);
      if (entry.overlapWithPrev > 0) {
        const localFrame = Math.floor(entry.overlapWithPrev / 2);
        pairs.push({
          ...curr.open,
          localFrame,
          globalFrame: entry.startFrame + localFrame,
          tag: "mid",
        });
      }
      pairs.push(curr.open);
    }
    return pairs;
  }

  return timeline.flatMap((entry, i) => {
    const pts = endpoints(entry, i);
    return options?.sampleMode === "tri" ? [pts.open, pts.mid, pts.end] : [pts.mid];
  });
}

interface PreviewSheetResult {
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

interface ShotStill {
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

interface CustomShotSource {
  id: string;
  filename: string;
  sha256: string;
}

interface ActiveRenderJobEntry {
  job: RenderJob;
  cancel: () => void;
  cancelled: boolean;
  formatKey: string;
}

interface LoopbackAssetServer {
  assetUrls: Record<string, string>;
  close: () => Promise<void>;
}

const VERIFIED_PREVIEW_RECEIPT_REL = "renders/stills/latest-verified-preview.json";

export interface VerifiedPreviewReceipt {
  previewContentKey: string;
  sheetRelativePath: string;
  sheetSha256?: string;
  sampleMode: "mid" | "tri" | "seam";
  scale: number;
  verifiedAt: string;
}

export function writeVerifiedPreviewReceipt(
  projectDir: string,
  receipt: VerifiedPreviewReceipt,
): string {
  const target = resolveContainedPath(projectDir, VERIFIED_PREVIEW_RECEIPT_REL);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tempPath = `${target}.${shortId("tmp")}`;
  try {
    fs.writeFileSync(tempPath, `${JSON.stringify(receipt, null, 2)}\n`, "utf8");
    fs.renameSync(tempPath, target);
  } finally {
    fs.rmSync(tempPath, { force: true });
  }
  return target;
}

export function assertVerifiedPreviewReceipt(
  projectDir: string,
  expectedPreviewKey: string,
  options?: { requiredSampleMode?: "mid" | "tri" | "seam" },
): VerifiedPreviewReceipt {
  const target = resolveContainedPath(projectDir, VERIFIED_PREVIEW_RECEIPT_REL);
  if (!fs.statSync(target, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(
      `Final render blocked: no verified preview receipt found at ${VERIFIED_PREVIEW_RECEIPT_REL}. Run render_media(action="preview_sheet", sampleMode="seam") first or pass requireVerifiedPreview=false.`,
    );
  }
  const receipt = JSON.parse(fs.readFileSync(target, "utf8")) as VerifiedPreviewReceipt;
  if (receipt.previewContentKey !== expectedPreviewKey) {
    throw new Error(
      `Final render blocked: verified preview receipt (${receipt.previewContentKey.slice(0, 12)}) does not match current project state (${expectedPreviewKey.slice(0, 12)}). Re-run render_media(action="preview_sheet", sampleMode="seam") after edits.`,
    );
  }
  if (options?.requiredSampleMode && receipt.sampleMode !== options.requiredSampleMode) {
    throw new Error(
      `Final render blocked: verified preview receipt has sampleMode '${receipt.sampleMode}', expected '${options.requiredSampleMode}'. Re-run render_media(action="preview_sheet", sampleMode="${options.requiredSampleMode}").`,
    );
  }
  if (typeof receipt.sheetRelativePath !== "string") {
    throw new Error(
      "Final render blocked: verified preview receipt has no valid sheetRelativePath.",
    );
  }
  let sheetAbs: string;
  try {
    sheetAbs = resolveContainedPath(projectDir, receipt.sheetRelativePath);
  } catch (error) {
    throw new Error(
      `Final render blocked: invalid verified preview sheet path: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  if (!fs.lstatSync(sheetAbs, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(
      `Final render blocked: verified preview sheet is missing or is not a regular file at '${receipt.sheetRelativePath}'.`,
    );
  }
  if (receipt.sheetSha256 !== undefined && sha256File(sheetAbs).sha256 !== receipt.sheetSha256) {
    throw new Error(
      `Final render blocked: verified preview sheet SHA-256 mismatch at '${receipt.sheetRelativePath}'.`,
    );
  }
  return receipt;
}

// Keep the renderer's previous execFile timeout and output limit.
const rendererFfmpegOptions = { timeoutMs: 0, maxBuffer: 1024 * 1024 };
const defaultRepoRoot = fileURLToPath(new URL("../../../../", import.meta.url));
const sampleRate = 48_000;
const renderColorSpace = "bt709";

const LOOPBACK_MIME_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml; charset=utf-8",
  ".glb": "model/gltf-binary",
  ".gltf": "model/gltf+json",
  ".json": "application/json; charset=utf-8",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".wav": "audio/wav",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".ogg": "audio/ogg",
  ".hdr": "application/octet-stream",
  ".exr": "application/octet-stream",
  ".wasm": "application/wasm",
  ".js": "text/javascript; charset=utf-8",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
};

const TEMPLATE_ASSET_PROP_KEYS = [
  "assetId",
  "productAssetId",
  "modelAssetId",
  "blueprintAssetId",
  "screenAssetId",
  "backdropAssetId",
  "hdriAssetId",
  "videoAssetId",
] as const;

const VIDEO_EXTENSIONS: Record<VideoCodec, string> = {
  h264: "mp4",
  vp9: "webm",
  prores: "mov",
  gif: "gif",
};

const MUX_AUDIO_CODECS = { h264: "aac", vp9: "libopus", prores: "pcm_s16le" } as const;

function renderFormat(options?: RenderOptions) {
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

export function isUnmutedVideoClip(shot: Shot): boolean {
  if (shot.props.muted === true) return false;
  if (shot.kind === "template" && shot.componentId === "video_clip") return true;
  return (
    shot.kind === "custom" &&
    typeof shot.props.videoAssetId === "string" &&
    shot.props.videoAssetId.trim().length > 0
  );
}

function isVideoClipAudioUnmuted(shot: Shot, diffusionTrack: boolean): boolean {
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

function renderScale(scale = 1): number {
  if (!Number.isFinite(scale) || scale <= 0 || scale > 16) {
    throw new Error("Render scale must be greater than 0 and at most 16");
  }
  return scale;
}

function fmtNum(value: number): string {
  if (!Number.isFinite(value) || Math.abs(value) < 1e-6) return "0";
  return Number(value.toFixed(4)).toString();
}

function moduleSpecifier(entry: string, filename: string): string {
  const relative = path.relative(path.dirname(entry), filename).replaceAll("\\", "/");
  const specifier =
    path.isAbsolute(relative) || relative.startsWith("../") ? relative : `./${relative}`;
  return JSON.stringify(specifier.replace(/\.tsx?$/, ".js"));
}

function customEntry(entry: string, remotionDir: string, sources: CustomShotSource[]): string {
  const imports = sources.map(
    ({ filename }, index) => `import * as Shot${index} from ${moduleSpecifier(entry, filename)};`,
  );
  const renderers = sources.map(
    ({ id }, index) => `  ${JSON.stringify(id)}: Shot${index}.CustomShot ?? Shot${index}.default,`,
  );
  return [
    'import React from "react";',
    'import { Composition, registerRoot } from "remotion";',
    `import { RemotionRoot } from ${moduleSpecifier(entry, path.join(remotionDir, "Root.tsx"))};`,
    ...imports,
    "const customShotRenderers = {",
    ...renderers,
    "};",
    // Wrap each registered composition without putting React components in serialized input props.
    "function injectRenderers(children) {",
    "  return React.Children.map(children, (child) => {",
    "    if (!React.isValidElement(child)) return child;",
    "    if (child.type === Composition) {",
    "      const Component = child.props.component;",
    "      return React.cloneElement(child, {",
    "        component: (props) => <Component {...props} customShotRenderers={customShotRenderers} />,",
    "      });",
    "    }",
    "    return child.props.children ? React.cloneElement(child, {}, injectRenderers(child.props.children)) : child;",
    "  });",
    "}",
    "function CustomRoot() {",
    "  return <>{injectRenderers(RemotionRoot({}))}</>;",
    "}",
    "registerRoot(CustomRoot);",
    "",
  ].join("\n");
}

function mergeTimeWindows(
  windows: Array<{ startSec: number; endSec: number }>,
): Array<{ startSec: number; endSec: number }> {
  if (windows.length <= 1) return windows;
  const sorted = [...windows].sort((a, b) => a.startSec - b.startSec);
  const merged: Array<{ startSec: number; endSec: number }> = [sorted[0]!];
  for (let i = 1; i < sorted.length; i++) {
    const next = sorted[i]!;
    const current = merged[merged.length - 1]!;
    if (next.startSec <= current.endSec + 0.05) {
      current.endSec = Math.max(current.endSec, next.endSec);
    } else {
      merged.push({ ...next });
    }
  }
  return merged;
}

function buildDuckedVolumeFilter(
  baseVolume: number,
  duckFactor: number,
  windows: Array<{ startSec: number; endSec: number }>,
  duckCuesSec: Array<{ startSec: number; endSec: number; gainDb: number }> = [],
): string {
  const hasLegacy = windows.length > 0 && duckFactor < 0.999;
  const cueBands = duckCuesSec.filter((cue) => cue.gainDb < 0 && cue.endSec > cue.startSec);
  if (!hasLegacy && cueBands.length === 0) {
    return `volume=${fmtNum(baseVolume)}`;
  }
  const maskExpr = (startSec: number, endSec: number): string => {
    const s = Math.max(0, startSec);
    const e = Math.max(s + 0.02, endSec);
    const r = Math.min(0.12, (e - s) / 3);
    const sIn = fmtNum(s);
    const sHold = fmtNum(s + r);
    const eHold = fmtNum(e - r);
    const eOut = fmtNum(e);
    if (r < 0.01) {
      return `between(t,${sIn},${eOut})`;
    }
    return `if(between(t,${sIn},${sHold}),(t-${sIn})/${fmtNum(r)},if(between(t,${sHold},${eHold}),1,if(between(t,${eHold},${eOut}),(${eOut}-t)/${fmtNum(r)},0)))`;
  };
  const attenuationTerms: string[] = [];
  if (hasLegacy) {
    const merged = mergeTimeWindows(windows);
    const duckTerms = merged.map(({ startSec, endSec }) => maskExpr(startSec, endSec));
    const legacyMask = duckTerms.length === 1 ? duckTerms[0]! : `min(1,${duckTerms.join("+")})`;
    attenuationTerms.push(`(1-${fmtNum(1 - duckFactor)}*${legacyMask})`);
  }
  for (const cue of cueBands) {
    const linear = 10 ** (Math.max(-60, cue.gainDb) / 20);
    const depth = 1 - linear;
    attenuationTerms.push(`(1-${fmtNum(depth)}*${maskExpr(cue.startSec, cue.endSec)})`);
  }
  const product = attenuationTerms.length === 1 ? attenuationTerms[0]! : attenuationTerms.join("*");
  return `volume='${fmtNum(baseVolume)}*${product}':eval=frame`;
}

function projectClipWindow(
  window: { startSec: number; endSec: number },
  clipStartSec: number,
  trimSec: number,
): { startSec: number; endSec: number } | undefined {
  const startSec = window.startSec - clipStartSec;
  const endSec = window.endSec - clipStartSec;
  if (endSec <= 0 || startSec >= trimSec) return undefined;
  return {
    startSec: Math.max(0, startSec),
    endSec: Math.min(trimSec, endSec),
  };
}

export function collectAudioClips(
  project: ProjectState,
  shot?: Shot,
  codec: VideoCodec = "h264",
): AudioClip[] {
  const { storyboard } = project;
  const { fps } = storyboard;
  if (
    "noBgmConstraint" in storyboard &&
    storyboard.noBgmConstraint === true &&
    (storyboard.backgroundAudioAssetId || storyboard.musicTracks?.length)
  ) {
    throw new Error(
      "Render preflight failed: noBgmConstraint forbids backgroundAudioAssetId and musicTracks.",
    );
  }
  const clips: AudioClip[] = [];
  const narrationWindows: Array<{ startSec: number; endSec: number }> = [];

  if (shot) {
    if (shot.audioAssetId && shot.subtitlePolicy !== "hidden") {
      clips.push({
        kind: "narration",
        assetId: shot.audioAssetId,
        startFrame: 0,
        durationInFrames: shot.durationInFrames,
        volume: 1,
      });
    }
    return clips;
  }

  const timeline = computeShotTimeline(storyboard);
  const totalFrames = totalStoryboardFrames(storyboard);
  const videoClipAudioWindows: Array<{ startSec: number; endSec: number }> = [];
  const diffusionTrack = storyboard.productionTrack === "diffusion_cinema";
  // Pure-code storyboards retain their legacy BGM ducking behavior.
  const duckUnderVideoClips = !diffusionTrack || resolveCompositionAudio(storyboard, codec);
  for (const { shot: item, startFrame } of timeline) {
    if (item.audioAssetId && item.subtitlePolicy !== "hidden") {
      const assetMeta = project.assets.find((entry) => entry.id === item.audioAssetId);
      const startSec = startFrame / fps;
      const maxEndSec = (startFrame + item.durationInFrames) / fps;
      const endSec = assetMeta?.durationSec
        ? Math.min(maxEndSec, startSec + assetMeta.durationSec)
        : maxEndSec;
      narrationWindows.push({ startSec, endSec });
      clips.push({
        kind: "narration",
        assetId: item.audioAssetId,
        startFrame,
        durationInFrames: item.durationInFrames,
        volume: 1,
      });
    }
    if (
      duckUnderVideoClips &&
      isVideoClipAudioUnmuted(item, diffusionTrack) &&
      Number(item.props.volume ?? 1) > 0.01
    ) {
      videoClipAudioWindows.push({
        startSec: startFrame / fps,
        endSec: (startFrame + item.durationInFrames) / fps,
      });
    }
  }
  const bgmDuckWindows = [...narrationWindows, ...videoClipAudioWindows];

  const globalDuckCuesSec = (storyboard.audioDuckingCues ?? []).map((cue) => ({
    startSec: cue.startFrame / fps,
    endSec: cue.endFrame / fps,
    gainDb: cue.gainDb,
  }));

  if (storyboard.backgroundAudioAssetId) {
    const duckDb = storyboard.backgroundAudioDuckingDb ?? -10;
    const duckFactor = duckDb < 0 ? 10 ** (duckDb / 20) : 1;
    clips.push({
      kind: "bgm",
      assetId: storyboard.backgroundAudioAssetId,
      startFrame: 0,
      durationInFrames: totalFrames,
      volume:
        storyboard.backgroundAudioVolume ??
        (storyboard.category === "music_video" && bgmDuckWindows.length === 0 ? 0.65 : 0.22),
      loop: storyboard.backgroundAudioLoop ?? true,
      duckUnderWindowsSec: bgmDuckWindows,
      duckFactor,
      duckCuesSec: globalDuckCuesSec,
    });
  }

  for (const track of storyboard.musicTracks ?? []) {
    if (track.startFrame >= totalFrames) continue;
    const endFrame = Math.min(totalFrames, track.endFrame ?? totalFrames);
    if (endFrame <= track.startFrame) continue;
    const duckDb = storyboard.backgroundAudioDuckingDb ?? -10;
    const duckFactor = duckDb < 0 ? 10 ** (duckDb / 20) : 1;
    clips.push({
      kind: "bgm",
      assetId: track.assetId,
      startFrame: track.startFrame,
      durationInFrames: endFrame - track.startFrame,
      volume: track.volume ?? 0.22,
      loop: track.loop ?? true,
      fadeInSec:
        track.fadeInSec !== undefined
          ? track.fadeInSec
          : track.fadeInFrames
            ? track.fadeInFrames / fps
            : undefined,
      fadeOutSec:
        track.fadeOutSec !== undefined
          ? track.fadeOutSec
          : track.fadeOutFrames
            ? track.fadeOutFrames / fps
            : undefined,
      sourceTrimStartSec: track.sourceTrimStartSec,
      sourceTrimEndSec: track.sourceTrimEndSec,
      duckUnderWindowsSec: bgmDuckWindows,
      duckFactor,
      duckCuesSec: globalDuckCuesSec,
    });
  }

  for (const cue of storyboard.sfxCues ?? []) {
    const peakOffsetMs = "peakOffsetMs" in cue ? cue.peakOffsetMs : undefined;
    const peakOffsetSec =
      typeof peakOffsetMs === "number" && Number.isFinite(peakOffsetMs) && peakOffsetMs > 0
        ? peakOffsetMs / 1000
        : 0;
    const primingSec =
      "compensateAacPriming" in cue && cue.compensateAacPriming === true ? 1024 / sampleRate : 0;
    // Fractional frames retain sub-frame precision when the muxer converts to audio samples.
    const startFrame = Math.max(0, cue.frame - (peakOffsetSec + primingSec) * fps);
    if (startFrame >= totalFrames) continue;
    clips.push({
      kind: "sfx",
      assetId: cue.assetId,
      startFrame,
      durationInFrames: Math.max(1, totalFrames - startFrame),
      volume: cue.volume ?? 0.65,
      trimDurationSec: cue.durationSec,
    });
  }

  return clips;
}

// A catalog basename and FFmpeg's cwd keep Windows drive letters out of the filter graph.
function videoEncoding(lutPath?: string) {
  if (!lutPath) return ["-c:v", "copy"];
  const file = path.basename(lutPath);
  if (!/^[a-z0-9_-]+\.cube$/i.test(file)) throw new Error("Invalid LUT filename");
  return [
    "-vf",
    `lut3d=file=${file}:interp=tetrahedral`,
    "-c:v",
    "libx264",
    "-crf",
    "16",
    "-pix_fmt",
    "yuv420p",
  ];
}

function hasConfirmedAudio(filename: string): boolean {
  try {
    return probeMedia(filename).hasAudio;
  } catch {
    // Diagnostics can be incomplete when FFprobe cannot inspect a source or render.
    return false;
  }
}

// FFmpeg 8.x `-/filter_complex` compatibility shim lives in `platform/drivers/ffmpegDriver.ts`.

export function buildCompositionAudioDucking(
  project: ProjectState,
  shot?: Shot,
): {
  windowsSec: Array<{ startSec: number; endSec: number }>;
  duckFactor: number;
  cuesSec: Array<{ startSec: number; endSec: number; gainDb: number }>;
} {
  const { storyboard } = project;
  const { fps } = storyboard;
  const duckDb = storyboard.backgroundAudioDuckingDb ?? -10;
  const duckFactor = duckDb < 0 ? 10 ** (duckDb / 20) : 1;
  if (shot) {
    const windowsSec =
      shot.audioAssetId && shot.subtitlePolicy !== "hidden"
        ? [{ startSec: 0, endSec: shot.durationInFrames / fps }]
        : [];
    return { windowsSec, duckFactor, cuesSec: [] };
  }
  const windowsSec: Array<{ startSec: number; endSec: number }> = [];
  for (const { shot: item, startFrame } of computeShotTimeline(storyboard)) {
    if (!item.audioAssetId || item.subtitlePolicy === "hidden") continue;
    const assetMeta = project.assets.find((entry) => entry.id === item.audioAssetId);
    const startSec = startFrame / fps;
    const maxEndSec = (startFrame + item.durationInFrames) / fps;
    windowsSec.push({
      startSec,
      endSec: assetMeta?.durationSec
        ? Math.min(maxEndSec, startSec + assetMeta.durationSec)
        : maxEndSec,
    });
  }
  const cuesSec = (storyboard.audioDuckingCues ?? []).map((cue) => ({
    startSec: cue.startFrame / fps,
    endSec: cue.endFrame / fps,
    gainDb: cue.gainDb,
  }));
  return { windowsSec, duckFactor, cuesSec };
}

export function buildMuxAudioArgs(params: {
  source: string;
  destination: string;
  clips: AudioClip[];
  resolveAsset: (id: string) => string;
  fps: number;
  durationInFrames: number;
  includeSourceAudio?: boolean;
  sourceDuckUnderWindowsSec?: Array<{ startSec: number; endSec: number }>;
  sourceDuckFactor?: number;
  sourceDuckCuesSec?: Array<{ startSec: number; endSec: number; gainDb: number }>;
  codec?: keyof typeof MUX_AUDIO_CODECS;
  normalizeLoudness?: boolean;
  audioMasteringMode?: AudioMasteringMode;
  allowQuietBoost?: boolean;
  isMusicDriven?: boolean;
  lutPath?: string;
  filterScriptPath?: string;
  filterScriptFlag?: "-/filter_complex" | "-filter_complex_script";
  loudnessPass?:
    | "measure"
    | { inputI: number; inputTp: number; inputLra: number; threshold: number; offset: number };
}): string[] {
  const {
    source,
    destination,
    clips,
    resolveAsset,
    fps,
    durationInFrames,
    includeSourceAudio,
    codec = "h264",
    normalizeLoudness = false,
  } = params;
  const durationSec = durationInFrames / fps;
  const args = ["-y", "-hide_banner", "-loglevel", "error", "-nostdin", "-i", source];

  if (clips.length === 0 && !includeSourceAudio) {
    args.push(
      "-f",
      "lavfi",
      "-i",
      `anullsrc=r=${sampleRate}:cl=stereo`,
      "-map",
      "0:v:0",
      "-map",
      "1:a:0",
    );
  } else {
    const filters: string[] = [];
    const mixLabels: string[] = [];

    if (includeSourceAudio) {
      const sourceDuckWindows = params.sourceDuckUnderWindowsSec ?? [];
      const sourceDuckCues = params.sourceDuckCuesSec ?? [];
      const hasSourceDuck =
        (sourceDuckWindows.length > 0 && (params.sourceDuckFactor ?? 1) < 0.999) ||
        sourceDuckCues.some((cue) => cue.gainDb < 0 && cue.endSec > cue.startSec);
      const sourceDuckFilter = hasSourceDuck
        ? `,${buildDuckedVolumeFilter(1, params.sourceDuckFactor ?? 1, sourceDuckWindows, sourceDuckCues)}`
        : "";
      filters.push(
        `[0:a:0]aformat=sample_rates=${sampleRate}:channel_layouts=stereo,` +
          `asetpts=PTS-STARTPTS,atrim=duration=${fmtNum(durationSec)}${sourceDuckFilter}[acomp]`,
      );
      mixLabels.push("[acomp]");
    }

    let nextInputIdx = 1;
    // Keep looping BGM inputs isolated, but open repeated non-looping SFX/narration
    // files once and split their streams into per-cue filter chains.
    const sourceInputIndices = new Map<string, number>();
    const clipInputIndices = new Map<number, number>();
    clips.forEach((clip, index) => {
      const resolved = resolveAsset(clip.assetId);
      if (clip.kind === "bgm" && clip.loop) {
        const hasSourceTrim =
          clip.sourceTrimStartSec !== undefined || clip.sourceTrimEndSec !== undefined;
        if (hasSourceTrim) {
          // Looping a source-trimmed slice happens inside the filter graph via atrim + aloop.
          args.push("-i", resolved);
        } else {
          args.push("-stream_loop", "-1", "-i", resolved);
        }
        clipInputIndices.set(index, nextInputIdx);
        nextInputIdx += 1;
        return;
      }
      const existing = sourceInputIndices.get(resolved);
      if (existing !== undefined) {
        clipInputIndices.set(index, existing);
        return;
      }
      args.push("-i", resolved);
      sourceInputIndices.set(resolved, nextInputIdx);
      clipInputIndices.set(index, nextInputIdx);
      nextInputIdx += 1;
    });

    const clipsByInput = new Map<number, Array<{ clip: AudioClip; index: number }>>();
    clips.forEach((clip, index) => {
      const inputIdx = clipInputIndices.get(index)!;
      const entries = clipsByInput.get(inputIdx) ?? [];
      entries.push({ clip, index });
      clipsByInput.set(inputIdx, entries);
    });

    for (const [inputIdx, entries] of clipsByInput) {
      const splitLabels = entries.map(({ index }) => `[split_${index}]`);
      if (entries.length > 1) {
        filters.push(`[${inputIdx}:a:0]asplit=${entries.length}${splitLabels.join("")}`);
      }
      for (const [entryIndex, { clip, index }] of entries.entries()) {
        const delaySamples = Math.round((clip.startFrame * sampleRate) / fps);
        const trimSec =
          clip.trimDurationSec !== undefined
            ? Math.min(clip.trimDurationSec, clip.durationInFrames / fps)
            : clip.durationInFrames / fps;
        const clipStartSec = clip.startFrame / fps;
        const chain: string[] = [
          `aformat=sample_rates=${sampleRate}:channel_layouts=stereo`,
          "asetpts=PTS-STARTPTS",
        ];
        let effectiveSourceDur: number | undefined;
        if (clip.sourceTrimStartSec !== undefined || clip.sourceTrimEndSec !== undefined) {
          const trimParts: string[] = [];
          const startVal = clip.sourceTrimStartSec ?? 0;
          if (clip.sourceTrimStartSec !== undefined && clip.sourceTrimStartSec > 0) {
            trimParts.push(`start=${fmtNum(clip.sourceTrimStartSec)}`);
          }
          if (clip.sourceTrimEndSec !== undefined && clip.sourceTrimEndSec > startVal) {
            trimParts.push(`end=${fmtNum(clip.sourceTrimEndSec)}`);
            effectiveSourceDur = clip.sourceTrimEndSec - startVal;
          }
          if (trimParts.length > 0) {
            chain.push(`atrim=${trimParts.join(":")}`, "asetpts=PTS-STARTPTS");
            if (clip.kind === "bgm" && clip.loop) {
              const loopSamples =
                effectiveSourceDur !== undefined
                  ? Math.max(1, Math.round(effectiveSourceDur * sampleRate))
                  : 2_147_483_647;
              chain.push(`aloop=loop=-1:size=${loopSamples}`);
            }
          }
        }
        const effectiveOutSec =
          !clip.loop && effectiveSourceDur !== undefined
            ? Math.min(trimSec, effectiveSourceDur)
            : trimSec;
        chain.push(`atrim=duration=${fmtNum(trimSec)}`);
        if (clip.fadeInSec !== undefined && clip.fadeInSec > 0) {
          chain.push(`afade=t=in:st=0:d=${fmtNum(clip.fadeInSec)}`);
        }
        if (clip.fadeOutSec !== undefined && clip.fadeOutSec > 0) {
          const fadeOutStart = Math.max(0, effectiveOutSec - clip.fadeOutSec);
          chain.push(`afade=t=out:st=${fmtNum(fadeOutStart)}:d=${fmtNum(clip.fadeOutSec)}`);
        }
        if (clip.kind === "bgm") {
          const duckWindows = (clip.duckUnderWindowsSec ?? [])
            .map((window) => projectClipWindow(window, clipStartSec, trimSec))
            .filter((window): window is { startSec: number; endSec: number } => Boolean(window));
          const duckCuesSec: Array<{ startSec: number; endSec: number; gainDb: number }> = [];
          for (const cue of clip.duckCuesSec ?? []) {
            const window = projectClipWindow(cue, clipStartSec, trimSec);
            if (window) duckCuesSec.push({ ...window, gainDb: cue.gainDb });
          }
          chain.push(
            buildDuckedVolumeFilter(clip.volume, clip.duckFactor ?? 1, duckWindows, duckCuesSec),
          );
        } else if (Math.abs(clip.volume - 1) > 1e-4) {
          chain.push(`volume=${fmtNum(clip.volume)}`);
        }
        if (delaySamples > 0) {
          chain.push(`adelay=${delaySamples}S:all=1`);
        }
        const sourceLabel = entries.length > 1 ? splitLabels[entryIndex]! : `[${inputIdx}:a:0]`;
        filters.push(`${sourceLabel}${chain.join(",")}[a${index}]`);
        mixLabels.push(`[a${index}]`);
      }
    }

    const pass = params.loudnessPass;
    let loudness = "loudnorm=I=-14:TP=-1.5:LRA=11";
    if (pass === "measure") loudness += ":print_format=json";
    else if (pass) {
      loudness += `:measured_I=${pass.inputI}:measured_TP=${pass.inputTp}:measured_LRA=${pass.inputLra}:measured_thresh=${pass.threshold}:offset=${pass.offset}:linear=true`;
    }
    // The limiter's automatic makeup gain would raise a normalized mix above its target.
    const useMusicPreserve = params.audioMasteringMode === "music_preserve";
    const masterFilters = [
      `apad=whole_dur=${fmtNum(durationSec)}`,
      `atrim=duration=${fmtNum(durationSec)}`,
      useMusicPreserve
        ? "alimiter=limit=0.84:attack=2:release=40:level=disabled[audio]"
        : normalizeLoudness
          ? `${loudness}[audio]`
          : "alimiter=limit=0.92:level=disabled[audio]",
    ].join(",");
    if (mixLabels.length === 1) {
      filters.push(`${mixLabels[0]}${masterFilters}`);
    } else {
      filters.push(
        `${mixLabels.join("")}amix=inputs=${mixLabels.length}:normalize=0,${masterFilters}`,
      );
    }
    if (params.filterScriptPath) {
      fs.writeFileSync(params.filterScriptPath, filters.join(";"), "utf8");
      const flag = params.filterScriptFlag ?? resolveFilterComplexFileFlag(resolveFfmpegBinary());
      args.push(flag, params.filterScriptPath);
    } else {
      args.push("-filter_complex", filters.join(";"));
    }
    if (pass === "measure") {
      args.push("-loglevel", "info", "-nostats", "-map", "[audio]", "-f", "null", "-");
      return args;
    }
    args.push("-map", "0:v:0", "-map", "[audio]");
  }

  args.push(...videoEncoding(params.lutPath), "-c:a", MUX_AUDIO_CODECS[codec]);
  if (normalizeLoudness) args.push("-ar", String(sampleRate));
  // Audio graph pads via apad=whole_dur and trims to exact durationSec; avoid -shortest dropping the tail video frame.
  args.push("-frames:v", String(params.durationInFrames), "-t", fmtNum(durationSec));
  if (codec !== "vp9") args.push("-movflags", "+faststart");
  args.push(destination);
  return args;
}

export type EffectiveMasteringMode =
  | "broadcast_lufs14"
  | "music_preserve"
  | "music_preserve_boosted";

export function decideMusicPreserveMastering(input: {
  requestedMode: AudioMasteringMode;
  measuredInputI: number | undefined;
  isMusicDriven?: boolean;
  hasNarration?: boolean;
  allowQuietBoost?: boolean;
}): { effectiveMode: EffectiveMasteringMode; normalizeLoudness: boolean; reason: string } {
  const { requestedMode, measuredInputI, isMusicDriven, hasNarration, allowQuietBoost } = input;
  if (requestedMode === "broadcast_lufs14") {
    return {
      effectiveMode: "broadcast_lufs14",
      normalizeLoudness: true,
      reason: "explicit_broadcast_lufs14",
    };
  }
  const hasMeasurement = measuredInputI !== undefined && Number.isFinite(measuredInputI);
  if (requestedMode === "music_preserve") {
    if (allowQuietBoost === true && hasMeasurement && measuredInputI < -16.5) {
      return {
        effectiveMode: "music_preserve_boosted",
        normalizeLoudness: true,
        reason: "quiet_music_preserve_boosted_to_lufs14",
      };
    }
    return {
      effectiveMode: "music_preserve",
      normalizeLoudness: false,
      reason: "music_preserve_limiter_only",
    };
  }
  if (
    isMusicDriven &&
    !hasNarration &&
    hasMeasurement &&
    measuredInputI >= -12.5 &&
    measuredInputI <= -6.0
  ) {
    return {
      effectiveMode: "music_preserve",
      normalizeLoudness: false,
      reason: "auto_preserve_loud_music",
    };
  }
  return {
    effectiveMode: "broadcast_lufs14",
    normalizeLoudness: true,
    reason: "auto_broadcast_lufs14",
  };
}

async function finishVideo(
  params: Parameters<typeof buildMuxAudioArgs>[0],
  mixAudio: boolean,
  signal?: AbortSignal,
): Promise<void> {
  const ffmpegOptions = { ...rendererFfmpegOptions, binary: resolveFfmpegBinary(), signal };
  const cleanupPaths: string[] = [];
  const runWithFilterScript = async (
    buildArgs: (filterScriptPath: string) => string[],
    hash: string,
    runOptions: Parameters<typeof runFfmpeg>[1],
  ): Promise<{ stdout: string; stderr: string }> => {
    const filterScriptPath = path.join(
      path.dirname(params.destination),
      `${path.parse(params.destination).name}.filter-${hash}.txt`,
    );
    cleanupPaths.push(filterScriptPath);
    return runFfmpeg(buildArgs(filterScriptPath), runOptions);
  };
  const absoluteGraph = buildMuxAudioArgs(params);
  const filterIdx = absoluteGraph.indexOf("-filter_complex");
  const filterGraph = filterIdx >= 0 ? (absoluteGraph[filterIdx + 1] ?? "") : "";
  const filterPrefixes = absoluteGraph
    .slice(0, filterIdx)
    .reduce((sum, arg) => sum + arg.length + 1, 0);
  const filterSuffixes = absoluteGraph
    .slice(filterIdx + 2)
    .reduce((sum, arg) => sum + arg.length + 1, 0);
  const filterCommandLength = filterPrefixes + filterGraph.length + filterSuffixes;
  const useScript = mixAudio && (params.clips.length > 16 || filterCommandLength > 24_000);
  try {
    const requestedMode = params.audioMasteringMode ?? "auto";
    let effectiveParams = params;
    if (
      mixAudio &&
      (params.clips.length || params.includeSourceAudio) &&
      (requestedMode !== "auto" || params.normalizeLoudness)
    ) {
      // Measure the mixed timeline, including narration ducking, before encoding the delivery file.
      const measureParams: typeof params = {
        ...params,
        audioMasteringMode: "broadcast_lufs14",
        normalizeLoudness: true,
        loudnessPass: "measure",
      };
      const { stderr } = useScript
        ? await runWithFilterScript(
            (filterScriptPath) => buildMuxAudioArgs({ ...measureParams, filterScriptPath }),
            `measure-${randomBytes(6).toString("hex")}`,
            ffmpegOptions,
          )
        : await runFfmpeg(buildMuxAudioArgs(measureParams), ffmpegOptions);
      const report = stderr.match(/\{\s*"input_i"[^}]+\}/)?.[0];
      if (!report && requestedMode !== "music_preserve") {
        throw new Error("Missing FFmpeg loudness measurement");
      }
      const measured = report ? JSON.parse(report) : undefined;
      const values = measured
        ? {
            inputI: Number(measured.input_i),
            inputTp: Number(measured.input_tp),
            inputLra: Number(measured.input_lra),
            threshold: Number(measured.input_thresh),
            offset: Number(measured.target_offset),
          }
        : undefined;
      const decision = decideMusicPreserveMastering({
        requestedMode,
        measuredInputI: values?.inputI,
        isMusicDriven: params.isMusicDriven,
        hasNarration: params.clips.some((clip) => clip.kind === "narration"),
        allowQuietBoost: params.allowQuietBoost,
      });
      effectiveParams = {
        ...params,
        audioMasteringMode:
          decision.effectiveMode === "music_preserve" ? "music_preserve" : "broadcast_lufs14",
        normalizeLoudness: decision.normalizeLoudness,
        loudnessPass:
          decision.normalizeLoudness && values && Object.values(values).every(Number.isFinite)
            ? values
            : undefined,
      };
    }
    const runOptions = {
      ...ffmpegOptions,
      cwd: effectiveParams.lutPath ? path.dirname(effectiveParams.lutPath) : undefined,
    };
    if (mixAudio) {
      if (useScript) {
        await runWithFilterScript(
          (filterScriptPath) => buildMuxAudioArgs({ ...effectiveParams, filterScriptPath }),
          randomBytes(6).toString("hex"),
          runOptions,
        );
      } else {
        await runFfmpeg(buildMuxAudioArgs(effectiveParams), runOptions);
      }
    } else {
      await runFfmpeg(
        [
          "-y",
          "-hide_banner",
          "-loglevel",
          "error",
          "-nostdin",
          "-i",
          params.source,
          ...videoEncoding(params.lutPath),
          "-c:a",
          "copy",
          "-movflags",
          "+faststart",
          params.destination,
        ],
        runOptions,
      );
    }
  } finally {
    for (const cleanupPath of cleanupPaths) fs.rmSync(cleanupPath, { force: true });
  }
}

function scaledH264Dimension(dimension: number, scale: number): number {
  // Remotion reduces the composition dimension until the scaled H.264 dimension is even.
  let scaled = Math.round(dimension * scale);
  while (scaled % 2 !== 0) {
    dimension -= 1;
    scaled = Math.round(dimension * scale);
  }
  return scaled;
}

function collectScopedAssetIds(
  storyboard: ProjectState["storyboard"],
  shot?: Shot,
): Set<string> | undefined {
  if (!shot || shot.kind === "custom") {
    return undefined;
  }
  const ids = new Set<string>();
  if (storyboard.fontAssetId) ids.add(storyboard.fontAssetId);
  if (storyboard.sansFontAssetId) ids.add(storyboard.sansFontAssetId);
  if (storyboard.monoFontAssetId) ids.add(storyboard.monoFontAssetId);
  if (storyboard.lyricsAssetId) ids.add(storyboard.lyricsAssetId);
  if (shot.captionAssetId) ids.add(shot.captionAssetId);
  for (const key of TEMPLATE_ASSET_PROP_KEYS) {
    const val = shot.props[key];
    if (typeof val === "string" && val.length > 0) ids.add(val);
  }
  return ids;
}

interface ServedAsset {
  filePath: string;
  isBlueprint?: boolean;
  supportsRanges?: boolean;
}

function parseByteRange(range: string, size: number): { start: number; end: number } | undefined {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(range.trim());
  if (!match || size === 0) return undefined;
  const [, from, to] = match;
  if (!from) {
    const suffixLength = Number(to);
    if (!(suffixLength > 0)) return undefined;
    return { start: Math.max(0, size - suffixLength), end: size - 1 };
  }
  const start = Number(from);
  const end = to ? Math.min(Number(to), size - 1) : size - 1;
  return start <= end ? { start, end } : undefined;
}

function serveAsset(req: IncomingMessage, res: ServerResponse, entry: ServedAsset): void {
  const { filePath, isBlueprint, supportsRanges } = entry;
  const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (!stat?.isFile()) {
    res.writeHead(404).end();
    return;
  }
  const headers: Record<string, string | number> = {
    "Content-Type":
      LOOPBACK_MIME_TYPES[path.extname(filePath).toLowerCase()] ?? "application/octet-stream",
    "Access-Control-Allow-Origin": "*",
    "Cache-Control": "no-store",
  };
  if (supportsRanges) {
    headers["Accept-Ranges"] = "bytes";
    headers["Access-Control-Expose-Headers"] = "Accept-Ranges, Content-Range";
  }
  if (isBlueprint) {
    const body = Buffer.from(
      stripOpaqueLightSvgBackgrounds(fs.readFileSync(filePath, "utf8")),
      "utf8",
    );
    res.writeHead(200, { ...headers, "Content-Length": body.byteLength });
    res.end(req.method === "HEAD" ? undefined : body);
    return;
  }
  const range =
    supportsRanges && req.headers.range ? parseByteRange(req.headers.range, stat.size) : undefined;
  if (range) {
    headers["Content-Range"] = `bytes ${range.start}-${range.end}/${stat.size}`;
    headers["Content-Length"] = range.end - range.start + 1;
  } else if (supportsRanges && req.headers.range) {
    res.writeHead(416, { ...headers, "Content-Range": `bytes */${stat.size}` }).end();
    return;
  } else {
    headers["Content-Length"] = stat.size;
  }
  res.writeHead(range ? 206 : 200, headers);
  if (req.method === "HEAD") res.end();
  else pipeline(fs.createReadStream(filePath, range), res, () => {});
}

async function startLoopbackAssetServer(
  workspace: IVideoWorkspace,
  project: ProjectState,
  repoRoot: string,
  shot?: Shot,
): Promise<LoopbackAssetServer> {
  const { projectDir } = workspace.getProjectPaths(project.id);
  const scopedIds = collectScopedAssetIds(project.storyboard, shot);
  const captionIds: string[] = [];
  const servedAssets = new Map<string, ServedAsset>();

  for (const asset of project.assets) {
    if (scopedIds && !scopedIds.has(asset.id)) continue;
    if (asset.kind === "captions") {
      captionIds.push(asset.id);
      continue;
    }
    const filePath = resolveContainedPath(projectDir, asset.relativePath);
    if (!fs.statSync(filePath, { throwIfNoEntry: false })?.isFile()) continue;
    servedAssets.set(asset.id, {
      filePath,
      isBlueprint:
        asset.kind === "svg_blueprint" || path.extname(filePath).toLowerCase() === ".svg",
      supportsRanges: asset.kind === "video" || asset.kind === "audio",
    });
  }

  // Keep small captions JSON inline so compositions decode synchronously with zero async fetch.
  const inlineCaptions =
    captionIds.length > 0
      ? workspace.resolveAssetDataUris(project.id, { assetIds: captionIds, includeCaptions: true })
      : {};
  const dracoDir = path.join(
    repoRoot,
    "node_modules",
    "three",
    "examples",
    "jsm",
    "libs",
    "draco",
    "gltf",
  );
  const hasDraco = fs.statSync(dracoDir, { throwIfNoEntry: false })?.isDirectory() === true;

  if (servedAssets.size === 0 && !hasDraco) {
    return { assetUrls: inlineCaptions, close: async () => undefined };
  }

  const token = randomBytes(16).toString("hex");
  const assetPrefix = `/${token}/assets/`;
  const dracoPrefix = `/${token}/draco/`;
  const server = http.createServer((req, res) => {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { Allow: "GET, HEAD" }).end();
      return;
    }
    const urlPath = (req.url ?? "").split("?", 1)[0]!;
    let entry: ServedAsset | undefined;
    try {
      if (urlPath.startsWith(assetPrefix)) {
        const encodedId = urlPath.slice(assetPrefix.length).split("/", 1)[0]!;
        entry = servedAssets.get(decodeURIComponent(encodedId));
      } else if (hasDraco && urlPath.startsWith(dracoPrefix)) {
        const relativePath = decodeURIComponent(urlPath.slice(dracoPrefix.length));
        entry = { filePath: resolveContainedPath(dracoDir, relativePath) };
      }
    } catch {
      res.writeHead(404).end();
      return;
    }
    if (!entry) {
      res.writeHead(404).end();
      return;
    }
    try {
      serveAsset(req, res, entry);
    } catch {
      if (res.headersSent) res.destroy();
      else res.writeHead(500).end();
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    server.close();
    throw new Error("Failed to bind loopback asset server");
  }
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const assetUrls = {
    ...inlineCaptions,
    ...Object.fromEntries(
      Array.from(servedAssets, ([id, { filePath }]) => [
        id,
        `${baseUrl}${assetPrefix}${encodeURIComponent(id)}/${encodeURIComponent(path.basename(filePath))}`,
      ]),
    ),
    ...(hasDraco ? { __draco_decoder_path__: `${baseUrl}${dracoPrefix}` } : {}),
  };
  return {
    assetUrls,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

function computeSharedModulesHash(projectDir: string): string | undefined {
  const sharedDir = resolveContainedPath(projectDir, "shots/_shared");
  if (!fs.statSync(sharedDir, { throwIfNoEntry: false })?.isDirectory()) {
    return undefined;
  }
  return computeDirectoryHash(sharedDir);
}

function writeAtomicJson(filename: string, value: unknown): void {
  const temp = `${filename}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify(value), { flag: "wx" });
    fs.renameSync(temp, filename);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

function readJson(filename: string): unknown {
  if (!fs.lstatSync(filename, { throwIfNoEntry: false })?.isFile()) return undefined;
  try {
    return JSON.parse(fs.readFileSync(filename, "utf8"));
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

function isProcessAlive(pid: number): boolean {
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

interface SegmentProgress {
  segmented: true;
  cachedSegments: number;
  totalSegments: number;
}

function hasCachedSegment(
  videoPath: string,
  metadataPath: string,
  expected: { frameCount: number; width: number; height: number; fps: number },
): boolean {
  const meta = readJson(metadataPath) as
    | (Partial<typeof expected> & { sha256?: string })
    | undefined;
  return (
    meta?.frameCount === expected.frameCount &&
    meta.width === expected.width &&
    meta.height === expected.height &&
    meta.fps === expected.fps &&
    fs.lstatSync(videoPath, { throwIfNoEntry: false })?.isFile() === true &&
    sha256File(videoPath).sha256 === meta.sha256
  );
}

async function concatSegments(
  projectDir: string,
  files: string[],
  destination: string,
  signal: AbortSignal,
): Promise<void> {
  const dir = resolveContainedPath(projectDir, ".tmp");
  fs.mkdirSync(dir, { recursive: true });
  const list = resolveContainedPath(dir, `${shortId("concat")}.txt`);
  // FFmpeg resolves relative paths against the list, avoiding Windows drive letters.
  const lines = files.map((file) => {
    const relative = path.relative(dir, file).split(path.sep).join("/");
    return `file '${relative.replaceAll("'", "'\\''")}'\n`;
  });
  try {
    fs.writeFileSync(list, lines.join(""), { flag: "wx" });
    await runFfmpeg(
      [
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-nostdin",
        "-f",
        "concat",
        "-safe",
        "0",
        "-i",
        list,
        "-c:v",
        "copy",
        destination,
      ],
      { ...rendererFfmpegOptions, signal },
    );
  } finally {
    fs.rmSync(list, { force: true });
  }
}

export function pruneBundleCache(bundlesDir: string, keepName: string, maxKeep = 12): number {
  let removed = 0;
  if (maxKeep < 1 || !fs.statSync(bundlesDir, { throwIfNoEntry: false })?.isDirectory()) {
    return 0;
  }
  const entries = fs
    .readdirSync(bundlesDir, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isDirectory() &&
        entry.name !== keepName &&
        !entry.name.startsWith("build-") &&
        !entry.name.startsWith("."),
    )
    .map((entry) => {
      const fullPath = path.join(bundlesDir, entry.name);
      const stat = fs.statSync(fullPath, { throwIfNoEntry: false });
      return { name: entry.name, fullPath, mtimeMs: stat?.mtimeMs ?? 0 };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  const surplus = entries.slice(Math.max(0, maxKeep - 1));
  for (const item of surplus) {
    try {
      fs.rmSync(item.fullPath, { recursive: true, force: true });
      removed += 1;
    } catch {
      // Ignore busy/locked bundles on Windows.
    }
  }
  return removed;
}

export class VideoRenderer {
  private readonly bundles = new Map<string, Promise<string>>();
  private readonly jobs = new Map<string, ActiveRenderJobEntry>();

  constructor(
    private readonly workspace: IVideoWorkspace,
    private readonly options: { repoRoot?: string; browserExecutablePath?: string } = {},
  ) {}

  startFinalRenderJob(projectId: string, options?: AsyncRenderJobOptions): RenderJob {
    return this.startRenderJob(projectId, "final", undefined, options);
  }

  startShotPreviewJob(
    projectId: string,
    shotId: string,
    options?: AsyncRenderJobOptions,
  ): RenderJob {
    return this.startRenderJob(projectId, "shot_preview", shotId, options);
  }

  startPreviewSheetJob(projectId: string, options?: PreviewSheetOptions): RenderJob {
    const now = new Date().toISOString();
    const jobId = shortId("rjob");
    const { cancelSignal, cancel } = makeCancelSignal();
    const entry: ActiveRenderJobEntry = {
      job: RenderJobSchema.parse({
        jobId,
        pid: process.pid,
        projectId,
        kind: "preview_sheet",
        status: "queued",
        phase: "queued",
        progress: 0,
        renderedFrames: 0,
        totalFrames: 0,
        startedAt: now,
        updatedAt: now,
      }),
      cancel,
      cancelled: false,
      formatKey: "",
    };
    this.persistJob(entry.job);
    this.jobs.set(jobId, entry);

    void Promise.resolve()
      .then(async () => {
        if (entry.cancelled) return;
        entry.job = {
          ...entry.job,
          status: "running",
          phase: "rendering",
          updatedAt: new Date().toISOString(),
        };
        this.persistJob(entry.job);
        const result = await this.renderStoryboardPreviewSheet(projectId, {
          ...options,
          cancelSignal,
        });
        if (entry.cancelled) return;
        const completedAt = new Date().toISOString();
        entry.job = RenderJobSchema.parse({
          ...entry.job,
          status: "completed",
          phase: "completed",
          progress: 1,
          renderedFrames: result.tiles.length,
          totalFrames: result.tiles.length,
          updatedAt: completedAt,
          completedAt,
          absolutePath: result.absolutePath,
          artifact: {
            kind: "preview_sheet",
            renderId: shortId("render"),
            relativePath: result.relativePath,
            ...sha256File(result.absolutePath),
            durationMs: result.durationMs,
            cacheHit: result.cacheHit,
            inputHash: result.inputHash,
            width: result.width,
            height: result.height,
            fps: result.fps,
            createdAt: completedAt,
          },
        });
        this.persistJob(entry.job);
      })
      .catch((error: unknown) => {
        if (entry.cancelled) return;
        const completedAt = new Date().toISOString();
        entry.job = {
          ...entry.job,
          status: "failed",
          phase: "failed",
          updatedAt: completedAt,
          completedAt,
          error: error instanceof Error ? error.message : String(error),
        };
        this.persistJob(entry.job);
      });
    return { ...entry.job };
  }

  private get jobsDir(): string {
    return resolveContainedPath(this.workspace.dataRoot, "render-jobs");
  }

  private persistJob(job: RenderJob): void {
    const dir = this.jobsDir;
    fs.mkdirSync(dir, { recursive: true });
    writeAtomicJson(resolveContainedPath(dir, `${job.jobId}.json`), job);
  }

  private readPersistedJob(jobId: string): RenderJob | undefined {
    if (!/^[\w-]+$/.test(jobId)) return undefined;
    const filename = resolveContainedPath(this.jobsDir, `${jobId}.json`);
    const parsed = RenderJobSchema.safeParse(readJson(filename));
    if (!parsed.success || parsed.data.jobId !== jobId) return undefined;
    const job = parsed.data;
    if (
      (job.status === "queued" || job.status === "running") &&
      (!job.pid || job.pid === process.pid || !isProcessAlive(job.pid))
    ) {
      const now = new Date().toISOString();
      job.status = "failed";
      job.phase = "failed";
      job.updatedAt = now;
      job.completedAt = now;
      job.etaSec = undefined;
      job.error =
        "Render process interrupted before completion; cached shot segments (if any) are preserved for resume";
      this.persistJob(job);
    }
    return job;
  }

  getRenderJob(jobId: string): RenderJob | undefined {
    const entry = this.jobs.get(jobId);
    return entry ? { ...entry.job } : this.readPersistedJob(jobId);
  }

  listRenderJobs(projectId?: string): RenderJob[] {
    const all = Array.from(this.jobs.values(), ({ job }) => ({ ...job }));
    const dir = this.jobsDir;
    if (fs.existsSync(dir)) {
      for (const file of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!file.isFile() || !file.name.endsWith(".json")) continue;
        const id = file.name.slice(0, -5);
        if (this.jobs.has(id)) continue;
        const job = this.readPersistedJob(id);
        if (job) all.push(job);
      }
    }
    const filtered = projectId ? all.filter((job) => job.projectId === projectId) : all;
    return filtered.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
  }

  hasActiveRenderJobs(projectId?: string): boolean {
    for (const entry of this.jobs.values()) {
      if (projectId !== undefined && entry.job.projectId !== projectId) continue;
      if (entry.job.status === "queued" || entry.job.status === "running") return true;
    }
    return false;
  }

  clearBundleCache(): { clearedMemoryEntries: number } {
    if (this.hasActiveRenderJobs()) {
      throw new Error("Cannot clear Remotion bundle cache while render jobs are queued or running");
    }
    const clearedMemoryEntries = this.bundles.size;
    this.bundles.clear();
    return { clearedMemoryEntries };
  }

  cancelRenderJob(jobId: string): RenderJob {
    const entry = this.jobs.get(jobId);
    if (!entry) {
      const job = this.readPersistedJob(jobId);
      if (!job) throw new Error(`Unknown render job '${jobId}'`);
      // Only jobs owned by another live process remain active after reading the job file.
      if (job.status === "queued" || job.status === "running") {
        throw new Error(
          `Active render job '${jobId}' is owned by another live process (pid=${job.pid}) and cannot be signalled from this instance.`,
        );
      }
      return job;
    }
    if (entry.job.status === "queued" || entry.job.status === "running") {
      entry.cancelled = true;
      const now = new Date().toISOString();
      entry.job = RenderJobSchema.parse({
        ...entry.job,
        status: "cancelled",
        phase: "cancelled",
        updatedAt: now,
        completedAt: now,
        etaSec: undefined,
      });
      try {
        entry.cancel();
      } catch {
        // Ignore cancellation signal errors if already terminated.
      }
      this.persistJob(entry.job);
    }
    return { ...entry.job };
  }

  private startRenderJob(
    projectId: string,
    kind: "final" | "shot_preview",
    shotId: string | undefined,
    options?: AsyncRenderJobOptions,
  ): RenderJob {
    const project = this.workspace.loadProject(projectId);
    const shot = shotId ? project.storyboard.shots.find((s) => s.id === shotId) : undefined;
    if (shotId && !shot) {
      throw new Error(`Shot ${shotId} does not exist in project ${projectId}`);
    }

    const totalFrames = shot ? shot.durationInFrames : totalStoryboardFrames(project.storyboard);
    const segmented = shouldSegment(project.storyboard, totalFrames, options, shot);
    // Deduplicate concurrent active renders with the same render and preview requirements.
    const formatKey = sha256Json({
      ...renderFormat(options),
      segmented,
      scale: options?.scale ?? 1,
      ensureAudioTrack: !!options?.ensureAudioTrack,
      ...(!shot && {
        requireVerifiedPreview: options?.requireVerifiedPreview === true,
        requiredSampleMode: options?.requireVerifiedPreview
          ? options.requiredSampleMode
          : undefined,
        expectedPreviewHash: options?.expectedPreviewHash?.trim() || undefined,
      }),
    });
    for (const existing of this.jobs.values()) {
      if (
        existing.job.projectId === projectId &&
        existing.job.kind === kind &&
        existing.job.shotId === shotId &&
        existing.formatKey === formatKey &&
        (existing.job.status === "queued" || existing.job.status === "running")
      ) {
        return { ...existing.job };
      }
    }

    const now = new Date().toISOString();
    const jobId = shortId("rjob");
    const { cancelSignal, cancel } = makeCancelSignal();
    const entry: ActiveRenderJobEntry = {
      job: RenderJobSchema.parse({
        jobId,
        pid: process.pid,
        segmented,
        projectId,
        kind,
        shotId,
        status: "queued",
        phase: "queued",
        progress: 0,
        renderedFrames: 0,
        totalFrames,
        startedAt: now,
        updatedAt: now,
      }),
      cancel,
      cancelled: false,
      formatKey,
    };
    this.persistJob(entry.job);
    this.jobs.set(jobId, entry);

    const renderStartedMs = Date.now();
    let lastPersistedMs = renderStartedMs;
    const { onJobCompleted, ...renderOptions } = options ?? {};
    const mergedOptions: RenderOptions = {
      ...renderOptions,
      cancelSignal,
      onProgress: (update) => {
        options?.onProgress?.(update);
        // Persist completion together with its artifact in the success handler.
        if (entry.cancelled || update.phase === "completed") return;
        const nowMs = Date.now();
        const phaseChanged = entry.job.phase !== update.phase;
        const elapsedSec = (nowMs - renderStartedMs) / 1000;
        const etaSec =
          update.phase === "rendering" && update.progress > 0.02 && update.progress < 1
            ? Math.max(0, Math.round((elapsedSec * (1 - update.progress)) / update.progress))
            : undefined;
        entry.job = RenderJobSchema.parse({
          ...entry.job,
          status: "running",
          phase: update.phase,
          segmented: update.segmented ?? entry.job.segmented,
          cachedSegments: update.cachedSegments ?? entry.job.cachedSegments,
          totalSegments: update.totalSegments ?? entry.job.totalSegments,
          progress: Math.min(1, Math.max(0, update.progress)),
          renderedFrames: update.renderedFrames,
          totalFrames: update.totalFrames,
          etaSec,
          updatedAt: new Date(nowMs).toISOString(),
        });
        if (phaseChanged || nowMs - lastPersistedMs >= 2000) {
          this.persistJob(entry.job);
          lastPersistedMs = nowMs;
        }
      },
    };

    const run =
      kind === "shot_preview" && shotId
        ? this.renderShotPreview(projectId, shotId, mergedOptions)
        : this.renderFinal(projectId, mergedOptions);

    void run.then(
      (result) => {
        if (entry.cancelled) return;
        const finished = new Date().toISOString();
        entry.job = RenderJobSchema.parse({
          ...entry.job,
          status: "completed",
          ...result.artifact.segmentStats,
          phase: "completed",
          progress: 1,
          renderedFrames: totalFrames,
          totalFrames,
          etaSec: 0,
          updatedAt: finished,
          completedAt: finished,
          artifact: result.artifact,
          absolutePath: result.absolutePath,
        });
        this.persistJob(entry.job);
        if (entry.job.status === "completed" && entry.job.absolutePath) {
          try {
            onJobCompleted?.(structuredClone(entry.job));
          } catch {
            // A completion callback must not affect the completed render job.
          }
        }
      },
      (error: unknown) => {
        if (entry.cancelled) return;
        const finished = new Date().toISOString();
        entry.job = RenderJobSchema.parse({
          ...entry.job,
          status: "failed",
          phase: "failed",
          etaSec: undefined,
          updatedAt: finished,
          completedAt: finished,
          error: error instanceof Error ? error.message : String(error),
        });
        this.persistJob(entry.job);
      },
    );

    return { ...entry.job };
  }

  async renderShotPreview(
    projectId: string,
    shotId: string,
    options?: RenderOptions,
  ): Promise<VideoRenderResult> {
    const project = this.workspace.loadProject(projectId);
    const shot = project.storyboard.shots.find((item) => item.id === shotId);
    if (!shot) throw new Error(`Shot ${shotId} does not exist in project ${projectId}`);
    return this.render(project, options, shot);
  }

  async renderShotStill(
    projectId: string,
    shotId: string,
    options?: RenderStillOptions,
  ): Promise<{ artifact: RenderArtifactRecord; absolutePath: string; frames: ShotStill[] }> {
    return withRenderLock(
      {
        lockName: "preview_render",
        maxConcurrency: 2,
        repoRoot: this.resolveRepoRoot(options),
        label: `still:${projectId}:${shotId}`,
      },
      () => this.renderShotStillUnlocked(projectId, shotId, options),
    );
  }

  private async renderShotStillUnlocked(
    projectId: string,
    shotId: string,
    options?: RenderStillOptions,
  ): Promise<{ artifact: RenderArtifactRecord; absolutePath: string; frames: ShotStill[] }> {
    const project = this.workspace.loadProject(projectId);
    const { storyboard } = project;
    let shot = storyboard.shots.find((item) => item.id === shotId);
    let frame = options?.frame;
    let requestedFrames = options?.frames;
    if (!shotId.trim() && frame !== undefined && storyboard.shots.length > 0) {
      const globalFrame = Math.max(0, Math.round(frame));
      const timeline = computeShotTimeline(storyboard);
      const entry =
        timeline.find(
          ({ shot, startFrame }) =>
            globalFrame >= startFrame && globalFrame < startFrame + shot.durationInFrames,
        ) ?? timeline[timeline.length - 1]!;
      shot = entry.shot;
      frame = Math.max(0, Math.min(shot.durationInFrames - 1, globalFrame - entry.startFrame));
      requestedFrames = undefined;
    }
    if (!shot) throw new Error(`Shot ${shotId} does not exist in project ${projectId}`);
    const scale = renderScale(options?.scale);
    const imageFormat = options?.imageFormat ?? "png";
    const stillFormat = imageFormat === "webp" ? "png" : imageFormat;
    const transparent = options?.transparent && stillFormat === "png" ? true : undefined;
    const midpoint = Math.floor(shot.durationInFrames / 2);
    const requested = requestedFrames?.length ? requestedFrames : [frame ?? midpoint];
    const targets = new Set(
      requested.map((frame) =>
        Math.min(
          shot.durationInFrames - 1,
          Math.max(0, Math.trunc(Number.isNaN(frame) ? midpoint : frame)),
        ),
      ),
    );
    const { projectDir } = this.workspace.getProjectPaths(project.id);
    const sources = this.getCustomSources(project, [shot]);
    const sharedModulesHash = computeSharedModulesHash(projectDir);
    const inputs = this.shotInputs(project, shot, scale, sources, [], sharedModulesHash);
    const jobs = Array.from(targets, (frame) => ({
      frame,
      inputHash: sha256Json({ ...inputs, frame, imageFormat, transparent }),
    }));
    const previous = project.shotStills[shot.id];
    if (!options?.force && jobs.length === 1 && previous?.inputHash === jobs[0]!.inputHash) {
      const absolutePath = resolveContainedPath(projectDir, previous.relativePath);
      if (
        fs.statSync(absolutePath, { throwIfNoEntry: false })?.isFile() &&
        sha256File(absolutePath).sha256 === previous.sha256
      ) {
        const artifact = { ...previous, cacheHit: true };
        return {
          artifact,
          absolutePath,
          frames: [{ frame: jobs[0]!.frame, artifact, absolutePath }],
        };
      }
    }

    const contentHash = this.workspace.computeLiveContentHash(project.id);
    const assetServer = await startLoopbackAssetServer(
      this.workspace,
      project,
      this.resolveRepoRoot(options),
      shot,
    );
    const frames: ShotStill[] = [];
    const outputs: string[] = [];
    try {
      const setup = await this.prepareRender(
        project,
        sources,
        sharedModulesHash,
        assetServer.assetUrls,
        options,
        shot,
      );
      const width = Math.round(setup.composition.width * scale);
      const height = Math.round(setup.composition.height * scale);
      if (width < 1 || height < 1) throw new Error("The scaled still must be at least 1 x 1 pixel");
      for (const { frame, inputHash } of jobs) {
        const started = Date.now();
        const renderId = shortId("render");
        const ext = imageFormat === "jpeg" ? "jpg" : imageFormat;
        const relativePath = `renders/stills/${shot.id}-f${frame}-${renderId}.${ext}`;
        const absolutePath = resolveContainedPath(projectDir, relativePath);
        fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
        outputs.push(absolutePath);
        const output = imageFormat === "webp" ? `${absolutePath}.png` : absolutePath;
        try {
          await renderStill({
            ...setup,
            frame,
            scale,
            imageFormat: stillFormat,
            output,
            chromiumOptions: REMOTION_CHROMIUM_OPTIONS,
          });
          if (imageFormat === "webp") {
            await runFfmpeg(
              ["-y", "-i", output, "-c:v", "libwebp", "-quality", "90", absolutePath],
              rendererFfmpegOptions,
            );
          }
        } finally {
          if (imageFormat === "webp") fs.rmSync(output, { force: true });
        }
        const artifact: RenderArtifactRecord = {
          renderId,
          kind: "shot_still",
          shotId: shot.id,
          frame,
          relativePath,
          ...sha256File(absolutePath),
          durationMs: Date.now() - started,
          cacheHit: false,
          inputHash,
          width,
          height,
          fps: inputs.fps,
          createdAt: new Date().toISOString(),
        };
        frames.push({ frame, artifact, absolutePath });
      }
      if (this.workspace.computeLiveContentHash(project.id) !== contentHash) {
        throw new Error(`Project ${project.id} changed during rendering`);
      }
      const { artifact, absolutePath } = frames[0]!;
      this.workspace.recordShotStill(project.id, artifact);
      return { artifact, absolutePath, frames };
    } catch (error) {
      for (const output of outputs) fs.rmSync(output, { force: true });
      throw error;
    } finally {
      await assetServer.close();
    }
  }

  async renderStoryboardPreviewSheet(
    projectId: string,
    options?: PreviewSheetOptions,
  ): Promise<PreviewSheetResult> {
    const controller = new AbortController();
    options?.cancelSignal?.(() => controller.abort());
    return withRenderLock(
      {
        lockName: "preview_render",
        maxConcurrency: 2,
        repoRoot: this.resolveRepoRoot(options),
        label: `preview_sheet:${projectId}:${options?.sampleMode ?? "mid"}`,
      },
      () => this.renderStoryboardPreviewSheetUnlocked(projectId, options, controller.signal),
    );
  }

  private async renderStoryboardPreviewSheetUnlocked(
    projectId: string,
    options: PreviewSheetOptions | undefined,
    signal: AbortSignal,
  ): Promise<PreviewSheetResult> {
    signal.throwIfAborted();
    const started = Date.now();
    const project = this.workspace.loadProject(projectId);
    const { storyboard } = project;
    const tiles = planPreviewSheetTargets(storyboard, options);
    if (tiles.length === 0) throw new Error("The storyboard has no preview frames");
    const columns =
      options?.columns ??
      (options?.sampleMode === "seam"
        ? 2
        : options?.sampleMode === "tri"
          ? 3
          : Math.min(4, Math.max(2, Math.ceil(Math.sqrt(tiles.length)))));
    if (!Number.isSafeInteger(columns) || columns < 1) {
      throw new RangeError("Preview sheet columns must be a positive integer");
    }
    const rows = Math.ceil(tiles.length / columns);
    const scale = renderScale(options?.scale ?? 0.5);
    const tileWidth = Math.round(storyboard.width * scale);
    const tileHeight = Math.round(storyboard.height * scale);
    if (tileWidth < 1 || tileHeight < 1)
      throw new Error("The scaled tile must be at least 1 x 1 pixel");
    const padding = 8;
    const margin = 8;
    const width = columns * tileWidth + (columns - 1) * padding + 2 * margin;
    const height = rows * tileHeight + (rows - 1) * padding + 2 * margin;
    const repoRoot = this.resolveRepoRoot(options);
    const { projectDir } = this.workspace.getProjectPaths(projectId);
    const browserExecutablePath = this.resolveBrowserExecutable(options);
    const contentHash = this.workspace.computeLiveContentHash(projectId);
    const lutPath = options?.lutId
      ? resolvePresetFile(repoRoot, "luts", findPreset(repoRoot, "luts", options.lutId))
      : undefined;
    const inputHash = sha256Json({
      version: 1,
      storyboard,
      contentHash,
      assets: project.assets.map(({ id, kind, relativePath }) => ({ id, kind, relativePath })),
      customShots: Object.fromEntries(
        Object.entries(project.customShots).map(([id, { relativePath }]) => [id, relativePath]),
      ),
      tiles,
      scale,
      columns,
      lut: lutPath ? sha256File(lutPath).sha256 : undefined,
      browserExecutablePath,
      remotion: computeDirectoryHash(
        path.join(repoRoot, "domains", "video", "src", "video-code", "remotion"),
      ),
      contracts: computeDirectoryHash(
        path.join(repoRoot, "domains", "video", "src", "shared", "contracts"),
      ),
    });
    const relativePath = `renders/stills/preview-sheet-${inputHash.slice(0, 12)}.png`;
    const absolutePath = resolveContainedPath(projectDir, relativePath);
    const result = (cacheHit: boolean): PreviewSheetResult => ({
      absolutePath,
      relativePath,
      inputHash,
      width,
      height,
      fps: storyboard.fps,
      columns,
      rows,
      tiles,
      durationMs: Date.now() - started,
      cacheHit,
    });
    const previewContentKey = sha256Json({ storyboard, contentHash });
    const recordReceipt = () => {
      writeVerifiedPreviewReceipt(projectDir, {
        previewContentKey,
        sheetRelativePath: relativePath,
        sheetSha256: fs.lstatSync(absolutePath, { throwIfNoEntry: false })?.isFile()
          ? sha256File(absolutePath).sha256
          : undefined,
        sampleMode: options?.sampleMode ?? "mid",
        scale,
        verifiedAt: new Date().toISOString(),
      });
    };
    if (!options?.force && fs.statSync(absolutePath, { throwIfNoEntry: false })?.isFile()) {
      recordReceipt();
      return result(true);
    }

    const sources = this.getCustomSources(project, storyboard.shots);
    const sharedModulesHash = computeSharedModulesHash(projectDir);
    const outputDir = path.dirname(absolutePath);
    fs.mkdirSync(outputDir, { recursive: true });
    const tempDir = fs.mkdtempSync(path.join(outputDir, ".preview-sheet-"));
    let assetServer: LoopbackAssetServer | undefined;
    let browser: HeadlessBrowser | undefined;
    try {
      assetServer = await startLoopbackAssetServer(this.workspace, project, repoRoot);
      const chromiumOptions = REMOTION_CHROMIUM_OPTIONS;
      browser = await openBrowser("chrome", {
        browserExecutable: browserExecutablePath,
        chromiumOptions,
        forceDeviceScaleFactor: scale,
      });
      const setup = await this.prepareRender(
        project,
        sources,
        sharedModulesHash,
        assetServer.assetUrls,
        { repoRoot, browserExecutablePath },
        undefined,
        browser,
      );
      for (const [i, { globalFrame }] of tiles.entries()) {
        signal.throwIfAborted();
        await renderStill({
          ...setup,
          frame: globalFrame,
          scale,
          imageFormat: "png",
          output: path.join(tempDir, `frame-${i}.png`),
          chromiumOptions,
          puppeteerInstance: browser,
        });
      }
      const staged = path.join(tempDir, "sheet.png");
      let previewLutFilter = "";
      if (lutPath) {
        const stagedLut = path.join(tempDir, "preview.cube");
        fs.copyFileSync(lutPath, stagedLut);
        previewLutFilter = ",lut3d=file=preview.cube:interp=tetrahedral";
      }
      await runFfmpeg(
        [
          "-hide_banner",
          "-loglevel",
          "error",
          "-nostdin",
          "-start_number",
          "0",
          "-i",
          "frame-%d.png",
          "-filter_complex",
          `scale=${tileWidth}:${tileHeight},format=rgb24${previewLutFilter},tile=${columns}x${rows}:padding=${padding}:margin=${margin}:color=0x111318`,
          "-frames:v",
          "1",
          "-update",
          "1",
          staged,
        ],
        { ...rendererFfmpegOptions, cwd: tempDir, signal },
      );
      signal.throwIfAborted();
      if (this.workspace.computeLiveContentHash(projectId) !== contentHash) {
        throw new Error(`Project ${projectId} changed during rendering`);
      }
      fs.renameSync(staged, absolutePath);
      recordReceipt();
      return result(false);
    } finally {
      try {
        await browser?.close({ silent: true });
      } finally {
        try {
          await assetServer?.close();
        } finally {
          fs.rmSync(tempDir, { recursive: true, force: true });
        }
      }
    }
  }

  /**
   * Renders 3-5 low-res semantic beat frames of a candidate custom shot TSX in isolation
   * (without mutating `shots/<shotId>.tsx` or checking whole-project `contentHash`),
   * avoiding concurrent `Project changed during rendering` errors during parallel worker batches.
   */
  async renderIsolatedShotPreviewStrip(
    projectId: string,
    shotId: string,
    candidateTsxCode: string,
    options?: {
      scale?: number;
      maxFrames?: number;
      outputDir?: string;
      repoRoot?: string;
      browserExecutablePath?: string;
    },
  ): Promise<PreviewStripReport> {
    const repoRoot = this.resolveRepoRoot(options);
    return withRenderLock(
      {
        lockName: "preview_render",
        maxConcurrency: 2,
        repoRoot,
        label: `isolated_strip:${projectId}:${shotId}`,
      },
      async () => {
        const project = this.workspace.loadProject(projectId);
        const targetShot = project.storyboard.shots.find((item) => item.id === shotId);
        if (!targetShot) throw new Error(`Shot ${shotId} does not exist in project ${projectId}`);
        const { projectDir } = this.workspace.getProjectPaths(project.id);
        const scale = renderScale(options?.scale ?? 0.5);
        const beatFrames = planBeatSampleFrames(targetShot, project.storyboard.fps, {
          maxFrames: options?.maxFrames ?? 5,
        });
        if (beatFrames.length === 0) {
          throw new Error(`Shot ${shotId} has no frames to preview`);
        }

        const outBase = options?.outputDir
          ? path.resolve(options.outputDir)
          : resolveContainedPath(projectDir, "renders/stills");
        fs.mkdirSync(outBase, { recursive: true });
        const stripPath = path.join(outBase, `preview-strip-${shotId}-${shortId("s")}.png`);
        const tempDir = fs.mkdtempSync(path.join(outBase, `.isolated-${shotId}-`));
        const candidatePath = path.join(tempDir, `${shotId}.tsx`);
        fs.writeFileSync(candidatePath, candidateTsxCode, "utf8");

        const sharedSrc = resolveContainedPath(projectDir, "shots/_shared");
        if (fs.statSync(sharedSrc, { throwIfNoEntry: false })?.isDirectory()) {
          const sharedDst = path.join(tempDir, "_shared");
          fs.mkdirSync(sharedDst, { recursive: true });
          for (const entry of fs.readdirSync(sharedSrc, { withFileTypes: true })) {
            if (!entry.isFile() || !/\.(?:ts|tsx|js|jsx)$/i.test(entry.name)) continue;
            fs.copyFileSync(path.join(sharedSrc, entry.name), path.join(sharedDst, entry.name));
          }
        }

        const isolatedShot: Shot = {
          ...targetShot,
          kind: "custom",
          customFile: `shots/${shotId}.tsx`,
          props: targetShot.props ?? {},
        };
        const isolatedProject: ProjectState = {
          ...project,
          storyboard: { ...project.storyboard, shots: [isolatedShot] },
        };
        const sources: CustomShotSource[] = [
          {
            id: shotId,
            filename: candidatePath,
            sha256: sha256File(candidatePath).sha256,
          },
        ];
        const sharedModulesHash = computeSharedModulesHash(projectDir);
        const browserExecutablePath = this.resolveBrowserExecutable(options);
        let assetServer: LoopbackAssetServer | undefined;
        let browser: HeadlessBrowser | undefined;
        try {
          assetServer = await startLoopbackAssetServer(
            this.workspace,
            isolatedProject,
            repoRoot,
            isolatedShot,
          );
          const chromiumOptions = REMOTION_CHROMIUM_OPTIONS;
          browser = await openBrowser("chrome", {
            browserExecutable: browserExecutablePath,
            chromiumOptions,
            forceDeviceScaleFactor: scale,
          });
          const setup = await this.prepareRender(
            isolatedProject,
            sources,
            sharedModulesHash,
            assetServer.assetUrls,
            { repoRoot, browserExecutablePath },
            isolatedShot,
            browser,
          );
          const renderedFrames: Array<(typeof beatFrames)[number] & { imagePath: string }> = [];
          for (const [idx, beat] of beatFrames.entries()) {
            const framePath = path.join(tempDir, `beat-${idx}.png`);
            await renderStill({
              ...setup,
              frame: beat.frame,
              scale,
              imageFormat: "png",
              output: framePath,
              chromiumOptions,
              puppeteerInstance: browser,
            });
            renderedFrames.push({ ...beat, imagePath: framePath });
          }
          return await composePreviewStrip(renderedFrames, stripPath, {
            tileWidth: Math.min(640, Math.round(project.storyboard.width * scale)),
          });
        } finally {
          try {
            await browser?.close({ silent: true });
          } finally {
            try {
              await assetServer?.close();
            } finally {
              fs.rmSync(tempDir, { recursive: true, force: true });
            }
          }
        }
      },
    );
  }

  private shotInputs(
    project: ProjectState,
    shot: Shot,
    scale: number,
    sources: CustomShotSource[],
    clips: AudioClip[],
    sharedModulesHash?: string,
  ) {
    const { theme, width, height, fps, subtitleStyle, enableCompositionAudio } = project.storyboard;
    const assetIds = collectScopedAssetIds(project.storyboard, shot);
    for (const { assetId } of clips) assetIds?.add(assetId);
    const assetHashes = project.assets
      .filter((asset) => !assetIds || assetIds.has(asset.id))
      .map(({ id }) => {
        const filename = this.workspace.resolveAssetAbsolutePath(project.id, id);
        const exists = fs.statSync(filename, { throwIfNoEntry: false })?.isFile();
        return { id, sha256: exists ? sha256File(filename).sha256 : null };
      })
      .sort((a, b) => a.id.localeCompare(b.id));
    return {
      shot,
      theme,
      fontAssetId: project.storyboard.fontAssetId,
      sansFontAssetId: project.storyboard.sansFontAssetId,
      monoFontAssetId: project.storyboard.monoFontAssetId,
      width,
      height,
      fps,
      scale,
      subtitleStyle,
      showProgressBar: project.storyboard.showProgressBar === false ? false : undefined,
      enableCompositionAudio,
      assetHashes,
      customShotHash: sources.find(({ id }) => id === shot.id)?.sha256,
      sharedModulesHash: shot.kind === "custom" ? sharedModulesHash : undefined,
    };
  }

  private resolveRepoRoot(options?: { repoRoot?: string }): string {
    return path.resolve(options?.repoRoot ?? this.options.repoRoot ?? defaultRepoRoot);
  }

  private resolveBrowserExecutable(options?: { browserExecutablePath?: string }) {
    if (isToolDisabled("chromium")) {
      throw new ResourceDisabledError("browserCapture", "chromium");
    }
    return (
      options?.browserExecutablePath ??
      this.options.browserExecutablePath ??
      resolveConfiguredBrowserExecutable()
    );
  }

  private async prepareRender(
    project: ProjectState,
    sources: CustomShotSource[],
    sharedModulesHash: string | undefined,
    assetDataUris: Record<string, string>,
    options?: RenderOptions,
    shot?: Shot,
    puppeteerInstance?: HeadlessBrowser,
    enableCompositionAudio = false,
  ) {
    const { storyboard } = project;
    const repoRoot = this.resolveRepoRoot(options);
    const browserExecutable = this.resolveBrowserExecutable(options);
    const projectDir = this.workspace.getProjectPaths(project.id).projectDir;
    const serveUrl = await this.getServeUrl(repoRoot, sources, sharedModulesHash, projectDir);
    const inputProps = {
      // The component defaults muted to true. Diffusion treats an omitted flag as unmuted.
      storyboard:
        enableCompositionAudio && storyboard.productionTrack === "diffusion_cinema"
          ? {
              ...storyboard,
              shots: storyboard.shots.map((item) =>
                item.props.muted === undefined && isUnmutedVideoClip(item)
                  ? { ...item, props: { ...item.props, muted: false } }
                  : item,
              ),
            }
          : storyboard,
      assetDataUris,
      ...(shot ? { activeShotId: shot.id } : {}),
    };
    const composition = await selectComposition({
      serveUrl,
      id: shot ? "SingleShotPreview" : "StoryboardVideo",
      inputProps,
      browserExecutable,
      puppeteerInstance,
      chromiumOptions: REMOTION_CHROMIUM_OPTIONS,
    });
    return { serveUrl, inputProps, browserExecutable, composition };
  }

  async renderFinal(projectId: string, options?: RenderOptions): Promise<VideoRenderResult> {
    return this.render(this.workspace.loadProject(projectId), options);
  }

  private getCustomSources(project: ProjectState, shots: Shot[]): CustomShotSource[] {
    const { projectDir } = this.workspace.getProjectPaths(project.id);
    return shots.flatMap((shot) => {
      if (shot.kind !== "custom") return [];
      const source = project.customShots[shot.id];
      if (!source) return [];
      const filename = resolveContainedPath(
        projectDir,
        assertShotCodePath(shot.id, source.relativePath),
      );
      return [{ id: shot.id, filename, sha256: sha256File(filename).sha256 }];
    });
  }

  private getServeUrl(
    repoRoot: string,
    sources: CustomShotSource[],
    sharedModulesHash?: string,
    projectDir?: string,
  ): Promise<string> {
    const remotionDir = path.join(repoRoot, "domains", "video", "src", "video-code", "remotion");
    const lockfile = path.join(repoRoot, "package-lock.json");
    const hash = sha256Json({
      repoRoot,
      remotion: computeDirectoryHash(remotionDir),
      contracts: computeDirectoryHash(
        path.join(repoRoot, "domains", "video", "src", "shared", "contracts"),
      ),
      lockfile: fs.existsSync(lockfile) ? sha256File(lockfile).sha256 : undefined,
      sources,
      sharedModulesHash: sources.length ? sharedModulesHash : undefined,
      customEntry: sources.length ? customEntry.toString() : undefined,
      version: 3,
    });
    const useProjectCache = Boolean(
      projectDir && !isPathInsideDir(projectDir, this.workspace.dataRoot),
    );
    const bundlesDir = useProjectCache
      ? resolveContainedPath(projectDir!, ".cache/bundles")
      : resolveContainedPath(this.workspace.dataRoot, ".bundles");
    const cacheKey = `${bundlesDir}::${hash}`;
    const outDir = resolveContainedPath(bundlesDir, hash);
    const complete = () =>
      fs.existsSync(path.join(outDir, "index.html")) &&
      fs.existsSync(path.join(outDir, "bundle.js"));
    const existing = this.bundles.get(cacheKey);
    if (existing) return existing;
    if (complete()) {
      const cached = Promise.resolve(outDir);
      this.bundles.set(cacheKey, cached);
      return cached;
    }

    const build = async () => {
      fs.mkdirSync(bundlesDir, { recursive: true });
      let entry = path.join(remotionDir, "index.ts");
      const createdTempEntry = sources.length > 0;
      if (createdTempEntry) {
        entry = resolveContainedPath(bundlesDir, `entry-${hash}.tsx`);
        fs.writeFileSync(entry, customEntry(entry, remotionDir, sources));
      }
      const stagingDir = fs.mkdtempSync(path.join(bundlesDir, `build-${hash}-`));
      try {
        await bundle({
          entryPoint: entry,
          rootDir: repoRoot,
          outDir: stagingDir,
          // VideoRenderer already caches finished bundles by content hash under <dataRoot>/.bundles/.
          // Disabling Webpack persistent disk cache prevents multi-GB bloat in node_modules/.cache/webpack.
          enableCaching: false,
          webpackOverride: (config) => ({
            ...config,
            cache: false,
            resolve: {
              ...config.resolve,
              alias: {
                ...config.resolve?.alias,
                "videocreator/primitives": path.join(remotionDir, "primitives", "index.tsx"),
              },
              extensionAlias: {
                ...config.resolve?.extensionAlias,
                ".js": [".ts", ".tsx", ".js", ".jsx"],
              },
              modules: [
                ...(config.resolve?.modules ?? ["node_modules"]),
                path.join(repoRoot, "node_modules"),
              ],
            },
          }),
        });
        try {
          fs.renameSync(stagingDir, outDir);
        } catch (error) {
          if (!complete()) throw error;
        }
        pruneBundleCache(bundlesDir, hash, 12);
        return outDir;
      } finally {
        fs.rmSync(stagingDir, { recursive: true, force: true });
        if (createdTempEntry) {
          fs.rmSync(entry, { force: true });
        }
      }
    };
    const pending = build().catch((error: unknown) => {
      this.bundles.delete(cacheKey);
      throw error;
    });
    this.bundles.set(cacheKey, pending);
    return pending;
  }

  private async renderSegments(params: {
    project: ProjectState;
    setup: Awaited<ReturnType<VideoRenderer["prepareRender"]>>;
    sources: CustomShotSource[];
    sharedModulesHash?: string;
    scale: number;
    totalFrames: number;
    width: number;
    height: number;
    destination: string;
    segments: PlannedRenderSegment[];
    stats: SegmentProgress;
    options?: RenderOptions;
    signal: AbortSignal;
  }): Promise<void> {
    const {
      project,
      setup,
      sources,
      sharedModulesHash,
      scale,
      totalFrames,
      width,
      height,
      destination,
      segments,
      stats,
      options,
      signal,
    } = params;
    const { projectDir } = this.workspace.getProjectPaths(project.id);
    const cacheDir = resolveContainedPath(projectDir, ".cache/segments");
    fs.mkdirSync(cacheDir, { recursive: true });
    const { storyboard } = project;
    const { fps } = storyboard;
    const effectiveConcurrency = resolveRenderConcurrency(options?.concurrency);
    const recycleEvery = Math.max(1, Math.floor(options?.browserRecycleEverySegments ?? 6));
    const shotsById = new Map(storyboard.shots.map((shot) => [shot.id, shot]));
    // Hash live bytes once per asset. Custom shots can access the full asset map.
    const assets = project.assets
      .map(({ id, relativePath }) => {
        const filename = resolveContainedPath(projectDir, relativePath);
        const exists = fs.statSync(filename, { throwIfNoEntry: false })?.isFile();
        return { id, sha256: exists ? sha256File(filename).sha256 : null };
      })
      .sort((a, b) => a.id.localeCompare(b.id));
    const files: string[] = [];
    let browser: HeadlessBrowser | undefined;
    let renderedSinceRecycle = 0;
    const closeBrowser = async () => {
      await browser?.close({ silent: true }).catch(() => {});
      browser = undefined;
      renderedSinceRecycle = 0;
    };
    const ensureBrowser = async () => {
      browser ??= await openBrowser("chrome", {
        browserExecutable: setup.browserExecutable,
        chromiumOptions: REMOTION_CHROMIUM_OPTIONS,
      });
      return browser;
    };
    const report = (renderedFrames: number, progressFrames: number) =>
      options?.onProgress?.({
        phase: "rendering",
        progress: (0.95 * progressFrames) / totalFrames,
        renderedFrames,
        totalFrames,
        ...stats,
      });
    try {
      for (const segment of segments) {
        signal.throwIfAborted();
        const { startFrame, endFrame, frameCount, shotIds } = segment;
        const shots = shotIds.map((id) => shotsById.get(id)!);
        const scopes = shots.map((shot) => collectScopedAssetIds(storyboard, shot));
        const assetHashes = assets.filter(({ id }) =>
          scopes.some((scope) => !scope || scope.has(id)),
        );
        const customShotHashes = sources
          .filter(({ id }) => shotIds.includes(id))
          .map(({ id, sha256 }) => ({ id, sha256 }));
        const hash = sha256Json(
          computeSegmentCachePayload(storyboard, segment, scale, {
            assetHashes,
            customShotHashes,
            sharedModulesHash: customShotHashes.length ? sharedModulesHash : undefined,
          }),
        );
        const videoPath = resolveContainedPath(cacheDir, `${hash}.mp4`);
        const metadataPath = resolveContainedPath(cacheDir, `${hash}.json`);
        const metadata = { frameCount, width, height, fps };
        if (hasCachedSegment(videoPath, metadataPath, metadata)) {
          stats.cachedSegments++;
        } else {
          if (renderedSinceRecycle >= recycleEvery) {
            await closeBrowser();
          }
          const temp = resolveContainedPath(
            cacheDir,
            `${hash}.${randomBytes(6).toString("hex")}.tmp.mp4`,
          );
          try {
            await renderSegmentWithRetry({
              maxRetries: options?.segmentMaxRetries ?? 2,
              signal,
              onRetryReset: async () => {
                fs.rmSync(temp, { force: true });
                await closeBrowser();
              },
              run: async () => {
                const puppeteerInstance = await ensureBrowser();
                signal.throwIfAborted();
                await renderMedia({
                  ...setup,
                  puppeteerInstance,
                  concurrency: effectiveConcurrency,
                  scale,
                  codec: "h264",
                  colorSpace: renderColorSpace,
                  crf: 14,
                  jpegQuality: 96,
                  pixelFormat: "yuv420p",
                  frameRange: [startFrame, endFrame],
                  muted: true,
                  chromiumOptions: REMOTION_CHROMIUM_OPTIONS,
                  cancelSignal: options?.cancelSignal,
                  outputLocation: temp,
                  onProgress: ({ renderedFrames, progress }) =>
                    report(
                      startFrame + Math.min(frameCount, renderedFrames),
                      startFrame + frameCount * Math.min(1, Math.max(0, progress)),
                    ),
                });
              },
            });
            renderedSinceRecycle += 1;
            const { sha256 } = sha256File(temp);
            fs.renameSync(temp, videoPath);
            writeAtomicJson(metadataPath, { sha256, ...metadata });
          } finally {
            fs.rmSync(temp, { force: true });
          }
        }
        files.push(videoPath);
        report(endFrame + 1, endFrame + 1);
      }
    } finally {
      await closeBrowser();
    }
    signal.throwIfAborted();
    await concatSegments(projectDir, files, destination, signal);
  }

  private async render(
    project: ProjectState,
    options?: RenderOptions,
    shot?: Shot,
  ): Promise<VideoRenderResult> {
    const controller = new AbortController();
    options?.cancelSignal?.(() => controller.abort());
    return withRenderLock(
      {
        lockName: "gpu_render",
        maxConcurrency: 1,
        repoRoot: this.resolveRepoRoot(options),
        label: shot ? `remotion_shot:${project.id}:${shot.id}` : `remotion_final:${project.id}`,
        signal: controller.signal,
      },
      () => this.renderUnlocked(project, options, shot, controller),
    );
  }

  private validateRenderAsset(projectId: string, assetId: string, kind: "audio" | "lyrics"): void {
    let resolvedPath: string;
    try {
      resolvedPath = this.workspace.resolveAssetAbsolutePath(projectId, assetId);
    } catch (cause) {
      throw new Error(
        `Render preflight failed: referenced ${kind} asset '${assetId}' is not registered in project '${projectId}'.`,
        { cause },
      );
    }
    if (!fs.statSync(resolvedPath, { throwIfNoEntry: false })?.isFile()) {
      throw new Error(
        `Render preflight failed: ${kind} asset '${assetId}' file is missing on disk (${resolvedPath}).`,
      );
    }
  }

  private summarizeAudioMix(
    project: ProjectState,
    shots: Shot[],
    clips: AudioClip[],
    codec: VideoCodec,
    enableCompositionAudio: boolean,
    compositionHasAudio: boolean,
  ): AudioMixSummary {
    const diffusionTrack = project.storyboard.productionTrack === "diffusion_cinema";
    const unmuted = shots.filter((item) => isVideoClipAudioUnmuted(item, diffusionTrack));
    const hasAudioBySource = new Map<string, boolean>();
    const sourceClipsActuallyIncluded =
      enableCompositionAudio && compositionHasAudio
        ? unmuted.filter(({ props }) => {
            if (Number(props.volume ?? 1) <= 0) return false;
            try {
              const { videoAssetId, videoSrc } = props;
              const source =
                typeof videoAssetId === "string"
                  ? this.workspace.resolveAssetAbsolutePath(project.id, videoAssetId)
                  : typeof videoSrc === "string" && path.isAbsolute(videoSrc)
                    ? videoSrc
                    : undefined;
              if (!source) return false;
              const cached = hasAudioBySource.get(source);
              if (cached !== undefined) return cached;
              const hasAudio = hasConfirmedAudio(source);
              hasAudioBySource.set(source, hasAudio);
              return hasAudio;
            } catch {
              // An unresolvable asset cannot confirm native audio.
              return false;
            }
          }).length
        : 0;
    return {
      enableCompositionAudio,
      sourceClipsUnmuted: unmuted.length,
      sourceClipsActuallyIncluded,
      sfxCuesCount: codec === "gif" ? 0 : clips.filter(({ kind }) => kind === "sfx").length,
      bgmTracksCount: codec === "gif" ? 0 : clips.filter(({ kind }) => kind === "bgm").length,
    };
  }

  private async renderUnlocked(
    project: ProjectState,
    options?: RenderOptions,
    shot?: Shot,
    sharedController?: AbortController,
  ): Promise<VideoRenderResult> {
    const started = Date.now();
    const scale = renderScale(options?.scale);
    const { storyboard } = project;
    const { fps } = storyboard;
    const { projectDir } = this.workspace.getProjectPaths(project.id);
    const {
      codec,
      colorSpace,
      transparent,
      normalizeLoudness,
      lutId: optionLutId,
    } = renderFormat(options);
    const enableCompositionAudio = resolveCompositionAudio(storyboard, codec);
    const clips = collectAudioClips(project, shot, codec);
    const summarizeAudioMix = (compositionHasAudio: boolean) =>
      this.summarizeAudioMix(
        project,
        shot ? [shot] : storyboard.shots,
        clips,
        codec,
        enableCompositionAudio,
        compositionHasAudio,
      );
    const lutId = optionLutId ?? (codec === "h264" ? storyboard.lutId : undefined);
    const repoRoot = this.resolveRepoRoot(options);
    const lutPath = lutId
      ? resolvePresetFile(repoRoot, "luts", findPreset(repoRoot, "luts", lutId))
      : undefined;
    if (clips.length > 0) {
      for (const assetId of new Set(clips.map((clip) => clip.assetId))) {
        this.validateRenderAsset(project.id, assetId, "audio");
      }
    }
    if (!shot && storyboard.lyricsAssetId) {
      this.validateRenderAsset(project.id, storyboard.lyricsAssetId, "lyrics");
    }
    if (lutPath && !fs.statSync(lutPath, { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`Render preflight failed: LUT file missing (${lutPath}).`);
    }

    const sources = this.getCustomSources(project, shot ? [shot] : storyboard.shots);
    const sharedModulesHash = computeSharedModulesHash(projectDir);
    const contentHash = this.workspace.computeLiveContentHash(project.id);
    if (!shot) {
      const livePreviewKey = sha256Json({ storyboard, contentHash });
      const expectedPreviewHash = options?.expectedPreviewHash?.trim();
      if (expectedPreviewHash && expectedPreviewHash !== livePreviewKey) {
        throw new Error(
          `Final render blocked: caller expectedPreviewHash (${expectedPreviewHash}) does not match live project state (${livePreviewKey}).`,
        );
      }
      if (options?.requireVerifiedPreview === true) {
        assertVerifiedPreviewReceipt(projectDir, livePreviewKey, {
          requiredSampleMode: options.requiredSampleMode,
        });
      }
    }
    const totalFrames = shot ? shot.durationInFrames : totalStoryboardFrames(storyboard);
    const explicitMasteringMode =
      storyboard.audioMasteringMode === "auto" ? undefined : storyboard.audioMasteringMode;
    const renderConfig = {
      lut: lutPath ? sha256File(lutPath).sha256 : undefined,
      codec: codec === "h264" ? undefined : codec,
      colorSpace,
      enableCompositionAudio: codec === "gif" ? undefined : enableCompositionAudio,
      productionTrack: shot && enableCompositionAudio ? storyboard.productionTrack : undefined,
      transparent: transparent || undefined,
      normalizeLoudness: normalizeLoudness ? "ebu-r128-two-pass" : undefined,
      audioMasteringMode: codec === "gif" ? undefined : explicitMasteringMode,
      allowQuietBoost: codec === "gif" || !storyboard.allowQuietBoost ? undefined : true,
    };
    const inputs = shot
      ? this.shotInputs(project, shot, scale, sources, clips, sharedModulesHash)
      : { storyboard, contentHash, scale };
    const inputHash = sha256Json({ ...inputs, ...renderConfig });
    const previous = shot ? project.shotRenders[shot.id] : project.latestFinalRender;
    if (!options?.force && previous?.inputHash === inputHash) {
      const absolutePath = resolveContainedPath(projectDir, previous.relativePath);
      if (
        fs.existsSync(absolutePath) &&
        fs.statSync(absolutePath).isFile() &&
        sha256File(absolutePath).sha256 === previous.sha256 &&
        (codec === "gif" ||
          !options?.ensureAudioTrack ||
          clips.length > 0 ||
          probeMedia(absolutePath).hasAudio)
      ) {
        options?.onProgress?.({
          ...previous.segmentStats,
          phase: "completed",
          progress: 1,
          renderedFrames: totalFrames,
          totalFrames,
        });
        return {
          artifact: {
            ...previous,
            cacheHit: true,
            audioMixSummary: summarizeAudioMix(
              enableCompositionAudio && hasConfirmedAudio(absolutePath),
            ),
          },
          absolutePath,
        };
      }
    }

    const segments = shouldSegment(storyboard, totalFrames, options, shot)
      ? planRenderSegments(storyboard)
      : undefined;
    const stats: SegmentProgress | undefined = segments
      ? { segmented: true, cachedSegments: 0, totalSegments: segments.length }
      : undefined;
    const controller = sharedController ?? new AbortController();
    if (segments && !sharedController) options?.cancelSignal?.(() => controller.abort());
    options?.onProgress?.({
      ...stats,
      phase: "bundling",
      progress: 0,
      renderedFrames: 0,
      totalFrames,
    });

    const sourceDuck = enableCompositionAudio
      ? buildCompositionAudioDucking(project, shot)
      : { windowsSec: [], duckFactor: 1, cuesSec: [] };
    const hasSourceDuck = sourceDuck.windowsSec.length > 0 || sourceDuck.cuesSec.length > 0;
    const processCompositionAudio = normalizeLoudness || !!explicitMasteringMode || hasSourceDuck;
    const needsAudioTrack = clips.length > 0 || options?.ensureAudioTrack === true;
    const needsMux =
      codec !== "gif" &&
      (!!lutPath || needsAudioTrack || (enableCompositionAudio && processCompositionAudio));
    const renderId = shortId("render");
    const extension = VIDEO_EXTENSIONS[codec];
    const relativePath = shot
      ? `renders/shots/${shot.id}-${renderId}.${extension}`
      : `renders/final-${renderId}.${extension}`;
    const absolutePath = resolveContainedPath(projectDir, relativePath);
    const tempPath = path.join(
      path.dirname(absolutePath),
      `${path.parse(absolutePath).name}.video-only.${extension}`,
    );
    fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
    const assetServer = await startLoopbackAssetServer(
      this.workspace,
      project,
      this.resolveRepoRoot(options),
      shot,
    );
    try {
      const setup = await this.prepareRender(
        project,
        sources,
        sharedModulesHash,
        assetServer.assetUrls,
        options,
        shot,
        undefined,
        enableCompositionAudio,
      );
      const { composition } = setup;
      const renderWidth =
        codec === "h264"
          ? scaledH264Dimension(composition.width, scale)
          : Math.round(composition.width * scale);
      const renderHeight =
        codec === "h264"
          ? scaledH264Dimension(composition.height, scale)
          : Math.round(composition.height * scale);
      const minDimension = codec === "h264" ? 2 : 1;
      if (renderWidth < minDimension || renderHeight < minDimension) {
        throw new Error(
          `The scaled ${codec} render must be at least ${minDimension} x ${minDimension} pixels`,
        );
      }

      options?.onProgress?.({
        ...stats,
        phase: "rendering",
        progress: 0,
        renderedFrames: 0,
        totalFrames: composition.durationInFrames,
      });

      const destination = needsMux ? tempPath : absolutePath;
      if (segments && stats) {
        await this.renderSegments({
          project,
          setup,
          sources,
          sharedModulesHash,
          scale,
          totalFrames,
          width: renderWidth,
          height: renderHeight,
          destination,
          segments,
          stats,
          options,
          signal: controller.signal,
        });
      } else {
        await renderMedia({
          ...setup,
          concurrency: resolveRenderConcurrency(options?.concurrency),
          scale,
          chromiumOptions: REMOTION_CHROMIUM_OPTIONS,
          codec,
          colorSpace,
          ...(codec === "h264" && { crf: 14, jpegQuality: 96, pixelFormat: "yuv420p" }),
          ...(codec === "vp9" && { audioCodec: "opus" }),
          ...(codec === "vp9" && transparent && { imageFormat: "png", pixelFormat: "yuva420p" }),
          ...(codec === "prores" && { proResProfile: "4444", audioCodec: "pcm-16" }),
          ...(codec === "prores" &&
            transparent && { imageFormat: "png", pixelFormat: "yuva444p10le" }),
          muted: !enableCompositionAudio,
          cancelSignal: options?.cancelSignal,
          onProgress: ({ renderedFrames, progress }) => {
            options?.onProgress?.({
              phase: "rendering",
              progress: Math.min(0.95, Math.max(0, progress * 0.95)),
              renderedFrames,
              totalFrames: composition.durationInFrames,
            });
          },
          outputLocation: destination,
        });
      }

      const includeSourceAudio =
        enableCompositionAudio &&
        (needsMux ? probeMedia(destination).hasAudio : hasConfirmedAudio(destination));
      if (needsMux) {
        if (includeSourceAudio || needsAudioTrack || lutPath) {
          options?.onProgress?.({
            ...stats,
            phase: "muxing",
            progress: 0.96,
            renderedFrames: composition.durationInFrames,
            totalFrames: composition.durationInFrames,
          });
          await finishVideo(
            {
              source: tempPath,
              destination: absolutePath,
              clips,
              resolveAsset: (id) => this.workspace.resolveAssetAbsolutePath(project.id, id),
              fps,
              durationInFrames: totalFrames,
              includeSourceAudio,
              sourceDuckUnderWindowsSec: sourceDuck.windowsSec,
              sourceDuckFactor: sourceDuck.duckFactor,
              sourceDuckCuesSec: sourceDuck.cuesSec,
              codec,
              normalizeLoudness,
              audioMasteringMode: storyboard.audioMasteringMode,
              allowQuietBoost: storyboard.allowQuietBoost,
              isMusicDriven:
                storyboard.category === "music_video" || storyboard.timingMode === "music_beats",
              lutPath,
            },
            needsAudioTrack || (includeSourceAudio && processCompositionAudio),
            controller.signal,
          );
        } else {
          fs.renameSync(tempPath, absolutePath);
        }
      }

      controller.signal.throwIfAborted();
      if (this.workspace.computeLiveContentHash(project.id) !== contentHash) {
        throw new Error(`Project ${project.id} changed during rendering`);
      }
      const artifact: VideoRenderResult["artifact"] = {
        renderId,
        kind: shot ? "shot_preview" : "final",
        shotId: shot?.id,
        relativePath,
        ...sha256File(absolutePath),
        durationMs: Date.now() - started,
        cacheHit: false,
        inputHash,
        width: renderWidth,
        height: renderHeight,
        fps,
        audioMixSummary: summarizeAudioMix(includeSourceAudio),
        ...(stats && { segmentStats: stats }),
        createdAt: new Date().toISOString(),
      };
      if (shot) this.workspace.recordShotRender(project.id, artifact);
      else this.workspace.recordFinalRender(project.id, artifact);
      options?.onProgress?.({
        ...stats,
        phase: "completed",
        progress: 1,
        renderedFrames: totalFrames,
        totalFrames,
      });
      return { artifact, absolutePath };
    } catch (error) {
      fs.rmSync(absolutePath, { force: true });
      throw error;
    } finally {
      if (needsMux) fs.rmSync(tempPath, { force: true });
      await assetServer.close();
    }
  }
}
