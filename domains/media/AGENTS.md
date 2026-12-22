# AgentForge Media Studio Project (`domains/media`)

Standalone Media Studio covering **Image** (precision Safe-Zone typesetting, diffusion references, UI capture), **Video-Code** (Remotion + sandboxed TSX + audio mastering + QC), and **Video-Diffusion** (Kling CLI, HTTP cloud APIs, ComfyUI MCP, clip binding).

## Zero-Global-Token Usage
- **CLI-First (0 persistent MCP tokens)**: `npm run vc:media -- <tool> --json '{...}'` (or `--file args.json`).
- **Project-Scoped MCP**: Open `domains/media/` (uses `.mcp.json`, 15 consolidated tools ~4–5K tokens) or invoke via the thin 4-tool Gateway (`domain_call("media", ...)` — keeps Remotion bundles warm and returns inline PNGs!).
- **Single-Source Registry & Internalized Companions**: `comfyui-mcp`, `comfyui-video-mcp`, `kling-cli`, `chromium`, TTS (`edge-tts` / `kokoro-local` / `openai-tts`), FFmpeg/Manim, and optional Layer-2A drivers (`asr-whisper`, `imagemagick`, `sox`) are governed through the root single-source registry (`agentforge.plugins.json` + gitignored `agentforge.plugins.local.json`, with `media.plugins.json` as standalone fallback) under Option B approval lock.

## Workflow
0. **User Working Directory (`projectDir`) — Mandatory**: Always pass the user's absolute project working directory as `projectDir` (or CLI `--project-dir <user-dir>`) when calling `media_project(action="create")`, `media_produce(action="diffusion_video")`, or `worker_and_handoff(action="export_handoff")`. Remotion `.cache/bundles`, `.cache/segments`, assets, shots, renders, QC, and reports are stored strictly inside `projectDir` (paths inside the platform repository are rejected).
1. **Proposal Exploration**: `media_ideation` (`save` >= 3 distinct proposals -> `select`, or `dispatch_director`).
2. **Enrichment (`再次加工`)**: `prompt_manage` (`expand_contract` -> `evaluate` -> `compile_storyboard` / `compile_spec` -> `save`) with optional user-supplied `UserStylePack` / `stylePackId` (style-neutral by default; propagates `executionTokens` & `antiDriftNegatives` downstream).
3. **Production, Non-Destructive Editing & Verification**: `asset_manage` (`trim_video` | `crop_image` | `slice_audio` | `extract_frame` -> immutable `assets/derived/*`, source read-only), `audio_manage` (`analyze` | `sync_timeline` | `transcribe_asr`), `reference_manage`, `shot_code` / `media_produce` (`image_template` | `shader` | `manim` | `diffusion_video` | `bind_clip`), `render_media`, `qc_and_report` (`verify_qc` + `visual_review` + `submit_review` + `build_report`).
