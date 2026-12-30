import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  type HeadlessBrowser,
  makeCancelSignal,
  openBrowser,
  renderMedia,
  renderStill,
  selectComposition,
} from "@remotion/renderer";
import {
  isToolDisabled,
  ResourceDisabledError,
} from "../../../../platform/config/runtimeContext.js";
import { REMOTION_CHROMIUM_OPTIONS } from "../../../../platform/drivers/chromiumDriver.js";
import { runFfmpeg } from "../../../../platform/drivers/ffmpegDriver.js";
import { withRenderLock } from "../../../../platform/roles/shared/renderLock.js";
import {
  computeShotTimeline,
  type ProjectState,
  type RenderArtifactRecord,
  type Shot,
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
import {
  collectScopedAssetIds,
  computeSharedModulesHash,
  startLoopbackAssetServer,
} from "./renderer/assetServer.js";
import {
  buildCompositionAudioDucking,
  buildMuxAudioArgs,
  collectAudioClips,
  decideMusicPreserveMastering,
  finishVideo,
  hasConfirmedAudio,
} from "./renderer/audioMux.js";
import {
  assertVerifiedPreviewReceipt,
  planPreviewSheetTargets,
  writeVerifiedPreviewReceipt,
} from "./renderer/previewReceipts.js";
import { pruneBundleCache, RemotionBundleCache } from "./renderer/remotionBundle.js";
import { RenderJobStore } from "./renderer/renderJobs.js";
import {
  computeSegmentCachePayload,
  isTransientSegmentBrowserError,
  planRenderSegments,
  renderSegmentsPipeline,
  renderSegmentWithRetry,
} from "./renderer/segments.js";
import {
  type ActiveRenderJobEntry,
  type AsyncRenderJobOptions,
  type AudioClip,
  type AudioMixSummary,
  type CustomShotSource,
  type EffectiveMasteringMode,
  isUnmutedVideoClip,
  isVideoClipAudioUnmuted,
  type LoopbackAssetServer,
  type PlannedRenderSegment,
  type PreviewSheetOptions,
  type PreviewSheetResult,
  type RenderJob,
  RenderJobSchema,
  type RenderOptions,
  type RenderProgressUpdate,
  type RenderStillOptions,
  rendererFfmpegOptions,
  renderFormat,
  renderScale,
  resolveCompositionAudio,
  resolveRenderConcurrency,
  type SegmentProgress,
  type ShotStill,
  scaledH264Dimension,
  shouldSegment,
  type VerifiedPreviewReceipt,
  VIDEO_EXTENSIONS,
  type VideoRenderResult,
} from "./renderer/types.js";

export type {
  AsyncRenderJobOptions,
  AudioClip,
  AudioMixSummary,
  EffectiveMasteringMode,
  PlannedRenderSegment,
  PreviewSheetOptions,
  RenderOptions,
  RenderProgressUpdate,
  RenderStillOptions,
  VerifiedPreviewReceipt,
};
export {
  assertVerifiedPreviewReceipt,
  buildCompositionAudioDucking,
  buildMuxAudioArgs,
  collectAudioClips,
  computeSegmentCachePayload,
  decideMusicPreserveMastering,
  isTransientSegmentBrowserError,
  isUnmutedVideoClip,
  planPreviewSheetTargets,
  planRenderSegments,
  pruneBundleCache,
  renderSegmentWithRetry,
  resolveCompositionAudio,
  shouldSegment,
  writeVerifiedPreviewReceipt,
};

const defaultRepoRoot = fileURLToPath(new URL("../../../../", import.meta.url));

export class VideoRenderer {
  private readonly bundleCache: RemotionBundleCache;
  private readonly jobStore: RenderJobStore;

  constructor(
    private readonly workspace: IVideoWorkspace,
    private readonly options: { repoRoot?: string; browserExecutablePath?: string } = {},
  ) {
    this.bundleCache = new RemotionBundleCache(() => this.workspace.dataRoot);
    this.jobStore = new RenderJobStore(() => this.workspace.dataRoot);
  }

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
    this.jobStore.register(jobId, entry);

    void Promise.resolve()
      .then(async () => {
        if (entry.cancelled) return;
        entry.job = {
          ...entry.job,
          status: "running",
          phase: "rendering",
          updatedAt: new Date().toISOString(),
        };
        this.jobStore.persistJob(entry.job);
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
        this.jobStore.persistJob(entry.job);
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
        this.jobStore.persistJob(entry.job);
      });
    return { ...entry.job };
  }

  getRenderJob(jobId: string): RenderJob | undefined {
    return this.jobStore.getRenderJob(jobId);
  }

  listRenderJobs(projectId?: string): RenderJob[] {
    return this.jobStore.listRenderJobs(projectId);
  }

  hasActiveRenderJobs(projectId?: string): boolean {
    return this.jobStore.hasActiveRenderJobs(projectId);
  }

  clearBundleCache(): { clearedMemoryEntries: number } {
    if (this.hasActiveRenderJobs()) {
      throw new Error("Cannot clear Remotion bundle cache while render jobs are queued or running");
    }
    return { clearedMemoryEntries: this.bundleCache.clear() };
  }

  cancelRenderJob(jobId: string): RenderJob {
    return this.jobStore.cancelRenderJob(jobId);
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
    const duplicate = this.jobStore.findActiveDuplicate({ projectId, kind, shotId, formatKey });
    if (duplicate) return duplicate;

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
    this.jobStore.register(jobId, entry);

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
          this.jobStore.persistJob(entry.job);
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
        this.jobStore.persistJob(entry.job);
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
        this.jobStore.persistJob(entry.job);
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
    const defaultShowProgressBar =
      project.storyboard.lyricStylePreset !== "cinema_letterbox" &&
      project.storyboard.productionTrack !== "diffusion_cinema" &&
      project.storyboard.category !== "cinematic_short";
    const effectiveShowProgressBar = project.storyboard.showProgressBar ?? defaultShowProgressBar;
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
      showProgressBar: effectiveShowProgressBar ? undefined : false,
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
    const serveUrl = await this.bundleCache.getServeUrl(
      repoRoot,
      sources,
      sharedModulesHash,
      projectDir,
    );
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
        await renderSegmentsPipeline({
          project,
          projectDir,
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
