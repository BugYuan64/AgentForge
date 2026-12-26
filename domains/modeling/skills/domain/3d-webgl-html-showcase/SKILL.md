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

- Write the runnable TypeScript/ESM entrypoint to `output/showcase.ts` (or the requested `outputFilename`). Split custom GLSL shaders or HUD helpers cleanly into sibling files under `output/` (`output/*.ts`, `output/*.glsl`).
- Never load scripts, fonts, HDRIs, or textures from external CDNs (`https://...`); every runtime dependency must import from local `three` / `three/examples/jsm/...` packages bundled by host `esbuild`.
- Load the host-injected baked GLB asset via `(window as { __AGENTFORGE_GLB_BASE64__?: string }).__AGENTFORGE_GLB_BASE64__` decoded into an `ArrayBuffer` and passed to `GLTFLoader.parse(...)` (with optional `?glb=` fallback when running outside inline bundle mode).

## 2. WebGL2 Visual & Dynamic Craft Guardrails

- **Calibrated Tone Mapping & Bloom**: use `THREE.ACESFilmicToneMapping` with balanced `toneMappingExposure` (`0.95–1.18`), clamp over-bright GLB emissive intensities when needed, and configure `UnrealBloomPass` conservatively (`strength <= 0.25`, `threshold >= 0.85`) so emissive signs, wet reflections, and subtle light pools never blow out to solid white.
- **Genuine Real-Time Motion**: for dynamic water, foliage, or atmospheric scenes, animate custom `ShaderMaterial` uniforms (multi-directional Gerstner/circular ripples, specular reflection perturbations, caustic shimmer, floating particles) smoothly every frame via `requestAnimationFrame` with interactive pause/speed/ripple-intensity controls.
- **Optical & Interaction Discipline**: provide smooth `OrbitControls` with sensible polar/distance bounds so the camera never clips outside architectural shells or under water floors, plus 3+ preset camera viewpoints (wide establishing, hero detail, atmospheric angle) and a clean collapsible HUD.
- **Zero Errors & Clean Lifecycle**: guard WebGL context loss, resize cleanly on `window.resize`, and avoid per-frame geometry/material allocations inside the render loop.
