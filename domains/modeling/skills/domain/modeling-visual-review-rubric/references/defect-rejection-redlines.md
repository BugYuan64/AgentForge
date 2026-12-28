# 3D Modeling Defect Rejection Red Lines

Flag ANY of the following observations as `severity: "blocking"` (which forbids `verdict: "approve"`):

1. **Primitive Blockout & Uncanny Organic Geometry (`geometry_topology`)**:
   - Organic animals, humans, or draped garments visibly constructed from raw spheres, cylinders, cubes, or flat subdivided sheets lacking anatomical joints, cloth creases, seams, or believable mass.
2. **Excessive DoF Blur or OIDN Smear (`lighting_material` / `style_fidelity`)**:
   - Primary subject, secondary focal props, or hero fur/foliage rendered blurry due to overly shallow aperture (`f/1.4–f/2.6`) or under-sampled denoising smear.
3. **Frame-Edge Intrusion & Background Blockiness (`layout` / `geometry_topology`)**:
   - Stray truncated branches, floating cylinders, or unmodelled proxy shapes visible at frame borders or reflected as blocky low-poly blobs in water/glass surfaces.
4. **Mesh Clipping & Floating Contact (`geometry_topology`)**:
   - Grass blades piercing through cloth/satchels/animals, overlapping leather straps self-intersecting, or props hovering without grounded contact shadows.
5. **Reference Anchor / Subject Drift (`continuity` / `style_fidelity`)**:
   - When `REF_*` attachments are present, failing to call out missing key elements, inverted lighting polarity, or dramatic fidelity drop compared against the reference.
6. **Unbaked / Zero-UV Real-Time GLB (`lighting_material` / `geometry_topology`)**:
   - When delivery targets Three.js / HTML 360° / Godot, missing `TEXCOORD_0` UVs or zero baked PBR textures causing procedural Cycles shaders to collapse to flat uniform color.
7. **Clay-vs-Render Pass Mismatch (`continuity`)**:
   - Camera shift, framing mismatch, or Cycles-only surface details (e.g. water ripples when flat clay water was specified) leaking into the white-model clay pass.
8. **Monotonous Proxy Horizon & Barren Midground (`geometry_topology` / `layout`, `3d_scene_env` only)**
   - Smooth proxy mounds or repetitive silhouettes flatten the horizon, or an empty midground lacks transitions and scale props, breaking foreground-to-background depth.
9. **Unmotivated Monochrome Flat-Value Wash & Missing Practicals (`lighting_material`, unless `monochrome_intentional`)**
   - Gray-on-gray values collapse the hero and environment into a flat wash, or practicals required by the color script are absent or lack a believable source. Apply an explicit `monochrome_intentional` exemption while checking the brief's value and lighting requirements.
10. **Blotchy Low-Frequency Procedural Sky Dominating Reflections (`lighting_material` / `style_fidelity`)**
    - Broad procedural color blobs dominate metal, glass, or water reflections and obscure material response or environmental cues.
11. **Lumpy / Plastic-Chrome Metallic Clearcoat Surfacing (`lighting_material` / `geometry_topology`)**
    - Unintended surface waviness or inflated clearcoat makes a specified metal finish read as lumpy plastic chrome. Cite the affected surface and whether the defect comes from geometry or shading.
12. **Developer Telemetry Banner Contaminating Clean Gallery HTML Viewport (`readability_hud`, when `hudMode === "clean_gallery"`)**
    - Developer statistics, debug overlays, or test banners appear in the actual delivered WebGL2 HTML viewport.

For Red Line 3, assess deliberate foreground and midground framing by whether it creates readable depth, preserves the focal silhouette, and looks grounded. Accidental border intrusion and reflected proxy geometry remain blocking.
