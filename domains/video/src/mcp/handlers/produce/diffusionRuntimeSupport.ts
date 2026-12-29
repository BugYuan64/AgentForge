import fs from "node:fs";
import {
  recordObservedServerIgnoredFirstFrame,
  resolveDiffusionDefaultsPath,
  resolveProjectDiffusionDefaultsPath,
} from "../../../../../../platform/config/diffusionDefaultsStore.js";
import {
  removeActiveJobLease,
  writeActiveJobLease,
} from "../../../../../../platform/core/activeJobs.js";
import { resolveDomainOutputRoot } from "../../../../../../platform/core/projectRoots.js";
import { PersistedWorkerJobManager } from "../../../../../../platform/roles/shared/asyncJobs.js";
import { probeMedia } from "../../../shared/mediaProbe.js";
import { withProjectDirLock } from "../../../shared/workspace.js";
import type { MediaToolOutcome } from "../context.js";
import type { MediaProduceHandlerContext } from "./shared.js";

export type DiffusionRunHandlerContext = MediaProduceHandlerContext & {
  jobManager?: PersistedWorkerJobManager;
};

export function createDiffusionRuntimeSupport(ctx: DiffusionRunHandlerContext) {
  const { repoRoot, dataRoot, workspace } = ctx;
  const jobManager = ctx.jobManager ?? new PersistedWorkerJobManager(dataRoot);

  const getRegisteredProjectDir = (projectId: string) =>
    projectId && workspace.projectExists(projectId)
      ? workspace.getProjectPaths(projectId).projectDir
      : undefined;

  const resolveDiffusionOutput = (
    args: Record<string, unknown>,
    registeredProjectDir: string | undefined,
    toolName: string,
  ) =>
    resolveDomainOutputRoot({
      dataRoot,
      repoRoot,
      toolName,
      projectDir: typeof args.projectDir === "string" ? args.projectDir : undefined,
      outputDir: typeof args.outputDir === "string" ? args.outputDir : undefined,
      registeredProjectDir,
      subDir: "diffusion",
    });

  const startLease = (kind: "diffusion_video" | "diffusion_batch", jobId: string) => {
    const key = { domain: "video", kind, jobId };
    const refresh = () => writeActiveJobLease(dataRoot, { ...key, status: "running" });
    refresh();
    const heartbeat = setInterval(() => {
      try {
        refresh();
      } catch {
        // The next heartbeat can refresh a lease after a transient write failure.
      }
    }, 30_000);
    heartbeat.unref();
    return () => {
      clearInterval(heartbeat);
      removeActiveJobLease(dataRoot, key);
    };
  };

  const recordIgnoredFirstFrame = (providerId: string, projectDir?: string): void => {
    try {
      recordObservedServerIgnoredFirstFrame(
        projectDir
          ? resolveProjectDiffusionDefaultsPath(projectDir)
          : resolveDiffusionDefaultsPath(dataRoot),
        providerId,
        true,
      );
    } catch {
      // Generation can continue if the observation cannot be persisted.
    }
  };

  const registerAndBindDiffusionClip = (
    projectId: string,
    registeredProjectDir: string | undefined,
    clipPath: string | undefined,
    jobId: string,
    durationSec: number | undefined,
    args: Record<string, unknown>,
  ): {
    asset?: ReturnType<typeof workspace.registerAssetFromFile>["asset"];
    linkedMode?: "hardlink" | "copy";
  } => {
    if (
      args.registerAsAsset !== true ||
      !registeredProjectDir ||
      !clipPath ||
      !fs.statSync(clipPath, { throwIfNoEntry: false })?.isFile() ||
      !workspace.projectExists(projectId)
    ) {
      return {};
    }
    return withProjectDirLock(registeredProjectDir, () => {
      let width: number | undefined;
      let height: number | undefined;
      let probedDuration = durationSec;
      try {
        const p = probeMedia(clipPath);
        if (p.width > 0) width = p.width;
        if (p.height > 0) height = p.height;
        if (p.durationSec > 0) probedDuration = p.durationSec;
      } catch {
        // Optional ffprobe metadata enrichment.
      }
      const requestedAssetId =
        typeof args.assetId === "string" && args.assetId.trim()
          ? args.assetId.trim()
          : typeof args.shotId === "string" && args.shotId.trim()
            ? `diff_${args.shotId.trim()}`
            : `diff_${jobId}`;
      const registered = workspace.registerAssetFromFile(projectId, clipPath, {
        id: requestedAssetId,
        kind: "video",
        filename: `${requestedAssetId}.mp4`,
        durationSec: probedDuration,
        width,
        height,
        linkMode: "hardlink",
      });
      let linkedMode: "hardlink" | "copy" = "copy";
      try {
        const srcStat = fs.statSync(clipPath);
        const dstStat = fs.statSync(
          workspace.resolveAssetAbsolutePath(projectId, registered.asset.id),
        );
        linkedMode =
          srcStat.ino !== 0 && srcStat.dev === dstStat.dev && srcStat.ino === dstStat.ino
            ? "hardlink"
            : "copy";
      } catch {
        linkedMode = "copy";
      }
      if (
        typeof args.shotId === "string" &&
        args.shotId.trim() &&
        typeof args.bindToShotProp === "string" &&
        args.bindToShotProp.trim()
      ) {
        const currentProj = workspace.loadProject(projectId);
        const targetShot = currentProj.storyboard.shots.find((s) => s.id === args.shotId);
        if (targetShot) {
          workspace.upsertShot(projectId, {
            ...targetShot,
            props: {
              ...targetShot.props,
              [args.bindToShotProp.trim()]: registered.asset.id,
            },
          });
        }
      }
      return { asset: registered.asset, linkedMode };
    });
  };

  const startAsync = (
    kind: "diffusion_video" | "diffusion_batch",
    projectId: string,
    args: Record<string, unknown>,
    run: (signal: AbortSignal, jobId: string) => Promise<MediaToolOutcome>,
    parentSignal?: AbortSignal,
  ): MediaToolOutcome => {
    parentSignal?.throwIfAborted();
    const queued = jobManager.createJob({
      projectId: projectId || "media-direct",
      domain: "video",
      role: kind,
      executorId:
        typeof args.providerId === "string" && args.providerId.trim() ? args.providerId : "auto",
    });
    const job = jobManager.startJob(queued, async (signal) => {
      const { data } = await run(
        parentSignal ? AbortSignal.any([signal, parentSignal]) : signal,
        queued.jobId,
      );
      return { outputMeta: { result: data } };
    });
    return { data: { async: true, job } };
  };

  return {
    jobManager,
    getRegisteredProjectDir,
    resolveDiffusionOutput,
    startLease,
    recordIgnoredFirstFrame,
    registerAndBindDiffusionClip,
    startAsync,
  };
}

export type DiffusionRuntimeSupport = ReturnType<typeof createDiffusionRuntimeSupport>;
