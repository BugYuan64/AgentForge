import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  getActiveToolConfig,
  isToolDisabled,
  ResourceDisabledError,
} from "../../../../platform/config/runtimeContext.js";
import {
  resolveFfmpegBinary,
  runFfmpeg,
  runFfmpegSync,
} from "../../../../platform/drivers/ffmpegDriver.js";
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
  engineUsed: "ffmpeg" | "imagemagick" | "sox" | "asr-whisper" | "matte-cutout";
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

export type SpeedRampPreset =
  | "drop_slam"
  | "beat_whip_out"
  | "pulse_ramp"
  | "ambient_slowmo"
  | "custom";

export interface SpeedRampSegment {
  startSec: number;
  endSec: number;
  rate: number;
}

function resolveSpeedRampSegments(
  preset: SpeedRampPreset,
  durationSec: number,
  customSegments?: SpeedRampSegment[],
): SpeedRampSegment[] {
  if (preset === "custom") {
    if (!customSegments?.length) {
      throw new Error("speed_ramp_video custom preset requires at least one segment.");
    }
    return customSegments.map(({ startSec, endSec, rate }, index) => {
      const clampedEndSec = Math.min(endSec, durationSec);
      if (
        !Number.isFinite(startSec) ||
        !Number.isFinite(endSec) ||
        startSec < 0 ||
        startSec >= clampedEndSec ||
        endSec > durationSec + 0.05 ||
        !Number.isFinite(rate) ||
        rate < 0.25 ||
        rate > 8
      ) {
        throw new Error(
          `Invalid speed_ramp_video segment ${index + 1}. Use a positive interval within the source duration and a rate between 0.25 and 8.`,
        );
      }
      return { startSec, endSec: clampedEndSec, rate };
    });
  }

  const presets = {
    drop_slam: { boundaries: [0, 0.25, 1], rates: [3, 0.5] },
    beat_whip_out: { boundaries: [0, 0.72, 1], rates: [1, 3.5] },
    pulse_ramp: { boundaries: [0, 0.25, 0.5, 0.75, 1], rates: [1.8, 0.65, 1.8, 0.65] },
    ambient_slowmo: { boundaries: [0, 0.15, 0.85, 1], rates: [0.85, 0.68, 0.85] },
  };
  const { boundaries, rates } = presets[preset];
  return rates.map((rate, index) => ({
    startSec: durationSec * boundaries[index]!,
    endSec: durationSec * boundaries[index + 1]!,
    rate,
  }));
}

function atempoFilters(rate: number): string[] {
  const filters: string[] = [];
  while (rate < 0.5) {
    filters.push("atempo=0.5");
    rate *= 2;
  }
  while (rate > 2) {
    filters.push("atempo=2");
    rate /= 2;
  }
  filters.push(`atempo=${rate}`);
  return filters;
}

/** Creates a retimed MP4 from source segments in playback order. */
export async function speedRampVideoAsset(
  workspace: IVideoWorkspace,
  projectId: string,
  options: {
    sourceAssetId: string;
    preset?: SpeedRampPreset;
    segments?: SpeedRampSegment[];
    fps?: number;
    smoothOpticalFlow?: boolean;
    mute?: boolean;
    assetId?: string;
  },
): Promise<DerivedAssetOutcome & { preset: SpeedRampPreset; segments: SpeedRampSegment[] }> {
  const { asset: sourceAsset, sourcePath } = resolveSourceAsset(
    workspace,
    projectId,
    options.sourceAssetId,
    ["video"],
  );
  const srcProbe = probeMedia(sourcePath);
  if (srcProbe.durationSec <= 0) {
    throw new Error("speed_ramp_video requires a source video with positive duration.");
  }
  const preset = options.preset ?? "drop_slam";
  const segments = resolveSpeedRampSegments(preset, srcProbe.durationSec, options.segments);
  const fps = options.fps ?? (srcProbe.fps > 0 ? srcProbe.fps : 30);
  if (!Number.isFinite(fps) || fps <= 0) {
    throw new Error("speed_ramp_video requires a positive, finite fps.");
  }
  const smoothOpticalFlow = options.smoothOpticalFlow === true;
  const mute = options.mute !== false || !srcProbe.hasAudio;
  const filters = segments.map(({ startSec, endSec, rate }, index) => {
    const interval = `start=${startSec.toFixed(6)}:end=${endSec.toFixed(6)}`;
    const interpolate =
      smoothOpticalFlow && rate < 0.8 ? `,minterpolate=fps=${fps}:mi_mode=blend` : "";
    return `[0:v:0]trim=${interval},settb=AVTB,setpts=(PTS-STARTPTS)/${rate}${interpolate}[v${index}]`;
  });
  const videoInputs = segments.map((_, index) => `[v${index}]`).join("");
  const evenPad = "pad=ceil(iw/2)*2:ceil(ih/2)*2";
  filters.push(
    `${videoInputs}concat=n=${segments.length}:v=1:a=0,fps=${fps},${evenPad},setsar=1,format=yuv420p[vout]`,
  );
  if (!mute) {
    for (const [index, { startSec, endSec, rate }] of segments.entries()) {
      const interval = `start=${startSec.toFixed(6)}:end=${endSec.toFixed(6)}`;
      filters.push(
        `[0:a:0]atrim=${interval},asetpts=PTS-STARTPTS,${atempoFilters(rate).join(",")}[a${index}]`,
      );
    }
    const audioInputs = segments.map((_, index) => `[a${index}]`).join("");
    filters.push(`${audioInputs}concat=n=${segments.length}:v=0:a=1[aout]`);
  }

  const editParams = { preset, segments, fps, smoothOpticalFlow, mute };
  const filename = deterministicDerivedFilename("speedramp", ".mp4", {
    sourceSha: sourceAsset.sha256,
    editParams,
  });
  const tmpDir = makeTempEditDir(workspace, projectId, "edit-speedramp-");
  try {
    const tmpOut = path.join(tmpDir, "speedramp.mp4");
    await runFfmpeg(
      [
        "-hide_banner",
        "-nostdin",
        "-y",
        "-i",
        sourcePath,
        "-filter_complex",
        filters.join(";"),
        "-map",
        "[vout]",
        ...(mute ? ["-an"] : ["-map", "[aout]", "-c:a", "aac"]),
        "-c:v",
        "libx264",
        "-crf",
        "18",
        "-preset",
        "veryfast",
        "-movflags",
        "+faststart",
        tmpOut,
      ],
      { cwd: tmpDir },
    );
    const { durationSec, width, height } = probeMedia(tmpOut);
    const result = workspace.registerAssetFromFile(projectId, tmpOut, {
      id: options.assetId,
      kind: "video",
      filename,
      durationSec,
      width,
      height,
      derivedFromAssetId: sourceAsset.id,
      editOperation: "speed_ramp_video",
      editParams,
    });
    return {
      ...result,
      absolutePath: workspace.resolveAssetAbsolutePath(projectId, result.asset.id),
      derivedFromAssetId: sourceAsset.id,
      engineUsed: "ffmpeg",
      preset,
      segments,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3 });
  }
}

export interface ConcatVideoClipsOptions {
  sourceAssetIds: string[];
  outputAssetId?: string;
  /** Defaults to 0.08 seconds. Use 0 for hard cuts. */
  crossfadeSec?: number;
  targetWidth?: number;
  targetHeight?: number;
  targetFps?: number;
}

export interface ConcatVideoClipsResult {
  asset: AssetRecord;
  sourceAssetIds: string[];
  crossfadeSec: number;
  durationSec: number;
  width: number;
  height: number;
  fps: number;
  project: ProjectState;
}

/** Joins video assets in playback order into a silent derived MP4. */
export function concatSeamlessVideoClipsAsset(
  workspace: IVideoWorkspace,
  projectId: string,
  options: ConcatVideoClipsOptions,
): ConcatVideoClipsResult {
  const sourceAssetIds = [...options.sourceAssetIds];
  if (sourceAssetIds.length < 2) {
    throw new Error("concat_clips requires at least two source video assets.");
  }
  if (options.outputAssetId !== undefined && sourceAssetIds.includes(options.outputAssetId)) {
    throw new Error("concat_clips requires an output asset ID distinct from its source asset IDs.");
  }
  const requestedCrossfadeSec = options.crossfadeSec ?? 0.08;
  if (!Number.isFinite(requestedCrossfadeSec) || requestedCrossfadeSec < 0) {
    throw new Error("concat_clips requires a finite, non-negative crossfadeSec.");
  }

  const clips = sourceAssetIds.map((sourceAssetId) => {
    const { asset, sourcePath } = resolveSourceAsset(workspace, projectId, sourceAssetId, [
      "video",
    ]);
    const probe = probeMedia(sourcePath);
    if (
      requestedCrossfadeSec > 0 &&
      (!Number.isFinite(probe.durationSec) || probe.durationSec < 0)
    ) {
      throw new Error(
        `concat_clips requires a valid duration for source video '${sourceAssetId}'.`,
      );
    }
    return { sourcePath, sourceSha: asset.sha256, probe };
  });
  const firstProbe = clips[0]!.probe;
  const width = options.targetWidth ?? firstProbe.width ?? 1920;
  const height = options.targetHeight ?? firstProbe.height ?? 1080;
  const fps = options.targetFps ?? Math.round(firstProbe.fps || 30);
  if (width <= 0 || height <= 0 || width % 2 !== 0 || height % 2 !== 0) {
    throw new Error("concat_clips requires positive, even dimensions for yuv420p output.");
  }
  if (!Number.isFinite(fps) || fps <= 0) {
    throw new Error("concat_clips requires a positive, finite fps.");
  }

  const minClipDuration = Math.min(...clips.map(({ probe }) => probe.durationSec));
  const crossfadeSec =
    requestedCrossfadeSec === 0 ? 0 : Math.min(requestedCrossfadeSec, minClipDuration * 0.25);
  const filters = clips.map(
    (_, index) =>
      `[${index}:v]scale=${width}:${height}:force_original_aspect_ratio=decrease,` +
      `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=${fps},format=yuv420p,setpts=PTS-STARTPTS[v${index}]`,
  );
  if (crossfadeSec === 0) {
    const videoInputs = clips.map((_, index) => `[v${index}]`).join("");
    filters.push(`${videoInputs}concat=n=${clips.length}:v=1:a=0[vout]`);
  } else {
    const fadeDuration = crossfadeSec.toFixed(6);
    let offsetSec = 0;
    let previous = "[v0]";
    for (const [index, { probe }] of clips.slice(0, -1).entries()) {
      offsetSec += probe.durationSec - crossfadeSec;
      const nextIndex = index + 1;
      const output = nextIndex === clips.length - 1 ? "[vout]" : `[xf${nextIndex}]`;
      filters.push(
        `${previous}[v${nextIndex}]xfade=transition=fade:duration=${fadeDuration}:offset=${offsetSec.toFixed(6)}${output}`,
      );
      previous = output;
    }
  }

  const editParams = { sourceAssetIds, crossfadeSec };
  const filename = deterministicDerivedFilename("concat", ".mp4", {
    sourceShas: clips.map(({ sourceSha }) => sourceSha),
    editParams,
    width,
    height,
    fps,
  });
  const tmpDir = makeTempEditDir(workspace, projectId, "edit-concat-");
  try {
    const tmpOut = path.join(tmpDir, "concat.mp4");
    const encoded = runFfmpegSync([
      "-hide_banner",
      "-nostdin",
      "-v",
      "error",
      "-y",
      ...clips.flatMap(({ sourcePath }) => ["-i", sourcePath]),
      "-filter_complex_threads",
      "1",
      "-filter_complex",
      filters.join(";"),
      "-map",
      "[vout]",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-crf",
      "16",
      "-preset",
      "veryfast",
      "-movflags",
      "+faststart",
      "-an",
      tmpOut,
    ]);
    if (encoded.error) throw encoded.error;
    if (encoded.status !== 0) {
      throw new Error(`FFmpeg concat_clips failed: ${encoded.stderr.toString().trim()}`);
    }

    const { durationSec } = probeMedia(tmpOut);
    const result = workspace.registerAssetFromFile(projectId, tmpOut, {
      id: options.outputAssetId,
      kind: "video",
      filename,
      durationSec,
      width,
      height,
      derivedFromAssetId: sourceAssetIds[0]!,
      editOperation: "concat_clips",
      editParams,
    });
    return { ...result, sourceAssetIds, crossfadeSec, durationSec, width, height, fps };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3 });
  }
}

type Rgb = [number, number, number];

function sampleMeanRgb(sourcePath: string): Rgb {
  const result = runFfmpegSync([
    "-hide_banner",
    "-nostdin",
    "-v",
    "error",
    "-i",
    sourcePath,
    "-map",
    "0:v:0",
    "-frames:v",
    "1",
    "-vf",
    "scale=32:32:flags=area",
    "-f",
    "rawvideo",
    "-pix_fmt",
    "rgb24",
    "pipe:1",
  ]);
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`FFmpeg RGB sampling failed: ${result.stderr.toString().trim()}`);
  }
  const rgb = result.stdout;
  const pixels = 32 * 32;
  if (!Buffer.isBuffer(rgb) || rgb.length !== pixels * 3) {
    throw new Error(`Expected one complete 32x32 RGB frame from ${sourcePath}.`);
  }
  let red = 0;
  let green = 0;
  let blue = 0;
  for (let i = 0; i < rgb.length; i += 3) {
    red += rgb[i]!;
    green += rgb[i + 1]!;
    blue += rgb[i + 2]!;
  }
  return [red / pixels, green / pixels, blue / pixels];
}

function meanPaletteRgb(palette: string[]): Rgb {
  let red = 0;
  let green = 0;
  let blue = 0;
  for (const color of palette) {
    if (!/^#[0-9a-f]{6}$/i.test(color)) {
      throw new Error(`Invalid paletteHex color '${color}'. Expected #RRGGBB.`);
    }
    red += parseInt(color.slice(1, 3), 16);
    green += parseInt(color.slice(3, 5), 16);
    blue += parseInt(color.slice(5, 7), 16);
  }
  return [red / palette.length, green / palette.length, blue / palette.length];
}

/** Creates a color-balanced PNG or MP4 using the mean color of a reference or palette. */
export async function colorMatchAsset(
  workspace: IVideoWorkspace,
  projectId: string,
  options: {
    sourceAssetId: string;
    referenceAssetId?: string;
    paletteHex?: string[];
    strength?: number;
    assetId?: string;
  },
): Promise<DerivedAssetOutcome & { targetRgb: Rgb; sourceRgb: Rgb; strength: number }> {
  const { asset: sourceAsset, sourcePath } = resolveSourceAsset(
    workspace,
    projectId,
    options.sourceAssetId,
    ["image", "video"],
  );
  const strength = options.strength ?? 0.45;
  if (!Number.isFinite(strength) || strength < 0 || strength > 1) {
    throw new Error("colorMatchAsset strength must be between 0 and 1.");
  }
  let targetRgb: Rgb;
  if (options.referenceAssetId) {
    const reference = resolveSourceAsset(workspace, projectId, options.referenceAssetId, [
      "image",
      "video",
    ]);
    targetRgb = sampleMeanRgb(reference.sourcePath);
  } else if (options.paletteHex?.length) {
    targetRgb = meanPaletteRgb(options.paletteHex);
  } else {
    throw new Error("colorMatchAsset requires referenceAssetId or paletteHex");
  }

  const sourceRgb = sampleMeanRgb(sourcePath);
  const shift = (source: number, target: number) =>
    Math.max(-0.35, Math.min(0.35, ((target - source) / 255) * strength * 1.4));
  const dr = shift(sourceRgb[0], targetRgb[0]);
  const dg = shift(sourceRgb[1], targetRgb[1]);
  const db = shift(sourceRgb[2], targetRgb[2]);
  const balance =
    `colorbalance=rm=${dr}:gm=${dg}:bm=${db}` +
    `:rs=${dr * 0.6}:gs=${dg * 0.6}:bs=${db * 0.6}` +
    `:rh=${dr * 0.5}:gh=${dg * 0.5}:bh=${db * 0.5}`;
  const isVideo = sourceAsset.kind === "video";
  const ext = isVideo ? ".mp4" : ".png";
  const editParams = {
    sourceRgb,
    targetRgb,
    strength,
    ...(options.referenceAssetId
      ? { referenceAssetId: options.referenceAssetId }
      : { paletteHex: options.paletteHex }),
  };
  const filename = deterministicDerivedFilename("colormatch", ext, {
    sourceSha: sourceAsset.sha256,
    editParams,
  });
  const tmpDir = makeTempEditDir(workspace, projectId, "edit-colormatch-");
  try {
    const tmpOut = path.join(tmpDir, `colormatch${ext}`);
    const vf = isVideo ? `${balance},pad=ceil(iw/2)*2:ceil(ih/2)*2` : balance;
    const args = ["-hide_banner", "-nostdin", "-y", "-i", sourcePath, "-map", "0:v:0", "-vf", vf];
    if (isVideo) {
      args.push(
        "-map",
        "0:a?",
        "-c:v",
        "libx264",
        "-crf",
        "18",
        "-preset",
        "veryfast",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "copy",
        "-movflags",
        "+faststart",
      );
    } else {
      args.push("-frames:v", "1");
    }
    await runFfmpeg([...args, tmpOut], { cwd: tmpDir });
    const { durationSec, width, height } = probeMedia(tmpOut);
    const result = workspace.registerAssetFromFile(projectId, tmpOut, {
      id: options.assetId,
      kind: isVideo ? "video" : "image",
      filename,
      ...(isVideo ? { durationSec } : {}),
      width,
      height,
      derivedFromAssetId: sourceAsset.id,
      editOperation: "color_match",
      editParams,
    });
    return {
      ...result,
      absolutePath: workspace.resolveAssetAbsolutePath(projectId, result.asset.id),
      derivedFromAssetId: sourceAsset.id,
      engineUsed: "ffmpeg",
      targetRgb,
      sourceRgb,
      strength,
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
    separateVocals?: boolean;
    musicMode?: boolean;
    assetId?: string;
  },
): Promise<DerivedAssetOutcome & { captionCount?: number; warnings?: string[] }> {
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
          ...(options.separateVocals ? { separateVocals: true } : {}),
          ...(options.musicMode ? { musicMode: true } : {}),
        },
      },
    );
    if (!invoked.ok || !fs.statSync(tmpOut, { throwIfNoEntry: false })?.isFile()) {
      throw new Error(invoked.error || "asr-whisper did not produce captions JSON.");
    }
    const editParams: Record<string, unknown> = {
      model: options.model ?? "base",
      ...(options.language ? { language: options.language } : {}),
      ...(options.separateVocals ? { separateVocals: true } : {}),
      ...(options.musicMode ? { musicMode: true } : {}),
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
    const warnings = Array.isArray(invoked.data?.warnings)
      ? invoked.data.warnings.filter((w): w is string => typeof w === "string")
      : undefined;
    return {
      ...result,
      absolutePath: workspace.resolveAssetAbsolutePath(projectId, result.asset.id),
      derivedFromAssetId: sourceAsset.id,
      engineUsed: "asr-whisper",
      ...(captionCount !== undefined ? { captionCount } : {}),
      ...(warnings?.length ? { warnings } : {}),
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3 });
  }
}

export interface UpscaleImageOptions {
  sourceAssetId: string;
  repoRoot?: string;
  width?: number;
  height?: number;
  sharpen?: boolean;
  format?: "png" | "jpg" | "webp";
  engine?: "auto" | "imagemagick" | "ffmpeg";
  assetId?: string;
}

/**
 * Non-destructively upscales a raster image asset to target production resolution (default 1920x1080)
 * using Lanczos resampling + crisp micro-sharpening via ImageMagick (when enabled/ready) or FFmpeg.
 */
export async function upscaleImageAsset(
  workspace: IVideoWorkspace,
  projectId: string,
  options: UpscaleImageOptions,
): Promise<DerivedAssetOutcome & { sourceWidth: number; sourceHeight: number }> {
  const { asset: sourceAsset, sourcePath } = resolveSourceAsset(
    workspace,
    projectId,
    options.sourceAssetId,
    ["image"],
  );
  const srcProbe = probeMedia(sourcePath);
  const sourceWidth = srcProbe.width || sourceAsset.width || 1024;
  const sourceHeight = srcProbe.height || sourceAsset.height || 576;
  const width = Math.max(64, Math.min(7680, Math.round(options.width ?? 1920)));
  const height = Math.max(64, Math.min(4320, Math.round(options.height ?? 1080)));
  const sharpen = options.sharpen !== false;
  const format = options.format ?? "png";
  const ext = format === "jpg" ? ".jpg" : format === "webp" ? ".webp" : ".png";
  const requestedEngine = options.engine ?? "auto";

  const tmpDir = makeTempEditDir(workspace, projectId, "edit-upscale-");
  try {
    const tmpOut = path.join(tmpDir, `upscaled${ext}`);
    let engineUsed: "imagemagick" | "ffmpeg" = "ffmpeg";
    const tryImageMagick = requestedEngine === "imagemagick" || requestedEngine === "auto";
    if (requestedEngine === "imagemagick" && isToolDisabled("imagemagick")) {
      throw new ResourceDisabledError("mediaTools", "imagemagick");
    }
    if (tryImageMagick && !isToolDisabled("imagemagick")) {
      const slot = getActiveToolConfig("imagemagick");
      const probe = await defaultToolDriverRegistry.probe(
        "imagemagick",
        slot ? { id: "imagemagick", enabled: true, command: slot.command } : undefined,
        { repoRoot: options.repoRoot ?? process.cwd() },
      );
      if (probe.available) {
        const cliArgs = [
          sourcePath,
          "-filter",
          "Lanczos",
          "-resize",
          `${width}x${height}!`,
          ...(sharpen ? ["-unsharp", "0x0.75+0.75+0.008"] : []),
          ...(format === "jpg" ? ["-quality", "95"] : []),
          tmpOut,
        ];
        const invoked = await defaultToolDriverRegistry.invoke(
          "imagemagick",
          slot ? { id: "imagemagick", enabled: true, command: slot.command } : undefined,
          { action: "cli", cwd: tmpDir, args: { cliArgs } },
        );
        if (invoked.ok && fs.statSync(tmpOut, { throwIfNoEntry: false })?.isFile()) {
          engineUsed = "imagemagick";
        } else if (requestedEngine === "imagemagick") {
          throw new Error(invoked.error || "ImageMagick upscale failed to write output.");
        }
      } else if (requestedEngine === "imagemagick") {
        throw new Error(probe.detail || "ImageMagick binary not available.");
      }
    }
    if (engineUsed !== "imagemagick") {
      const filters = [`scale=${width}:${height}:flags=lanczos+accurate_rnd+full_chroma_int`];
      if (sharpen) {
        filters.push("unsharp=5:5:0.65:3:3:0.0");
      }
      const args = [
        "-hide_banner",
        "-nostdin",
        "-y",
        "-i",
        sourcePath,
        "-vf",
        filters.join(","),
        "-frames:v",
        "1",
        tmpOut,
      ];
      await runFfmpeg(args, { cwd: tmpDir });
      engineUsed = "ffmpeg";
    }
    const outProbe = probeMedia(tmpOut);
    const editParams: Record<string, unknown> = {
      width,
      height,
      sharpen,
      format,
      engineUsed,
    };
    const filename = deterministicDerivedFilename("upscale", ext, {
      sourceSha: sourceAsset.sha256,
      editParams,
    });
    const result = workspace.registerAssetFromFile(projectId, tmpOut, {
      id: options.assetId,
      kind: "image",
      filename,
      width: outProbe.width || width,
      height: outProbe.height || height,
      derivedFromAssetId: sourceAsset.id,
      editOperation: "upscale_image",
      editParams,
    });
    return {
      ...result,
      absolutePath: workspace.resolveAssetAbsolutePath(projectId, result.asset.id),
      derivedFromAssetId: sourceAsset.id,
      engineUsed,
      sourceWidth,
      sourceHeight,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3 });
  }
}

export interface ExtractParallaxLayersOptions {
  sourceAssetId: string;
  repoRoot?: string;
  featherPx?: number;
  outputPrefix?: string;
}

export interface ExtractParallaxLayersOutcome {
  project: ProjectState;
  sourceAssetId: string;
  backend: string;
  width: number;
  height: number;
  engineUsed: "matte-cutout";
  suitableForCharacters: boolean;
  alphaStats?: {
    opaqueRatio: number;
    edgeTouchRatio: number;
  };
  qualityWarnings: string[];
  layers: {
    fg: { asset: AssetRecord; absolutePath: string };
    mg: { asset: AssetRecord; absolutePath: string };
    bg: { asset: AssetRecord; absolutePath: string };
  };
}

function probeForegroundAlphaStats(
  fgPath: string,
): { opaqueRatio: number; edgeTouchRatio: number } | undefined {
  try {
    const w = 64;
    const h = 36;
    const result = spawnSync(
      resolveFfmpegBinary(),
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-nostdin",
        "-i",
        fgPath,
        "-frames:v",
        "1",
        "-vf",
        `scale=${w}:${h}`,
        "-f",
        "rawvideo",
        "-pix_fmt",
        "rgba",
        "-",
      ],
      { windowsHide: true, timeout: 15_000, maxBuffer: 4 * 1024 * 1024 },
    );
    const buf = result.stdout;
    if (!Buffer.isBuffer(buf) || buf.length < w * h * 4) return undefined;
    let opaqueCount = 0;
    let edgePixels = 0;
    let edgeOpaque = 0;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const a = buf[(y * w + x) * 4 + 3]!;
        const isOpaque = a >= 128;
        if (isOpaque) opaqueCount++;
        if (y === 0 || x === 0 || x === w - 1) {
          edgePixels++;
          if (isOpaque) edgeOpaque++;
        }
      }
    }
    return {
      opaqueRatio: Number((opaqueCount / (w * h)).toFixed(4)),
      edgeTouchRatio: edgePixels > 0 ? Number((edgeOpaque / edgePixels).toFixed(4)) : 0,
    };
  } catch {
    return undefined;
  }
}

/**
 * Extracts same-resolution RGBA foreground/midground/background parallax layers via the
 * Option-B governed `matte-cutout` ToolDriverPlugin into `assets/derived/`.
 */
export async function extractParallaxLayersAsset(
  workspace: IVideoWorkspace,
  projectId: string,
  options: ExtractParallaxLayersOptions,
): Promise<ExtractParallaxLayersOutcome> {
  if (isToolDisabled("matte-cutout")) {
    throw new ResourceDisabledError("mediaTools", "matte-cutout");
  }
  const { asset: sourceAsset, sourcePath } = resolveSourceAsset(
    workspace,
    projectId,
    options.sourceAssetId,
    ["image"],
  );
  const featherPx =
    typeof options.featherPx === "number" && Number.isFinite(options.featherPx)
      ? Math.max(0, Math.min(40, options.featherPx))
      : 6;
  const prefix = (options.outputPrefix?.trim() || `${sourceAsset.id}_layer`).replace(
    /[^a-zA-Z0-9_-]/g,
    "_",
  );
  const tmpDir = makeTempEditDir(workspace, projectId, "matte-");
  try {
    const slot = getActiveToolConfig("matte-cutout");
    const invoked = await defaultToolDriverRegistry.invoke(
      "matte-cutout",
      slot ? { id: "matte-cutout", enabled: true, command: slot.command } : undefined,
      {
        action: "extract_layers",
        repoRoot: options.repoRoot,
        cwd: tmpDir,
        args: {
          inputPath: sourcePath,
          outputDir: tmpDir,
          featherPx,
        },
      },
    );
    const fgTmp =
      typeof invoked.data?.fgPath === "string" ? invoked.data.fgPath : path.join(tmpDir, "fg.png");
    const mgTmp =
      typeof invoked.data?.mgPath === "string" ? invoked.data.mgPath : path.join(tmpDir, "mg.png");
    const bgTmp =
      typeof invoked.data?.bgPath === "string" ? invoked.data.bgPath : path.join(tmpDir, "bg.png");
    if (
      !invoked.ok ||
      !fs.statSync(fgTmp, { throwIfNoEntry: false })?.isFile() ||
      !fs.statSync(mgTmp, { throwIfNoEntry: false })?.isFile() ||
      !fs.statSync(bgTmp, { throwIfNoEntry: false })?.isFile()
    ) {
      throw new Error(invoked.error || "matte-cutout did not produce fg/mg/bg PNG layers.");
    }
    const backend =
      typeof invoked.data?.backend === "string" ? invoked.data.backend : "scipy-saliency";
    const width =
      typeof invoked.data?.width === "number" ? invoked.data.width : probeMedia(fgTmp).width || 0;
    const height =
      typeof invoked.data?.height === "number"
        ? invoked.data.height
        : probeMedia(fgTmp).height || 0;

    const registerLayer = (layer: "fg" | "mg" | "bg", filePath: string) => {
      const editParams = { layer, featherPx, backend };
      const filename = deterministicDerivedFilename(`parallax-${layer}`, ".png", {
        sourceSha: sourceAsset.sha256,
        editParams,
      });
      const registered = workspace.registerAssetFromFile(projectId, filePath, {
        id: `${prefix}_${layer}`,
        kind: "image",
        filename,
        width: width || undefined,
        height: height || undefined,
        derivedFromAssetId: sourceAsset.id,
        editOperation: "extract_parallax_layers",
        editParams,
      });
      return {
        project: registered.project,
        asset: registered.asset,
        absolutePath: workspace.resolveAssetAbsolutePath(projectId, registered.asset.id),
      };
    };

    const fgReg = registerLayer("fg", fgTmp);
    const mgReg = registerLayer("mg", mgTmp);
    const bgReg = registerLayer("bg", bgTmp);
    const alphaStats = probeForegroundAlphaStats(fgTmp);
    const isHeuristicFallback = /saliency/i.test(backend);
    const suitableForCharacters = !isHeuristicFallback;
    const qualityWarnings: string[] = [];
    if (isHeuristicFallback) {
      qualityWarnings.push(
        `matte-cutout used heuristic fallback backend '${backend}'; dark hair, overlapping limbs, or bright sky/clouds may bleed across fg/bg masks. Inspect fg.png before binding to character shots, or install 'rembg' for neural matting.`,
      );
    }
    if (alphaStats) {
      if (alphaStats.opaqueRatio < 0.05) {
        qualityWarnings.push(
          `Foreground matte coverage is very low (${Math.round(alphaStats.opaqueRatio * 100)}%); subject may have been clipped.`,
        );
      } else if (alphaStats.opaqueRatio > 0.82) {
        qualityWarnings.push(
          `Foreground matte coverage is very high (${Math.round(alphaStats.opaqueRatio * 100)}%); background likely bled into foreground layer.`,
        );
      }
      if (alphaStats.edgeTouchRatio > 0.6) {
        qualityWarnings.push(
          `Foreground matte touches ${Math.round(alphaStats.edgeTouchRatio * 100)}% of upper/side frame edges; parallax shift may reveal hard cutout borders.`,
        );
      }
    }
    return {
      project: bgReg.project,
      sourceAssetId: sourceAsset.id,
      backend,
      width,
      height,
      engineUsed: "matte-cutout",
      suitableForCharacters,
      ...(alphaStats ? { alphaStats } : {}),
      qualityWarnings,
      layers: {
        fg: { asset: fgReg.asset, absolutePath: fgReg.absolutePath },
        mg: { asset: mgReg.asset, absolutePath: mgReg.absolutePath },
        bg: { asset: bgReg.asset, absolutePath: bgReg.absolutePath },
      },
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3 });
  }
}
