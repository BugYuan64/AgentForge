# Pixel Viewport, Integer Scaling & Hit Feedback Craft

## 1. Viewport & Pixel Integrity
- Prototype at an integer-friendly base viewport (`320×180`, `480×270`, or `270×480` portrait for mobile).
- **Godot 4**: set `display/window/stretch/mode="viewport"`, `display/window/stretch/scale_mode="integer"`, and `rendering/textures/canvas_textures/default_texture_filter=0` (Nearest). Keep physics in sub-pixel `CharacterBody2D` coordinates while snapping visual sprites cleanly to integer pixels on draw.
- **Web/H5 Canvas 2D**: render into an offscreen integer buffer and blit with `ctx.imageSmoothingEnabled = false` and CSS `image-rendering: pixelated`; cap DPR cleanly without blurry fractional scaling.

## 2. Value Hierarchy & Grayscale Readability
- Separate 3 tonal bands: background (`15–35%` luma, low saturation), interactive ground/props (`40–60%`), player/hazards/pickups (`75–98%` + distinct silhouette and 1 px dark outline).
- Every active hazard and projectile must remain distinguishable under grayscale conversion—never rely on red-vs-green hue alone.

## 3. Tactile Hitstop, Flash & Input Buffer
- Apply `2–3` frames (`33–50 ms`) of local hitstop on impact without freezing pause/retry inputs.
- Pair hitstop with a `1–2` frame white/amber contact flash (`hit_flash_2d.gdshader` or Canvas `globalCompositeOperation = "lighter"`), bounded camera micro-shake (`<= 6 px`, disabled under reduced motion), and `100 ms` input buffering.
- Verify with `game_verify(check="capture_sheet")` (using simultaneous `timeline` chords + `includeHitboxOverlay: true`) at the smallest supported viewport.
