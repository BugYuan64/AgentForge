import fs from "node:fs";
import path from "node:path";
import {
  getActiveToolConfig,
  isToolDisabled,
  ResourceDisabledError,
} from "../../../../platform/config/runtimeContext.js";
import { runFfmpeg } from "../../../../platform/drivers/ffmpegDriver.js";
import { defaultToolDriverRegistry } from "../../../../platform/plugins/toolDriver.js";
import "../drivers/index.js";
import {
  type AssetRecord,
  type NormalizedCropRect,
  NormalizedCropRectSchema,
  type NormalizedFocalPoint,
  NormalizedFocalPointSchema,
  type ProjectState,
} from "./contracts/index.js";
import { sha256Json } from "./hash.js";
import type { IVideoWorkspace } from "./interfaces.js";
import { probeMedia } from "./mediaProbe.js";
import { resolveContainedPath } from "./paths.js";

export interface DerivedAssetOutcome {
  project: ProjectState;
  asset: AssetRecord;
  absolutePath: string;
  derivedFromAssetId: string;
  engineUsed: "ffmpeg" | "imagemagick" | "sox" | "asr-whisper";
}

function makeTempEditDir(workspace: IVideoWorkspace, projectId: string, prefix: string): string {
  const { projectDir } = workspace.getProjectPaths(projectId);
  const tmpRoot = resolveContainedPath(projectDir, ".tmp");
  fs.mkdirSync(tmpRoot, { recursive: true });
  return fs.mkdtempSync(path.join(tmpRoot, prefix));
}

function deterministicDerivedFilename(
  prefix: string,
  ext: string,
  key: Record<string, unknown>,
): string {
  const hash = sha256Json(key).slice(0, 16);
  const cleanExt = ext.startsWith(".") ? ext.toLowerCase() : `.${ext.toLowerCase()}`;
  return `derived/${prefix}-${hash}${cleanExt}`;
}

function resolveSourceAsset(
  workspace: IVideoWorkspace,
  projectId: string,
  sourceAssetId: string,
  allowedKinds: readonly AssetRecord["kind"][],
): { asset: AssetRecord; sourcePath: string } {
  const project = workspace.loadProject(projectId);
  const asset = project.assets.find((entry) => entry.id === sourceAssetId);
  if (!asset) {
    throw new Error(`Unknown source asset '${sourceAssetId}' in project '${projectId}'.`);
  }
  if (!allowedKinds.includes(asset.kind)) {
    throw new Error(
      `Asset '${sourceAssetId}' has kind '${asset.kind}'; expected one of: ${allowedKinds.join(", ")}.`,
    );
  }
  const sourcePath = workspace.resolveAssetAbsolutePath(projectId, sourceAssetId);
  if (!fs.statSync(sourcePath, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`Source asset file is missing on disk: ${sourcePath}`);
  }
  return { asset, sourcePath };
}

function computePixelCropBox(options: {
  sourceWidth: number;
  sourceHeight: number;
  cropRect?: NormalizedCropRect;
  targetWidth?: number;
  targetHeight?: number;
  focalPoint?: NormalizedFocalPoint;
  evenDimensions?: boolean;
}): { x: number; y: number; width: number; height: number } {
  const { sourceWidth, sourceHeight, evenDimensions = false } = options;
  let x = 0;
  let y = 0;
  let width = sourceWidth;
  let height = sourceHeight;

  if (options.cropRect) {
    const rect = NormalizedCropRectSchema.parse(options.cropRect);
    x = Math.round(rect.x * sourceWidth);
    y = Math.round(rect.y * sourceHeight);
    width = Math.max(2, Math.round(rect.width * sourceWidth));
    height = Math.max(2, Math.round(rect.height * sourceHeight));
  } else if (options.targetWidth && options.targetHeight) {
    const focal = options.focalPoint
      ? NormalizedFocalPointSchema.parse(options.focalPoint)
      : { x: 0.5, y: 0.5 };
    const targetAspect = options.targetWidth / options.targetHeight;
    const sourceAspect = sourceWidth / sourceHeight;
    if (sourceAspect > targetAspect) {
      height = sourceHeight;
      width = Math.max(2, Math.round(sourceHeight * targetAspect));
      x = Math.round((sourceWidth - width) * focal.x);
      y = 0;
    } else if (sourceAspect < targetAspect) {
      width = sourceWidth;
      height = Math.max(2, Math.round(sourceWidth / targetAspect));
      x = 0;
      y = Math.round((sourceHeight - height) * focal.y);
    }
  }

  x = Math.max(0, Math.min(sourceWidth - 2, x));
  y = Math.max(0, Math.min(sourceHeight - 2, y));
  width = Math.max(2, Math.min(sourceWidth - x, width));
  height = Math.max(2, Math.min(sourceHeight - y, height));

  if (evenDimensions) {
    width = Math.max(2, width - (width % 2));
    height = Math.max(2, height - (height % 2));
  }
  return { x, y, width, height };
}

export interface TrimVideoOptions {
  sourceAssetId: string;
  startSec?: number;
  endSec?: number;
  durationSec?: number;
  cropRect?: NormalizedCropRect;
  focalPoint?: NormalizedFocalPoint;
  width?: number;
  height?: number;
  fps?: number;
  mute?: boolean;
  assetId?: string;
}

/**
 * Non-destructively trims (and optionally crops/reframes) a user video asset into
 * an immutable derived MP4 under `assets/derived/`. Source asset remains untouched.
 */
export async function trimVideoAsset(
  workspace: IVideoWorkspace,
  projectId: string,
  options: TrimVideoOptions,
): Promise<DerivedAssetOutcome> {
  const { asset: sourceAsset, sourcePath } = resolveSourceAsset(
    workspace,
    projectId,
    options.sourceAssetId,
    ["video"],
  );
  const startSec = Math.max(0, options.startSec ?? 0);
  const endSec = options.endSec;
  let durationSec = options.durationSec;
  if (endSec !== undefined) {
    if (endSec <= startSec) {
      throw new Error(`trim_video requires endSec (${endSec}) > startSec (${startSec}).`);
    }
    durationSec = endSec - startSec;
  }
  if (durationSec !== undefined && durationSec <= 0) {
    throw new Error(`trim_video requires positive durationSec (got ${durationSec}).`);
  }

  const probe = probeMedia(sourcePath);
  if (probe.durationSec > 0 && startSec >= probe.durationSec) {
    throw new Error(
      `trim_video startSec (${startSec}) must be less than source duration (${probe.durationSec.toFixed(2)}s).`,
    );
  }
  const vfParts: string[] = [];
  if (options.cropRect || (options.width && options.height)) {
    const box = computePixelCropBox({
      sourceWidth: probe.width || sourceAsset.width || 1920,
      sourceHeight: probe.height || sourceAsset.height || 1080,
      cropRect: options.cropRect,
      targetWidth: options.width,
      targetHeight: options.height,
      focalPoint: options.focalPoint,
      evenDimensions: true,
    });
    vfParts.push(`crop=${box.width}:${box.height}:${box.x}:${box.y}`);
    if (options.width && options.height) {
      const tw = Math.max(2, Math.round(options.width) - (Math.round(options.width) % 2));
      const th = Math.max(2, Math.round(options.height) - (Math.round(options.height) % 2));
      vfParts.push(`scale=${tw}:${th}:flags=lanczos`);
    }
  } else if (options.width) {
    const tw = Math.max(2, Math.round(options.width) - (Math.round(options.width) % 2));
    vfParts.push(`scale=${tw}:-2:flags=lanczos`);
  } else if (options.height) {
    const th = Math.max(2, Math.round(options.height) - (Math.round(options.height) % 2));
    vfParts.push(`scale=-2:${th}:flags=lanczos`);
  } else {
    vfParts.push("scale=trunc(iw/2)*2:trunc(ih/2)*2");
  }
  if (options.fps && options.fps > 0) {
    vfParts.push(`fps=${options.fps}`);
  }

  const tmpDir = makeTempEditDir(workspace, projectId, "edit-trim-");
  try {
    const tmpOut = path.join(tmpDir, "trimmed.mp4");
    const args: string[] = ["-hide_banner", "-nostdin", "-y"];
    if (startSec > 0) args.push("-ss", String(startSec));
    args.push("-i", sourcePath);
    if (durationSec !== undefined) args.push("-t", String(durationSec));
    if (vfParts.length > 0) args.push("-vf", vfParts.join(","));
    args.push("-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-pix_fmt", "yuv420p");
    if (options.mute || !probe.hasAudio) {
      args.push("-an");
    } else {
      args.push("-c:a", "aac", "-ar", "48000", "-ac", "2");
    }
    args.push("-movflags", "+faststart", tmpOut);

    await runFfmpeg(args, { cwd: tmpDir });
    const outProbe = probeMedia(tmpOut);
    const editParams: Record<string, unknown> = {
      startSec,
      ...(endSec !== undefined ? { endSec } : {}),
      ...(durationSec !== undefined ? { durationSec } : {}),
      ...(options.cropRect ? { cropRect: options.cropRect } : {}),
      ...(options.focalPoint ? { focalPoint: options.focalPoint } : {}),
      ...(options.width ? { width: options.width } : {}),
      ...(options.height ? { height: options.height } : {}),
      ...(options.fps ? { fps: options.fps } : {}),
      ...(options.mute ? { mute: true } : {}),
    };
    const filename = deterministicDerivedFilename("trim", ".mp4", {
      sourceSha: sourceAsset.sha256,
      editParams,
    });
    const result = workspace.registerAssetFromFile(projectId, tmpOut, {
      id: options.assetId,
      kind: "video",
      filename,
      durationSec: outProbe.durationSec,
      width: outProbe.width,
      height: outProbe.height,
      derivedFromAssetId: sourceAsset.id,
      editOperation: "trim_video",
      editParams,
    });
    return {
      ...result,
      absolutePath: workspace.resolveAssetAbsolutePath(projectId, result.asset.id),
      derivedFromAssetId: sourceAsset.id,
      engineUsed: "ffmpeg",
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3 });
  }
}

export interface CropImageOptions {
  sourceAssetId: string;
  cropRect?: NormalizedCropRect;
  focalPoint?: NormalizedFocalPoint;
  width?: number;
  height?: number;
  format?: "png" | "jpg" | "webp";
  engine?: "auto" | "ffmpeg" | "imagemagick";
  assetId?: string;
}

/**
 * Non-destructively crops and/or reframes a user image/UI-capture asset into
 * an immutable derived image under `assets/derived/`.
 */
export async function cropImageAsset(
  workspace: IVideoWorkspace,
  projectId: string,
  options: CropImageOptions,
): Promise<DerivedAssetOutcome> {
  const { asset: sourceAsset, sourcePath } = resolveSourceAsset(
    workspace,
    projectId,
    options.sourceAssetId,
    ["image", "ui_capture"],
  );
  const srcProbe = probeMedia(sourcePath);
  const srcW = srcProbe.width || sourceAsset.width || 1920;
  const srcH = srcProbe.height || sourceAsset.height || 1080;
  const box = computePixelCropBox({
    sourceWidth: srcW,
    sourceHeight: srcH,
    cropRect: options.cropRect,
    targetWidth: options.width,
    targetHeight: options.height,
    focalPoint: options.focalPoint,
    evenDimensions: false,
  });
  const format = options.format ?? "png";
  const ext = `.${format}`;
  const tmpDir = makeTempEditDir(workspace, projectId, "edit-crop-");
  try {
    const tmpOut = path.join(tmpDir, `cropped${ext}`);
    let engineUsed: "ffmpeg" | "imagemagick" = "ffmpeg";
    if (options.engine === "imagemagick") {
      if (isToolDisabled("imagemagick")) {
        throw new ResourceDisabledError("mediaTools", "imagemagick");
      }
      const imSlot = getActiveToolConfig("imagemagick");
      const invoked = await defaultToolDriverRegistry.invoke(
        "imagemagick",
        imSlot ? { id: "imagemagick", enabled: true, command: imSlot.command } : undefined,
        {
          action: "crop_resize",
          cwd: tmpDir,
          args: {
            inputPath: sourcePath,
            outputPath: tmpOut,
            cropGeometry: `${box.width}x${box.height}+${box.x}+${box.y}`,
            ...(options.width ? { width: Math.round(options.width) } : {}),
            ...(options.height ? { height: Math.round(options.height) } : {}),
          },
        },
      );
      if (!invoked.ok) {
        throw new Error(invoked.error || "imagemagick crop_resize failed.");
      }
      engineUsed = "imagemagick";
    } else {
      const vfParts = [`crop=${box.width}:${box.height}:${box.x}:${box.y}`];
      if (options.width && options.height) {
        vfParts.push(
          `scale=${Math.round(options.width)}:${Math.round(options.height)}:flags=lanczos`,
        );
      } else if (options.width) {
        vfParts.push(`scale=${Math.round(options.width)}:-1:flags=lanczos`);
      } else if (options.height) {
        vfParts.push(`scale=-1:${Math.round(options.height)}:flags=lanczos`);
      }
      await runFfmpeg(
        [
          "-hide_banner",
          "-nostdin",
          "-y",
          "-i",
          sourcePath,
          "-frames:v",
          "1",
          "-vf",
          vfParts.join(","),
          tmpOut,
        ],
        { cwd: tmpDir },
      );
    }

    const outProbe = probeMedia(tmpOut);
    const editParams: Record<string, unknown> = {
      cropBoxPx: box,
      ...(options.cropRect ? { cropRect: options.cropRect } : {}),
      ...(options.focalPoint ? { focalPoint: options.focalPoint } : {}),
      ...(options.width ? { width: options.width } : {}),
      ...(options.height ? { height: options.height } : {}),
      format,
      engineUsed,
    };
    const filename = deterministicDerivedFilename("crop", ext, {
      sourceSha: sourceAsset.sha256,
      editParams,
    });
    const result = workspace.registerAssetFromFile(projectId, tmpOut, {
      id: options.assetId,
      kind: "image",
      filename,
      width: outProbe.width,
      height: outProbe.height,
      derivedFromAssetId: sourceAsset.id,
      editOperation: "crop_image",
      editParams,
    });
    return {
      ...result,
      absolutePath: workspace.resolveAssetAbsolutePath(projectId, result.asset.id),
      derivedFromAssetId: sourceAsset.id,
      engineUsed,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3 });
  }
}

export interface SliceAudioOptions {
  sourceAssetId: string;
  startSec?: number;
  endSec?: number;
  durationSec?: number;
  fadeInSec?: number;
  fadeOutSec?: number;
  gainDb?: number;
  normalize?: boolean;
  format?: "wav" | "mp3";
  engine?: "auto" | "ffmpeg" | "sox";
  assetId?: string;
}

/**
 * Non-destructively slices an audio segment (e.g. chorus or beat drop window) with
 * optional fades, gain, or normalization into an immutable derived audio asset.
 */
export async function sliceAudioAsset(
  workspace: IVideoWorkspace,
  projectId: string,
  options: SliceAudioOptions,
): Promise<DerivedAssetOutcome> {
  const { asset: sourceAsset, sourcePath } = resolveSourceAsset(
    workspace,
    projectId,
    options.sourceAssetId,
    ["audio", "video"],
  );
  const startSec = Math.max(0, options.startSec ?? 0);
  const endSec = options.endSec;
  let durationSec = options.durationSec;
  if (endSec !== undefined) {
    if (endSec <= startSec) {
      throw new Error(`slice_audio requires endSec (${endSec}) > startSec (${startSec}).`);
    }
    durationSec = endSec - startSec;
  }
  if (durationSec !== undefined && durationSec <= 0) {
    throw new Error(`slice_audio requires positive durationSec (got ${durationSec}).`);
  }
  const srcProbe = probeMedia(sourcePath);
  if (sourceAsset.kind === "video" && !srcProbe.hasAudio) {
    throw new Error(`slice_audio source video '${sourceAsset.id}' has no audio stream.`);
  }
  if (srcProbe.durationSec > 0 && startSec >= srcProbe.durationSec) {
    throw new Error(
      `slice_audio startSec (${startSec}) must be less than source duration (${srcProbe.durationSec.toFixed(2)}s).`,
    );
  }
  const format = options.format ?? "wav";
  const ext = `.${format}`;
  const tmpDir = makeTempEditDir(workspace, projectId, "edit-audio-");
  try {
    const tmpOut = path.join(tmpDir, `sliced${ext}`);
    let engineUsed: "ffmpeg" | "sox" = "ffmpeg";
    if (options.engine === "sox") {
      if (isToolDisabled("sox")) {
        throw new ResourceDisabledError("audioTools", "sox");
      }
      if (sourceAsset.kind === "video") {
        throw new Error(
          "slice_audio with engine='sox' only supports audio sources; use engine='auto' or 'ffmpeg' for video containers.",
        );
      }
      if (options.normalize) {
        throw new Error(
          "slice_audio with normalize=true requires engine='auto' or 'ffmpeg' (EBU R128 loudnorm).",
        );
      }
      const soxSlot = getActiveToolConfig("sox");
      const effectiveDur =
        durationSec ??
        (srcProbe.durationSec > startSec ? srcProbe.durationSec - startSec : undefined);
      const invoked = await defaultToolDriverRegistry.invoke(
        "sox",
        soxSlot ? { id: "sox", enabled: true, command: soxSlot.command } : undefined,
        {
          action: "slice_audio",
          cwd: tmpDir,
          args: {
            inputPath: sourcePath,
            outputPath: tmpOut,
            startSec,
            ...(effectiveDur !== undefined ? { durationSec: effectiveDur } : {}),
            ...(options.fadeInSec ? { fadeInSec: options.fadeInSec } : {}),
            ...(options.fadeOutSec ? { fadeOutSec: options.fadeOutSec } : {}),
            ...(options.gainDb !== undefined ? { gainDb: options.gainDb } : {}),
          },
        },
      );
      if (!invoked.ok) {
        throw new Error(invoked.error || "sox slice_audio failed.");
      }
      engineUsed = "sox";
    } else {
      const effectiveDuration =
        durationSec ??
        Math.max(0.05, (srcProbe.durationSec || sourceAsset.durationSec || 1) - startSec);
      const afParts: string[] = [];
      if (options.fadeInSec && options.fadeInSec > 0) {
        afParts.push(`afade=t=in:st=0:d=${options.fadeInSec}`);
      }
      if (options.fadeOutSec && options.fadeOutSec > 0) {
        const fadeOutStart = Math.max(0, effectiveDuration - options.fadeOutSec);
        afParts.push(`afade=t=out:st=${fadeOutStart.toFixed(3)}:d=${options.fadeOutSec}`);
      }
      if (options.gainDb !== undefined && Number.isFinite(options.gainDb) && options.gainDb !== 0) {
        afParts.push(`volume=${options.gainDb}dB`);
      }
      if (options.normalize) {
        afParts.push("loudnorm=I=-14:TP=-1.5:LRA=11");
      }
      const args = ["-hide_banner", "-nostdin", "-y"];
      if (startSec > 0) args.push("-ss", String(startSec));
      args.push("-i", sourcePath, "-vn");
      if (durationSec !== undefined) args.push("-t", String(durationSec));
      if (afParts.length > 0) args.push("-af", afParts.join(","));
      if (format === "wav") {
        args.push("-c:a", "pcm_s16le", "-ar", "48000", "-ac", "2");
      } else {
        args.push("-c:a", "libmp3lame", "-b:a", "192k", "-ar", "48000", "-ac", "2");
      }
      args.push(tmpOut);
      await runFfmpeg(args, { cwd: tmpDir });
    }

    const outProbe = probeMedia(tmpOut);
    const editParams: Record<string, unknown> = {
      startSec,
      ...(endSec !== undefined ? { endSec } : {}),
      ...(durationSec !== undefined ? { durationSec } : {}),
      ...(options.fadeInSec ? { fadeInSec: options.fadeInSec } : {}),
      ...(options.fadeOutSec ? { fadeOutSec: options.fadeOutSec } : {}),
      ...(options.gainDb !== undefined ? { gainDb: options.gainDb } : {}),
      ...(options.normalize ? { normalize: true } : {}),
      format,
      engineUsed,
    };
    const filename = deterministicDerivedFilename("slice", ext, {
      sourceSha: sourceAsset.sha256,
      editParams,
    });
    const result = workspace.registerAssetFromFile(projectId, tmpOut, {
      id: options.assetId,
      kind: "audio",
      filename,
      durationSec: outProbe.durationSec,
      derivedFromAssetId: sourceAsset.id,
      editOperation: "slice_audio",
      editParams,
    });
    return {
      ...result,
      absolutePath: workspace.resolveAssetAbsolutePath(projectId, result.asset.id),
      derivedFromAssetId: sourceAsset.id,
      engineUsed,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3 });
  }
}

export interface ExtractVideoFrameOptions {
  sourceAssetId: string;
  timestampSec?: number;
  fromEndSec?: number;
  frame?: number;
  fps?: number;
  cropRect?: NormalizedCropRect;
  focalPoint?: NormalizedFocalPoint;
  width?: number;
  height?: number;
  assetId?: string;
}

/**
 * Extracts a single frame from a user video asset into an immutable derived PNG
 * under `assets/derived/` without modifying the source video.
 */
export async function extractVideoFrameAsset(
  workspace: IVideoWorkspace,
  projectId: string,
  options: ExtractVideoFrameOptions,
): Promise<DerivedAssetOutcome> {
  const { asset: sourceAsset, sourcePath } = resolveSourceAsset(
    workspace,
    projectId,
    options.sourceAssetId,
    ["video"],
  );
  const srcProbe = probeMedia(sourcePath);
  const fps = options.fps ?? (srcProbe.fps > 0 ? srcProbe.fps : 30);
  const useFromEnd = options.fromEndSec !== undefined;
  const effectiveFromEndSec = useFromEnd
    ? Math.max(1 / Math.max(1, fps), Math.max(0, options.fromEndSec!))
    : undefined;
  const timestampSec =
    options.timestampSec !== undefined
      ? Math.max(0, options.timestampSec)
      : options.frame !== undefined
        ? Math.max(0, options.frame / fps)
        : 0;

  const vfParts: string[] = [];
  if (options.cropRect || (options.width && options.height)) {
    const box = computePixelCropBox({
      sourceWidth: srcProbe.width || sourceAsset.width || 1920,
      sourceHeight: srcProbe.height || sourceAsset.height || 1080,
      cropRect: options.cropRect,
      targetWidth: options.width,
      targetHeight: options.height,
      focalPoint: options.focalPoint,
      evenDimensions: false,
    });
    vfParts.push(`crop=${box.width}:${box.height}:${box.x}:${box.y}`);
    if (options.width && options.height) {
      vfParts.push(
        `scale=${Math.round(options.width)}:${Math.round(options.height)}:flags=lanczos`,
      );
    }
  } else if (options.width) {
    vfParts.push(`scale=${Math.round(options.width)}:-1:flags=lanczos`);
  } else if (options.height) {
    vfParts.push(`scale=-1:${Math.round(options.height)}:flags=lanczos`);
  }

  const tmpDir = makeTempEditDir(workspace, projectId, "edit-frame-");
  try {
    const tmpOut = path.join(tmpDir, "frame.png");
    const args = [
      "-hide_banner",
      "-nostdin",
      "-y",
      ...(useFromEnd
        ? ["-sseof", `-${effectiveFromEndSec!.toFixed(4)}`]
        : ["-ss", String(timestampSec)]),
      "-i",
      sourcePath,
      "-frames:v",
      "1",
    ];
    if (vfParts.length > 0) args.push("-vf", vfParts.join(","));
    args.push(tmpOut);
    await runFfmpeg(args, { cwd: tmpDir });

    const outProbe = probeMedia(tmpOut);
    const editParams: Record<string, unknown> = {
      ...(useFromEnd ? { fromEndSec: options.fromEndSec } : { timestampSec }),
      ...(options.cropRect ? { cropRect: options.cropRect } : {}),
      ...(options.focalPoint ? { focalPoint: options.focalPoint } : {}),
      ...(options.width ? { width: options.width } : {}),
      ...(options.height ? { height: options.height } : {}),
    };
    const filename = deterministicDerivedFilename("frame", ".png", {
      sourceSha: sourceAsset.sha256,
      editParams,
    });
    const result = workspace.registerAssetFromFile(projectId, tmpOut, {
      id: options.assetId,
      kind: "image",
      filename,
      width: outProbe.width,
      height: outProbe.height,
      derivedFromAssetId: sourceAsset.id,
      editOperation: "extract_frame",
      editParams,
    });
    return {
      ...result,
      absolutePath: workspace.resolveAssetAbsolutePath(projectId, result.asset.id),
      derivedFromAssetId: sourceAsset.id,
      engineUsed: "ffmpeg",
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3 });
  }
}

export interface ExtractAudioFromVideoOptions {
  sourceAssetId: string;
  format?: "wav" | "mp3";
  sampleRate?: number;
  channels?: 1 | 2;
  startSec?: number;
  endSec?: number;
  durationSec?: number;
  assetId?: string;
}

/**
 * Non-destructively extracts an audio track from a video asset into an immutable
 * derived audio file under `assets/derived/` so `audio_manage(analyze)` can inspect
 * BPM, beatFrames, dropFrames, and silences without modifying the source video.
 */
export async function extractAudioFromVideoAsset(
  workspace: IVideoWorkspace,
  projectId: string,
  options: ExtractAudioFromVideoOptions,
): Promise<DerivedAssetOutcome> {
  const { asset: sourceAsset, sourcePath } = resolveSourceAsset(
    workspace,
    projectId,
    options.sourceAssetId,
    ["video"],
  );
  const srcProbe = probeMedia(sourcePath);
  if (!srcProbe.hasAudio) {
    throw new Error(`extract_audio source video '${sourceAsset.id}' has no audio stream.`);
  }
  const format = options.format === "mp3" ? "mp3" : "wav";
  const sampleRate = Math.max(8000, Math.min(96000, Math.round(options.sampleRate ?? 16000)));
  const channels = options.channels === 2 ? 2 : 1;
  const startSec = Math.max(0, options.startSec ?? 0);
  let durationSec = options.durationSec;
  if (options.endSec !== undefined) {
    if (options.endSec <= startSec) {
      throw new Error(
        `extract_audio requires endSec (${options.endSec}) > startSec (${startSec}).`,
      );
    }
    durationSec = options.endSec - startSec;
  }
  if (durationSec !== undefined && durationSec <= 0) {
    throw new Error(`extract_audio requires positive durationSec (got ${durationSec}).`);
  }

  const tmpDir = makeTempEditDir(workspace, projectId, "edit-audio-");
  try {
    const tmpOut = path.join(tmpDir, `extracted.${format}`);
    const args: string[] = ["-hide_banner", "-nostdin", "-y"];
    if (startSec > 0) args.push("-ss", String(startSec));
    args.push("-i", sourcePath);
    if (durationSec !== undefined) args.push("-t", String(durationSec));
    args.push("-vn", "-ac", String(channels), "-ar", String(sampleRate));
    if (format === "mp3") {
      args.push("-c:a", "libmp3lame", "-b:a", "192k");
    } else {
      args.push("-c:a", "pcm_s16le");
    }
    args.push(tmpOut);
    await runFfmpeg(args, { cwd: tmpDir });

    const outProbe = probeMedia(tmpOut);
    const editParams: Record<string, unknown> = {
      format,
      sampleRate,
      channels,
      ...(startSec > 0 ? { startSec } : {}),
      ...(options.endSec !== undefined ? { endSec: options.endSec } : {}),
      ...(durationSec !== undefined ? { durationSec } : {}),
    };
    const filename = deterministicDerivedFilename("audio", `.${format}`, {
      sourceSha: sourceAsset.sha256,
      editParams,
    });
    const result = workspace.registerAssetFromFile(projectId, tmpOut, {
      id: options.assetId,
      kind: "audio",
      filename,
      durationSec: outProbe.durationSec,
      derivedFromAssetId: sourceAsset.id,
      editOperation: "extract_audio",
      editParams,
    });
    return {
      ...result,
      absolutePath: workspace.resolveAssetAbsolutePath(projectId, result.asset.id),
      derivedFromAssetId: sourceAsset.id,
      engineUsed: "ffmpeg",
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3 });
  }
}

export async function transcribeAudioAssetAsr(
  workspace: IVideoWorkspace,
  projectId: string,
  options: {
    sourceAssetId: string;
    repoRoot?: string;
    model?: string;
    language?: string;
    device?: string;
    computeType?: string;
    assetId?: string;
  },
): Promise<DerivedAssetOutcome & { captionCount?: number }> {
  if (isToolDisabled("asr-whisper")) {
    throw new ResourceDisabledError("audioTools", "asr-whisper");
  }
  const { asset: sourceAsset, sourcePath } = resolveSourceAsset(
    workspace,
    projectId,
    options.sourceAssetId,
    ["audio", "video"],
  );
  if (sourceAsset.kind === "video" && !probeMedia(sourcePath).hasAudio) {
    throw new Error(`transcribe_asr source video '${sourceAsset.id}' has no audio stream.`);
  }
  const tmpDir = makeTempEditDir(workspace, projectId, "asr-");
  try {
    const tmpOut = path.join(tmpDir, "captions.json");
    const asrSlot = getActiveToolConfig("asr-whisper");
    const invoked = await defaultToolDriverRegistry.invoke(
      "asr-whisper",
      asrSlot ? { id: "asr-whisper", enabled: true, command: asrSlot.command } : undefined,
      {
        action: "transcribe",
        repoRoot: options.repoRoot,
        cwd: tmpDir,
        args: {
          inputPath: sourcePath,
          outputPath: tmpOut,
          ...(options.model ? { model: options.model } : {}),
          ...(options.language ? { language: options.language } : {}),
          ...(options.device ? { device: options.device } : {}),
          ...(options.computeType ? { computeType: options.computeType } : {}),
        },
      },
    );
    if (!invoked.ok || !fs.statSync(tmpOut, { throwIfNoEntry: false })?.isFile()) {
      throw new Error(invoked.error || "asr-whisper did not produce captions JSON.");
    }
    const editParams: Record<string, unknown> = {
      model: options.model ?? "base",
      ...(options.language ? { language: options.language } : {}),
    };
    const filename = deterministicDerivedFilename("asr", ".json", {
      sourceSha: sourceAsset.sha256,
      editParams,
    });
    const result = workspace.registerAssetFromFile(projectId, tmpOut, {
      id: options.assetId,
      kind: "captions",
      filename,
      derivedFromAssetId: sourceAsset.id,
      editOperation: "transcribe_asr",
      editParams,
    });
    const captionCount =
      typeof invoked.data?.captionCount === "number" ? invoked.data.captionCount : undefined;
    return {
      ...result,
      absolutePath: workspace.resolveAssetAbsolutePath(projectId, result.asset.id),
      derivedFromAssetId: sourceAsset.id,
      engineUsed: "asr-whisper",
      ...(captionCount !== undefined ? { captionCount } : {}),
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3 });
  }
}
