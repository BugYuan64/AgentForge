---
name: diffusion-video-pipeline
description: >-
  Route VideoCreator video-diffusion shots through enabled videoProviders such as kling-cli or comfyui-video-mcp. Plan keyframes, review drafts, import verified clips and animate a still plate when video generation is unavailable.
---

# Diffusion Video Pipeline · 扩散视频

Use this built-in skill for the `video-diffusion` adapter and `video_diffusion` style packs. Keep titles, captions and brand lettering in a programmatic overlay. Follow the requested language and preserve approved wording.

## Provider selection

Call `get_plugin_registry({ detail: "full" })`. Built-in `videoProviders` default to `enabled: false`, including `kling-cli` and `comfyui-video-mcp`. Select only providers with `enabled: true`. Verify availability, region, modes, duration and reference support for the shot. Check `imageProviders` independently for stills.

Never auto-enable a provider. Only after explicit user approval for that provider and change, call `configure_plugins` with the selected entry, `userApprovedEnableToggle: true` and a nonempty `approvalNote` citing the authorization. Put machine-specific settings in `target: "local"` and recheck the registry. Confirm the scope of any paid generation before spending credits.

Never read, print, copy or request `~/.kling/.credentials`. Use `who_am_i` to check the active account and region. Keep secret values and login links out of prompts, logs and reports.

Use `read_skill({ skillId: "diffusion-video-pipeline", relativePath: "references/kling-cli-and-comfyui.md" })` for regional CLI selection, draft promotion, reference modes and local workflows. [Kling CLI and ComfyUI](references/kling-cli-and-comfyui.md)

## MCP workflow

1. **Lock anchors.** Use `import_reference` for approved stills or `generate_reference` with an enabled image provider. Assign `first_frame` and `last_frame` to shot endpoints. Reserve `identity_truth` and `style_reference` for identity and look. Inspect `render_reference_sheet({ projectId })` and resolve missing or inconsistent plates.
2. **Save the shot.** In `update_storyboard` set `durationInFrames`, `referenceId` where applicable and the intended `visualDriver`. Use `diffusion_t2v` for text only, `diffusion_i2v` for an opening image and `diffusion_first_last` for a pair of endpoints. Write the action, camera and exit state in `notes`.
3. **Check the plan.** Call `compile_storyboard_prompts({ projectId })`. Match `shotPackages` to `routing` by `shotId`. Inspect `resolvedDriver`, `providerId`, `videoMode`, `requireAnchorStill` and `reason`. Compilation is read-only. Check any dropped references before submitting a job. If an essential endpoint is missing, restore it or use the plate route.
4. **Generate and review.** Invoke the selected provider through its advertised interface. Keep the job ID and poll the same job on a timeout. Review first contact, middle, last frame, native audio and the next cut. For supported Kling jobs, review the 480p draft before `draft_to_final_video` requests the 1080p final.
5. **Bind the clip.** Verify the returned file's dimensions, frame rate, duration and audio. Use `import_asset({ projectId, kind: "video", sourcePath })` and bind `asset.id` to `videoAssetId` on a `video_clip` shot. Match the crop and choose `muted` deliberately to avoid duplicate audio. Recheck the actual final clip after draft promotion.
6. **Check delivery.** Inspect `render_shot_still` at the start, contact and end. Play the assembled cut, run `render_final` and `verify_qc({ projectId, sampleMode: "even" })`, then use `get_keyframes` to inspect the 3×2 contact sheet. Add `sampleMode: "per_shot"` for coverage across longer edits.

## When no compatible video provider is enabled

Use `visualDriver: "plate_animated"`. Import a supplied still or obtain one from an enabled image provider. Bind `referenceId`, call `promote_reference_to_asset` and use its `asset.id` to animate the plate with masks, parallax or light in `write_custom_shot`. Preserve the planned contact and handoff frames. Report the fallback and its reason. If the plate itself is missing, identify the needed still before rendering.

Command names reference the MIT-licensed plugin source. Kling service use and generated content are governed by Kling TOS. [klingai-tech/skills](https://github.com/klingai-tech/skills)
