import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { defaultToolDriverRegistry } from "../../../../../../platform/plugins/toolDriver.js";
import {
  analyzeAudioTrack,
  importLyricCaptionsAsset,
  planAutoSfxCues,
  syncAudioTimeline,
} from "../../../shared/audio.js";
import {
  computeShotTimeline,
  type LyricStylePreset,
  totalStoryboardFrames,
} from "../../../shared/contracts/index.js";
import { buildSilenceDuckingCues, SilenceRangeSchema } from "../../../shared/masterAssembler.js";
import { transcribeAudioAssetAsr } from "../../../shared/mediaEdit.js";
import { defaultTtsProviderRegistry } from "../../../shared/ttsRegistry.js";
import {
  compactProjectEnvelope,
  type MediaHandlerContext,
  type MediaToolOutcome,
} from "../context.js";

const LYRIC_STYLE_PRESETS = new Set([
  "paper_ticket",
  "karaoke_poster",
  "verse_clean",
  "cinema_letterbox",
  "bilingual_anime",
]);

const SilenceRangesSchema = z.array(SilenceRangeSchema).max(64);

function isLyricStylePreset(value: unknown): value is LyricStylePreset {
  return typeof value === "string" && LYRIC_STYLE_PRESETS.has(value);
}

export function createAudioManageHandlers(
  ctx: MediaHandlerContext,
): Record<string, (args: Record<string, unknown>) => Promise<MediaToolOutcome>> {
  const { repoRoot, workspace, readLegacyConfig } = ctx;
  return {
    audio_manage: async (args) => {
      const action = String(args.action ?? "analyze");
      const projectId = String(args.projectId ?? "");
      if (action === "plan_silence_ducking") {
        const project = workspace.loadProject(projectId);
        const silenceRanges = SilenceRangesSchema.parse(args.silenceRanges);
        const audioDuckingCues = buildSilenceDuckingCues(silenceRanges, project.storyboard.fps);
        const saved = workspace.updateStoryboard(
          projectId,
          { ...project.storyboard, audioDuckingCues },
          project.revision,
        );
        return { data: { audioDuckingCues, appliedToStoryboard: true, revision: saved.revision } };
      }
      if (action === "analyze") {
        const analysis = analyzeAudioTrack(workspace, projectId, String(args.assetId ?? ""), {
          fps: typeof args.fps === "number" ? args.fps : undefined,
          sensitivity: typeof args.sensitivity === "number" ? args.sensitivity : undefined,
          includeEnvelope: args.includeEnvelope !== false,
        });
        if (args.applyBeatGridToStoryboard === true) {
          const project = workspace.loadProject(projectId);
          const sb = project.storyboard;
          const isMusicDriven = sb.category === "music_video" || sb.timingMode === "music_beats";
          const hasNarration = sb.shots.some(
            (shot) => Boolean(shot.audioAssetId) || Boolean(shot.narrationText?.trim()),
          );
          const saved = workspace.updateStoryboard(projectId, {
            ...sb,
            ...(analysis.estimatedBpm > 0 ? { beatBpm: analysis.estimatedBpm } : {}),
            ...(analysis.beatPhaseSec !== undefined ? { beatPhaseSec: analysis.beatPhaseSec } : {}),
            beatFrames: analysis.beatGridFrames?.length
              ? analysis.beatGridFrames
              : analysis.beatFrames,
            ...(analysis.sections?.length ? { musicSections: analysis.sections } : {}),
            ...(analysis.frameEnergyEnvelope
              ? { audioEnergyEnvelope: analysis.frameEnergyEnvelope }
              : {}),
            ...(!sb.audioMasteringMode && isMusicDriven && analysis.audioMasteringRecommendation
              ? { audioMasteringMode: analysis.audioMasteringRecommendation }
              : {}),
            ...(sb.backgroundAudioVolume === undefined &&
            isMusicDriven &&
            !hasNarration &&
            analysis.recommendedBackgroundVolume !== undefined
              ? { backgroundAudioVolume: analysis.recommendedBackgroundVolume }
              : {}),
          });
          return {
            data: { ...analysis, appliedToStoryboard: true, revision: saved.revision },
          };
        }
        return { data: analysis };
      }
      if (action === "sync_timeline") {
        const reg = readLegacyConfig();
        const voice = typeof args.voice === "string" ? args.voice : undefined;
        const rate = typeof args.rate === "string" ? args.rate : undefined;
        const pitch = typeof args.pitch === "string" ? args.pitch : undefined;
        const speed = typeof args.speed === "number" ? args.speed : undefined;
        const instructions = typeof args.instructions === "string" ? args.instructions : undefined;
        const responseFormat =
          args.responseFormat === "wav" ||
          args.responseFormat === "mp3" ||
          args.responseFormat === "opus" ||
          args.responseFormat === "flac"
            ? args.responseFormat
            : undefined;
        const ttsToolId =
          typeof args.ttsToolId === "string"
            ? args.ttsToolId
            : typeof args.ttsProvider === "string"
              ? args.ttsProvider
              : undefined;
        const buildProvider = (toolId: string) =>
          defaultTtsProviderRegistry.resolveProvider(reg, toolId, {
            voice,
            rate,
            pitch,
            speed,
            instructions,
            responseFormat,
            repoRoot,
          });
        let ttsProvider = ttsToolId ? buildProvider(ttsToolId) : undefined;
        if (!ttsProvider && args.generateMissingForNarration === true) {
          const preferredIds = ["kokoro-local", "edge-tts", "openai-tts"];
          const enabledReal = preferredIds.find((candidateId) => {
            const slot = reg.audioTools.find((t) => t.id === candidateId && t.enabled);
            if (!slot) return false;
            try {
              const driver = defaultToolDriverRegistry.get(candidateId);
              if (!driver) return false;
              const probe = driver.probe(
                {
                  id: slot.id,
                  enabled: slot.enabled,
                  command: slot.command,
                  args: slot.args,
                  probeArgs: slot.probeArgs,
                  env: slot.env,
                },
                { repoRoot },
              );
              return !(probe instanceof Promise) && probe.available;
            } catch {
              return false;
            }
          });
          if (enabledReal) {
            try {
              ttsProvider = buildProvider(enabledReal);
            } catch {
              // Fall back cleanly if provider construction fails in offline environments.
            }
          }
        }
        let resolvedBeatFrames = Array.isArray(args.beatFrames)
          ? (args.beatFrames as number[])
          : undefined;
        if (!resolvedBeatFrames?.length && typeof args.audioAnalysisAssetId === "string") {
          const analysis = analyzeAudioTrack(workspace, projectId, args.audioAnalysisAssetId);
          resolvedBeatFrames = analysis.beatFrames;
        }
        const out = await syncAudioTimeline(workspace, projectId, {
          paddingSec: typeof args.paddingSec === "number" ? args.paddingSec : undefined,
          generateMissingForNarration:
            typeof args.generateMissingForNarration === "boolean"
              ? args.generateMissingForNarration
              : undefined,
          generateCaptions:
            typeof args.generateCaptions === "boolean" ? args.generateCaptions : undefined,
          generateSubtitleCues:
            typeof args.generateSubtitleCues === "boolean" ? args.generateSubtitleCues : undefined,
          maxCueChars: typeof args.maxCueChars === "number" ? args.maxCueChars : undefined,
          overwriteSubtitleCues:
            typeof args.overwriteSubtitleCues === "boolean"
              ? args.overwriteSubtitleCues
              : undefined,
          ttsProvider,
          resolveTtsProvider: buildProvider,
          voice,
          rate,
          pitch,
          speed,
          instructions,
          snapToBeats: typeof args.snapToBeats === "boolean" ? args.snapToBeats : undefined,
          beatFrames: resolvedBeatFrames,
        });
        const compact = args.compact === true;
        return {
          data: compact
            ? {
                ok: true,
                projectId,
                syncedShots: out.syncedShots,
                revision: out.project.revision,
                contentHash: out.project.contentHash,
                totalFrames: totalStoryboardFrames(out.project.storyboard),
              }
            : {
                ...out,
                project: compactProjectEnvelope(out.project, args.includeEnvelope === true),
              },
        };
      }
      if (action === "transcribe_asr") {
        const result = await transcribeAudioAssetAsr(workspace, projectId, {
          sourceAssetId: String(args.sourceAssetId ?? args.assetId ?? ""),
          repoRoot,
          model: typeof args.model === "string" ? args.model : undefined,
          language: typeof args.language === "string" ? args.language : undefined,
          device: typeof args.device === "string" ? args.device : undefined,
          computeType: typeof args.computeType === "string" ? args.computeType : undefined,
          separateVocals: args.separateVocals === true,
          musicMode: args.musicMode === true,
          assetId: typeof args.outputAssetId === "string" ? args.outputAssetId : undefined,
        });
        return {
          data: {
            ...result,
            project: compactProjectEnvelope(result.project, args.includeEnvelope === true),
          },
        };
      }
      if (action === "import_lyrics") {
        const sourcePath = path.resolve(String(args.sourcePath ?? ""));
        const fmt =
          args.format === "lrc" ||
          args.format === "srt" ||
          args.format === "vtt" ||
          args.format === "auto"
            ? args.format
            : "auto";
        let resolvedBeatFrames = Array.isArray(args.beatFrames)
          ? (args.beatFrames as number[])
          : undefined;
        if (
          args.snapToBeats === true &&
          !resolvedBeatFrames?.length &&
          typeof args.audioAnalysisAssetId === "string"
        ) {
          const analysis = analyzeAudioTrack(workspace, projectId, args.audioAnalysisAssetId, {
            includeEnvelope: false,
          });
          resolvedBeatFrames = analysis.beatGridFrames?.length
            ? analysis.beatGridFrames
            : analysis.beatFrames;
        }
        const result = importLyricCaptionsAsset(workspace, projectId, sourcePath, {
          format: fmt,
          assetId:
            typeof args.outputAssetId === "string"
              ? args.outputAssetId
              : typeof args.assetId === "string"
                ? args.assetId
                : undefined,
          applyToStoryboard: args.applyToStoryboard === true,
          snapToBeats: args.snapToBeats === true,
          beatFrames: resolvedBeatFrames,
          leadFrames: typeof args.leadFrames === "number" ? args.leadFrames : undefined,
        });
        let boundProject = result.project;
        if (args.bindToStoryboard !== false) {
          const lyricStylePreset = isLyricStylePreset(args.lyricStylePreset)
            ? args.lyricStylePreset
            : boundProject.storyboard.lyricStylePreset;
          boundProject = workspace.updateStoryboard(projectId, {
            ...boundProject.storyboard,
            lyricsAssetId: result.asset.id,
            ...(lyricStylePreset ? { lyricStylePreset } : {}),
          });
        }
        return {
          data: {
            ...result,
            lyricsAssetId: result.asset.id,
            project: compactProjectEnvelope(boundProject, args.includeEnvelope === true),
          },
        };
      }
      if (action === "apply_lyrics") {
        const currentProj = workspace.loadProject(projectId);
        const lyricsAssetId =
          typeof args.assetId === "string" && args.assetId.trim()
            ? args.assetId.trim()
            : currentProj.storyboard.lyricsAssetId;
        if (!lyricsAssetId) {
          throw new Error(
            "audio_manage(apply_lyrics) requires 'assetId' or an existing storyboard.lyricsAssetId.",
          );
        }
        const lyricsPath = workspace.resolveAssetAbsolutePath(projectId, lyricsAssetId);
        const rawLyrics = JSON.parse(fs.readFileSync(lyricsPath, "utf8")) as {
          captions?: Array<{ text: string; startMs: number; endMs: number }>;
        };
        const captions = Array.isArray(rawLyrics.captions) ? rawLyrics.captions : [];
        const sb = currentProj.storyboard;
        const fps = sb.fps;
        const beatFrames = Array.isArray(args.beatFrames)
          ? (args.beatFrames as number[])
          : (sb.beatFrames ?? []);
        const snapToBeats = args.snapToBeats !== false && beatFrames.length > 0;
        const leadFrames = typeof args.leadFrames === "number" ? args.leadFrames : 0;
        const timeline = computeShotTimeline(sb);
        const snapFrame = (frame: number): { frame: number; snapped: boolean } => {
          if (!snapToBeats) return { frame, snapped: false };
          let best = frame;
          let bestDiff = Infinity;
          for (const bf of beatFrames) {
            const diff = Math.abs(bf - frame);
            if (diff < bestDiff) {
              bestDiff = diff;
              best = bf;
            }
          }
          const maxSnapFrames = Math.max(1, Math.round(fps * 0.08));
          return bestDiff <= maxSnapFrames
            ? { frame: best, snapped: true }
            : { frame, snapped: false };
        };
        let cuesApplied = 0;
        let snappedCues = 0;
        const nextShots = timeline.map(({ shot, startFrame }) => {
          const shotEnd = startFrame + shot.durationInFrames;
          const cues = [];
          for (const cap of captions) {
            const rawStart = Math.max(0, Math.round((cap.startMs / 1000) * fps) + leadFrames);
            const rawEnd = Math.max(
              rawStart + 1,
              Math.round((cap.endMs / 1000) * fps) + leadFrames,
            );
            if (rawEnd <= startFrame || rawStart >= shotEnd) continue;
            const snappedStart = snapFrame(rawStart);
            if (snappedStart.snapped) snappedCues++;
            const localStart = Math.max(0, snappedStart.frame - startFrame);
            const localEnd = Math.min(
              shot.durationInFrames,
              Math.max(localStart + 1, rawEnd - startFrame),
            );
            cues.push({ startFrame: localStart, endFrame: localEnd, text: cap.text });
            cuesApplied++;
          }
          return cues.length > 0 ? { ...shot, subtitleCues: cues } : shot;
        });
        const lyricStylePreset = isLyricStylePreset(args.lyricStylePreset)
          ? args.lyricStylePreset
          : sb.lyricStylePreset;
        const updated = workspace.updateStoryboard(projectId, {
          ...sb,
          lyricsAssetId,
          ...(lyricStylePreset ? { lyricStylePreset } : {}),
          shots: nextShots,
        });
        return {
          data: {
            ok: true,
            projectId,
            lyricsAssetId,
            captionCount: captions.length,
            cuesApplied,
            snappedCues,
            project: compactProjectEnvelope(updated, args.includeEnvelope === true),
          },
        };
      }
      if (action === "auto_sfx_plan") {
        return {
          data: planAutoSfxCues(workspace, projectId, {
            repoRoot,
            replaceExisting: args.replaceExisting === true,
            volumeScale: typeof args.volumeScale === "number" ? args.volumeScale : undefined,
            includeTransitions: args.includeTransitions !== false,
            includeDrops: args.includeDrops !== false,
            applyToStoryboard: args.applyToStoryboard === true,
          }),
        };
      }
      throw new Error(`Unknown audio_manage action '${action}'`);
    },
  };
}
