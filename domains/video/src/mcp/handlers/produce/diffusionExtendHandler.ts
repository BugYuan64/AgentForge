import fs from "node:fs";
import path from "node:path";
import { platformShortId } from "../../../../../../platform/core/hash.js";
import {
  concatSeamlessVideoClipsAsset,
  extractVideoFrameAsset,
} from "../../../shared/mediaEdit.js";
import { resolveContainedPath } from "../../../shared/paths.js";
import { DiffusionJobLedger } from "../../../video-diffusion/jobLedger.js";
import type { MediaToolOutcome } from "../context.js";
import type {
  DiffusionRunHandlerContext,
  DiffusionRuntimeSupport,
} from "./diffusionRuntimeSupport.js";

export function createExtendClipHandler(
  ctx: DiffusionRunHandlerContext,
  runtime: DiffusionRuntimeSupport,
  diffusionVideoHandler: (
    projectId: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ) => Promise<MediaToolOutcome>,
): (
  projectId: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
) => Promise<MediaToolOutcome> {
  const { workspace } = ctx;
  return async (projectId, args, signal) => {
    signal?.throwIfAborted();
    if (!projectId || !workspace.projectExists(projectId)) {
      throw new Error(`extend_clip requires an existing projectId (got '${projectId}').`);
    }
    const { projectDir } = workspace.getProjectPaths(projectId);
    let sourceAssetId =
      typeof args.sourceAssetId === "string" && args.sourceAssetId.trim()
        ? args.sourceAssetId.trim()
        : typeof args.assetId === "string" && args.assetId.trim()
          ? args.assetId.trim()
          : undefined;
    if (!sourceAssetId) {
      let sourceClipPath: string | undefined;
      if (typeof args.jobId === "string" && args.jobId.trim()) {
        const jobId = args.jobId.trim();
        const diffusionDir = path.join(projectDir, "diffusion");
        const ledger = new DiffusionJobLedger(diffusionDir);
        let rec = ledger.get(jobId);
        if (!rec && fs.existsSync(path.join(projectDir, "jobs.json"))) {
          rec = new DiffusionJobLedger(projectDir).get(jobId);
        }
        if (!rec?.outputPath) {
          throw new Error(`extend_clip could not find a completed clip for jobId '${jobId}'.`);
        }
        sourceClipPath = rec.outputPath;
        if (!path.isAbsolute(sourceClipPath)) {
          sourceClipPath = resolveContainedPath(projectDir, rec.outputPath);
          if (!fs.statSync(sourceClipPath, { throwIfNoEntry: false })?.isFile()) {
            sourceClipPath = resolveContainedPath(diffusionDir, rec.outputPath);
          }
        }
      } else if (typeof args.clipPath === "string" && args.clipPath.trim()) {
        sourceClipPath = path.resolve(args.clipPath.trim());
      }
      if (!sourceClipPath || !fs.statSync(sourceClipPath, { throwIfNoEntry: false })?.isFile()) {
        throw new Error(
          "extend_clip requires sourceAssetId, assetId, completed jobId, or existing clipPath.",
        );
      }
      const registeredSrc = runtime.registerAndBindDiffusionClip(
        projectId,
        projectDir,
        sourceClipPath,
        platformShortId("extsrc"),
        undefined,
        { registerAsAsset: true },
      );
      if (!registeredSrc.asset) {
        throw new Error("extend_clip failed to register source clip into project workspace.");
      }
      sourceAssetId = registeredSrc.asset.id;
    }

    const extStem = platformShortId("ext");
    const tailFrame = await extractVideoFrameAsset(workspace, projectId, {
      sourceAssetId,
      fromEndSec: 0.04,
      assetId: `${sourceAssetId}_tail_${extStem}`.slice(0, 64),
    });
    const extensionAssetId = `${sourceAssetId}_cont_${extStem}`.slice(0, 64);
    const existingRefPaths =
      args.referencePaths && typeof args.referencePaths === "object"
        ? (args.referencePaths as Record<string, string>)
        : {};
    const continuationArgs: Record<string, unknown> = {
      ...args,
      mode: "i2v",
      firstFrameRefPath: tailFrame.absolutePath,
      referencePaths: {
        ...existingRefPaths,
        first_frame: tailFrame.absolutePath,
      },
      registerAsAsset: true,
      assetId: extensionAssetId,
      bindToShotProp: undefined,
    };
    const extensionOutcome = await diffusionVideoHandler(projectId, continuationArgs, signal);
    signal?.throwIfAborted();
    const extData = (extensionOutcome.data ?? {}) as Record<string, unknown>;
    if (extData.queued === true) {
      return {
        data: {
          ok: true,
          extended: false,
          queued: true,
          sourceAssetId,
          tailFrameAssetId: tailFrame.asset.id,
          extensionAssetId,
          extensionResult: extData,
          note: "Continuation segment queued asynchronously; poll via diffusion_status(poll=true) and then run asset_manage(action='concat_clips') to stitch into a long-hold asset.",
        },
      };
    }
    const extAssetObj = extData.asset as { id?: string } | undefined;
    const resolvedExtAssetId = extAssetObj?.id ?? extensionAssetId;
    const crossfadeSec = typeof args.crossfadeSec === "number" ? args.crossfadeSec : 0.08;
    const outputAssetId =
      typeof args.outputAssetId === "string" && args.outputAssetId.trim()
        ? args.outputAssetId.trim()
        : `${sourceAssetId}_extended_${extStem}`.slice(0, 64);
    const stitched = concatSeamlessVideoClipsAsset(workspace, projectId, {
      sourceAssetIds: [sourceAssetId, resolvedExtAssetId],
      outputAssetId,
      crossfadeSec,
    });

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
            [args.bindToShotProp.trim()]: stitched.asset.id,
          },
        });
      }
    }

    return {
      data: {
        ok: true,
        extended: true,
        sourceAssetId,
        tailFrameAssetId: tailFrame.asset.id,
        extensionAssetId: resolvedExtAssetId,
        stitchedAsset: stitched.asset,
        durationSec: stitched.durationSec,
        width: stitched.width,
        height: stitched.height,
        fps: stitched.fps,
        crossfadeSec: stitched.crossfadeSec,
        extensionJobId: extData.jobId,
      },
    };
  };
}
