# Providers and ComfyUI

## Discover first

Call `media_env({ action: "registry", detail: "summary" })` to inspect `imageProviders` (four independent entries: `external-brain-image-gen`, `agy-image`, `codex-image`, `comfyui-mcp`), probes, and runtime availability. Call targeted `media_env({ action: "preflight", targets })` for the enabled provider you plan to use. Only use providers whose `enabled === true`; never silently enable a disabled provider without explicit user approval (`userApprovedEnableToggle: true` + `approvalNote`). Treat provider IDs as defaults, not guarantees: read each entry's live `kind` and capability.

## Provider routes

- **External Brain (`external-brain-image-gen`):** `external_brain_agent` passes a compact image brief to the host. The host uses its own image tool, saves a real local file, and returns it through `reference_manage({ action: "import", projectId, shotId, sourcePath, providerId })`. Use the handoff arguments only after the file exists.
- **Antigravity CLI (`agy-image`):** `agy_cli` runs an isolated Antigravity CLI turn with local reference staging (`refs/`) and collects the generated image through `reference_manage({ action: "generate", projectId, shotId, prompt, providerId: "agy-image" })`. Completely independent from `codex-image` and `external-brain-image-gen`.
- **Codex CLI (`codex-image`, legacy alias `openai-compatible-image`):** `codex_cli` runs an ephemeral read-only Codex exec session when `enabled: true` and collects a new image from the host's image tool.
- **ComfyUI MCP (`comfyui-mcp`):** Self-contained `mcp_tool` entry inside `imageProviders` carrying its own `transport`, `command`, `args`, `mcpToolName`, and `mcpArgsTemplate` (no separate `mcps` pool required). Browse `media_catalog({ action: "search_library", source: "workflows" })`, inspect a chosen recipe with `includeSource: true`, and verify `execution`, `runtimeStatus`, graph format, model licenses, dependencies, node versions, subgraphs, and local/cloud assumptions. Ask the user before enabling `comfyui-mcp` via `media_env(action="configure")`.

## ComfyUI execution checks

- Confirm whether the ComfyUI tool configured for `reference_manage(action="generate")` accepts the frontend graph directly or requires an API-format prompt.
- Save or return a real output path that VideoCreator can read, then call `reference_manage(action="generate")` or `reference_manage(action="import")` as appropriate.
- Inspect the output for identity, anatomy, text leakage, material structure, and object contact before using it in a shot.
- If the provider is unavailable or cannot honor the reference roles, continue with local anchors, programmatic assets, or another approved provider. Never fabricate an unrendered result.

## Honesty and comparison

Record `appliedReferences` and `droppedReferences` after each call. A dropped identity or layout role is a finding, not a footnote. Compare the accepted still with `reference_manage(action="compare")`; check `visualTokens` (`dominantColors`, `suggestedBackgroundHex`, `suggestedAccentHex`, `meanLuma`, `focalRegion`, `compositionGrid3x3`) while keeping final copy programmatic.
