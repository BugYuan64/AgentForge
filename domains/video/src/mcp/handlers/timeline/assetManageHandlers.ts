import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { platformShortId, sha256FileStream } from "../../../../../../platform/core/hash.js";
import {
  AssetRecordSchema,
  NormalizedCropRectSchema,
  NormalizedFocalPointSchema,
} from "../../../shared/contracts/index.js";
import {
  assembleMasterTimeline,
  MasterSlicePlanSchema,
  SilenceRangeSchema,
} from "../../../shared/masterAssembler.js";
import {
  colorMatchAsset,
  concatSeamlessVideoClipsAsset,
  cropImageAsset,
  extractAudioFromVideoAsset,
  extractVideoFrameAsset,
  sliceAudioAsset,
  speedRampVideoAsset,
  trimVideoAsset,
  upscaleImageAsset,
} from "../../../shared/mediaEdit.js";
import { probeMedia } from "../../../shared/mediaProbe.js";
import { resolveContainedPath } from "../../../shared/paths.js";
import { libraryImportOptions } from "../../../shared/presetCatalog.js";
import { importLibraryAsset } from "../../../shared/resourceLibrary.js";
import { withProjectDirLock } from "../../../shared/workspace.js";
import { DiffusionJobLedger } from "../../../video-diffusion/jobLedger.js";
import {
  compactProjectEnvelope,
  type MediaHandlerContext,
  type MediaToolOutcome,
} from "../context.js";

const SpeedSegmentsSchema = z.array(
  z.object({
    startSec: z.number(),
    endSec: z.number(),
    rate: z.number(),
  }),
);

const AssetMasterSliceSchema = MasterSlicePlanSchema.extend({
  sourcePath: MasterSlicePlanSchema.shape.sourcePath.optional(),
  sourceAssetId: z.string().trim().min(1).optional(),
}).refine((slice) => Boolean(slice.sourcePath) !== Boolean(slice.sourceAssetId), {
  message: "Each slice requires exactly one of sourcePath or sourceAssetId",
});

export function createAssetManageHandlers(
  ctx: MediaHandlerContext,
): Record<string, (args: Record<string, unknown>) => Promise<MediaToolOutcome>> {
  const { repoRoot, workspace } = ctx;
  return {
    asset_manage: async (args) => {
      const action = String(args.action ?? "import");
      const projectId = String(args.projectId ?? "");
      if (action === "assemble_masters") {
        const { projectDir } = workspace.getProjectPaths(projectId);
        if (typeof args.projectDir === "string" && path.relative(projectDir, args.projectDir)) {
          throw new Error("projectDir must match the registered project's directory.");
        }
        const { storyboard } = workspace.loadProject(projectId);
        const { fps, width, height } = z
          .object({ fps: z.number(), width: z.number(), height: z.number() })
          .parse({
            fps: args.fps ?? storyboard.fps,
            width: args.width ?? storyboard.width,
            height: args.height ?? storyboard.height,
          });
        const slices = z.array(AssetMasterSliceSchema).min(1).parse(args.slices);
        const silenceRanges = z
          .array(SilenceRangeSchema)
          .max(64)
          .optional()
          .parse(args.silenceRanges);
        const musicAssetId = z.string().trim().min(1).optional().parse(args.musicAssetId);
        const musicPath = z.string().trim().min(1).optional().parse(args.musicAssetPath);
        if (musicAssetId && musicPath) {
          throw new Error("Specify either musicAssetId or musicAssetPath.");
        }
        const result = await assembleMasterTimeline({
          slices: slices.map(({ sourceAssetId, sourcePath, ...slice }) => ({
            ...slice,
            sourcePath: sourceAssetId
              ? workspace.resolveAssetAbsolutePath(projectId, sourceAssetId)
              : path.resolve(projectDir, sourcePath!),
          })),
          outputDir: resolveContainedPath(projectDir, "assets/derived"),
          stagingRoot: resolveContainedPath(projectDir, ".tmp"),
          fps,
          width,
          height,
          silenceRanges,
          musicAssetPath: musicAssetId
            ? workspace.resolveAssetAbsolutePath(projectId, musicAssetId)
            : musicPath && path.resolve(projectDir, musicPath),
        });

        const register = (file: string, metadata: Partial<z.input<typeof AssetRecordSchema>>) => {
          const { sha256, size } = sha256FileStream(file);
          return AssetRecordSchema.parse({
            id: platformShortId("asset"),
            relativePath: path.relative(projectDir, file).split(path.sep).join("/"),
            sha256,
            bytes: size,
            editOperation: "assemble_masters",
            createdAt: new Date().toISOString(),
            ...metadata,
          });
        };
        const outputDir = path.dirname(result.actClips[0]!.path);
        try {
          const actClips = result.actClips.map((clip, i) => {
            const asset = register(clip.path, {
              kind: "video",
              durationSec: clip.durationInFrames / fps,
              width,
              height,
              sampleAspectRatio: "1:1",
              pixFmt: "yuv420p",
              colorSpace: "bt709",
              colorPrimaries: "bt709",
              colorTransfer: "bt709",
              derivedFromAssetId: slices[i]!.sourceAssetId,
              editParams: {
                sourceInSec: clip.sourceInSec,
                durationInFrames: clip.durationInFrames,
                fps,
              },
            });
            return { ...clip, assetId: asset.id, asset };
          });
          const masterAudioAsset = result.masterAudioPath
            ? register(result.masterAudioPath, {
                kind: "audio",
                durationSec: result.expectedDurationSec,
                derivedFromAssetId: musicAssetId,
              })
            : undefined;
          const project = withProjectDirLock(projectDir, () => {
            const current = workspace.loadProject(projectId);
            current.assets.push(...actClips.map((clip) => clip.asset));
            if (masterAudioAsset) current.assets.push(masterAudioAsset);
            return workspace.saveProject(current, true);
          });
          return {
            data: {
              ...result,
              actClips,
              ...(masterAudioAsset ? { masterAudioAsset } : {}),
              suggestedShots: result.suggestedShots.map(({ props, ...shot }, i) => ({
                ...shot,
                props: {
                  videoAssetId: actClips[i]!.assetId,
                  muted: props.muted,
                  dimOpacity: props.dimOpacity,
                },
              })),
              project: compactProjectEnvelope(project, args.includeEnvelope === true),
            },
          };
        } catch (error) {
          const relativeDir = path.relative(projectDir, outputDir).split(path.sep).join("/");
          fs.rmSync(resolveContainedPath(projectDir, relativeDir), {
            recursive: true,
            force: true,
          });
          throw error;
        }
      }
      if (action === "import") {
        const resolvedSource = path.resolve(String(args.sourcePath ?? ""));
        const kind = AssetRecordSchema.shape.kind.parse(args.kind ?? "image");
        const requestedId =
          typeof args.assetId === "string" && args.assetId.trim()
            ? args.assetId.trim()
            : typeof args.id === "string" && args.id.trim()
              ? args.id.trim()
              : undefined;
        let width: number | undefined;
        let height: number | undefined;
        let durationSec: number | undefined;
        if (kind === "image" || kind === "video" || kind === "audio") {
          try {
            const p = probeMedia(resolvedSource);
            if (p.width > 0) width = p.width;
            if (p.height > 0) height = p.height;
            if (p.durationSec > 0) durationSec = p.durationSec;
          } catch {
            // Optional ffprobe metadata enrichment on import.
          }
        }
        const nativeWidthArg =
          typeof args.nativeWidth === "number" && args.nativeWidth > 0
            ? Math.round(args.nativeWidth)
            : undefined;
        const nativeHeightArg =
          typeof args.nativeHeight === "number" && args.nativeHeight > 0
            ? Math.round(args.nativeHeight)
            : undefined;
        const derivedFromJobId =
          typeof args.derivedFromJobId === "string" && args.derivedFromJobId.trim()
            ? args.derivedFromJobId.trim()
            : undefined;
        let importDiffusionProvenance: Record<string, unknown> | undefined;
        let derivedNativeWidth = nativeWidthArg;
        let derivedNativeHeight = nativeHeightArg;
        if (derivedFromJobId && kind === "video") {
          const { projectDir } = workspace.getProjectPaths(projectId);
          const ledgerPath = path.join(projectDir, "diffusion", "jobs.json");
          if (fs.statSync(ledgerPath, { throwIfNoEntry: false })?.isFile()) {
            const job = new DiffusionJobLedger(path.join(projectDir, "diffusion")).get(
              derivedFromJobId,
            );
            if (job) {
              importDiffusionProvenance = {
                jobId: job.jobId,
                providerId: job.providerId,
                model: job.model,
                mode: job.mode,
                stage: job.stage,
                resolution: job.resolution,
                seed: job.seed,
                workRef: job.workRef,
                sourceDraftJobId: job.sourceDraftJobId,
                clipSha256: job.outputSha256,
                verifyPassed: job.verifySummary?.passed,
              };
              if (
                job.outputPath &&
                fs.statSync(job.outputPath, { throwIfNoEntry: false })?.isFile()
              ) {
                try {
                  const srcProbe = probeMedia(job.outputPath);
                  if (!derivedNativeWidth && srcProbe.width > 0)
                    derivedNativeWidth = srcProbe.width;
                  if (!derivedNativeHeight && srcProbe.height > 0) {
                    derivedNativeHeight = srcProbe.height;
                  }
                } catch {
                  // Optional probe on source diffusion clip.
                }
              }
            }
          }
        }
        const upscaledFromResolution =
          derivedNativeWidth &&
          derivedNativeHeight &&
          height !== undefined &&
          height > Math.round(derivedNativeHeight * 1.1)
            ? `${derivedNativeWidth}x${derivedNativeHeight}`
            : undefined;
        const importedBase = workspace.registerAssetFromFile(projectId, resolvedSource, {
          kind,
          id: requestedId,
          filename: typeof args.filename === "string" ? args.filename : undefined,
          origin: derivedFromJobId ? "generated_ai" : "user_import",
          ...(width !== undefined ? { width } : {}),
          ...(height !== undefined ? { height } : {}),
          ...(durationSec !== undefined ? { durationSec } : {}),
        });
        let project = importedBase.project;
        let asset = importedBase.asset;
        if (
          importDiffusionProvenance ||
          derivedNativeWidth ||
          derivedNativeHeight ||
          upscaledFromResolution
        ) {
          const { projectDir } = workspace.getProjectPaths(projectId);
          const enriched = withProjectDirLock(projectDir, () => {
            const current = workspace.loadProject(projectId);
            const nextAsset = {
              ...asset,
              ...(importDiffusionProvenance
                ? { diffusionProvenance: importDiffusionProvenance }
                : {}),
              ...(derivedNativeWidth ? { nativeWidth: derivedNativeWidth } : {}),
              ...(derivedNativeHeight ? { nativeHeight: derivedNativeHeight } : {}),
              ...(upscaledFromResolution ? { upscaledFromResolution } : {}),
            };
            const saved = workspace.saveProject({
              ...current,
              assets: current.assets.map((entry) =>
                entry.id === nextAsset.id ? nextAsset : entry,
              ),
            });
            return { project: saved, asset: nextAsset };
          });
          project = enriched.project;
          asset = enriched.asset;
        }
        const imported = { asset };
        return {
          data: {
            ...imported,
            assetId: imported.asset.id,
            ...(args.detail === "summary"
              ? {}
              : { project: compactProjectEnvelope(project, args.includeEnvelope === true) }),
          },
        };
      }
      if (action === "import_library") {
        const libImported = importLibraryAsset(workspace, repoRoot, projectId, {
          source: libraryImportOptions.source.parse(String(args.source ?? "vectors")),
          itemId: String(args.itemId ?? args.id ?? ""),
          assetId: typeof args.assetId === "string" ? args.assetId : undefined,
        });
        return {
          data: {
            ...libImported,
            project: compactProjectEnvelope(libImported.project, args.includeEnvelope === true),
          },
        };
      }
      if (action === "delete") {
        const deleted = workspace.deleteAsset(projectId, String(args.assetId ?? ""));
        return {
          data: {
            ...deleted,
            project: compactProjectEnvelope(deleted.project, args.includeEnvelope === true),
          },
        };
      }
      if (action === "prune") {
        const pruned = workspace.pruneUnusedAssets(projectId);
        return {
          data: {
            ...pruned,
            project: compactProjectEnvelope(pruned.project, args.includeEnvelope === true),
          },
        };
      }
      if (action === "trim_video") {
        const result = await trimVideoAsset(workspace, projectId, {
          sourceAssetId: String(args.sourceAssetId ?? args.assetId ?? ""),
          startSec: typeof args.startSec === "number" ? args.startSec : undefined,
          endSec: typeof args.endSec === "number" ? args.endSec : undefined,
          durationSec: typeof args.durationSec === "number" ? args.durationSec : undefined,
          cropRect: NormalizedCropRectSchema.optional().parse(args.cropRect),
          focalPoint: NormalizedFocalPointSchema.optional().parse(args.focalPoint),
          width: typeof args.width === "number" ? args.width : undefined,
          height: typeof args.height === "number" ? args.height : undefined,
          fps: typeof args.fps === "number" ? args.fps : undefined,
          mute: args.mute === true,
          flipX: args.flipX === true,
          flipY: args.flipY === true,
          assetId: typeof args.outputAssetId === "string" ? args.outputAssetId : undefined,
        });
        return {
          data: {
            ...result,
            project: compactProjectEnvelope(result.project, args.includeEnvelope === true),
          },
        };
      }
      if (action === "crop_image") {
        const result = await cropImageAsset(workspace, projectId, {
          sourceAssetId: String(args.sourceAssetId ?? args.assetId ?? ""),
          cropRect: NormalizedCropRectSchema.optional().parse(args.cropRect),
          focalPoint: NormalizedFocalPointSchema.optional().parse(args.focalPoint),
          width: typeof args.width === "number" ? args.width : undefined,
          height: typeof args.height === "number" ? args.height : undefined,
          format:
            args.format === "png" || args.format === "jpg" || args.format === "webp"
              ? args.format
              : undefined,
          engine:
            args.engine === "auto" || args.engine === "ffmpeg" || args.engine === "imagemagick"
              ? args.engine
              : undefined,
          assetId: typeof args.outputAssetId === "string" ? args.outputAssetId : undefined,
        });
        const cropMime = /\.png$/i.test(result.absolutePath)
          ? "image/png"
          : /\.webp$/i.test(result.absolutePath)
            ? "image/webp"
            : /\.jpe?g$/i.test(result.absolutePath)
              ? "image/jpeg"
              : undefined;
        return {
          data: {
            ...result,
            project: compactProjectEnvelope(result.project, args.includeEnvelope === true),
          },
          inlineImages:
            args.returnImage !== false && cropMime
              ? [{ path: result.absolutePath, mimeType: cropMime }]
              : undefined,
        };
      }
      if (action === "slice_audio") {
        const result = await sliceAudioAsset(workspace, projectId, {
          sourceAssetId: String(args.sourceAssetId ?? args.assetId ?? ""),
          startSec: typeof args.startSec === "number" ? args.startSec : undefined,
          endSec: typeof args.endSec === "number" ? args.endSec : undefined,
          durationSec: typeof args.durationSec === "number" ? args.durationSec : undefined,
          fadeInSec: typeof args.fadeInSec === "number" ? args.fadeInSec : undefined,
          fadeOutSec: typeof args.fadeOutSec === "number" ? args.fadeOutSec : undefined,
          gainDb: typeof args.gainDb === "number" ? args.gainDb : undefined,
          normalize: args.normalize === true,
          format: args.format === "wav" || args.format === "mp3" ? args.format : undefined,
          engine:
            args.engine === "auto" || args.engine === "ffmpeg" || args.engine === "sox"
              ? args.engine
              : undefined,
          assetId: typeof args.outputAssetId === "string" ? args.outputAssetId : undefined,
        });
        return {
          data: {
            ...result,
            project: compactProjectEnvelope(result.project, args.includeEnvelope === true),
          },
        };
      }
      if (action === "extract_audio") {
        const result = await extractAudioFromVideoAsset(workspace, projectId, {
          sourceAssetId: String(args.sourceAssetId ?? args.assetId ?? ""),
          format: args.format === "mp3" ? "mp3" : "wav",
          sampleRate: typeof args.sampleRate === "number" ? args.sampleRate : undefined,
          channels: args.channels === 2 ? 2 : args.channels === 1 ? 1 : undefined,
          startSec: typeof args.startSec === "number" ? args.startSec : undefined,
          endSec: typeof args.endSec === "number" ? args.endSec : undefined,
          durationSec: typeof args.durationSec === "number" ? args.durationSec : undefined,
          assetId: typeof args.outputAssetId === "string" ? args.outputAssetId : undefined,
        });
        return {
          data: {
            ...result,
            project: compactProjectEnvelope(result.project, args.includeEnvelope === true),
          },
        };
      }
      if (action === "extract_frame") {
        const result = await extractVideoFrameAsset(workspace, projectId, {
          sourceAssetId: String(args.sourceAssetId ?? args.assetId ?? ""),
          timestampSec: typeof args.timestampSec === "number" ? args.timestampSec : undefined,
          fromEndSec: typeof args.fromEndSec === "number" ? args.fromEndSec : undefined,
          frame: typeof args.frame === "number" ? args.frame : undefined,
          fps: typeof args.fps === "number" ? args.fps : undefined,
          cropRect: NormalizedCropRectSchema.optional().parse(args.cropRect),
          focalPoint: NormalizedFocalPointSchema.optional().parse(args.focalPoint),
          width: typeof args.width === "number" ? args.width : undefined,
          height: typeof args.height === "number" ? args.height : undefined,
          assetId: typeof args.outputAssetId === "string" ? args.outputAssetId : undefined,
        });
        return {
          data: {
            ...result,
            project: compactProjectEnvelope(result.project, args.includeEnvelope === true),
          },
          inlineImages:
            args.returnImage !== false
              ? [{ path: result.absolutePath, mimeType: "image/png" }]
              : undefined,
        };
      }
      if (action === "speed_ramp_video") {
        const result = await speedRampVideoAsset(workspace, projectId, {
          sourceAssetId: String(args.sourceAssetId ?? args.assetId ?? ""),
          preset:
            args.speedPreset === "drop_slam" ||
            args.speedPreset === "beat_whip_out" ||
            args.speedPreset === "pulse_ramp" ||
            args.speedPreset === "ambient_slowmo" ||
            args.speedPreset === "custom"
              ? args.speedPreset
              : undefined,
          segments: Array.isArray(args.speedSegments)
            ? SpeedSegmentsSchema.parse(args.speedSegments)
            : undefined,
          fps: typeof args.fps === "number" ? args.fps : undefined,
          smoothOpticalFlow: args.smoothOpticalFlow === true,
          mute: typeof args.mute === "boolean" ? args.mute : undefined,
          assetId: typeof args.outputAssetId === "string" ? args.outputAssetId : undefined,
        });
        return {
          data: {
            ...result,
            project: compactProjectEnvelope(result.project, args.includeEnvelope === true),
          },
        };
      }
      if (action === "concat_clips") {
        const sourceAssetIds = Array.isArray(args.sourceAssetIds)
          ? args.sourceAssetIds.filter(
              (id): id is string => typeof id === "string" && id.trim().length > 0,
            )
          : [];
        const result = concatSeamlessVideoClipsAsset(workspace, projectId, {
          sourceAssetIds,
          outputAssetId: typeof args.outputAssetId === "string" ? args.outputAssetId : undefined,
          crossfadeSec: typeof args.crossfadeSec === "number" ? args.crossfadeSec : undefined,
          targetWidth: typeof args.width === "number" ? args.width : undefined,
          targetHeight: typeof args.height === "number" ? args.height : undefined,
          targetFps: typeof args.fps === "number" ? args.fps : undefined,
        });
        return {
          data: {
            ...result,
            project: compactProjectEnvelope(result.project, args.includeEnvelope === true),
          },
        };
      }
      if (action === "color_match") {
        const result = await colorMatchAsset(workspace, projectId, {
          sourceAssetId: String(args.sourceAssetId ?? args.assetId ?? ""),
          referenceAssetId:
            typeof args.referenceAssetId === "string" ? args.referenceAssetId : undefined,
          paletteHex: Array.isArray(args.paletteHex)
            ? args.paletteHex.filter((v): v is string => typeof v === "string")
            : undefined,
          strength: typeof args.strength === "number" ? args.strength : undefined,
          assetId: typeof args.outputAssetId === "string" ? args.outputAssetId : undefined,
        });
        const imgMime = /\.png$/i.test(result.absolutePath) ? "image/png" : undefined;
        return {
          data: {
            ...result,
            project: compactProjectEnvelope(result.project, args.includeEnvelope === true),
          },
          inlineImages:
            args.returnImage !== false && imgMime
              ? [{ path: result.absolutePath, mimeType: imgMime }]
              : undefined,
        };
      }
      if (action === "upscale_image") {
        const result = await upscaleImageAsset(workspace, projectId, {
          sourceAssetId: String(args.sourceAssetId ?? args.assetId ?? ""),
          repoRoot,
          width: typeof args.width === "number" ? args.width : undefined,
          height: typeof args.height === "number" ? args.height : undefined,
          sharpen: typeof args.sharpen === "boolean" ? args.sharpen : undefined,
          format:
            args.format === "png" || args.format === "jpg" || args.format === "webp"
              ? args.format
              : undefined,
          engine:
            args.engine === "auto" || args.engine === "ffmpeg" || args.engine === "imagemagick"
              ? args.engine
              : undefined,
          assetId: typeof args.outputAssetId === "string" ? args.outputAssetId : undefined,
        });
        const imgMime = /\.png$/i.test(result.absolutePath)
          ? "image/png"
          : /\.webp$/i.test(result.absolutePath)
            ? "image/webp"
            : /\.jpe?g$/i.test(result.absolutePath)
              ? "image/jpeg"
              : undefined;
        return {
          data: {
            ...result,
            project: compactProjectEnvelope(result.project, args.includeEnvelope === true),
          },
          inlineImages:
            args.returnImage !== false && imgMime
              ? [{ path: result.absolutePath, mimeType: imgMime }]
              : undefined,
        };
      }
      throw new Error(`Unknown asset_manage action '${action}'`);
    },
  };
}
