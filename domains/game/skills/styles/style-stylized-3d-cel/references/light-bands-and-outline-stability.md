# Stylized 3D Cel Light Bands, Rim Separation & Outline Stability

## 1. Multi-Band Toon Shading Recipe
- **Godot 4 (`cel_outline_3d.gdshader`)**: use `render_mode diffuse_toon, specular_toon`, a 2-to-3 band step (`band_cut = 0.42`, `band_softness = 0.03–0.05`) with a hue-shifted shadow tint (cool violet/indigo shadow for warm sunlight, never dead grey), plus a Fresnel rim light (`rim_power = 3.0–3.8`, `rim_strength = 0.45–0.65`) gated by light attenuation.
- **Web/H5 Three.js**: use `MeshToonMaterial` with a 3-band or 4-band nearest-filtered `DataTexture` `gradientMap` (`minFilter = magFilter = NearestFilter`), paired with warm directional key light, cool hemisphere sky/ground bounce, and optional custom `onBeforeCompile` rim highlight.

## 2. Anti-Crawl Inverted-Hull Outlines
- Extrude closed, smooth-normal hero meshes along averaged vertex normals with front-face culling (`cull_front` in Godot; `THREE.BackSide` in Three.js).
- Clamp world-space outline thickness by camera distance (`clamp(dist * 0.0045, 0.012, 0.055)`) so distant karts/props do not turn into black blobs and close-ups stay crisp.
- Omit inverted-hull shells on ultra-thin spokes, antennae, or alpha-cutout foliage; use subtle emissive or color-edge separation instead.

## 3. Grounding, Speed Readability & Verification
- Always anchor dynamic 3D actors with a dark grounded contact blob shadow (independent of toon light bands) so elevation and drift angle read instantaneously.
- Verify near, far, turning, and peak-action frames via `game_verify(check="capture_sheet")` + `motion-strip.png` to confirm zero outline crawl or shadow banding flicker.
