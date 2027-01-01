# Hand-Drawn Ink Atlas, Paper Grain & Pose Timing

## 1. Line-Weight Consistency & Paper Surface
- Author foreground interactive actors with crisp `2.5–3.5 px` warm charcoal/sepia ink (`#1F1A17`, never harsh `#000000`) and keep background ink at `1–1.5 px` with reduced opacity (`0.45–0.65`) for natural figure-ground depth.
- Layer a subtle tileable paper-tooth grain overlay (`multiply` at `8–14%` opacity) anchored in screen/canvas space so scrolling never swims with distracting high-frequency noise.

## 2. Expressive On-Twos Timing & Anticipation
- Step character pose animations on twos (`12–15 fps` sprite/keyframe cadence) over smooth `60 Hz` camera parallax and physics motion so the hand-drawn craft reads deliberately without hurting input latency.
- Reserve `2–4` anticipation frames before jumps/dashes/swings and clear contact-pose smears that align tightly with actual active hitboxes.

## 3. Readability Proof
- Inspect neutral idle, peak anticipation, active contact (with `debugCollisions` / hitbox overlay), and HUD overlay states via `game_verify(check="capture_sheet")` and `motion-strip.png`.
