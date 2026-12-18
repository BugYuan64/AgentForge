# Beat Sync and SFX Craft

## High-frequency restraint

- Treat metallic or chime accents as punctuation, not wallpaper: at most 3 hero moments per film.
- Keep non-accent energy in the 8-16 kHz band at least 6 dB lower than the hero accent. A bright crackle or cymbal tail competing with a hero chime dulls the whole mix.
- For numeric or stat beats, prefer a low-end kick, tom, or clap and let the on-screen number carry the high-frequency clarity. Do not stamp every count with an identical ding.
- Alternate samples and reduce gain on rapid sequences (`A > A > B` or descending gain) so the ear hears rhythm rather than a machine-gun repeat. Trim long tails that spill into the next beat.
- A useful cinematic cadence is `riser -> impact -> sparkle`: the riser anticipates, the impact marks the change, and the sparkle is a short, low-level reward.

## Pin critical cues with offsets

Account for two offsets when a cue is meant to land on an exact visual frame:

1. The source file's own peak lag (the hit is later than the file start).
2. AAC encoder priming/delay, roughly 2048 samples (about 43 ms at 48 kHz).

Place the cue earlier by the sum of the measured source lag and the encoder offset only after checking the encoded render. Never invent a frame offset from the nominal file name.

## Beat-sync discipline

- Split roles: kick or tom marks the downbeat, snare/clap marks the backbeat, hi-hat carries subdivision. Do not use one full mix to cover every role.
- Full-frame beat slams should be rare: at most 3 per film, spaced at least 16 beats apart. Let smaller gain changes and camera motion carry the other beats.
- Lock narration and subtitles first, then align musical downbeats and SFX. A precise SFX on a misaligned voice track is still a bad cut.

All loudness decisions must end at **-14 LUFS** integrated and **-1.5 dBTP** true peak at 48 kHz.