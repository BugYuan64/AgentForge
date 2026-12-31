# Hook and pacing formula

Write the question the audience should ask and the last image that answers it. Work backward from that image to the evidence needed along the way.

## Six-second Cold Open

Use 3–5 rapid beats before the title, date card or setup. Give each beat one readable action. In this fictional floodgate story, the mystery is why a broken token is still on display.

| Time | Picture | What the viewer learns |
| --- | --- | --- |
| 0–1s | A museum light catches a brass token. | Someone preserved it. |
| 1–2.5s | A triangular bite interrupts the rim. | It took a blow. |
| 2.5–4s | Match the curve to a jammed gate wheel in rising water. | A mechanism failed. |
| 4–6s | A keeper brings the intact token toward the gears. Cut before contact. | The keeper has a risky plan. |

Play the first six seconds muted. If the stakes depend on an explanatory paragraph, move the threat closer to the opening frame. Let the title follow the question.

## Choose the clock

### Pure music and short captions

- Set `timingMode: "music_beats"`. Mark the strongest `beatFrames` for new information and save `dropFrames` for changes with consequences.
- Leave narration empty. Place each short `subtitleCues` entry where its subject is visible. Use an optional `kicker` for context such as “East gate”.
- Give the reader a stable interval after the reveal. Remove a word or skip a beat if a caption competes with the next clue.

### Documentary narration

- Set `timingMode: "narration"` and select `voiceConfig` per shot. Give each short sentence one claim that the image can support.
- Put the important noun near the reveal. For example, “The wheel had lost a tooth.” Cut to the gap as the voice reaches “tooth”.
- Run `audio_manage(action="sync_timeline")`, listen for pauses and recheck cut points. Shorten the sentence if the next shot arrives before its meaning is clear.

Use `timingMode: "manual"` when an approved edit fixes the boundaries. Check the scheduled words and music against those frames.

## Rotate scale with purpose

Aim for 2–4s per shot on average. A 90s film can spend 6s on four hook shots and 84s on 28 three-second shots. Keep the total within 120 shots.

Try `extreme_wide -> medium -> closeup -> extreme_closeup -> top_down` as a starting sequence.

| `shotScale` | Question answered |
| --- | --- |
| `extreme_wide` | How close is the water to the village? |
| `medium` | Who can reach the wheel? |
| `closeup` | What does the keeper carry? |
| `extreme_closeup` | Where is the missing tooth? |
| `top_down` | How could the token bridge the gap? |

Default to a hard `cut` on a gesture, gaze or matched outline. Repeated fades slow the exchange of clues. Use `whip_pan` only when the incoming movement continues the outgoing direction.
Flag a static scale held over 6s. Keep it if suspense needs the time, or cut to the detail that changes the viewer’s understanding.
