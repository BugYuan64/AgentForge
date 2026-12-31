---
name: diffusion-video-pipeline
description: >-
  Route VideoCreator video-diffusion shots through enabled videoProviders such as kling-cli or comfyui-video-mcp. Plan keyframes, review drafts, import verified clips and animate a still plate when video generation is unavailable.
domain: video
domains: [video, media]
kind: workflow
targetRoles: [director, brain]
loadPolicy: on_demand
---

# Diffusion Video Pipeline · 扩散视频

Use this built-in skill for `diffusion_cinema` shots routed to the `video-diffusion` adapter. By default (no style skill loaded), keep diffusion prompting strictly style-neutral and follow the user's concrete prompt verbatim. Optional style skills live under `domains/video/skills/styles/` and load strictly on demand. Keep titles, captions and brand lettering in a programmatic overlay. Follow the requested language and preserve approved wording.

## Provider selection

Call `media_env(action="registry", detail="full")`. Built-in `videoProviders` default to `enabled: false`, including `kling-cli` and `comfyui-video-mcp`. Select only providers with `enabled: true`. Verify availability, region, modes, duration and reference support for the shot. Check `imageProviders` independently for stills.

Check `media_produce(action="provider_capabilities")` before generating first-frame plates. `effectiveI2vAnchor` reports usable first-frame anchoring, and `observedServerIgnoredFirstFrame` records whether upstream has ignored an opening image and fallen back to T2V. If `effectiveI2vAnchor === false`, skip first-frame plates for that provider. Use `diffusion_t2v` with explicit character, palette and style directives in every shot prompt to lock identity, or switch to an enabled provider with `effectiveI2vAnchor: true`.

Never auto-enable a provider. Only after explicit user approval for that provider and change, call `media_env(action="configure")` with the selected entry, `userApprovedEnableToggle: true` and a nonempty `approvalNote` citing the authorization. Put machine-specific settings in `target: "local"` and recheck the registry. Confirm the scope of any paid generation before spending credits.

Never read, print, copy or request `~/.kling/.credentials`. Use `who_am_i` to check the active account and region. Keep secret values and login links out of prompts, logs and reports.

Use `domain_skill(domain="video", skillId="diffusion-video-pipeline", subPath="references/kling-cli-and-comfyui.md")` or `media_catalog(action="read_skill", skillId="diffusion-video-pipeline", relativePath="references/kling-cli-and-comfyui.md")` for regional CLI selection, draft promotion, reference modes and local workflows. [Kling CLI and ComfyUI](references/kling-cli-and-comfyui.md)

## Last-used parameter defaults & write-back

Diffusion video provider selection and reusable parameters (`model`, `mode`, `durationSec`, `aspectRatio`, `draftResolution` / `finalResolution`, `enableAudio`, `noWatermark`, `hdr`, `imageCount`, `keepOriginalSound`, `workflowId`, and `seed`) default to the **last successfully completed run**, persisted safely in `<dataRoot>/diffusion-defaults.json` (gitignored, cross-process locked, per-field LWW ordering). Precedence is `explicit > approved_draft > shot/compiled > storyboard > proposal > last_used > env > plugin_default` (so `last_used` overrides `.env` fallbacks like `MUSE_VIDEO_MODEL`).

- `media_ideation(action="save")` and `prompt_manage(action="expand_contract")` return `diffusionRoster` alongside `roleExecutionRoster` and hydrate `diffusionConfig` + `diffusionConfigSource` on video proposals.
- Modify parameters in a saved proposal with `media_ideation(action="update", bundleId=..., optionId=..., diffusionConfig={...})` or on a storyboard/shot with `storyboard_manage(action="set_diffusion_params", projectId=..., shotId?=..., diffusionParams={...})`. Editing proposals/storyboards **never** writes back defaults until a video generation actually succeeds.
- `draft` and `final` resolutions are stored separately (`draftResolution` / `finalResolution`) so promoting a 480p draft to 1080p final never overwrites future draft defaults. Pass `persistDefaults: false` (or `persistSeed: false`) for one-off experiments.
- Use `async: true` for long diffusion calls to stay within the host's 180-second MCP timeout. It returns a background job immediately and leaves provider polling enabled unless explicitly disabled. Get the result with `worker_and_handoff(action="worker_status", jobId=...)`.
- `poll: false` submits to the provider without waiting for completion. Remote submissions persist `targetOutputPath`, `submittedAtMs`, and frozen `writebackContext` in `diffusion/jobs.json` and return `{ ok: true, queued: true }` on MCP/CLI; `media_produce(action="diffusion_status", jobId=..., poll=true)` downloads and validates the clip, clears stale errors, computes `outputSha256`, and only then writes back the frozen parameters.

## MCP workflow

1. **Lock supported anchors.** For shots using an effective anchor mode, use `reference_manage(action="import")` for approved stills or `reference_manage(action="generate")` with an enabled image provider. Assign `first_frame` and `last_frame` to shot endpoints as the mode permits. Reserve `identity_truth` and `style_reference` for identity and look. Inspect `reference_manage(action="sheet", projectId=...)` and resolve missing or inconsistent plates.
2. **Save the shot.** Use `storyboard_manage(action="replace"|"upsert_shot")` to set `durationInFrames`, the applicable `referenceId` and `endReferenceId`, and the intended `visualDriver`. Use `diffusion_t2v` for text only, `diffusion_i2v` for an opening image and `diffusion_first_last` for a pair of endpoints. Write the action, camera and exit state in `notes`.
3. **Check the plan.** Call `prompt_manage(action="compile_storyboard", projectId=...)`. Shots routed to `video_diffusion` automatically compile through Track B (`cinematic_motion`) + target adaptation into `diffusionPackage` (persisted to `prompts/compiled-diffusion-shots.json` when `persist !== false` with all effective reusable params + `paramSources`), while code shots emit `codePackage`. Match `shotPackages` to `routing` by `shotId`, inspecting `route`, `resolvedDriver`, `providerId`, `videoMode`, `requireAnchorStill` and `reason`. Check any dropped references before submitting a job. If an essential endpoint is missing, restore it or use the plate route.
4. **Generate draft -> verify -> approve -> promote to final, and execute dynamic long/short durations.**
   - **Dynamic duration strategies (never force every shot to 3–4s!)**:
     - **Short bursts (0.8–2.2s, `subclip_burst`)**: generate one 5–6s high-motion clip and derive 2–3 beat-locked bursts via `asset_manage(action="trim_video")` + `asset_manage(action="speed_ramp_video")` (`drop_slam` / `beat_whip_out`).
     - **Standard mid beats (3.5–6.0s, `native_single`)**: native single-clip I2V / `first_last`.
     - **Long breathing/immersion holds (6.5–12.0s, `chained_extension` / `speed_ramp_stretch`)**: use native 8–10s when supported, OR run `media_produce(action="extend_clip")` (auto-extracts tail frame -> generates continuation I2V -> stitches seamlessly via `asset_manage(action="concat_clips")`), OR stretch atmospheric slow shots via `asset_manage(action="speed_ramp_video", speedPreset="ambient_slowmo")`.
   - Call `media_produce(action="diffusion_video", async=true, draftOnly=true, shotId=...)` (or `stage="final", resolution="1080p"` directly on providers with `supportsDraftToFinal: false`). HTTP API providers support configurable `requestFormat` (`"json"` | `"multipart"`), single-field `firstFrameField` (default `"input_reference"` without duplicating base64), automatic pre-upload JPEG compression for oversized PNGs and FFmpeg conversion for local WebP anchors unless the provider explicitly supports WebP, per-provider `maxConcurrency` capping (default `2` for `http_api`), `UPSTREAM_QUEUE_STALLED` stall detection (`queueStallTimeoutSec`), and `serverIgnoredFirstFrame` T2V-echo warnings. When `supportsLastFrameDataUrl: false`, the HTTP adapter requires a remote HTTP(S) last-frame URL for `first_last`. Choose a provider that supports local last-frame anchors for a storyboard that binds a local file. Every job persists in `<projectDir>/diffusion/jobs.json` with a cross-process lock and optimistic `revision`. Run `media_produce(action="verify_clip", jobId=...)` (checks structural `lumaCorrelation`-weighted `firstFrameFidelityScore`, `anchorDropped`, optional `strictFirstFrameAnchor`, temporal freeze/jump/flicker, and preview strip PNG); `media_produce(action="approve_draft", verdict="approved")` requires `verifySummary.passed === true`. Use `media_produce` with `action="diffusion_list"`, `action="diffusion_status"` (with `poll=true` for remote polling), or `action="diffusion_cancel"`, and `media_project(action="cleanup", rejectedDraftClips=true, deduplicatedDiffusionClips=true, diffusionVerifyStrips=true, failedDiffusionClips=true, orphanDiffusionClips=true)` to reclaim artifacts cleanly (already hardlinked zero-byte duplicates are reported under `alreadyHardlinkedDiffusionClips`).
   - **Visual critic gates.** `enableKeyframeVisualCritic` defaults to review for openings, closings, and `hero_action` shots. Set it to `true` to request review on other shots or `false` to disable it. `enableClipVisualCritic` defaults to `true` when review evidence and a reviewer are available. Treat `status: "locked"` as fail-closed at review. Keep the shot or clip pending until the reviewer lock clears and the review runs again. A completed generation job alone does not clear this gate.
   - **Final verification gates.** A recorded first-frame anchor that cannot be resolved blocks final clip verification by default. Restore the anchor file or pass its path as `firstFrameRefPath`. Setting `strictFirstFrameAnchor: false` reports the missing anchor as a warning. `media_produce(action="verify_clip")` treats `resolutionDowngraded` as blocking on `stage="final"` when the returned height is below 90% of the requested height, unless `strictResolution: false`.
5. **Bind the clip.** `media_produce(action="bind_clip")` accepts `jobId` alone as the clip locator and resolves `outputPath` from `diffusion/jobs.json`. The default `preserveShotTiming: true` keeps beat-locked `durationInFrames` and an empty `props.title`. Binding clamps out-of-bounds `trimStartSec`.
   - The binder strictly probes stream metadata (`width`, `height`, `durationSec`, `sampleAspectRatio`, `pixFmt`, color tags), validates diffusion ledger verification/consistency unless `allowUnverified=true`, records `diffusionProvenance`, forwards `props` (`muted`, `volume`, `cropRect`, `colorGrade`, `endBehavior`), and supports optional `normalizeStream=true` (`setsar=1`, `yuv420p`, BT.709 while keeping originals read-only). Use `asset_manage(action="extract_frame", fromEndSec=...)` when pulling tail anchors.
6. **Preserve the audio contract.** For a cut with scene sound and no background music, set storyboard `enableCompositionAudio: true` and `noBgmConstraint: true`. Keep clip audio unmuted where needed and retain intended dialogue, ambience, and effects. Leave `backgroundAudioAssetId` and `musicTracks` unset. Render preflight rejects background music fields under this constraint.
7. **Check delivery.** Inspect `render_media(action="still")` at the start, contact, and end. Run `render_media(action="final")`, play the assembled cut with its audio, and run `qc_and_report(action="verify_qc", projectId=..., sampleMode="even")`. Use `qc_and_report(action="keyframes")` to inspect the 3×2 contact sheet. Use `sampleMode="per_shot"` for coverage across longer edits.

## Diffusion Cinematic Staging & Hybrid Post-VFX

Use these staging techniques only for `diffusion_cinema` shots.

- **Occlusion-wipe bridges.** Pair `diffusionStaging.occlusionExit` and `diffusionStaging.occlusionEntry` with `transition: "occlusion_wipe"`. End the outgoing clip and open the incoming clip behind a wall or foreground prop to conceal the seam.
- **Foreground anchor framing.** Set `diffusionStaging.foregroundAnchorProp` to a static prop such as a desk pen or railing in wide and orbit shots to stabilize perspective and mask hands or lower-body anatomy.
- **Minimal-motion lighting-carried acting.** Use `diffusionStaging.minimalMotionActing: true` for an eye flicker, ink bleed or a still character lit by shifting window or firework light. Limit limb and mouth motion to reduce morphing.
- **Staccato and micro-impact rhythm.** Mix 0.2s flash-frame bridges (6 frames at 30 fps) and 1.0s staccato decision triplets with 4.5–7.5s orbital holds.
- **Hybrid post-VFX.** Generate text-free footage and add crisp Remotion overlays. Use `lyricStylePreset: "bilingual_anime" | "paper_ticket" | "cinema_letterbox"` for lyrics, `shot.sideAnnotation` for vertical poetic inserts and `shot.endingMaskOverlay` for silhouette-to-solid ending masks.

## Shot Variety & Cost-Smart Close-Up Intercutting for Runtimes Over 15s

- Use `diffusionStaging` to plan `native_single` or `chained_extension` anchor holds alongside `subclip_burst` close-up clusters. Generate one dynamic 5–6s detail or macro clip per cluster, then trim and speed-ramp distinct moments into two or three tight 1.0–2.4s inserts. Intercut those inserts with the holds to vary scale without a generation request for each cut.
- Apply `scenePalette` lighting locks per scene and carry the `VisualBibleLock` across intercuts to preserve identity and style. When `effectiveI2vAnchor === false`, embed explicit identity, palette, and style locks in each clip prompt.
- Generate text-free clips. Add `DiegeticStoryHud`, dual-voice lyrics, `sideAnnotation`, `endingMaskOverlay`, `scroll_wipe`, and `pixel_blinds` only in the Remotion post-composite.

## When no compatible video provider is enabled

When no compatible enabled video provider is available, NEVER silently degrade to a 2.5D static-image slideshow. Instead, stop honestly and offer two explicit choices: (a) ask user approval via Option B to enable a diffusion `videoProviders` entry, or (b) explicitly switch `productionTrack` to `"code_motion"` pure procedural rendering using shared world modules and Procedural Theater 3.0.

Command names reference the MIT-licensed plugin source. Kling service use and generated content are governed by Kling TOS. [klingai-tech/skills](https://github.com/klingai-tech/skills)
