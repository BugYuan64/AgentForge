---
name: diffusion-reference
description: >-
  Use when an optional style anchor or generated image helps a VideoCreator
  shot. Choose an available external Brain image tool, OpenAI-compatible image
  endpoint, or ComfyUI MCP workflow. Compare the result to the shot and typeset
  final copy with local image templates.
---

# Optional visual references and image generation

Use `get_plugin_registry` to inspect enabled `diffusionProviders`, linked `mcps`, and their probes. Choose a provider that supports the requested media kind. Provider IDs below are defaults or examples from the registry. Continue with a local anchor or programmatic assets when image generation adds little to the shot or the provider is unavailable.

## Local style anchors and exact typography

1. Browse `search_resource_library({ source: "style-anchors" })`, then pass an `itemId` such as `ceramic-orbit` to inspect its palette, layout, and prompt. Replace `{{subject}}` with the intended subject when adapting the prompt.
2. Import the selected anchor with `import_reference({ projectId, shotId, styleAnchorId })`. A generated or supplied file uses `sourcePath` in place of `styleAnchorId`. Use the returned reference `id` in comparisons.
3. For exact copy, browse `image-templates` and inspect the selected template's `defaultProps`. Call `render_image_template({ projectId, presetId: "launch-orbit", props: { title, subtitle } })` with string values. Optionally supply `imageAssetId` from a project image and `fontId` from the font catalog. The template supplies its own image and font defaults when those fields are omitted. Use the returned `asset.id` for the rendered PNG.

## 1. External Brain image tool

Use a host's image generator when available, such as Antigravity's Nano Banana integration or an image-generation tool exposed to Claude, Codex, or Cursor. The registry's `external_brain_agent` provider normally handles this path.

1. Call `generate_reference({ projectId, shotId, prompt, providerId })` using the configured provider ID, typically `external-brain-image-gen`. The `delegate_to_brain` result contains the image brief and `nextArgumentsTemplate` for `import_reference`.
2. Generate and save the image through the host's available tool, then call `import_reference` with the returned handoff arguments and the real `sourcePath` accessible to VideoCreator. If the Brain generated the image directly, call `import_reference({ projectId, shotId, sourcePath, providerId })`.

## 2. OpenAI-compatible image endpoint

Use an enabled `openai_compatible_image` provider when an endpoint is configured. The shipped slot is `openai-compatible-image`. Configure `VIDEOCREATOR_DIFFUSION_BASE_URL`, `VIDEOCREATOR_DIFFUSION_API_KEY`, and optionally `VIDEOCREATOR_DIFFUSION_MODEL` in the gitignored `.env`. The default model is `gpt-image-1`. Keep environment variable names in the registry and confirm that the chosen endpoint supports the selected model.

Use `configure_plugins` to enable or update the provider if needed, carrying forward other `diffusionProviders` entries. Then call `generate_reference({ projectId, shotId, prompt, providerId: "openai-compatible-image" })`. Review the returned `reference` before using its image in a shot, or supply `promoteToAsset: true` when generation should also register a project asset.

## 3. ComfyUI MCP workflow

1. Browse `search_resource_library({ source: "workflows" })`. Inspect a selected recipe with `itemId` and `includeSource: true`, for example `comfy-image-z-image-turbo`. Check `execution`, `runtimeStatus`, graph format, model files and licenses, undeclared dependencies, node and plugin versions, subgraphs, and API or cloud dependencies. Validate the recipe against the selected local or cloud runtime.
2. When provisioning is in scope, use `configure_plugins` to enable the ComfyUI MCP and the linked `mcp_tool` provider. The shipped entries use `comfy-mcp` and `comfyui-mcp`. Set `mcpServerId`, `mcpToolName`, and `mcpArgsTemplate` using the MCP server's actual tool schema. Check whether the chosen `generate_image` or `run_workflow` accepts the frontend graph directly or requires a converted API-format prompt.
3. For a configured workflow provider, call `generate_reference({ projectId, shotId, prompt, providerId })`. Put the workflow-specific arguments in the provider's `mcpArgsTemplate`. For a workflow run by the Brain through a companion MCP, save the output to a file accessible to VideoCreator and call `import_reference`.

## Compare and reuse

1. Read `visualTokens` for `dominantColors`, `suggestedBackgroundHex`, `suggestedAccentHex`, `meanLuma`, `focalRegion`, and `compositionGrid3x3`. Use them to guide palette, focal placement, and contrast.
2. Call `compare_with_reference({ projectId, shotId, referenceId, frame })` for a side-by-side of the reference and the current code render. Pick a shot-local frame that shows the intended composition. Adjust the shot and inspect the comparison again. Keep final typography, charts, UI captures, and 3D elements under programmatic control.
3. To reuse an image in the project, call `promote_reference_to_asset({ projectId, referenceId })`, or pass `promoteToAsset: true` during generation or import. Use `bindToShotProp: "auto"` when the component's default image slot fits the task. It maps `title_card` and `motion_poster` to `backdropAssetId`, `ui_demo` to `assetId`, `marketing_card` to `productAssetId`, and `model_3d_showcase` to `screenAssetId`. Check `boundShotProp` and use the returned asset ID for manual binding when needed.
