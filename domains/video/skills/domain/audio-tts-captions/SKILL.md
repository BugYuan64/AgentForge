---
name: audio-tts-captions
description: Audio workflow for local CC0 presets, neural TTS, faster-whisper captions, synchronized timelines, ducking, and loudness QC.
domain: video
domains: [video, media]
kind: workflow
targetRoles: [director, brain]
loadPolicy: on_demand
---

# Audio, TTS, Captions, and SFX

Open [Narrated cinema mix craft](references/narrated-cinema-mix-craft.md) via `domain_skill` or `media_catalog(action="read_skill", skillId="audio-tts-captions", relativePath="references/narrated-cinema-mix-craft.md")` when planning or reviewing this track.

Use this skill when narration, captions, music, effects, or final loudness is part of the video.

## Language / 语言

Respond in the user's conversation language, preserve approved names and claims, and respect no-text language constraints. Verify captions and subtitles against the actual rendered words, punctuation, and glyphs instead of assuming ASR or TTS preserved them.

## Select, slice, and analyze audio

Search the 69 built-in CC0-1.0 presets in `domains/video/presets/audio/` with `media_catalog(action="search_library", source="audio", query=...)` or `videocreator://resource-library`. Try `bgm` or `sfx` first. Check `durationSec`, `loopable`, `creator`, `sourceUrl` and `license`, then audition loop seams.

Use `asset_manage(action="import_library", source="audio", itemId, assetId)` for presets or `asset_manage(action="import", kind="audio")` for user tracks. For non-destructive chorus/beat slicing, fade-in/out, gain, or normalization, call `asset_manage(action="slice_audio", sourceAssetId, startSec, endSec, fadeInSec, fadeOutSec, engine="auto"|"ffmpeg"|"sox")` (writes immutable `assets/derived/*` while keeping user sources read-only). Run `audio_manage(action="analyze")` and listen around `beatFrames`, `dropFrames` and `silenceRanges` before placing cuts.

## Choose `timingMode`

- `narration` follows the spoken duration measured with `ffprobe` plus `paddingSec`. Browse `videocreator://tts-voices`, set per-shot `voiceConfig` and bind recorded narration with `audioAssetId` where applicable.
- `music_beats` uses the music grid. Choose `snapToBeats` for beat alignment, then check the resulting boundaries against speech and intended pauses. For music-only edits, time `subtitleCues` without narration.
- `manual` preserves authored durations. Leave `snapToBeats` off for fixed cuts and check that every spoken line fits.

## Voiceover and captions

Lock `narrationText` or `subtitle` before `audio_manage(action="sync_timeline", projectId, ttsToolId, voice, paddingSec, generateCaptions=true)`. Omit `ttsToolId` for a deterministic draft or CI run. Recheck durations after alignment.

Use `generateSubtitleCues: true` for shot-local single-line cues. Edge can supply WebVTT phrase timings and local `kokoro-local` can supply a JSON sidecar. Missing timings use a duration-based estimate. For word-level ASR captions from existing voiceover or video audio, call `audio_manage(action="transcribe_asr", projectId, sourceAssetId, model="base")` (backed by the adapted `asr-whisper` Layer-2A driver, writing immutable `assets/derived/asr-*.json`).

For `cinema_clean`, use `fontFamily: "serif"` when the world calls for it. Map `[tone:word]` through `emphasisGradients` or `emphasisPalette`, and tune `strokeWidth` and `baseColor` for the plate. Check the spoken and rendered words, CJK line fit, and cue gaps at cuts.

## Mix and verify

- Arrange `musicTracks` for score changes, including non-destructive `sourceTrimStartSec`, `sourceTrimEndSec`, `fadeInSec`, `fadeOutSec`, and `loop` (looped source trims use FFmpeg `atrim + aloop`). Use `audioDuckingCues` for timed reductions, such as a `-42 dB` pause before a drop. Listen for bleed from overlapping beds.
- For a single bed, set `backgroundAudioAssetId`, start `backgroundAudioVolume` around `0.14–0.22` and use `backgroundAudioLoop: false` for one play. Use `backgroundAudioDuckingDb: -10` or `-8` for lighter ducking. `0` disables it. Ducking ramps last at most 120 ms.
- After timing locks, place `sfxCues: [{ assetId, frame, volume, durationSec }]` at project-frame offsets. `startFrame` is an input alias for `frame`. Set `enableCompositionAudio: true` only when including Remotion audio.
- Target **-14 LUFS** integrated and **-1.5 dBTP** maximum at 48 kHz. Call `render_media(action="final", projectId, ensureAudioTrack=true, normalizeLoudness=true)`, then `qc_and_report(action="verify_qc", projectId, requireAudio=true)`. Check `probe.hasAudio`, `silentRatio` and the contact sheet. Measure with `ffmpeg -i final.mp4 -vn -af ebur128=peak=true -f null -`.

Read `references/beat-sync-and-sfx-craft.md` for high-frequency restraint, cinematic SFX patterns, dual-offset SFX pinning, and beat roles.
