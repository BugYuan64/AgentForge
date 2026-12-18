# Providers and ComfyUI

## Discover first

Call `get_plugin_registry({ detail: "summary" })` to inspect enabled `diffusionProviders`, linked `mcps`, probes, and runtime availability. Call targeted `preflight_check({ targets })` for the executor or MCP you plan to use. Treat provider IDs as defaults, not guarantees: read each entry's live `kind` and capability.

## Provider routes

- **External Brain:** `external_brain_agent` passes a compact image brief to the host. The host uses its own image tool, saves a real local file, and returns it through `import_reference({ projectId, shotId, sourcePath, providerId })`. Use the handoff arguments only after the file exists.
- **Local Codex or Agy CLI:** A `codex_cli` entry runs an ephemeral CLI session and collects a new image from the host's image tool. An `agy_cli` entry uses its discovered command ID through the same `generate_reference({ projectId, shotId, prompt, providerId })` call. A probe confirms command discovery, not that the image is correct; inspect the result.
- **OpenAI-compatible endpoint:** Configure a separate `openai_compatible_image` provider with environment-variable names for URL and key. Store their values only in gitignored `.env`. Generate through the provider, inspect the returned reference, and optionally pass `promoteToAsset: true`.
- **ComfyUI MCP:** Browse `search_resource_library({ source: "workflows" })`, inspect a chosen recipe with `includeSource: true`, and verify `execution`, `runtimeStatus`, graph format, model licenses, dependencies, node versions, subgraphs, and local/cloud assumptions. When provisioning is in scope, enable the MCP and its linked `mcp_tool` provider with `configure_plugins`; use the server's actual tool schema for `mcpToolName` and `mcpArgsTemplate`.

## ComfyUI execution checks

- Confirm whether the chosen `generate_image` or `run_workflow` accepts the frontend graph directly or needs an API-format prompt. Do not assume a graph is portable.
- Save or return a real output path that VideoCreator can read, then call `generate_reference` or `import_reference` as appropriate.
- Inspect the output for identity, anatomy, text leakage, material structure, and object contact before using it in a shot.
- If the provider is unavailable or cannot honor the reference roles, continue with local anchors, programmatic assets, or another approved provider. Never fabricate an unrendered result.

## Honesty and comparison

Record `appliedReferences` and `droppedReferences` after each call. A dropped identity or layout role is a finding, not a footnote. Compare the accepted still with `compare_with_reference`; check `visualTokens` (`dominantColors`, `suggestedBackgroundHex`, `suggestedAccentHex`, `meanLuma`, `focalRegion`, `compositionGrid3x3`) while keeping final copy programmatic.