# Narrated cinema mix craft

## Route the voice and check the timing source

| Route | Selection | Timing evidence |
| --- | --- | --- |
| Cloud Edge | `ttsToolId: "edge-tts"`, choose a voice from `videocreator://tts-voices`; audition `rate` and `pitch`. | Native WebVTT phrases when available. |
| OpenAI-compatible cloud | `ttsToolId: "openai-tts"` or an enabled compatible slot. Use `speed` and, on models/slots that support it, `instructions`. | Check measured audio duration. Use estimated phrase timing or align a transcript when tight synchronization matters. |
| Offline Kokoro | Select a ready local `kokoro-local` CLI slot with `voice: "zh-female-warm"` or `"zh-male-steady"` as supported by its wrapper. Check the registry for the actual slot and command. | Use the native phrase sidecar when the wrapper supplies it. |

For a local CLI slot, bind the WAV target via `{{output}}` and the optional sidecar target via `{{captionsOutput}}` in its configured args. The sidecar is JSON of the form `{ "captions": [{ "text": "真理", "startMs": 0, "endMs": 420, "timestampMs": 210, "confidence": null }] }`. Timings are shot-local milliseconds. Check that the selected wrapper writes phrase timings against the same WAV; absent or invalid sidecars trigger estimated timing.

Use shot-level `voiceConfig` to override the default voice or route. Audition proper names, numbers and difficult glyphs before synthesizing the full film. The deterministic provider is suitable for timing drafts and CI.

## Build and align single-line cues

```js
const subtitleStyle = {
  mode: "cinema_clean", fontFamily: "serif", position: "bottom",
  baseColor: "#F8F4EC", strokeWidth: 0.8, strokeColor: "#211C1A",
  emphasisGradients: {
    truth: ["#FFE7A0", "#FFBF69"],
    lie: ["#B5E4FF", "#9AA6FC"],
  },
};
```

Store the style on the storyboard. Set `narrationText` to the approved read and use markup such as `[truth:真理]与[lie:谎言]` in matching subtitle copy. Markup is stripped for speech. Keep tones stable across shots and check both endpoints of each gradient against the plate.

```js
audio_manage({ action: "sync_timeline", projectId, ttsToolId: "edge-tts", voice: "zh-CN-YunxiNeural",
  generateCaptions: true, generateSubtitleCues: true, maxCueChars: 14 })
```

- `subtitleCues` are shot-local frame intervals; `captionAssetId` binds a separate timed-caption asset. Review cue onset against the audible phrase and leave quiet gaps clear.
- `maxCueChars` controls the split target. Inspect the longest actual line and shorten wording or split at a meaningful pause where a line wraps. Keep the 1080p subtitle area `y = 855..1080` free of foreground detail.
- `generateSubtitleCues` preserves existing cues by default. Use `overwriteSubtitleCues: true` only for intentional regeneration and inspect the new cues. Check reused audio assets match the current narration.
- Use `timingMode: "narration"` for voice-driven durations. When using `manual` or snapping `music_beats`, verify the full phrase fits and survives transitions. Avoid showing a punch line before the narrator reaches it.

## Shape the music and SFX around the voice

1. Import an audio asset and call `audio_manage({ action: "analyze", projectId, assetId, fps })`. Audition `beatFrames`, `dropFrames` and `silenceRanges`; convert asset-local beats to project position using the music track’s `startFrame` and any loop placement.
2. Cut to matching beats or supply suitable project-frame `beatFrames` with `snapToBeats: true` when aligning. Recheck shot boundaries, subtitle cues and existing SFX after any duration change.
3. Set `musicTracks` for changes of bed. Stage silence before a drop with `audioDuckingCues: [{ startFrame, endFrame, gainDb: -42 }]` as a starting point. Listen for bleed, overlapping beds and audible ramp tails. For exact silence, edit track placement or use a prepared asset with the gap.
4. Place `sfxCues: [{ assetId, frame, volume, durationSec }]` at project-frame offsets after timing lock. `startFrame` is accepted on input as an alias when `frame` is omitted. Confirm impacts occur at contact and keep them clear of consonants.
5. Audition the narration solo, then through the full mix. Check intelligibility on small speakers and confirm required pauses survive the effects and music.

## Master and inspect the export

```js
render_media({ action: "final", projectId, ensureAudioTrack: true, normalizeLoudness: true })
qc_and_report({ action: "verify_qc", projectId, requireAudio: true })
```

Measure the delivered mix with `ffmpeg -i final.mp4 -vn -af ebur128=peak=true -f null -`. Target **-14 LUFS integrated** and **-1.5 dBTP maximum** at 48 kHz. Inspect `probe.hasAudio`, `silentRatio`, the contact sheet and actual playback. Check the loudest hit, a dialogue-only passage and the silence before the drop.

Open the beat and SFX guide with `media_catalog({ action: "read_skill", skillId: "audio-tts-captions", relativePath: "references/beat-sync-and-sfx-craft.md" })` for longer music-led edits.

- If the voice lands late, inspect the alignment source first. Adjust shot-local cue frames against the WAV and keep project-frame SFX anchored to the edited sequence.
- If the measured master misses target, check track overlap and boost or reduce the source mix before remastering. Measure the delivered encode again.
