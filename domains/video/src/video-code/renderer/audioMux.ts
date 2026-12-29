import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  resolveFfmpegBinary,
  resolveFilterComplexFileFlag,
  runFfmpeg,
} from "../../../../../platform/drivers/ffmpegDriver.js";
import {
  type AudioMasteringMode,
  computeShotTimeline,
  type ProjectState,
  type Shot,
  totalStoryboardFrames,
  type VideoCodec,
} from "../../shared/contracts/index.js";
import { probeMedia } from "../qc.js";
import {
  type AudioClip,
  type EffectiveMasteringMode,
  fmtNum,
  isVideoClipAudioUnmuted,
  MUX_AUDIO_CODECS,
  rendererFfmpegOptions,
  resolveCompositionAudio,
  sampleRate,
} from "./types.js";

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

export function hasConfirmedAudio(filename: string): boolean {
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

export async function finishVideo(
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
