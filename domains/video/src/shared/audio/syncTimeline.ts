import {
  effectiveTransitionOverlap,
  mapMarkupToCaptions,
  type ProjectState,
  StoryboardSchema,
} from "../contracts/index.js";
import { stripSubtitleMarkup } from "../contracts/subtitleMarkup.js";
import { sha256String } from "../hash.js";
import type { IVideoWorkspace } from "../interfaces.js";
import { RevisionConflictError } from "../workspace.js";
import { buildFallbackCaptions, buildVoiceAlignedSubtitleCues } from "./captions.js";
import { probeAudioDurationSec, validateTtsPitch, validateTtsRate } from "./pcmWav.js";
import { DeterministicTtsProvider } from "./ttsProviders.js";
import type { CaptionEntry, SyncedShot, TtsProvider, TtsSynthesizeOptions } from "./types.js";

export async function syncAudioTimeline(
  workspace: IVideoWorkspace,
  projectId: string,
  options?: {
    ttsProvider?: TtsProvider;
    paddingSec?: number;
    generateMissingForNarration?: boolean;
    generateCaptions?: boolean;
    generateSubtitleCues?: boolean;
    maxCueChars?: number;
    overwriteSubtitleCues?: boolean;
    voice?: string;
    rate?: string;
    pitch?: string;
    speed?: number;
    instructions?: string;
    resolveTtsProvider?: (toolId: string) => TtsProvider;
    snapToBeats?: boolean;
    beatFrames?: number[];
  },
): Promise<{ project: ProjectState; syncedShots: SyncedShot[] }> {
  const initial = workspace.loadProject(projectId);
  const paddingSec = options?.paddingSec ?? 0.25;
  if (!Number.isFinite(paddingSec) || paddingSec < 0) {
    throw new RangeError("Audio paddingSec must be finite and nonnegative");
  }
  const globalRate = options?.rate !== undefined ? validateTtsRate(options.rate) : undefined;
  const globalPitch = options?.pitch !== undefined ? validateTtsPitch(options.pitch) : undefined;
  if (options?.speed !== undefined && (!Number.isFinite(options.speed) || options.speed <= 0)) {
    throw new RangeError("Audio speed must be a finite positive number");
  }
  const provider: TtsProvider = options?.ttsProvider ?? new DeterministicTtsProvider();
  const storyboard = StoryboardSchema.parse(initial.storyboard);
  const beatFrames = Array.isArray(options?.beatFrames)
    ? options.beatFrames
        .filter((frame) => Number.isFinite(frame) && frame >= 0)
        .map((frame) => Math.round(frame))
    : [];
  const syncedShots: SyncedShot[] = [];
  const generatedAssets: Array<{
    buffer: Buffer;
    options: Parameters<IVideoWorkspace["writeAssetBuffer"]>[2];
  }> = [];

  let timelineCursor = 0;
  for (let shotIndex = 0; shotIndex < storyboard.shots.length; shotIndex++) {
    const shot = storyboard.shots[shotIndex]!;
    const voiceConfig = shot.voiceConfig;
    const shotProvider =
      voiceConfig?.toolId && options?.resolveTtsProvider
        ? options.resolveTtsProvider(voiceConfig.toolId)
        : provider;

    const effectiveVoice = voiceConfig?.voice ?? options?.voice;
    const effectiveRate =
      voiceConfig?.rate !== undefined ? validateTtsRate(voiceConfig.rate) : globalRate;
    const effectivePitch =
      voiceConfig?.pitch !== undefined ? validateTtsPitch(voiceConfig.pitch) : globalPitch;
    const effectiveSpeed = voiceConfig?.speed ?? options?.speed;
    if (effectiveSpeed !== undefined && (!Number.isFinite(effectiveSpeed) || effectiveSpeed <= 0)) {
      throw new RangeError("Audio speed must be a finite positive number");
    }
    const effectiveInstructions = voiceConfig?.instructions ?? options?.instructions;
    const effectiveStyle = voiceConfig?.style;
    const referenceAudioPath = voiceConfig?.referenceAudioAssetId
      ? workspace.resolveAssetAbsolutePath(projectId, voiceConfig.referenceAudioAssetId)
      : undefined;

    const synthesizeOptions: TtsSynthesizeOptions | undefined =
      effectiveVoice !== undefined ||
      effectiveRate !== undefined ||
      effectivePitch !== undefined ||
      effectiveSpeed !== undefined ||
      effectiveInstructions !== undefined ||
      effectiveStyle !== undefined ||
      referenceAudioPath !== undefined
        ? {
            ...(effectiveVoice !== undefined ? { voice: effectiveVoice } : {}),
            ...(effectiveRate !== undefined ? { rate: effectiveRate } : {}),
            ...(effectivePitch !== undefined ? { pitch: effectivePitch } : {}),
            ...(effectiveSpeed !== undefined ? { speed: effectiveSpeed } : {}),
            ...(effectiveInstructions !== undefined ? { instructions: effectiveInstructions } : {}),
            ...(effectiveStyle !== undefined ? { style: effectiveStyle } : {}),
            ...(referenceAudioPath !== undefined ? { referenceAudioPath } : {}),
          }
        : undefined;

    const isSilentVisualShot = shot.subtitlePolicy === "hidden";
    const rawNarration = isSilentVisualShot
      ? undefined
      : shot.narrationText?.trim() || shot.subtitle?.trim();
    const narration = rawNarration ? stripSubtitleMarkup(rawNarration) : undefined;
    const markupSource = shot.subtitle?.includes("[") ? shot.subtitle : shot.narrationText;

    let durationSec = 0;
    let nativeCaptions: CaptionEntry[] | undefined;
    if (isSilentVisualShot) {
      // Intentional silent breathing beat: skip narration TTS, captions, and subtitle cues.
      durationSec = shot.durationInFrames / storyboard.fps;
    } else if (shot.audioAssetId) {
      durationSec = probeAudioDurationSec(
        workspace.resolveAssetAbsolutePath(projectId, shot.audioAssetId),
      );
    } else if (options?.generateMissingForNarration !== false && narration) {
      const audio = synthesizeOptions
        ? await shotProvider.synthesize(narration, synthesizeOptions)
        : await shotProvider.synthesize(narration);
      if (
        !Number.isFinite(audio.durationSec) ||
        audio.durationSec <= 0 ||
        audio.wavBuffer.length === 0
      ) {
        throw new Error(
          `TTS provider '${shotProvider.name}' returned invalid audio for shot '${shot.id}'`,
        );
      }
      const id = `${shot.id}-${sha256String(audio.wavBuffer).slice(0, 12)}`;
      durationSec = audio.durationSec;
      shot.audioAssetId = id;
      nativeCaptions = audio.captions;
      generatedAssets.push({
        buffer: audio.wavBuffer,
        options: { id, kind: "audio", filename: `narration-${id}.wav`, durationSec },
      });
    }

    let timedCaptions = nativeCaptions?.length ? nativeCaptions : undefined;
    if (
      !isSilentVisualShot &&
      options?.generateCaptions === true &&
      narration &&
      !shot.captionAssetId
    ) {
      timedCaptions ??= buildFallbackCaptions(narration, durationSec);
      let captions = timedCaptions;
      if (markupSource?.includes("[")) {
        captions = mapMarkupToCaptions(
          markupSource,
          captions,
          storyboard.subtitleStyle?.emphasisPalette,
        );
      }
      const buffer = Buffer.from(JSON.stringify({ captions }, null, 2));
      const id = `cap-${shot.id}-${sha256String(buffer).slice(0, 8)}`;
      generatedAssets.push({
        buffer,
        options: { id, kind: "captions", filename: `captions-${shot.id}.json` },
      });
      shot.captionAssetId = id;
    }

    // Timeline position (overlap aware) for beat snapping.
    const overlapWithPrev =
      shotIndex === 0 ? 0 : effectiveTransitionOverlap(storyboard.shots[shotIndex - 1]!, shot);
    const shotStartFrame = Math.max(0, timelineCursor - overlapWithPrev);

    const effectiveTimingMode = shot.timingMode ?? storyboard.timingMode ?? "narration";
    const hasAudio = !isSilentVisualShot && Boolean(shot.audioAssetId);
    const snapBeatActive =
      effectiveTimingMode === "music_beats" &&
      options?.snapToBeats === true &&
      beatFrames.length > 0;
    const effectiveHasAudioOrText = hasAudio || Boolean(narration);
    let summaryDurationSec = durationSec;

    if (effectiveTimingMode === "manual" || (!effectiveHasAudioOrText && !snapBeatActive)) {
      // Manual and silent visual shots keep their authored frame duration untouched.
      summaryDurationSec = shot.durationInFrames / storyboard.fps;
    } else if (snapBeatActive) {
      const desiredDuration = hasAudio
        ? Math.max(30, Math.ceil((durationSec + paddingSec) * storyboard.fps))
        : shot.durationInFrames;
      const targetEndFrame = shotStartFrame + desiredDuration;
      let bestFrame: number | undefined;
      let bestDelta = Number.POSITIVE_INFINITY;
      for (const beatFrame of beatFrames) {
        const candidateDuration = beatFrame - shotStartFrame;
        if (candidateDuration < 15 || candidateDuration > 3600) continue;
        const delta = Math.abs(beatFrame - targetEndFrame);
        if (
          delta < bestDelta ||
          (delta === bestDelta && bestFrame !== undefined && beatFrame < bestFrame)
        ) {
          bestDelta = delta;
          bestFrame = beatFrame;
        }
      }
      shot.durationInFrames =
        bestFrame !== undefined ? bestFrame - shotStartFrame : desiredDuration;
      if (!hasAudio) {
        summaryDurationSec = shot.durationInFrames / storyboard.fps;
      }
    } else {
      // Audio-driven narration shot: exact backward-compatible formula.
      shot.durationInFrames = Math.max(30, Math.ceil((durationSec + paddingSec) * storyboard.fps));
    }
    timelineCursor = shotStartFrame + shot.durationInFrames;

    let subtitleCueCount: number | undefined;
    if (
      !isSilentVisualShot &&
      options?.generateSubtitleCues === true &&
      narration &&
      (options.overwriteSubtitleCues === true || !shot.subtitleCues?.length)
    ) {
      timedCaptions ??= buildFallbackCaptions(narration, durationSec);
      shot.subtitleCues = buildVoiceAlignedSubtitleCues(
        markupSource ?? rawNarration ?? narration,
        timedCaptions,
        storyboard.fps,
        shot.durationInFrames,
        {
          emphasisPalette: storyboard.subtitleStyle?.emphasisPalette,
          emphasisGradients: storyboard.subtitleStyle?.emphasisGradients,
          maxCharsPerCue: options.maxCueChars,
        },
      );
      subtitleCueCount = shot.subtitleCues.length;
    }

    syncedShots.push({
      shotId: shot.id,
      audioAssetId: shot.audioAssetId,
      ...(options?.generateCaptions &&
        shot.captionAssetId && { captionAssetId: shot.captionAssetId }),
      ...(subtitleCueCount !== undefined && { subtitleCueCount }),
      durationSec: summaryDurationSec,
      durationInFrames: shot.durationInFrames,
    });
  }

  const updatedStoryboard = StoryboardSchema.parse(storyboard);
  let project = workspace.loadProject(projectId);
  if (project.revision !== initial.revision) {
    throw new RevisionConflictError(projectId, initial.revision, project.revision);
  }
  for (const { buffer, options: assetOptions } of generatedAssets) {
    project = workspace.writeAssetBuffer(projectId, buffer, assetOptions).project;
  }
  project = workspace.updateStoryboard(projectId, updatedStoryboard, project.revision);
  return { project, syncedShots };
}
