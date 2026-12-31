---
name: style-scifi-archive-terminal
description: Direct crisp sci-fi archive terminal and frosted-glass dossier motion graphics in VideoCreator video-code with monotone Hermite timelines, model-space diagonal scanlines, staggered text decryption reveals, and harmonic telemetry coupling.
domain: video
domains: [video, media]
kind: style
targetRoles: [director, worker, visual_reviewer]
loadPolicy: on_demand
styleKeywords: ["scifi archive terminal", "frosted glass hud", "classified dossier ui", "telemetry terminal motion", "科幻档案终端", "机密终端界面", "磨砂玻璃解密", "精密遥测终端"]
---

# Sci-Fi Archive Terminal · 科幻档案终端

Author cool, clinical sci-fi dossier and precision hardware-telemetry videos in pure-code Remotion (`productionTrack: "code_motion"`). Strictly generic and IP-free: focus on glass optics, grid discipline, synchronized boot choreography, and real 3D-to-HUD annotation math with zero task reference slideshows.

Read [Terminal timeline and callout spec](references/terminal-timeline-and-callout-spec.md) via `media_catalog(action="read_skill", skillId="style-scifi-archive-terminal", subPath="references/terminal-timeline-and-callout-spec.md")` for monotone cubic Hermite interpolation, diagonal scanner projection, and callout anchoring.

## 1. Pipeline & Primitive Wiring

- Combine `Procedural3DStage` / `ThreeCanvas` (optional central rotating/exploding archive object), `EditorialKineticStage`, `DiegeticLabel`, and custom SVG/Canvas overlay layers driven from **one shared master clock** in `shots/_shared/<world>.tsx`.
- Keep all typography real and crisp using `theme.fontMono` for telemetry/indexes and `theme.fontDisplay` / `theme.fontSans` for dossier headers.
- Honor 1080p typography floors strictly: `>= 56px` headlines, `>= 28px` section headers, `>= 22px` callout annotations, `>= 20px` metadata—never shrink dense UI labels to unreadably tiny `10–12px` terminal noise.
- Keep main content inside `x = 88..1832`, `y = 128..850`, and keep the bottom lane (`y = 855..1080`) clear for subtitles when spoken copy is present.

## 2. Synchronized Motion Choreography

- **Single Clock & Monotone Hermite Tracks**: evaluate model rotation/disassembly, diagonal scan progress, frosted-glass clarity wipe, and text reveals from one normalized shot/sequence clock using monotone cubic Hermite knots (zero end slopes) so motion glides briskly with **zero unintended overshoot**.
- **Model-Space Diagonal Scanner**: anchor scanner endpoints in 3D object coordinates and project them through the active camera matrix. During lock-on, draw segments `[0, g/2]` and `[1 - g/2, 1]` closing toward center before retracting, then trigger the top-down clarity front.
- **Frosted-Glass Decryption Reveal**: keep underlying dossier copy stationary and slide opaque/frosted horizontal cover masks off each field with staggered frame delays tied to the clarity front passing its row.
- **Harmonic Telemetry Coupling**: drive both a live numeric readout and the central subject's rim light intensity from one smooth oscillator `p = (Math.sin(omega * t) + 1) / 2` so lighting and instrumentation visibly breathe together.

## 3. Palette & Visual Discipline

- Anchor high-contrast architectural neutrality (cool slate/charcoal or crisp alabaster laboratory ground + hairline `1px` rules + one disciplined diagnostic accent such as cyan, amber, or vermilion).
- Keep SVG leader callouts orthogonally bent (45° elbow + horizontal shelf) routed cleanly into outer margins so lines never cross over faces, hero parts, or competing text blocks.
- Keep `<= 64 KiB` per shot, zero `Math.random()`, zero CSS `transition` / `@keyframes`, and zero unapproved fictional organization logos.

## 4. Visual Reviewer Checks (`aestheticScorecard`)

- `typographyIntegration`: verify `>= 20px` legibility floor, `>= 4.5:1` contrast over frosted panels, and zero garbled placeholder codes or clipping.
- `compositionDepth` & `identityCohesion`: confirm 3D subject, diagonal scan, callout leaders, and dossier rows share one coherent coordinate space and single accent hierarchy.
- `motionBeatEnergy`: confirm monotone glide precision (no rubbery bounce) and visibly synchronized readout/rim-light pulse during holds.
- `openingHook`: verify the boot/scan lock-on reads clearly within the first 2–3 seconds.
