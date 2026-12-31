---
name: style-craft-stopmotion-hybrid
description: >-
  Direct handmade stop motion from static material sheets and deterministic Remotion code. Use 24 fps on twos or threes, plan three layers of movement and review every exposure for registration and texture continuity.
domain: video
domains: [video, media]
kind: style
targetRoles: [director, worker, visual_reviewer]
loadPolicy: on_demand
styleKeywords: ["stop-motion craft", "handmade stop-motion", "claymation", "定格动画", "手作定格", "粘土定格"]
---

# Craft Stop-Motion Hybrid · 手作定格

Static image sheets capture real surface detail. Deterministic Remotion code exposes the same registered parts frame by frame on twos or threes. Keep the requested language, approved copy and any text-free treatment.

Use this style for handmade character shorts, tabletop toy stories, tactile product reveals and miniature sets with repeated props. Poor fits include continuous high-speed camera flights, photoreal lip sync and wall-to-wall voiceover.

## Read by task

Use `media_catalog({ action: "read_skill", skillId: "style-craft-stopmotion-hybrid", relativePath })` with the linked path.

| Decision | Reference |
| --- | --- |
| Choose among eight materials, register poses and bind assets | [Material profiles and sheets](references/material-profiles-and-sheets.md) |
| Exposure timing, three-layer motion table, sound and contact sheets | [Directing and QC](references/stopmotion-directing-and-qc.md) |

## MCP workflow

1. Check `media_env(action="registry")`. Use `reference_manage(action="import")` for supplied material samples and prop sheets. If new stills are needed, choose an `enabled: true` image provider. Review the sheets together with `reference_manage({ action: "sheet", projectId })`. Match scale, pivot, texture and light for each `view`.
2. Read this skill and the relevant references before saving `fps: 24` and the shots with `storyboard_manage(action="replace")`. Apply shared material and lighting rules through `styleBible`, the sampled palette through `themeOverrides`, camera, exposure and sound cues through `shot.notes`, and recurring props, wear and repairs through `continuityProps`. Set `place` to the physical set and `view` to the camera position and sightline.
3. For `code_motion`, author pure procedural stepped stop-motion (`stepOnFrames`, procedural paper/felt textures via `createProceduralTexturePattern`, and `LayeredDepthCanvas`) with `visualDriver: "code_motion"`; for `diffusion_cinema`, bind approved `referenceId` anchors with `visualDriver: "diffusion_i2v"` / `"diffusion_first_last"`. Record subject, follow-through and environmental response in `layerPlan` and check `prompt_manage({ action: "compile_storyboard", projectId })` for the intended actions and routing.
4. Use `reference_manage(action="promote")` and `shot_code(action="write_shot")` to animate registered cells. Sample the contact shadow and the part at the same stepped frame. Keep the source texture fixed between poses.
5. Apply the narration cap and silence window after `audio_manage(action="sync_timeline")`, then align a single effect to the visible release.
6. Use `render_media(action="still")` to build labeled contact sheets covering every frame. Fix the earliest bad exposure and recheck adjacent frames and cuts. After `render_media(action="final")`, run `qc_and_report({ action: "verify_qc", projectId, sampleMode: "even" })` and inspect the 3×2 sheet with `qc_and_report(action="keyframes")`.

## Attribution

VideoCreator original clean-room specification, MIT License.

VideoCreator original clean-room specification (MIT)
