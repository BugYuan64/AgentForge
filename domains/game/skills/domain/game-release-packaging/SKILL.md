---
name: game-release-packaging
description: Configure and verify Godot release, debug, and resource-pack exports for the requested platform and build.
domain: game
kind: workflow
targetRoles: [brain, worker:game_world_architect]
loadPolicy: on_demand
---

# Game Release Packaging

Use the user's target platform, build variant, and delivery scope. Keep outputs in the project's working directory and preserve the project's presentation and input defaults.

## Preflight

1. Probe the registered Godot binary with `game_env`. Confirm the `godot-export-templates` resource is enabled and installed with the same engine version and release channel. Apply Option B approval if enabling the resource is required.
2. Use `godot_export(action="export_preset_upsert")` to configure or update the named preset in `export_presets.cfg`. Verify platform, target filename, and required assets for that preset. Keep credentials out of shared configuration and delivery evidence.
3. Run `godot_verify(check="export_readiness", preset=…)`. Resolve missing presets and template availability before export. Verify the current slice and record the approved `latest-verified-slice.json` receipt with the current content hash. Request `requireVisualVerified: true` when the delivery requires graphical verification.

## Build the requested artifact

| Godot export action | Engine flag | Output |
| --- | --- | --- |
| `export_release` | `--export-release` | Target platform's release application or package. |
| `export_debug` | `--export-debug` | Target platform's debug application or package for diagnostics. |
| `export_pack` | `--export-pack` | Project resource data in a PCK or ZIP. Validate it with the intended compatible host/application. |

Call `godot_export` with the exact `preset` and `filename` plus `outputDir` if the user specified one. The default output directory is `exports/`. If content changed after approval, refresh the slice evidence and receipt on the new build.

## Verify and report

- Verify the artifact size, SHA-256, and expected companion files. Launch runnable builds on the target platform when available and exercise boot, the main action, and retry. For a pack, check that the intended host loads its expected resources.
- Run `godot_export(action="build_report")` and record the preset, engine/template version, artifact, receipt, and actual launch or pack-load result. Mark a target-platform run as unverified if the required target session is unavailable.
