---
name: diffusion-video-pipeline
description: >-
  Route VideoCreator video-diffusion shots through enabled videoProviders such as kling-cli or comfyui-video-mcp. Plan keyframes, review drafts, import verified clips and animate a still plate when video generation is unavailable.
---

# Diffusion Video Pipeline · 扩散视频

Use this built-in skill for the `video-diffusion` adapter and diffusion shots guided by optional style skills under `domains/media/skills/styles/`. Keep titles, captions and brand lettering in a programmatic overlay. Follow the requested language and preserve approved wording.

## Provider selection

Call `get_plugin_registry({ detail: "full" })`. Built-in `videoProviders` default to `enabled: false`, including `kling-cli` and `comfyui-video-mcp`. Select only providers with `enabled: true`. Verify availability, region, modes, duration and reference support for the shot. Check `imageProviders` independently for stills.

Never auto-enable a provider. Only after explicit user approval for that provider and change, call `configure_plugins` with the selected entry, `userApprovedEnableToggle: true` and a nonempty `approvalNote` citing the authorization. Put machine-specific settings in `target: "local"` and recheck the registry. Confirm the scope of any paid generation before spending credits.

Never read, print, copy or request `~/.kling/.credentials`. Use `who_am_i` to check the active account and region. Keep secret values and login links out of prompts, logs and reports.

Use `read_skill({ skillId: "diffusion-video-pipeline", relativePath: "references/kling-cli-and-comfyui.md" })` for regional CLI selection, draft promotion, reference modes and local workflows. [Kling CLI and ComfyUI](references/kling-cli-and-comfyui.md)

## Last-used parameter defaults & write-back

Diffusion video provider selection and reusable parameters (`model`, `mode`, `durationSec`, `aspectRatio`, `draftResolution` / `finalResolution`, `enableAudio`, `noWatermark`, `hdr`, `imageCount`, `keepOriginalSound`, `workflowId`, and `seed`) default to the **last successfully completed run**, persisted safely in `<dataRoot>/diffusion-defaults.json` (gitignored, cross-process locked, per-field LWW ordering). Precedence is `explicit > approved_draft > shot/compiled > storyboard > proposal > last_used > env > plugin_default` (so `last_used` overrides `.env` fallbacks like `MUSE_VIDEO_MODEL`).

- `media_ideation(action="save")` and `prompt_manage(action="expand_contract")` return `diffusionRoster` alongside `roleExecutionRoster` and hydrate `diffusionConfig` + `diffusionConfigSource` on video proposals.
- Modify parameters in a saved proposal with `media_ideation(action="update", bundleId=..., optionId=..., diffusionConfig={...})` or on a storyboard/shot with `storyboard_manage(action="set_diffusion_params", projectId=..., shotId?=..., diffusionParams={...})`. Editing proposals/storyboards **never** writes back defaults until a video generation actually succeeds.
- `draft` and `final` resolutions are stored separately (`draftResolution` / `finalResolution`) so promoting a 480p draft to 1080p final never overwrites future draft defaults. Pass `persistDefaults: false` (or `persistSeed: false`) for one-off experiments.
- Asynchronous `poll: false` submissions persist `targetOutputPath`, `submittedAtMs`, and frozen `writebackContext` in `diffusion/jobs.json` and return `{ ok: true, queued: true }` on MCP/CLI; `diffusion_status(poll=true)` downloads and validates the clip, clears stale errors, computes `outputSha256`, and only then writes back the frozen parameters.

## MCP workflow

1. **Lock anchors.** Use `import_reference` for approved stills or `generate_reference` with an enabled image provider. Assign `first_frame` and `last_frame` to shot endpoints. Reserve `identity_truth` and `style_reference` for identity and look. Inspect `render_reference_sheet({ projectId })` and resolve missing or inconsistent plates.
2. **Save the shot.** In `update_storyboard` set `durationInFrames`, `referenceId` where applicable and the intended `visualDriver`. Use `diffusion_t2v` for text only, `diffusion_i2v` for an opening image and `diffusion_first_last` for a pair of endpoints. Write the action, camera and exit state in `notes`.
3. **Check the plan.** Call `compile_storyboard_prompts({ projectId })` (or `prompt_manage(action="compile_storyboard")`). Shots routed to `video_diffusion` automatically compile through Track B (`cinematic_motion`) + target adaptation into `diffusionPackage` (persisted to `prompts/compiled-diffusion-shots.json` when `persist !== false` with all effective reusable params + `paramSources`), while code shots emit `codePackage`. Match `shotPackages` to `routing` by `shotId`, inspecting `route`, `resolvedDriver`, `providerId`, `videoMode`, `requireAnchorStill` and `reason`. Check any dropped references before submitting a job. If an essential endpoint is missing, restore it or use the plate route.
4. **Generate draft -> verify -> approve -> promote to final.** Call `media_produce(action="diffusion_video", draftOnly=true, shotId=...)` (defaults to the last-used `draftResolution`, falling back to `480p` on first use). Every job (both MCP and Control Plane DAG runs via `diffusionService.ts`) persists in `<projectDir>/diffusion/jobs.json` with a cross-process lock and optimistic `revision`, recording `jobId`, `providerJobId`, `workRef`, `canUpscaleFinal`, `seed`, `targetOutputPath`, `writebackContext`, and collision-proof idempotency `cacheKey` (including `referenceUrls`/`generateAudio`). Run `media_produce(action="verify_clip", jobId=...)` (auto-fills `expectedDurationSec` and `referenceBindings` when available) to inspect temporal freeze/jump/flicker metrics, anchor alignment, and the generated preview strip PNG; `approve_draft(verdict="approved")` requires `verifySummary.passed === true` and optionally stores `visualReviewId` / `stripSha256`. Promote ONLY verified+approved drafts via `media_produce(action="diffusion_video", draftJobId=..., sourceWorkRef=..., resolution="1080p")` (defaults to `finalResolution`; Kling uses `draft_to_final_video`; ComfyUI locks `seed` and runs inside the `gpu_render` lock), never passing `draft_clip` MP4s as `--image`. Use `diffusion_list` / `diffusion_status` (pass `poll=true` to query and auto-download, never overwriting `cancelled`) / `diffusion_cancel` (aborts in-flight requests), and `media_project(action="cleanup", rejectedDraftClips=true, diffusionVerifyStrips=true, failedDiffusionClips=true, orphanDiffusionClips=true)` to reclaim artifacts without deleting `jobs.json`, approved drafts, or finals.
5. **Bind the clip.** `media_produce(action="bind_clip")` strictly probes stream metadata (`width`, `height`, `durationSec`, `sampleAspectRatio`, `pixFmt`, color tags), validates diffusion ledger verification/consistency unless `allowUnverified=true`, records `diffusionProvenance`, forwards `props` (`muted`, `volume`, `cropRect`, `colorGrade`, `endBehavior`), and supports optional `normalizeStream=true` (`setsar=1`, `yuv420p`, BT.709 while keeping originals read-only). Use `asset_manage(action="extract_frame", fromEndSec=...)` when pulling tail anchors.
6. **Check delivery.** Inspect `render_shot_still` at the start, contact and end. Play the assembled cut, run `render_final` and `verify_qc({ projectId, sampleMode: "even" })`, then use `get_keyframes` to inspect the 3×2 contact sheet. Add `sampleMode: "per_shot"` for coverage across longer edits.

## When no compatible video provider is enabled

Use `visualDriver: "plate_animated"`. Import a supplied still or obtain one from an enabled image provider. Bind `referenceId`, call `promote_reference_to_asset` and use its `asset.id` to animate the plate with masks, parallax or light in `write_custom_shot`. Preserve the planned contact and handoff frames. Report the fallback and its reason. If the plate itself is missing, identify the needed still before rendering.

Command names reference the MIT-licensed plugin source. Kling service use and generated content are governed by Kling TOS. [klingai-tech/skills](https://github.com/klingai-tech/skills)
