---
name: 3d-webgl-html-showcase
description: Author offline single-file Three.js WebGL2 interactive 3D showcases (dynamic water ripples, shaders, lighting, camera presets, HUD) from baked GLB assets inside an isolated modeling worker sandbox.
domain: modeling
kind: workflow
targetRoles: [worker:modeling_html_showcase_coder]
loadPolicy: auto_on_domain_task
---

# Offline Three.js WebGL2 Interactive HTML Showcase Skill

Author a self-contained, interactive Three.js WebGL2 viewer that renders a baked `.glb` model with real-time dynamic animation (water ripples, atmospheric dust, reflections, camera presets, and HUD controls) and compiles cleanly via host `esbuild` into a single offline `.html` file.

## 1. Sandbox Entrypoint & Bundling Contract

- **Staged Starter.** Start from `context/starter-showcase.ts` and `context/parity-manifest.json` when staged. Preserve the exact Blender vertical FOV and HDRI rotation and retain all `window.__SHOWCASE__` QA hooks (`ready`, `setPreset`, `getPresets`, `setTime`, `toggleComparison`, `getStats`).
- Write the runnable TypeScript/ESM entrypoint to `output/showcase.ts` (or the requested `outputFilename`). Split custom GLSL shaders or HUD helpers cleanly into sibling files under `output/` (`output/*.ts`, `output/*.glsl`).
- Import `three` and its addons from the root `node_modules`. The host's `buildHtmlShowcase` uses `esbuild` to inline the bundle into one offline HTML file, audit external URLs, and verify the written file with SHA-256. Vite and `vite-plugin-singlefile` are unused because the host already bundles and verifies the complete file.
- **`camera-controls`** (MIT, ~61 KB) is wired by default in `context/starter-showcase.ts` for damped orbit, pan, and zoom. Use `fitToBox` for views without an authored camera and `setBoundary` with the loaded model bounds to constrain panning.
- **`postprocessing`** (pmndrs/postprocessing, Zlib, ~451 KB) is available for explicitly requested effects. **`@dgreenheck/ez-tree`** (MIT, ~4.3 MB due to inline textures) is available for real-time WebGL foliage in standalone browser showcases when the bundle budget allows. Keep Blender Cycles `bpy` workflows on PineCourt foliage cards or Blender geometry nodes.
- LYGIA is excluded because of the non-commercial restrictions in its Prosperity License.
- Load the host-injected baked GLB asset via `(window as { __AGENTFORGE_GLB_BASE64__?: string }).__AGENTFORGE_GLB_BASE64__` decoded into an `ArrayBuffer` and passed to `GLTFLoader.parse(...)` (with optional `?glb=` fallback when running outside inline bundle mode).
- **Optional Host Payloads.** Decode `window.__AGENTFORGE_HDRI_BASE64__` as the same-source `.hdr` used by Cycles, load it with `HDRLoader` from `three/addons/loaders/HDRLoader.js` (r180+), and prefilter it with `PMREMGenerator`. Apply camera and environment settings from `window.__AGENTFORGE_PARITY_MANIFEST__` and use `window.__AGENTFORGE_CYCLES_VIDEO_URL__` and `window.__AGENTFORGE_CYCLES_STILLS__` for the comparison view when provided.

## 2. WebGL2 Visual & Dynamic Craft Guardrails

- **Native Hardware MSAA & High-Radiance HDRI.** For skies with `L > 10`, set `antialias: true` and `THREE.ACESFilmicToneMapping` and call `renderer.render(scene, camera)`. The default `EffectComposer` render target bypasses native hardware MSAA, and `UnrealBloomPass` can wash out high-radiance skies with white glare.
- **Exposure and Bloom.** Tune `toneMappingExposure` (`0.95–1.18` as a starting range) and clamp excess GLB emissive intensity. For lower-radiance scenes that call for bloom, start with `BloomEffect` settings of `luminanceThreshold >= 0.85` and `intensity <= 0.25`.
- **Optional Postprocessing.** When bloom, vignette, SSAO, or SMAA is explicitly required, prefer `postprocessing` over Three.js's built-in `EffectComposer` for merged effects and WebGL2 multisampling (`new EffectComposer(renderer, { multisampling: 4 })`). Keep native `renderer.render(scene, camera)` as the default for HDRI skies with `L > 10` to avoid glare and washout.
- **Organic Planar Reflections.** Feather Three.js `Reflector` edges on ground puddles and water using exported vertex-color `COLOR_0` shoreline masks and multi-octave fBm noise. Verify zero visible straight polygon seams in every preset.
- **Genuine Real-Time Motion**: for dynamic water, foliage, or atmospheric scenes, animate custom `ShaderMaterial` uniforms (multi-directional Gerstner/circular ripples, specular reflection perturbations, caustic shimmer, floating particles) smoothly every frame via `requestAnimationFrame` with interactive pause/speed/ripple-intensity controls.
- **Optical & Interaction Discipline.** Use damped `CameraControls` with sensible polar and distance bounds so the camera stays inside architectural shells and above water floors. Include at least three preset viewpoints (wide establishing, hero detail, atmospheric angle). HUD buttons call `window.__SHOWCASE__.setPreset(id, { animate: true })` to ease into the new pose with `setLookAt(..., true)`. Pause the authored trajectory when a user takes camera control.
- **Zero-CDN & Deterministic QA.** Use zero external `http(s)://` script or asset URLs, as checked by `verify_html_webgl`. Keep the collapsible HUD compact and clear of the subject. Make `window.__SHOWCASE__.setPreset(id)` restore the selected preset's camera and render state immediately on every call for automated Cycles vs. WebGL2 comparisons. Use `setLookAt(..., false)` followed by `controls.update(0)` before rendering the preset.
- **Zero Errors & Clean Lifecycle**: guard WebGL context loss, resize cleanly on `window.resize`, and avoid per-frame geometry/material allocations inside the render loop.

### Three.js r152+ Color & Texture Gotchas

- With default color management, `THREE.Color.set("#hex")` and `new THREE.Color("#hex")` already convert sRGB to the linear working color space. Skip a second `.convertSRGBToLinear()` call to preserve albedo, fog, and light tints.
- `HDRLoader.parse(arrayBuffer)` returns a descriptor with `width`, `height`, `data`, and `type`. In Three.js 0.187.0 it leaves `format` unset. Build `new THREE.DataTexture(tex.data, tex.width, tex.height, tex.format ?? THREE.RGBAFormat, tex.type)`, copy the descriptor's `colorSpace`, `flipY`, `magFilter`, `minFilter`, and `generateMipmaps`, and set `needsUpdate = true`. Alternatively, `await loader.loadAsync(blobUrl)` returns the configured texture. With either path, set `mapping = THREE.EquirectangularReflectionMapping` before `PMREMGenerator.fromEquirectangular(texture)`.
- Large `clearcoatNormalMap` repeats on micro-droplets or flakes can shimmer with moiré and lose detail as distant mip levels average the normals. Use moderate repeats and cap anisotropy at `Math.min(6, renderer.capabilities.getMaxAnisotropy())`. Fade `clearcoatNormalScale` with camera distance or keep the fine normal amplitude subtle.

## 3. PineCourt-Grade WebGL2 Lookdev Parity

- **Direct Key and Shadows.** When `parity-manifest.keyLight` is declared, configure a `THREE.DirectionalLight` from it alongside HDRI PMREM. Enable `renderer.shadowMap.enabled`, select `THREE.PCFShadowMap`, and set `light.castShadow`. Fit the light's shadow camera tightly around the non-distant casters and receivers and set their `castShadow` and `receiveShadow` flags as appropriate. Tune `shadow.bias` and `shadow.normalBias` while checking for acne and detached contact shadows. Keep distant horizon geometry outside the shadow pass.
- **Atmosphere and Azimuth.** When `parity-manifest.atmosphere` is declared, enable `THREE.FogExp2` using the staged density and a fog color matched to the horizon or sky. For a visible HDRI background, synchronize `scene.backgroundRotation.y` with `scene.environmentRotation.y`. A clean atmospheric sky dome may supply the visible sky when the brief calls for one. Align its horizon and sun direction with the environment reflections and directional key.
- **Grazing Textures and Foliage.** Set anisotropy on grazing ground and architectural maps up to `Math.min(6, renderer.capabilities.getMaxAnisotropy())`. Set `alphaToCoverage = true` on foliage materials with `alphaTest > 0` when MSAA is active on the render target. Check leaf edges and their shadows from the wide preset.
- **Staged AO and Lightmap.** Apply a staged `aoMapIntensity` to materials that already have an `aoMap`. If `window.__AGENTFORGE_LIGHTMAP_BASE64__` is staged, decode it locally and bind it as a `lightMap` on the intended meshes with the baked UV channel and color encoding. Use the lightmap for indirect GI and keep directional shadows live. Check AO strength and ambient light with the lightmap enabled to avoid darkening contacts twice.

## 4. Gallery-Grade Default HUD Contract

- Default `hudMode` to `"clean_gallery"`. Keep a minimal title crest, a compact bottom pill bar for camera presets, and subtle corner controls for info (`?`), hiding or restoring the HUD (`H`), fullscreen (`F`), and an optional comparison drawer toggle.
- Keep mesh counts, triangle counts, engine details, and sampling telemetry inside the closed-by-default `?` info popover. Show persistent telemetry only when `hudMode === "debug_telemetry"` is explicitly requested.
- Preserve all six `window.__SHOWCASE__` hooks (`ready`, `setPreset`, `getPresets`, `setTime`, `toggleComparison`, `getStats`). Keep existing stats fields and report renderer state (including MSAA, shadows, and tone mapping) and HUD state (including mode, visibility, and info panel state) from `getStats()`.
- Hide `#loading-overlay` / `[data-loading-overlay]` or apply the showcase's `overlayHidden` state before setting `window.__SHOWCASE__.ready = true`.
  Complete any fade-out first so the initial screenshots and canvas motion verification capture the loaded scene.
