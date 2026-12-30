import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  type HeadlessBrowser,
  openBrowser,
  renderMedia,
  type selectComposition,
} from "@remotion/renderer";
import { REMOTION_CHROMIUM_OPTIONS } from "../../../../../platform/drivers/chromiumDriver.js";
import { runFfmpeg } from "../../../../../platform/drivers/ffmpegDriver.js";
import {
  computeShotTimeline,
  type ProjectState,
  type Storyboard,
} from "../../shared/contracts/index.js";
import { sha256File, sha256Json, shortId } from "../../shared/hash.js";
import { resolveContainedPath } from "../../shared/paths.js";
import { collectScopedAssetIds } from "./assetServer.js";
import {
  type CustomShotSource,
  type PlannedRenderSegment,
  type RenderOptions,
  readJson,
  renderColorSpace,
  rendererFfmpegOptions,
  resolveRenderConcurrency,
  type SegmentProgress,
  writeAtomicJson,
} from "./types.js";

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
  const defaultShowProgressBar =
    storyboard.lyricStylePreset !== "cinema_letterbox" &&
    storyboard.productionTrack !== "diffusion_cinema" &&
    storyboard.category !== "cinematic_short";
  const showProgressBar = storyboard.showProgressBar ?? defaultShowProgressBar;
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

export interface PreparedSegmentRenderSetup {
  serveUrl: string;
  inputProps: Record<string, unknown>;
  browserExecutable: string | undefined;
  composition: Awaited<ReturnType<typeof selectComposition>>;
}

export async function renderSegmentsPipeline(params: {
  project: ProjectState;
  projectDir: string;
  setup: PreparedSegmentRenderSetup;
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
    projectDir,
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
