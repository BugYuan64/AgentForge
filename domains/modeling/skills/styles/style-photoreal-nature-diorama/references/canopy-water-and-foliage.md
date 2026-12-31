# Canopy, water, and foliage

1. Block the hero cluster and pond edge at scene scale, then view the composition with a neutral material. Keep a foreground opening to the hero and model two offset background ridge lines. Check the terrain from the water reflection angle while layout changes are cheap.
2. Scatter foliage with a fixed seed and species-level height ranges. Use a mask to clear stems from paths and prop footprints. Put the canopy shadow across part of the hero area and adjust sun angle until a break in the canopy reveals the main subject.
3. Test water at a grazing angle with an IOR of 1.333. Use a broad ripple and finer normal detail at different scales. Give the far shore enough reflected geometry to sustain its silhouette. Compare crops with and without Cycles denoising around fur and leaf edges before choosing sample counts.
4. For realtime delivery, pad foliage cards with matching RGB edge colors and transparent margins. Check the cutouts at near and far mip levels under motion. Render a wide view and a reflection detail with `render_studio_still(action="render_scene")` and inspect edge breakup, visible card planes, and canopy-shadow continuity.
