# Turntable and grazing light

1. Preserve the model's physical scale and place the turntable pivot on its support footprint. In Blender, use a neutral clay material override with metallic 0 and roughness around 0.8 as an inspection baseline. Lock the sweep, exposure, lens, and framing for the primary images.
2. Render the front, opposing profiles, back, and a front three-quarter view. Use a broad key at an oblique angle and set fill low enough that bevels and inset surfaces have distinct values. Leave consistent clearance around the longest profile.
3. Add one close grazing-light view for each high-risk seam or broad surface. Lower the key and rotate it until the reflected stripe runs across the joint. Use that view to trace shading breaks into the surrounding faces and annotate the affected part.
4. Use `render_studio_still(action="turntable")` or matched stills for the proof. Inspect the support shadow through the turn and compare front and rear views for faceting, asymmetry, or flipped shading. Record the model revision and view angle for each defect.
