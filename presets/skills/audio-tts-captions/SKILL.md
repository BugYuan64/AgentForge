---
name: audio-tts-captions
description: End-to-end audio, neural voiceover TTS (edge-tts / openai-tts), local faster-whisper word-level ASR captions (@remotion/captions), and royalty-free presets/audio SFX/BGM workflow in VideoCreator.
---

# Audio, Voiceover TTS, Word-Level Captions & SFX/BGM SOP

Use this skill whenever a video needs voiceover narration, word-level animated captions, sound effects (SFX), or background music (BGM) in VideoCreator.

## 1. Find and Import Audio

Browse all 69 CC0-1.0 presets via `videocreator://audio-presets` or `presets/audio/catalog.json`.

- `music/` contains 18 tracks from OpenGameArt and the guzheng performance `karst-mountains` by neolein from Freesound (69.6–118.2 seconds across all 19 tracks). KiluaBoy labels the 76.8-second *Sunset Walk* as a loop. Audition the seam before repeating a track.
- `foley/` contains 20 Freesound field recordings of paper, keyboards, footsteps, rain, wind and glass. All 21 Freesound entries use the platform's high-quality MP3 previews. Their `sourceUrl` fields point to the original sound pages.
- The original 30 synthesized WAVs include 24 effects in `sfx/` (e.g. `ui-click`, `whoosh-fast`) and 6 short loops in `bgm/` (e.g. `tech-pulse-120bpm`, `editorial-ambient-96bpm`).

Search with `search_resource_library({ source: "audio", category: "bgm", query: "lofi" })`. For effects, use `category: "sfx"` and a query such as `keyboard`. Pass `itemId` to inspect the selected track's `durationSec`, `loopable`, `creator`, `sourceUrl` and `license`. The catalog links to the [CC0 terms](https://creativecommons.org/publicdomain/zero/1.0/).

Call `import_library_asset({ projectId, source: "audio", itemId: "lofi-again", assetId: "music" })` and use the returned `asset.id` in the storyboard. For offline trimming, gain, EQ or resampling, use the registered `sox` command on a copy, then call `import_asset({ projectId, sourcePath, kind: "audio" })` on the result.

## 2. Voiceover TTS & Frame-Accurate Timeline Sync
Call `sync_audio_timeline` after locking narration copy (`narrationText` or `subtitle`):
- **Real neural voiceover (default local)**: `sync_audio_timeline({ projectId, ttsToolId: "edge-tts", voice: "zh-CN-XiaoxiaoNeural", paddingSec: 0.25 })` (or `"en-US-AriaNeural"` / `"zh-CN-YunxiNeural"`).
- **Cloud OpenAI-compatible TTS**: enable `openai-tts` in `tools` + `.env` (`VIDEOCREATOR_TTS_*`) and pass `ttsToolId: "openai-tts"`.
- **Offline fast draft / CI**: omit `ttsToolId` (uses `"deterministic"` synthetic audio).
- Every shot's `durationInFrames` is automatically aligned to `ceil((audioDuration + paddingSec) * fps)` using `ffprobe`.

## 3. Local Word-Level ASR Captions (`faster-whisper` -> `@remotion/captions`)
When animated word-by-word captions are needed for narrated audio:
1. Run the registered `asr-whisper` tool slot:
   ```powershell
   python video/tools/asr_transcribe.py -i <narration.wav> -o <captions.json> --model base
   ```
2. Output JSON follows `@remotion/captions` (`captions: [{ text, startMs, endMs, timestampMs, confidence }]`).
3. Pair with `@remotion/captions` (`createTikTokStyleCaptions`) and `@remotion/media-utils` (`useAudioData` / `visualizeAudio`) inside a custom shot (`shots/<id>.tsx`).

## 4. Mix and Verify the Final Render

Edit the full storyboard with `update_storyboard` using the imported asset IDs.

- Set `backgroundAudioAssetId: "music"` and start with `backgroundAudioVolume` between `0.14` and `0.22`. Set `backgroundAudioLoop: false` for a single play. Looping defaults to `true`.
- Assign narration to each shot's `audioAssetId`. FFmpeg lowers the music during each narration clip, up to the shot boundary, with ramps of up to 120 ms. `backgroundAudioDuckingDb` defaults to `-10`. Use `-8` for an 8 dB reduction or `0` to disable ducking.
- After importing a keyboard effect as `keys`, place it on the project timeline with `sfxCues: [{ assetId: "keys", frame: 50, volume: 0.4, durationSec: 0.25 }]`. Set `enableCompositionAudio: true` to include Remotion audio as well.
- Call `render_final({ projectId, ensureAudioTrack: true, normalizeLoudness: true })`. FFmpeg measures the mix after ducking, then applies a second `loudnorm` pass targeting −14 LUFS integrated and −1.5 dBTP at 48 kHz.
- Run `verify_qc({ projectId, requireAudio: true })`. Check `probe.hasAudio`, review `silentRatio` and inspect the contact sheet. Measure the encoded audio with `ffmpeg -i final.mp4 -vn -af ebur128=peak=true -f null -`.
