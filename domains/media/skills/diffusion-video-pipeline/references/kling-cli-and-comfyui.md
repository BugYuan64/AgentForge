# Kling CLI and ComfyUI

## Select the Kling region

Match `videoProviders` entry `kling-cli` to the user's account before submitting any media. Use the installed plugin's advertised command schema. Keep the package, account region and service aligned.

| Region | Package | Service |
| --- | --- | --- |
| CN (`region: "cn"`) | `@klingai/plugin-cn` | `klingai.com` |
| Global (`region: "global"`) | `@klingai/plugin-global` | `kling.ai` |

Check `enabled: true` and the resolved `kling-plugin` command. For a disabled entry, use the plate fallback unless the user explicitly authorizes the change. An approved `configure_plugins` toggle requires `userApprovedEnableToggle: true` and `approvalNote`. Never read or print `~/.kling/.credentials`. Use the plugin's `who_am_i` result to verify the active session. Report only the status needed for routing. If login is needed, let the user complete the official interactive login for that region.

## Choose a command by input

Check the selected model's supported duration, aspect ratio, resolution and audio controls. Respect `promptCharLimit`. When `negativeCharLimit` is zero, phrase the required state positively in the main prompt and omit a separate negative field.

| Command | Use and review |
| --- | --- |
| `text_to_video` | For a text-only shot, name the subject, starting pose, one action, camera path and landing. Check identity and composition before adjoining an anchored shot. |
| `image_to_video` | Use the approved `first_frame` at its intended crop. Describe what moves and what stays fixed. Supply `last_frame` only when this model and command support endpoint control. Check both actual endpoints. |
| `omni_ref_video` | For `full_ref` support, map each accepted input to a purpose such as identity, prop or motion. Verify the binding order and inspect the output for swapped attributes. |
| `element_*` | When `supportsElements` is true, look up the subject in the active region's element library. Check the preview and reuse its ID. Create a new element only within the user's authorized scope. |
| `motion_control` | When `supportsMotionControl` is true, pair an authorized performance clip with the subject image. Match pose, framing and left/right orientation. Check contact, occlusion and limb continuity. |
| `draft_to_final_video` | When `supportsDraftToFinal` is true, promote the selected 480p draft using its returned identifier. Verify the 1080p result against that draft. |

### Draft review and handoff

1. Lock aspect ratio, duration, reference order, model and motion intent. Use a supported 480p draft mode. Keep the returned task ID with the shot ID. On interruption, recover task status before considering a retry.
2. Inspect the draft at the opening, first contact, maximum displacement and exit. Reject clipped motion, identity drift or a mismatched exit. A change to the staging needs a new draft. Promote only the selected take within the approved spend.
3. Retrieve the final clip and check its decoded frames and audio. If a shot must continue the movement, reuse the selected final exit image as the next `first_frame`. Count a repeated boundary frame once on the timeline. Import the video file with `import_asset`.

## Run a local ComfyUI video workflow

1. Independently check `videoProviders` for `comfyui-video-mcp` with `enabled: true`. The image slot `comfyui-mcp` has its own switch. Inspect the connected server's `run_workflow` input schema and available video outputs.
2. Select an installed local graph for **Wan 2.2**, **LTX 2.x** or **MiniMax H3**. Verify the graph's actual checkpoint, custom nodes, encoder, decoder, input roles and output path. Check the graph supports the requested text, image or first/last mode before queuing it.
3. Bind the compiled prompt, accepted reference files, seed, dimensions, fps and frame count to the graph's declared nodes. Compute the delivery target as `round(durationSec * fps)`. If the graph constrains frame counts, choose a valid count covering the target and plan the trim around the handoff.
4. Call `run_workflow` using the server's declared arguments. Track its job ID to completion and inspect the encoded video output. For an image sequence, verify frame order and cadence before encoding. Keep workflow identity, seed and chosen take with the shot.
5. Import the verified local clip as `kind: "video"`. If a required node, checkpoint or mode is unavailable, use another authorized, enabled route or animate an approved plate with `plate_animated`. Record the actual route.

Kling command names are referenced from the MIT-licensed plugin source. The Kling service and generated content follow Kling TOS. [klingai-tech/skills](https://github.com/klingai-tech/skills)
