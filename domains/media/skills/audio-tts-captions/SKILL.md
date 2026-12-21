---
name: audio-tts-captions
description: Audio workflow for local CC0 presets, neural TTS, faster-whisper captions, synchronized timelines, ducking, and loudness QC.
---

# Audio, TTS, Captions, and SFX

Open [Narrated cinema mix craft](references/narrated-cinema-mix-craft.md) with `read_skill({ skillId: "audio-tts-captions", relativePath: "references/narrated-cinema-mix-craft.md" })` when planning or reviewing this track.

Use this skill when narration, captions, music, effects, or final loudness is part of the video.

## Language / 语言

Respond in the user's conversation language, preserve approved names and claims, and respect no-text language constraints. Verify captions and subtitles against the actual rendered words, punctuation, and glyphs instead of assuming ASR or TTS preserved them.

## Select and analyze audio

Search the 69 built-in CC0-1.0 presets in `domains/media/presets/audio/` with `search_resource_library({ source: "audio", category, query })` or `videocreator://audio-presets`. Try `bgm` or `sfx` first. Check `durationSec`, `loopable`, `creator`, `sourceUrl` and `license`, then audition loop seams.

Use `import_library_asset({ projectId, source: "audio", itemId, assetId })` for presets or `import_asset` with `kind: "audio"` for supplied tracks. Use `sox` on a copy for offline trim, gain, EQ or resampling. Run `analyze_audio_track` and listen around `beatFrames`, `dropFrames` and `silenceRanges` before placing cuts.

## Choose `timingMode`

- `narration` follows the spoken duration measured with `ffprobe` plus `paddingSec`. Browse `videocreator://tts-voices`, set per-shot `voiceConfig` and bind recorded narration with `audioAssetId` where applicable.
- `music_beats` uses the music grid. Choose `snapToBeats` for beat alignment, then check the resulting boundaries against speech and intended pauses. For music-only edits, time `subtitleCues` without narration.
- `manual` preserves authored durations. Leave `snapToBeats` off for fixed cuts and check that every spoken line fits.

## Voiceover and captions

Lock `narrationText` or `subtitle` before `sync_audio_timeline({ projectId, ttsToolId, voice, paddingSec, generateCaptions: true })`. Omit `ttsToolId` for a deterministic draft or CI run. Recheck durations after alignment.

Use `generateSubtitleCues: true` for shot-local single-line cues. Edge can supply WebVTT phrase timings and a local CLI such as `kokoro-local` can supply a JSON sidecar. Missing timings use a duration-based estimate. For word timing, use registered `asr-whisper` via `python domains/media/tools/asr_transcribe.py -i <narration.wav> -o <captions.json> --model base`.

For `cinema_clean`, use `fontFamily: "serif"` when the world calls for it. Map `[tone:word]` through `emphasisGradients` or `emphasisPalette`, and tune `strokeWidth` and `baseColor` for the plate. Check the spoken and rendered words, CJK line fit, and cue gaps at cuts.

## Mix and verify

- Arrange `musicTracks` for changes of score. Use `audioDuckingCues` for timed reductions, such as a `-42 dB` pause before a drop. Listen for bleed from overlapping beds.
- For a single bed, set `backgroundAudioAssetId`, start `backgroundAudioVolume` around `0.14–0.22` and use `backgroundAudioLoop: false` for one play. Use `backgroundAudioDuckingDb: -10` or `-8` for lighter ducking. `0` disables it. Ducking ramps last at most 120 ms.
- After timing locks, place `sfxCues: [{ assetId, frame, volume, durationSec }]` at project-frame offsets. `startFrame` is an input alias for `frame`. Set `enableCompositionAudio: true` only when including Remotion audio.
- Target **-14 LUFS** integrated and **-1.5 dBTP** maximum at 48 kHz. Call `render_final({ projectId, ensureAudioTrack: true, normalizeLoudness: true })`, then `verify_qc({ projectId, requireAudio: true })`. Check `probe.hasAudio`, `silentRatio` and the contact sheet. Measure with `ffmpeg -i final.mp4 -vn -af ebur128=peak=true -f null -`.

Read `references/beat-sync-and-sfx-craft.md` for high-frequency restraint, cinematic SFX patterns, dual-offset SFX pinning, and beat roles.
