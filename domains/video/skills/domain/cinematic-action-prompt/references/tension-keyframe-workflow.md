# Tension Keyframe and Hybrid I2V Workflow

Use this two-stage discipline for action shots where pose, perspective, and climax timing must stay readable. Load with `media_catalog({ action: "read_skill", skillId: "cinematic-action-prompt", relativePath: "references/tension-keyframe-workflow.md" })`.

## Stage 1 — Tension keyframe first

1. Decide the climax composition before animation: camera height/angle, subject scale, dominant diagonal, contact point, light direction, and negative space for motion. Choose the `styleSkin`, `impactMacro`, and `safetyProtocolId`.
2. Write one concrete keyframe prompt for `reference_manage(action="generate")` and render a still. Include the action apex pose, clothing/armor/costume details, object material and color, ground/scene landmarks, horizon, and light direction. Show strain through lean, torque, grip, fabric tension, and displaced debris—not a flat neutral pose.
3. Inspect the still: face/hand/prop count, grounded feet, clear silhouette, readable perspective, accumulated damage, and absence of unbound glow. Iterate the still before spending time on video.
4. Set `referenceImages` with `role: "tension_keyframe"` for the approved still. Use `identity_truth` separately for the character/product and `style_reference` for the visual skin; never combine their jobs. Keep at most eight entries and report what was dropped.

## De-index for limited-reference models

When the target model has `first_last_frame`, `single_i2v`, or `image_t2i` mode and no full multi-reference indexing, do not leave bare labels such as `图3` or "use reference 2" in the prompt. Replace each index with concrete words: `the scarred steel pauldron, matte black, chipped at the left edge`, `the red-clay floor cracked toward camera`, or `the blue-gray storm light from screen left`. Keep references attached for model conditioning, but make the text understandable by itself.

## Run or hold the keyframe

- For a still-only path (`image_t2i`), use the keyframe to produce a poster/frame; do not claim video motion.
- For `first_last_frame`, animate from an action-start anchor to the approved tension keyframe at the apex, then to the next beat if a later anchor exists.
- For `full_ref`, supply the approved keyframe plus identity/style/end-frame references with explicit roles; the keyframe is the composition anchor, not a replacement for character truth.

## Stage 2 — Fixed-camera fast → slow → fast I2V (2s or 3s)

Use a fixed camera or a camera anchored to the keyframe; let motion change speed, not viewpoint.

- **Frame 0 (start fast):** enter from a non-frozen frame already in motion—dust, fabric, a weapon arc, a planted foot, or a body launch across the frame. The opening frame must show force and direction; it is never a static empty pose held for a second.
- **Tension apex (slow):** approach the approved keyframe composition and drop to a micro-moving slow-mo. Keep `1.0–1.5 Hz` micro-breath, cloth or debris drift, and about a `0.25`-frame camera lag. The apex is the keyframe image plus living micro-motion, not a frozen still.
- **Exit (fast):** burst out through impact recoil, debris, mist, flash, dust, or a directional wipe. Motion should end on a live frame with an implied next shot; do not freeze or settle to rest for the final second.
- Map the pattern through `tensionI2vPatternId` and `segments[].cameraRule` so the compiler describes the speed changes, keyframe hold, and exit. Set `targetModelMode` honestly to the model actually used.

## Segment example sequence

For a 3s shot, use three readable phases: `0.0–1.0s` fast entry and wind-up, `1.0–2.2s` slow-mo tension apex around the keyframe, `2.2–3.0s` fast exit burst or wipe. For 2s, compress to `0.0–0.6s`, `0.6–1.5s`, `1.5–2.0s`. Adjust boundaries to the actual cut but keep all three phases and never let the apex stall into a dead frame. Give each segment its own `impactMacro` and `environmentFeedback`; carry debris and damage across the boundaries.

## Cross-model degradation and code hybrid

- **Full-reference video model:** keep `identity_truth`, `style_reference`, and `tension_keyframe` as distinct roles; report any dropped reference. Expect best identity/style stability, but still inspect frame-0 motion and apex legibility.
- **First-last-frame model (for example Kling 4.5):** supply a character turnaround and a target end frame where supported, with a concrete prompt for the action between them. State the start pose, target endpoint, speed phases, and exit direction in plain words; do not rely on a bare "reference 3" label. Use the turnaround only for identity, not as a second story beat.
- **Single-image I2V / image T2I:** use the tension keyframe as the sole composition anchor and de-index the prompt into material, anatomy, lighting, and action wording. Accept reduced identity fidelity and verify limbs, props, and feet more strictly.
- **Diffusion unavailable:** fall back to Remotion `video_clip` or custom TSX motion: build a short moving clip/component from the approved keyframes, export or capture stills with `render_media(action="still")`, and iterate timing at low cost. Keep the same camera and speed phases; do not pretend a static keyframe is a finished video.
- **Tool boundary:** use `reference_manage(action="generate")` and `reference_manage(action="import")` for approved stills/anchors, `reference_manage(action="compare")` for visual evidence, `render_media(action="still")` for quick checks, and `render_media(action="final")` plus `qc_and_report(action="verify_qc")` only when a project video is actually rendered. If a required tool or model is unavailable, report the downgrade and deliver the compiled prompt/keyframe plan instead of claiming a render.