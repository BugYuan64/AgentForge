# Foil Layer & Prompt Blueprint (Clean-Room Reference)

Layer recipes, prompt tokens, and shader formulas for `style-holographic-foil-card`.

## 1. Layer Stack Order (Back → Front in `render_html` / `composite`)

1. **Card Stock Base (`z: 0`)**: brushed silver, obsidian matte, or warm pearl cardstock texture with rounded frame border (`>= 8%` safe margin for text).
2. **Backdrop Art Plate (`z: 1`)**: clean text-free generated environment or graphic geometry (low-mid contrast so hero pops).
3. **Spectral Foil Sweep (`z: 2`, `mix-blend-mode: color-dodge` or `screen`, `opacity: 0.28–0.52`)**: diagonal multi-stop iridescent gradient perturbed by subtle SVG `feTurbulence` or seeded canvas noise bands, masked to keep hero faces and reading panels clean.
4. **Hero Subject Cutout (`z: 3`)**: `remove_background` PNG with subtle directional drop shadow grounding it over the foil backdrop.
5. **Contour Glint Rim (`z: 4`)**: alpha-masked highlight sweep raised to a tight specular falloff (`pow(max(sin(band), 0.0), 12.0)`) restricted to subject rim and border frame bevels, plus sparse diamond sparkle stars.
6. **Surface Print Frame & Typography (`z: 5`, ZERO parallax offset)**: crisp real vector hairlines, metallic frame corners, title band, stat/info box on opaque or frosted high-contrast plate (`>= 4.5:1`).

## 2. Single-Pass Diffusion Prompt Architecture (`executionTokens.forDiffusion`)

- **Base art plate (for Chromium composition — preferred)**:
  `Clean full-bleed collector illustration of <USER_SUBJECT>, dramatic sculptural rim light, crisp silhouette separated from atmospheric <USER_SETTING>, rich metallic dark/pearl tonal range, centered hero framing leaving clean upper header and lower caption breathing room, zero text, zero borders, zero card frame, zero watermarks.`
- **Recommended `antiDriftNegatives`**:
  `baked card text`, `gibberish numbers`, `garbled logo`, `plastic oversaturated rainbow wash`, `flat muddy foil`, `obscured face`, `white cutout halo`, `fake copyright badge`, `watermark`.

## 3. Interactive / Downstream Lenticular & Parallax Formulas

When packaging plates via `image_qc_and_handoff(action="export_handoff")` for `video` (Remotion) or `modeling` (Three.js/Godot):

- **Parallax UV shift**: `uv_layer = uv + (V.xy / max(abs(V.z), 0.35)) * layerDepth * 0.14` (type layer uses `layerDepth = 0.0`).
- **Dual-state lenticular flip**: normalize absolute view angle by flip angle, apply `smoothstep(0.45, 0.55, normAngle)` to blend State A / State B, and fade fine stripe contrast using `fwidth(U * pitch)` at small screen sizes to eliminate moiré banding.
