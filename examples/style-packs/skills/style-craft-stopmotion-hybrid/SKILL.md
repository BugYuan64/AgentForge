---
name: style-craft-stopmotion-hybrid
description: >-
  Direct handmade stop motion from static material sheets and deterministic Remotion code. Use 24 fps on twos or threes, plan three layers of movement and review every exposure for registration and texture continuity.
---

# Craft Stop-Motion Hybrid · 手作定格

Use stills to capture fingerprints, chipped enamel or the twist of a yarn loop. Use code to decide exactly which pose appears on each frame. Keep the requested language, approved copy and any text-free treatment.

## Read by task

Use `read_skill({ skillId: "style-craft-stopmotion-hybrid", relativePath })` with the linked path.

| Decision | Reference |
| --- | --- |
| Choose among eight materials, register poses and bind assets | [Material profiles and sheets](references/material-profiles-and-sheets.md) |
| Exposure timing, three-layer motion table, sound and contact sheets | [Directing and QC](references/stopmotion-directing-and-qc.md) |

## MCP workflow

1. Check `get_plugin_registry`. Use `import_reference` for supplied material samples and prop sheets. If new stills are needed, choose an `enabled: true` image provider. Review the sheets together with `render_reference_sheet({ projectId })`. Match scale, pivot, texture and light for each `view`.
2. Save `stylePackId: "craft-stopmotion-hybrid"`, `fps: 24` and the shots with `update_storyboard`. Set `place` to the physical set and `view` to the camera position and sightline. **No zoom cuts.** Keep the action in one shot when only the crop changes. A cut needs a real change of `place` or `view`.
3. Set `visualDriver: "plate_animated"` and `referenceId` for the sheet-based shot. Record subject, follow-through and environmental response in `layerPlan` and time each in a three-layer motion table. Check `compile_storyboard_prompts({ projectId })` for the intended actions and routing.
4. Use `promote_reference_to_asset` and `write_custom_shot` to animate registered cells. Expose on twos (12 poses/s) or on threes (8 poses/s) at 24 fps. Sample the contact shadow and the part at the same stepped frame. Keep the source texture fixed between poses.
5. After `sync_audio_timeline`, measure spoken intervals against the full running time. Limit narration to **≤60%**. Leave **6–12 silent frames** before the twist, then align a single effect to the release.
6. Use `render_shot_still` to build labeled contact sheets covering every frame. Fix the earliest bad exposure and recheck adjacent frames and cuts. After `render_final`, run `verify_qc({ projectId, sampleMode: "even" })` and inspect the 3×2 sheet with `get_keyframes`.

VideoCreator original clean-room specification, MIT License.
