---
name: 3d-organic-and-hybrid-assets
description: Govern asset routing and Blender refinement for complex organic 3D subjects (characters, animals, draped cloth, botanical scenes) so pure bpy code never degrades into crude primitive blockouts.
domain: modeling
kind: workflow
targetRoles: [brain, director, worker:blender_scene_coder]
loadPolicy: on_demand
---

# Organic & Hybrid 3D Asset Production Workflow

Activate whenever a 3D brief involves humans, anime/stylized characters, furred animals, tailored/pleated clothing, hands/faces, or multi-species natural ecosystems.

## 1. Honest Feasibility Gate (Before Writing Any `bpy` Code)

Pure procedural `bmesh` Python excels at parametric geometry, architectural structures, stylized props, terrain, and scattering—but **hits a hard visual ceiling** on organic anatomy, sculpted cloth creases, hair strands, and expressive faces.
- **NEVER pretend raw joined UV-spheres/cylinders equal photorealistic anatomy.**
- Choose and disclose the `assetRoute` explicitly in Phase-1 proposals:
  1. `hybrid_gen3d_plus_blender` (preferred when generative 3D providers are enabled under Option B): generate multi-view concept anchors → generate high-detail base mesh (`.glb`/`.obj`) → import into Blender for cleanup, retopology/decimation, rigging, cloth/fur enhancement, Cycles lighting, animation, and UV-baked export.
  2. `imported_asset_kitbash` (preferred when user supplies or licenses base `.glb`/`.fbx`/`.vrm`/`.blend` character/prop meshes): import verified base assets into Blender, customize materials/proportions/poses, and build bespoke environment/lighting/animation around them.
  3. `procedural_bpy` (only when user explicitly chooses pure-code stylized/miniature craft after seeing trade-offs): constrain design to cohesive sculptural/stylized aesthetics where procedural curvature and bevels look intentional rather than broken realism.

## 2. Blender Organic Refinement Standards

- **Silhouette & Anatomical Flow**: avoid disconnected sausage limbs or bulging flat eyeballs; recess eyes beneath sculpted eyelids with separate wet corneal shells, give animals/figures proper shoulder/hip mass flow and grounded paws/feet.
- **Cloth & Soft Goods**: use cloth simulation (`CLOTH` modifier baked to a natural rest frame) or multi-frequency sculptural fold displacement + solid thickness (`SOLIDIFY`) + stitched seam edge bevels rather than flat wavy planes or rigid extruded cubes.
- **Botanical & Terrain Realism**: vary blade curvature, height, and color per instance via `Object Info -> Random`; separate hero clearance zones with exact oriented bounding boxes (OBBs); ensure background trees/hills are detailed enough that water reflections never show blocky low-poly blobs.
