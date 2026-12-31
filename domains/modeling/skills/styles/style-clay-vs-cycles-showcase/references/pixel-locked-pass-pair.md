# Pixel-locked pass pair

1. Keep both render passes in one Blender scene with a shared camera and frame range. Use linked geometry and a separate view layer or material override for the clay pass. Lock resolution, percentage scale, render border, lens, sensor fit, camera shift, and frame sampling before rendering either pass.
2. Use one neutral matte material on the clay objects, with a broad studio key that reveals cavities and bevels. Keep the clay water surface level. Where the beauty pass uses ripples, drive them through its shader or keep any displaced areas inside the same outer silhouette so the wipe stays aligned.
3. Render the opening and the most extreme motion frame in both passes with `render_studio_still(action="render_sequence")`. Pair outputs by frame number, including startup offset. Compare a split through hard silhouette edges, then test the planned wipe direction across those edges.
4. Inspect the two passes at full size for silhouette drift, clay highlight clipping, texture leakage, and beauty detail. Turn off per-pass auto-crop and preserve the same output canvas throughout assembly.
