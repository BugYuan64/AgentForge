import fs from "node:fs";
import { z } from "zod";
import type {
  AdapterTaskContext,
  StagedOutputFile,
} from "../../../../../platform/contracts/index.js";
import { resolveContainedPlatformPath } from "../../../../../platform/core/paths.js";
import { probeMedia } from "../../shared/mediaProbe.js";
import {
  attachableKind,
  audioArgs,
  clipParams,
  composeParams,
  evenDimension,
  ffmpeg,
  geometry,
  inputArgs,
  inputFrom,
  inputPath,
  isMissingTool,
  isVideoInput,
  normalizeVideo,
  selectInput,
  silenceInput,
  stagedOutput,
  videoArgs,
} from "./shared.js";

export async function executeGenerateClip(context: AdapterTaskContext): Promise<StagedOutputFile> {
  const params = clipParams.parse(context.task.parameters);
  const { width = 640, height = 360, fps = 30, title, color, includeAudio } = params;
  const duration =
    params.durationSec ??
    (params.durationInFrames === undefined ? 1 : params.durationInFrames / fps);
  if (duration < 1 / fps || duration > 3600)
    throw new Error("Clip duration must be at least one frame and at most one hour");
  const mode = params.mode ?? (params.inputKey ? "media" : title ? "title" : "color");
  const target = stagedOutput(context, "video_clip", "clip.mp4", "video/mp4");
  let source: string[];
  let filters: string[] = [];
  if (mode === "media") {
    const media = selectInput(
      context,
      params.inputKey,
      (entry) => isVideoInput(entry) || attachableKind(entry) === "image",
      "video or image",
    );
    source = [
      ...(attachableKind(media) === "image" ? ["-loop", "1", "-framerate", String(fps)] : []),
      ...inputArgs,
      inputPath(context, media),
    ];
    filters = [normalizeVideo(width, height, fps)];
  } else {
    const sizeAndRate = `s=${width}x${height}:d=${duration.toFixed(9)}:r=${fps}`;
    const generator =
      mode === "test" ? `testsrc2=${sizeAndRate}` : `color=c=${color}:${sizeAndRate}`;
    source = ["-f", "lavfi", "-i", generator];
  }
  // A text file and expansion=none keep titles literal through both FFmpeg parsers.
  const titleFilename = "clip-title.txt";
  const titlePath = resolveContainedPlatformPath(context.stagingDir, titleFilename);
  if (mode === "title" || title) {
    const text = z.string().min(1).max(400).parse(title);
    fs.writeFileSync(titlePath, text, { flag: "wx" });
    filters.push(
      `drawtext=textfile=${titleFilename}:expansion=none:fontcolor=white:fontsize=h/10:x=(w-tw)/2:y=(h-th)/2`,
    );
  }
  try {
    await ffmpeg(context, [
      ...source,
      ...(includeAudio ? silenceInput : []),
      "-map",
      "0:v:0",
      ...(includeAudio ? ["-map", "1:a:0"] : []),
      ...(filters.length > 0 ? ["-vf", filters.join(",")] : []),
      "-t",
      String(duration),
      ...videoArgs,
      ...(includeAudio ? [...audioArgs, "-shortest"] : ["-an"]),
      "-movflags",
      "+faststart",
      target.absolutePath,
    ]);
  } finally {
    if (mode === "title" || title) fs.rmSync(titlePath, { force: true });
  }
  target.output.metadata = { width, height, fps };
  return target.output;
}

export async function executeCompose(context: AdapterTaskContext): Promise<StagedOutputFile> {
  const params = composeParams.parse(context.task.parameters);
  const keys =
    params.inputKeys ??
    params.inputOrder ??
    Object.keys(context.inputArtifacts)
      .sort()
      .filter((key) => isVideoInput(inputFrom(context, key)));
  if (keys.length === 0) throw new Error("Composition requires at least one video clip");
  const clips = keys.map((key) =>
    inputPath(context, selectInput(context, key, isVideoInput, "video clip")),
  );
  const target = stagedOutput(context, "video_mp4", "final.mp4", "video/mp4");
  let width = params.width;
  let height = params.height;
  let fps = params.fps;
  if (width === undefined || height === undefined || fps === undefined) {
    try {
      const first = probeMedia(clips[0]!);
      width ??= evenDimension.parse(Math.ceil(first.width / 2) * 2);
      height ??= evenDimension.parse(Math.ceil(first.height / 2) * 2);
      fps ??= geometry.shape.fps.unwrap().parse(first.fps);
    } catch (error) {
      if (!isMissingTool(error)) throw error;
    }
  }
  width ??= 640;
  height ??= 360;
  fps ??= 30;
  const audio = params.audioTrack
    ? inputPath(context, inputFrom(context, params.audioTrack))
    : undefined;
  const videoFilters = clips.map(
    (_, index) =>
      `[${index}:v:0]${normalizeVideo(width, height, fps)},settb=AVTB,setpts=PTS-STARTPTS[v${index}]`,
  );
  const clipLabels = clips.map((_, index) => `[v${index}]`).join("");
  const graph = `${videoFilters.join(";")};${clipLabels}concat=n=${clips.length}:v=1:a=0[outv];[${clips.length}:a:0]aresample=48000,asetpts=PTS-STARTPTS,apad[outa]`;
  await ffmpeg(context, [
    ...clips.flatMap((filename) => [...inputArgs, filename]),
    ...(audio ? [...inputArgs, audio] : silenceInput),
    "-filter_complex",
    graph,
    "-map",
    "[outv]",
    "-map",
    "[outa]",
    ...videoArgs,
    ...audioArgs,
    "-shortest",
    "-movflags",
    "+faststart",
    target.absolutePath,
  ]);
  target.output.metadata = { width, height, fps, inputCount: clips.length };
  return target.output;
}
