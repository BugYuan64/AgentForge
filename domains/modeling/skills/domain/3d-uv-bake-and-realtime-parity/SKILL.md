---
name: 3d-uv-bake-and-realtime-parity
description: Ensure Blender procedural Cycles materials survive GLB export to Three.js WebGL, HTML 360° showcases, and Godot 4 by enforcing clean TEXCOORD_0 UVs and PBR texture baking.
domain: modeling
kind: workflow
targetRoles: [director, worker:blender_scene_coder]
loadPolicy: on_demand
---

# UV Unwrapping, PBR Baking & Real-Time GLB Parity

Activate whenever `targetDelivery` includes `web_threejs`, `godot_game`, or `interactive_html_showcase`, or whenever `bakePolicy.required` is `true`.

## 1. Why Procedural Cycles Shaders Fail in GLB / WebGL / Godot

glTF 2.0 / `.glb` ONLY exports standard PBR scalar values and **image textures mapped via `TEXCOORD_0` UV coordinates**. Blender procedural node trees (`ShaderNodeTexNoise`, `Voronoi`, `ColorRamp`, `ShaderNodeMix`, `ShaderNodeBsdfHairPrincipled`, Geometry Nodes attributes) are **silently dropped** on glTF export unless baked into image textures first.

## 2. Mandatory UV & Bake Workflow Before GLB Export

1. **Non-Overlapping Hero UVs (`TEXCOORD_0`)**:
   - Unwrap every exported hero mesh cleanly (`smart_project` with `island_margin >= 0.02`, or explicit seam unwraps for organic/character meshes).
   - Verify every exported mesh primitive contains `TEXCOORD_0` before saving `.glb`.
2. **Bake Procedural Shaders to Standard PBR Maps**:
   - Use Cycles Bake (`1024px` or `2048px` per `bakePolicy.resolution`) to bake procedural materials into packed PNG/JPEG image textures:
     - `BaseColor` (`DIFFUSE` with direct/indirect lighting disabled, color pass only, `sRGB`)
     - `Roughness` (`ROUGHNESS`, `Non-Color`)
     - `Normal` (`NORMAL`, tangent space, `Non-Color`)
     - Optional `AO` (`AO`) and `Metallic` maps
   - Wire baked `ShaderNodeTexImage` nodes directly into a clean `Principled BSDF` (zero procedural nodes left upstream of the exported material!).
3. **Real-Time Proxy Separation for Heavy Cycles Effects**:
   - Particle hair, 70k individual grass blades, and heavy path-traced caustics cannot export 1:1 into WebGL. Bake clean surface detail onto hero meshes, convert key foliage/fur silhouettes into lightweight cards/proxies if needed, and keep total real-time GLB within `polycountBudget`.
4. **QC Verification Gate**:
   - Run `inspect_glb(action="qc", projectDir=..., glbPath=...)`: real-time targets require `hasUv === true`, `textureCount > 0` (when materials are declared), `degenerateTriangleCount === 0`, and valid bounding dimensions/pivot grounding.
