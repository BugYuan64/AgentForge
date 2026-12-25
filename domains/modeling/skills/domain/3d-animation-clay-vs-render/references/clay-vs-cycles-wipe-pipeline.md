# Clay-vs-Cycles Synchronized Pass & Wipe Pipeline

## 1. Exact Dual-Pass Alignment

To guarantee zero jitter or parallax drift between White-Model (`CLAY`) and Photoreal (`BEAUTY`) outputs:
1. Build the complete geometry, camera rig, and animation keyframes FIRST before applying any material overrides.
2. In `CLAY` pass:
   - Apply a uniform mid-gray satin clay material (`base ~ 0.48–0.56`, AO cavity distance `0.18–0.25m`, `roughness ~ 0.38–0.44`) to all hero and terrain meshes.
   - If `flatClayWater` is requested, replace water displacement/ripples with a smooth flat gray plane shader.
   - Disable volumetric haze, bokeh dust sprites, and optional fine hair particle haze so sculpted form reads cleanly.
   - Light with bright overcast studio daylight + clean directional key sun so every crease, bevel, and fold casts crisp shadows.
3. In `BEAUTY` pass:
   - Keep exact same mesh transforms, camera focal length, sensor size, and animation frames.
   - Enable Cycles GPU (`configure_cycles_device(scene, "auto")`), AgX color management, OIDN (`RGB_ALBEDO_NORMAL`), adaptive sampling, and full PBR/Hair/Water shaders.

## 2. Video Transition Modes (`clayVsRenderSpec.mode`)

- `hard_cut`: first half (`clayDurationSec`) plays `CLAY` pass, second half (`beautyDurationSec`) cuts seamlessly into `BEAUTY` pass repeating or continuing the action loop.
- `wipe`: animated vertical curtain sweeping left-to-right across synchronized `CLAY` and `BEAUTY` frame sequences with a crisp 2px hairline.
- `diagonal`: angled split wipe emphasizing foreground-to-background transformation.
- `side_by_side`: synchronized split-screen playback for portfolio inspection.
