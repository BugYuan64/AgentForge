# Silence and climax rhythm

Plan one or two `freeze -> silence -> drop` peaks. Pick the irreversible action first. In the floodgate story the gear bites the brass token, the wheel turns and the water recedes.
If there are two peaks, give the first a shorter pause and save the full release for the decision that resolves the conflict.

## Find the impact frame

1. Import the score and run `audio_manage(action="analyze")`. Audition candidate `dropFrames` against nearby `beatFrames` and `silenceRanges`.
2. Arrange `musicTracks` and account for trims, offsets and repeats. Map the chosen downbeat to a project frame `D` and confirm it by ear.
3. Lock the edit and narration. Work backward 1.5–3s from `D` for the quiet interval. Use an existing rest when it already creates enough space.
4. Choose the first visible contact as the sync point. Allow the approach to play before the pause and the consequence to play after the hit.

## Stage a two-second pause

At 30 fps with impact on project frame 900, the quiet interval occupies frames 840–899. Recompute its length as `round(seconds × fps)` for another frame rate.

| Project frames | Picture | Sound |
| --- | --- | --- |
| 825–839 | Tighten on the missing tooth as the token approaches. | Finish the spoken sentence and let the last mechanical click decay. |
| 840–899 | Use `SpotlightFreeze` to isolate the token just short of contact. | Reduce the score by `-42 dB` through `audioDuckingCues` and leave space for room tone. |
| 900 | Release the hold with a brief `flash_cut` on the bite. | Restore the downbeat and place the metal strike on this frame. |
| 901 onward | Show the missing wedge, then the moving wheel. | Let the strike decay before bringing up the rush of water. |

A `-42 dB` reduction can leave audible music. Listen to the full mix for other beds, speech, effect tails or loops that fill the pause. Adjust the cue edges if the reduction clicks or masks the downbeat.

## Pin the effects

- Place the strike in `sfxCues` at the project frame of contact. Trim leading silence or start the clip early so its transient lands on `D`.
- Check the frame before contact, the hit and the first frame of motion. Keep the contact point readable through the flash.
- If the bass already supplies the impact, choose a short metallic detail. Leave the next beat clear for the consequence.
- Recheck cue positions after changes to voice timing, track offsets or shot lengths. Play across the full pause at normal speed.

## Close with a reality callback

Return to the present with `beatIntent: "payoff"`. Repeat the museum framing from the cold open, then reveal the matching gap in the wheel beside the damaged token.
Let one familiar sound, such as the wheel click, connect past and present. Give the audience time to recognize the notch before the final cut.
For documentary work, use a verified present-day object, location or record. Identify reconstructed evidence clearly.

## Review the encoded sequence

Listen once without the picture for a distinct quiet interval and a clean return. Watch muted for anticipation, contact and consequence.
Play both together to confirm the drop lands on the action and the callback resolves the opening question. Inspect the final second for a clipped decay or an unreadable closing caption.
