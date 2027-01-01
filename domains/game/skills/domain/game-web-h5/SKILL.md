---
name: game-web-h5
description: Plan, author, verify, and package offline Web/H5 games (Three.js WebGL2 and Canvas 2D) for vertical mobile, landscape PC, and dual-platform delivery with SOCD input, touch/keyboard parity, Chromium playtests, and zero external CDN dependencies.
domain: game
kind: workflow
targetRoles: [worker:game_world_architect, worker:game_gameplay_coder, worker:game_scene_ui_coder, worker:game_level_math_coder, worker:game_audio_feel_coder, worker:game_playtest_coder, director]
loadPolicy: auto_on_domain_task
---

# Web/H5 Games (Three.js & Canvas 2D)

Use this workflow whenever a game targets web browsers, vertical mobile feeds, dual mobile+PC interactive pages, lightweight minigame containers (e.g. Douyin Interact Bridge, MiniTool, Toy, standalone offline HTML/ZIP), or strict initial-bundle size budgets where Godot WASM exports are unsuitable.

When kickoff calls for direction alignment, present the Phase-1 proposals and confirm the selected direction and scope before coding.

## 1. Architecture & Module Ownership

Split every non-trivial Web/H5 game into focused ES modules (never dump physics, track math, rendering, HUD, and audio into a single 800-line script):
- `src/core/config.js` — immutable tuning constants, level/track definitions, vehicle/character stats, palette tokens.
- `src/core/input.js` — **SOCD input stack** (last-key-wins by default for left/right steering and movement), keyboard + touch pointer unification, input buffering, clean blur/visibility release.
- `src/core/physics.js` — deterministic fixed-timestep (`1/60`s accumulator with clamped `dt <= 0.05`) planar/3D kinematics; pure functions testable directly in Node (`node --test`).
- `src/core/camera.js` — damped chase/follow camera with speed FOV/zoom response, drift/action look-ahead, and trauma-based screen shake.
- `src/core/hud.js` — safe-area-aware (`env(safe-area-inset-*)`) portrait + PC layout, clear controls hint, speed/combo/corner cues, instant Start/Switch/Restart flows.
- `src/core/audio.js` — polyphonic WebAudio synthesizer or pre-rendered audio manager unlocked cleanly on first pointer/key gesture with safe mute/resume.
- `src/scenes/*.js` — scene/world rendering, toon/cel shaders, lighting, procedural or imported `.glb` assets (`assets/models/`).
- `tests/*.test.mjs` — fast deterministic Node unit tests verifying SOCD, physics/curvature invariants, lap/win/fail/retry state resets.

With `dual_mobile_pc`, use one game loop and keep simulation, HUD, and state in `src/core/*`. Keep `targets/mobile/` and `targets/pc/` as thin shims for container input, safe areas, and lifecycle. Review duplicated platform logic if QC flags `dual_platform_copy_drift_risk`.

## 2. Curated Offline Library & Preset Matrix (Zero External CDNs)

Prefer proven local `node_modules` libraries (bundled via host `esbuild` with `legalComments: "none"`, no Vite required) and MIT presets under `domains/game/presets/` over hand-writing brittle physics, audio, camera, or VFX from scratch:

| Package / Preset | License | Approx. Uncompressed Bundle Cost | When to Use | When to Skip |
| --- | --- | --- | --- | --- |
| `three` (`three/addons/...`) | MIT | ~600 KB | Standard 3D WebGL2 games and scenes | Pure Canvas 2D arcade games |
| `zzfx` + `presets/systems/zzfx_audio_bridge.js` | MIT | ~3 KB | Default procedural SFX for Web/H5 games (`worker:game_audio_feel_coder`); lazy-unlocks on first gesture so Node tests never fail on missing `AudioContext` | Games shipping exclusively pre-rendered MP3/WAV audio |
| `camera-controls` | MIT | ~61 KB | Strategy, diorama, sandbox, or inspection cameras needing smooth damping, `fitToBox`, and bounding constraints | Simple chase/follow racing cameras (keep custom follow camera) |
| `postprocessing` (`pmndrs/postprocessing`) | Zlib | ~451 KB | Optional merged WebGL2 MSAA bloom/vignette/SMAA passes when visual craft explicitly benefits | Tight `<1024 KB` micro-bundles or high-radiance HDRI skies prone to glare |
| `@dimforge/rapier2d-compat` | Apache-2.0 | ~3.3 MB (inline WASM) | Complex 2D rigid-body stacks, joints, or polygon colliders when `bundleBudgetKb >= 4096` or standalone HTML | `<2048 KB` mobile feed/minigame budgets or pure Node synchronous physics suites |
| `@dimforge/rapier3d-compat` | Apache-2.0 | ~4.2 MB (inline WASM) | True 3D rigid bodies, ramps, vehicles, or physics sandboxes when `bundleBudgetKb >= 5120` or standalone HTML | `<2048 KB` minigame budgets; keep deterministic pure-JS planar physics there |
| `@dgreenheck/ez-tree` | MIT | ~4.3 MB (inline bark/leaf maps) | Standalone 3D forest/nature Web/H5 games when `bundleBudgetKb >= 5120` | Tight mobile bundles (use instanced low-poly procedural trees or baked GLBs instead) |
| `presets/ui/web_h5_virtual_joystick.js` | MIT | < 4 KB | Analog mobile touch steering/aiming bridged cleanly to `socd_input_stack.js` with `Number.isFinite` pointer guards | Pure tap/swipe or 2-button arcade controls |
| `presets/shaders/web_h5_procedural_vfx.js` | MIT | < 12 KB | Zero-texture Three.js explosion bursts, hit sparks, shield rings, ribbon trails, and water splashes (seeded deterministic `update(dt)`/`dispose()`) | 2D Canvas games |
| `presets/systems/{combo_meter,ghost_recorder,instant_retry_progress,wfc_tile_solver}.js` | MIT | < 4 KB each | Retention/feel hooks (combo decay, ghost time-trial replay, `<1s` instant retry + personal best, seeded WFC tilemaps) | Genres where those mechanics do not fit |

**Explicit Exclusions (Do NOT Introduce)**:
- **No `LYGIA`**: non-commercial Prosperity Public License 3.0.0 (30-day commercial trial limit).
- **No `Vite` / `vite-plugin-singlefile`**: host `esbuild` (`buildWebH5OfflineBundle`) already emits verified single-file offline HTML with SHA-256 manifests and zero external URLs.
- **No `Trystero` / public P2P relays**: violates AgentForge's zero-external-URL offline bundle audit and minigame container policies.
- **Rapier async init**: always `await RAPIER.init()` before constructing a `RAPIER.World`, and keep pure rules/SOCD unit tests fast without requiring WASM where possible.

## 3. Offline Hygiene, Performance & Dual-Platform Parity

1. **Zero external network URLs**: Bundle Three.js and approved local packages via host `esbuild`; never emit `<script src="https://...">`, Google Fonts CDN links, or remote texture URLs.
2. **Respect `bundleBudgetKb`**: Keep mobile/feed builds lean (typically `<= 2048 KB` initial package unless the user specifies otherwise); consult the library table above before adding WASM or heavy texture libraries, and subset CJK fonts or draw crisp vector icons/symbols.
3. **Dual Mobile + PC parity**:
   - Mobile portrait (`390×844` DPR 1 & 2): thumb-ergonomic touch buttons or `web_h5_virtual_joystick.js` inside bottom safe zone, zero HUD overlap with core action space, responsive `ResizeObserver` / DPR cap (`Math.min(devicePixelRatio, 2)`).
   - PC landscape (`1280×720`+): full keyboard controls (`WASD`/Arrows, `Space`/`Shift` drift/boost, `R` restart) with non-intrusive on-screen key hints.
4. **Telemetry hook (`window.__GAME_TELEMETRY__`)**: Expose a lightweight read-only telemetry snapshot (`state`, `score`, `lap`, `speed`, `heading`, `x`, `z`, `wallHits`, `driftCharge`, `fps`, `activeInputs`) so headless Chromium playtests can assert real gameplay responsiveness instead of pixel-only smoke checks.
5. **Symbolic visual craft**: When the user asks for symbolic cultural/holiday motifs without literal copy, enforce `forbiddenLiteralCopy` across HTML/DOM/canvas text and express themes through color arcs, props, landmarks, and emblems.

## 4. Zero-DOM Minigame Container Checklist

Use `canvasOnlyUi: true` for a zero-DOM Canvas 2D starter. Set optional `publishTargets` in `game_scaffold` or `game_author` to the intended destinations from `web_offline`, `douyin_mobile`, `douyin_pc`, `minitool_mobile`, and `toy_web`. Apply these container checks to `publishTargets: ["douyin_mobile", "douyin_pc"]` or to `minitool_mobile` as applicable.

- Keep the Canvas 2D path free of `ctx.clip()` for Douyin mobile compatibility. Preserve `this` when passing canvas helper methods as callbacks by using a wrapper or binding the method.
- Put `keydown` and `keyup` listeners in `targets/pc/` so mobile builds avoid `h5.keyboard` warnings. Start the `keydown` handler with `if (event.repeat) return;`. Pair `dy.onWindowResize`, `onSafeAreaChange`, and `onHostSafeAreaChange` subscriptions with matching unsubscribe hooks in the applicable `unmount()`, `pagehide`, or `onHide` teardown.
- Normalize pointer coordinates before hit testing to avoid `PC-BC-15` errors. Use `const x = Number.isFinite(e.x) ? e.x : Number.isFinite(e.clientX) ? e.clientX : 0` and the same fallback for `y` and `clientY`.
- Keep Douyin `Feed` and `Detail` lifecycle handlers separate. Load the `detail` subpackage on demand via dynamic `import()` from Feed or entry modules. Pause or reset simulation as appropriate on `unmount()`. Check `openplay.json` and any self-drawn Detail button together so `customDetailEntryButton` yields exactly one entry control.
- Use deterministic trauma-based camera shake and keep `Math.random()` out of render and draw loops.
- Use SDK-supported audio loading and avoid `Audio().preload` outside the container SDK contract. Verify `.ogg`, `.webp`, and `.woff2` on the target runtime. Prefer `.mp3` or `.wav`, `.png` or `.jpg`, and subset `.ttf` or system font fallbacks.

## 5. Verification, Startup & Packaging

- Run `game_verify(check="playtest_verify")` to execute both deterministic `tests/*.test.mjs` AND headless Chromium multi-viewport playtests (Mobile portrait + PC landscape, simultaneous multi-key chords, zero console/page errors, `motion-strip.png`, `playtest-telemetry.json`).
- Run `game_verify(check="game_qc")` for syntax, offline cleanliness, forbidden copy, pixel health, and frozen-frame checks. Review `web_h5_platform_compat`, `web_h5_bundle_budget`, `web_h5_startup_timing`, and `audio_unregistered_files` for platform audit findings. Resolve `container_compat_unverified` with checks in the intended container.
- Warm up fonts and caches asynchronously on PC. Check `startupTiming.firstAnimationFrameMs` in `playtest-telemetry.json` against `maxFirstFrameMs` (1500 ms by default) and investigate `slow_first_frame` warnings.
- Pair a normal gameplay capture with a `?debugHitbox=1` capture using `captureHitboxOverlay: true`. Verify the `hitbox-overlay` frame and `hasHitboxOverlay: true` before scoring hitbox alignment above the visual-only cap. Treat `missing_hitbox_overlay_evidence` as a gap in that claim.
- Run `game_verify(check="visual_review")` with a heterogeneous multimodal reviewer scoring all 7 `gameScorecard` axes.
- AgentForge `game_export(action="export_bundle")` emits a single-IIFE offline bundle. Hand off ES modules with a dynamic `import()` for `detail` when Douyin `pack` or `pack-pc` needs to split subpackages.
- Hand off verified packages to external publish CLIs (Douyin, MiniTool, or Toy) only after slice approval. Before re-uploading a draft, inspect `task_id` in the existing `state.json` and verify it identifies the intended draft.
