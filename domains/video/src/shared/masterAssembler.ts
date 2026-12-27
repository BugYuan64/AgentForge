import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { runFfmpeg, runFfprobe } from "../../../../platform/drivers/ffmpegDriver.js";
import { ShotIdSchema } from "./contracts/ids.js";
import { type AudioDuckingCue, AudioDuckingCueSchema } from "./contracts/project.js";

export const SilenceRangeSchema = z
  .object({
    startFrame: z.number().int().nonnegative(),
    endFrameExclusive: z.number().int().positive(),
    duckGain: z.number().min(0).max(1).optional(),
  })
  .refine((range) => range.endFrameExclusive > range.startFrame, {
    path: ["endFrameExclusive"],
    message: "Must be greater than startFrame",
  });

export const MasterSlicePlanSchema = z.object({
  sourcePath: z.string().trim().min(1),
  sourceInSec: z.number().finite().nonnegative().default(0),
  durationInFrames: z.number().int().positive(),
  shotId: ShotIdSchema.optional(),
  title: z.string().trim().min(1).max(100).optional(),
});

const FpsSchema = z.number().finite().positive().max(48_000);
const SilenceRangesSchema = z.array(SilenceRangeSchema).max(64);
const SAMPLE_RATE = 48_000;
const MICRO_FADE_SAMPLES = SAMPLE_RATE * 0.025;

type SilenceRange = z.input<typeof SilenceRangeSchema>;
type MasterSlicePlan = z.input<typeof MasterSlicePlanSchema>;

export function buildSilenceDuckingCues(
  silenceRanges: readonly SilenceRange[],
  fps: number,
): AudioDuckingCue[] {
  FpsSchema.parse(fps);
  return SilenceRangesSchema.parse(silenceRanges).map((range) =>
    AudioDuckingCueSchema.parse({
      startFrame: range.startFrame,
      endFrame: range.endFrameExclusive,
      gainDb: range.duckGain === undefined ? -12 : 20 * Math.log10(Math.max(0.001, range.duckGain)),
    }),
  );
}

export async function assembleMasterTimeline(options: {
  slices: readonly MasterSlicePlan[];
  outputDir: string;
  stagingRoot?: string;
  fps: number;
  width: number;
  height: number;
  silenceRanges?: readonly SilenceRange[];
  musicAssetPath?: string;
}) {
  const { width, height } = options;
  const fps = FpsSchema.parse(options.fps);
  const slices = z.array(MasterSlicePlanSchema).min(1).parse(options.slices);
  const totalFrames = slices.reduce((sum, slice) => sum + slice.durationInFrames, 0);
  const expectedDurationSec = totalFrames / fps;
  const audioDuckingCues = buildSilenceDuckingCues(options.silenceRanges ?? [], fps);
  const shotIds = slices.map((slice, i) => slice.shotId ?? `act-${i + 1}`);
  if (new Set(shotIds).size !== shotIds.length) throw new Error("Slice shot IDs must be unique.");
  if (
    ![width, height].every(
      (dimension) => Number.isSafeInteger(dimension) && dimension >= 2 && dimension % 2 === 0,
    )
  ) {
    throw new Error("Master video width and height must be positive even integers.");
  }
  if (audioDuckingCues.some((cue) => cue.endFrame > totalFrames)) {
    throw new Error("A silence range exceeds the master timeline.");
  }

  const outputDir = path.resolve(options.outputDir);
  await fs.mkdir(outputDir, { recursive: true });
  const stagingRoot = options.stagingRoot ? path.resolve(options.stagingRoot) : outputDir;
  await fs.mkdir(stagingRoot, { recursive: true });
  const stagingDir = await fs.mkdtemp(path.join(stagingRoot, ".master-"));
  const renderedDir = path.join(stagingDir, "output");
  const publishedDir = path.join(outputDir, path.basename(stagingDir).slice(1));
  const ffmpeg = (args: string[]) =>
    runFfmpeg(["-hide_banner", "-nostdin", "-loglevel", "error", ...args], { cwd: stagingDir });
  const frameToSample = (frame: number) => Math.round((frame * SAMPLE_RATE) / fps);
  const actClips = [];
  try {
    await fs.mkdir(renderedDir);
    let verifiedFrames = 0;
    let hasNativeAudio = false;
    const audioFiles: string[] = [];
    for (const [i, slice] of slices.entries()) {
      const shotId = shotIds[i]!;
      const title = slice.title ?? `Act ${i + 1}`;
      const sourcePath = path.resolve(slice.sourcePath);
      const input = ["-ss", String(slice.sourceInSec), "-i", sourcePath];
      const filename = `act-${i + 1}.mp4`;
      const renderedPath = path.join(renderedDir, filename);
      const videoFilter = `fps=${fps},scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},setsar=1,format=yuv420p`;
      await ffmpeg([
        ...input,
        "-map",
        "0:V:0",
        "-an",
        "-sn",
        "-dn",
        "-vf",
        videoFilter,
        "-frames:v",
        String(slice.durationInFrames),
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-crf",
        "18",
        "-colorspace",
        "bt709",
        "-color_primaries",
        "bt709",
        "-color_trc",
        "bt709",
        "-movflags",
        "+faststart",
        renderedPath,
      ]);
      const count = await runFfprobe([
        "-v",
        "error",
        "-select_streams",
        "v:0",
        "-count_frames",
        "-show_entries",
        "stream=nb_read_frames",
        "-of",
        "default=nw=1:nk=1",
        renderedPath,
      ]);
      const frames = Number(count.stdout.trim());
      if (frames !== slice.durationInFrames) {
        throw new Error(
          `Slice '${shotId}' has ${count.stdout.trim() || "no"} frames; expected ${slice.durationInFrames}.`,
        );
      }
      const startFrame = verifiedFrames;
      verifiedFrames += frames;
      actClips.push({
        shotId,
        title,
        path: path.join(publishedDir, filename),
        startFrame,
        durationInFrames: frames,
        sourceInSec: slice.sourceInSec,
      });

      const audioProbe = await runFfprobe([
        "-v",
        "error",
        "-select_streams",
        "a:0",
        "-show_entries",
        "stream=index",
        "-of",
        "csv=p=0",
        sourcePath,
      ]);
      const hasAudio = audioProbe.stdout.trim().length > 0;
      hasNativeAudio ||= hasAudio;
      const samples = frameToSample(verifiedFrames) - frameToSample(startFrame);
      const fade = Math.min(MICRO_FADE_SAMPLES, Math.floor(samples / 2));
      const audioName = `slice-${i}.wav`;
      const audioFilter = [
        `aresample=${SAMPLE_RATE}:async=1:first_pts=0`,
        "aformat=channel_layouts=stereo",
        "apad",
        `atrim=end_sample=${samples}`,
        ...(fade ? [`afade=t=in:ns=${fade}`, `afade=t=out:ss=${samples - fade}:ns=${fade}`] : []),
      ].join(",");
      await ffmpeg([
        ...(hasAudio ? input : ["-f", "lavfi", "-i", `anullsrc=r=${SAMPLE_RATE}:cl=stereo`]),
        "-map",
        "0:a:0",
        "-af",
        audioFilter,
        "-c:a",
        "pcm_s16le",
        audioName,
      ]);
      audioFiles.push(audioName);
    }
    if (verifiedFrames !== totalFrames) {
      throw new Error(`Master timeline has ${verifiedFrames} frames; expected ${totalFrames}.`);
    }

    let masterAudioPath: string | undefined;
    if (hasNativeAudio || options.musicAssetPath) {
      const listName = "audio.ffconcat";
      await fs.writeFile(
        path.join(stagingDir, listName),
        audioFiles.map((file) => `file '${file}'\n`).join(""),
      );
      const duckTerms = audioDuckingCues.map(
        ({ startFrame, endFrame, gainDb }) =>
          `if(gte(n\\,${frameToSample(startFrame)})*lt(n\\,${frameToSample(endFrame)})\\,${10 ** (gainDb / 20)}\\,1)`,
      );
      const nativeFilter = ["asetpts=N/SR/TB"];
      if (duckTerms.length) {
        const gain = duckTerms.join("*");
        nativeFilter.push(`aeval=val(0)*${gain}|val(1)*${gain}`);
      }
      const args = ["-f", "concat", "-safe", "1", "-i", listName];
      const sampleLimit = `apad,atrim=end_sample=${frameToSample(totalFrames)}`;
      if (options.musicAssetPath) {
        args.push(
          "-i",
          path.resolve(options.musicAssetPath),
          "-filter_complex",
          `[0:a:0]${nativeFilter.join(",")}[native];` +
            `[1:a:0]aresample=${SAMPLE_RATE},aformat=channel_layouts=stereo,asetpts=N/SR/TB[music];` +
            `[native][music]amix=inputs=2:duration=first:normalize=0,` +
            `alimiter=limit=0.89:level=disabled:latency=true,loudnorm=I=-14.0:TP=-1.0:LRA=11.0,` +
            `aresample=${SAMPLE_RATE},${sampleLimit}[master]`,
          "-map",
          "[master]",
        );
      } else {
        args.push("-map", "0:a:0", "-af", [...nativeFilter, sampleLimit].join(","));
      }
      const audioName = "master-audio.wav";
      await ffmpeg([
        ...args,
        "-c:a",
        "pcm_s16le",
        "-ar",
        String(SAMPLE_RATE),
        "-ac",
        "2",
        path.join(renderedDir, audioName),
      ]);
      masterAudioPath = path.join(publishedDir, audioName);
    }

    const suggestedShots = actClips.map((clip) => ({
      id: clip.shotId,
      title: clip.title,
      durationInFrames: clip.durationInFrames,
      kind: "template" as const,
      componentId: "video_clip" as const,
      transition: "cut" as const,
      props: { videoSrc: clip.path, muted: true, dimOpacity: 0 },
    }));
    await fs.rename(renderedDir, publishedDir);
    return {
      actClips,
      totalFrames: verifiedFrames,
      expectedDurationSec,
      ...(masterAudioPath ? { masterAudioPath } : {}),
      audioDuckingCues,
      suggestedShots,
    };
  } finally {
    await fs.rm(stagingDir, { recursive: true, force: true, maxRetries: 3 });
  }
}
