# HD-2D sprite depth and lighting

## Logical canvas and planes

Build the shared renderer and sprite poses in `shots/_shared/<world>.tsx`. Let each shot pass its camera path, palette act, and pose cues. At 1920 × 1080 use a 480 × 270 logical canvas and a 4× display blit. Keep camera curves continuous and round to logical pixels after projection with `Math.round(worldX - cameraX * factor)`. Set `imageSmoothingEnabled = false` on the logical and display contexts for the final composite.

| Back-to-front pass | Example factor | Visible motion |
| --- | --- | --- |
| Distant skyline and weather sky | 0.15 | Slow drift during the camera move, with dithered mist behind the skyline. |
| Architecture and practicals | 0.45 | Lamp housings, window light, and wall edges reveal depth during a lateral truck. |
| Hero stage | 1.00 | Ground, sprite, contact shadow, and reflection share the same projection. |
| Foreground weather and occluders | 1.25 | A near railing crosses faster than the hero, with a clear opening during the acting beat. |

Stage a lateral truck for the reveal and shorten its travel as the acting beat lands. Carry horizon, screen direction, and the practical light's position across the cut. Keep the face and hands visible when near planes cross their sightline.

## Sprite contacts and acting

- Use the planted foot as the pose origin. Store integer offsets for the torso, head, hands, and props relative to that origin. When the body moves, key the world position so the planted foot stays on the same ground coordinate until weight transfers. Draw the contact shadow at that projection. For puddle reflections, flip the projected silhouette about the waterline, clip to the puddle, and displace rows by 0–1 logical pixels.
- For a `breath_hold`, stagger a weight shift, head turn, and umbrella tilt across separate beats. Quantize sprite pose changes from `frame` and fps. Use `useAudioEnergy()` to modulate a halo or a ripple while retaining the pose and foot timing. Seed weather from stable indices so an isolated frame matches playback.

## Practical lights and final blit

- Lock a 16–32 color ramp per act in `worldEngineSpec`. Use the lamp-facing rim and a cool shadow ramp to keep the silhouette readable. Index this Bayer matrix by world pixel for scenery or by sprite-local pixel for clothing. Between adjacent ramp colors, select the brighter one when the fractional ramp position exceeds `(cell + 0.5) / 16`.

  ```text
   0  8  2 10
  12  4 14  6
   3 11  1  9
  15  7 13  5
  ```

- Draw practical glow in a 120 × 68 offscreen buffer. Composite it onto the logical buffer with `globalCompositeOperation = "screen"` at the relevant depth. Place the foreground silhouette over any glow it occludes, then reset to `source-over` before the final nearest-neighbor blit. Limit bloom so the lamp core, subject rim, and contact shadow remain distinct.
- At 1080p, place pure-black 120 px bars over the top and bottom of the blit. Set `storyboard.lyricStylePreset = "cinema_letterbox"` for synced lyrics in the lower bar. Keep title typography to opening or closing beats and check `firstReadableFrame <= 12`.

Sample the first and last frame of a truck, the planted pose, the nearest occlusion, and peak bloom. Inspect each still at delivery size for integer edges, stable dither, clear contacts, and clean bars. Play the cut at delivery speed to check that the depth planes track the camera and the acting cue reads against the weather.
