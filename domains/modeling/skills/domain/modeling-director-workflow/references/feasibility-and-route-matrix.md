# 3D Modeling Feasibility & Asset Route Matrix

Use this matrix during Modeling `ideation` and `refine` to choose an honest, high-craft `assetRoute` instead of forcing pure procedural `bpy` code onto subjects where primitive assembly breaks visual credibility.

| Subject Class | Recommended `assetRoute` | Why & Quality Ceiling | Required Risk Disclosure if Pure `procedural_bpy` Is Chosen |
| --- | --- | --- | --- |
| Mechanical enclosures, brackets, gears, threads, housings | `cad_sculta` (+ optional `procedural_bpy` staging) | Watertight B-rep solids, exact mm tolerances, clean fillets and 3-view SVG blueprints | Only use `procedural_bpy` if artistic bevel variation overrides CAD precision |
| Product mockups, architectural interiors, geometric props, modular furniture | `procedural_bpy` + catalog presets (`presets/materials`, `presets/hdri`, `presets/blender-rigs`) | Clean quad/subdiv hard-surface topology + CC0 PBR maps produce studio-grade results | Reuse catalog textures and HDRIs rather than bare procedural colors |
| Stylized diorama, low-poly/miniature props, simple botanical clusters | `procedural_bpy` (Geometry Nodes + subdiv + catalog PBR) | Controlled artistic abstraction reads cleanly when proportions and lighting are disciplined | Avoid marketing pure-code spheres/cylinders as photorealistic live-action |
| Realistic or anime human characters, articulated hands/faces, pleated draped clothing, groomed animals | `hybrid_gen3d_plus_blender` or `imported_asset_kitbash` | Sculpted anatomy, hair cards/strands, and cloth simulation require dedicated sculpted meshes or generative 3D base meshes refined in Blender | **MANDATORY WARNING**: pure `bpy` math primitives risk bowling-ball silhouettes, stiff limbs, and uncanny geometry; either obtain user approval for stylized abstraction or route hero meshes via generative 3D / external asset import |
| Dense natural ecosystems (meadows, trees, rippled ponds, wildflowers) | `procedural_bpy` (Cycles + Geometry Nodes instancing) for hero renders; **baked cards/decimated proxy** for real-time GLB | High-density foliage renders beautifully in Cycles but cannot export 70k unbaked instances cleanly to WebGL/Godot | Explicitly separate Cycles beauty assets (`.blend` / MP4 / PNG) from real-time baked proxy `.glb` |

## Cross-Platform Delivery Decision Rule

- **Need 100% Cycles photoreal lighting, particle hair, caustics, and animated storytelling?** → Target `blender_animation_video` or `clay_vs_render_video` (MP4 + `.blend`).
- **Need interactive 360° orbit in browser or Godot runtime?** → Target `web_threejs` / `interactive_html_showcase` / `godot_game` AND set `bakePolicy: { required: true, resolution: 2048, maps: ["baseColor", "normal", "roughness", "metallic", "ao"] }`.
- **Need both lossless Cycles fidelity and 360° interactive inspection?** → Plan a dual-mode showcase (`interactive_html_showcase` combining lossless Cycles plates/video with a UV-baked `.glb`).
