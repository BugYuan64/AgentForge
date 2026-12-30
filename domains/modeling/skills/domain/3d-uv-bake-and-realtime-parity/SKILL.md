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

glTF 2.0 / `.glb` carries standard PBR values, image textures bound to UV sets through `textureInfo.texCoord` (default `0`), and vertex colors such as `COLOR_0`. Bake Cycles procedural shading into standard PBR maps and bake surface masks into image textures or vertex colors for export.

## 2. Mandatory UV & Bake Workflow Before GLB Export

1. **Material and Bake UV Sets.**
   - Use `TEXCOORD_0` for material UVs. Project tileable architectural and ground materials at their physical meters per repeat. Repeats and overlap are valid for tiled maps. Use padded, non-overlapping islands for unique hero material textures (`smart_project` with `island_margin >= 0.02` or explicit seams for organic meshes).
   - Where a separate unique bake is required, use `TEXCOORD_1` for bake, AO, and lightmap UVs. Pack non-overlapping islands within `[0, 1]` with padding sized for the bake resolution and mip levels. Bind each baked texture to the set used to produce it.
2. **Bake Procedural Shaders to Standard PBR Maps**:
   - Use Cycles Bake (`1024px` or `2048px` per `bakePolicy.resolution`) to bake procedural materials into packed PNG/JPEG image textures:
     - `BaseColor` (`DIFFUSE` with direct/indirect lighting disabled, color pass only, `sRGB`)
     - `Roughness` (`ROUGHNESS`, `Non-Color`)
     - `Normal` (`NORMAL`, tangent space, `Non-Color`)
     - Optional `AO` (`AO`) and `Metallic` maps
   - Wire baked `ShaderNodeTexImage` nodes directly into a clean `Principled BSDF` (zero procedural nodes left upstream of the exported material!).
   - Bind one canonical `ShaderNodeTexImage` per glTF channel to avoid `More than one shader node tex image used for a texture`.
     Bake or simplify the export graph when several image nodes feed the same channel.
   - For Class-A clearcoat on sheetmetal, keep the base normal strength near `0.0` and apply micro-droplet or fine-grain normals only to `Coat Normal` in Blender and `clearcoatNormalMap` in Three.js. This keeps base reflections smooth.
   - For UV-bounded dynamic normal or ripple overlays, use `extension = "EXTEND"` and add a 2px flat tangent-normal border `(0.5, 0.5, 1.0)` (8-bit RGB `(128, 128, 255)`). This keeps out-of-bounds UVs from sampling black and producing a hard normal seam.
3. **Compact 2K Texture Packing.** Use `export_image_format="JPEG", export_image_quality=92` for opaque baked PBR maps that tolerate lossy compression, or WebP on compatible targets. Keep the full `2048px` resolution. For cutouts, use RGBA PNG or alpha-preserving WebP on compatible targets and verify the exported alpha channel, `alphaMode: "MASK"`, and intended `alphaCutoff`.
4. **Vertex Color Mask & Parity Export.**
   - For procedural alpha or shoreline masks baked to vertex colors, make the mask layer active and use `export_vertex_color="ACTIVE"` and `export_all_vertex_colors=True`. Verify the mask exports as `COLOR_0`.
   - Feather wet-asphalt and puddle roughness masks with `smoothstep` or blur. Hard binary `0.0`/`1.0` boundaries look like plastic cutouts under grazing WebGL2 specular reflections. Inspect the exported shoreline at grazing angles and check that the smooth roughness transition aligns with any `COLOR_0` alpha or mask data.
   - Apply a Triangulate modifier or `bmesh.ops.triangulate` before baking tangent-space normals, then export the same triangulation with `export_tangents=True` so curved panels and n-gons retain consistent tangent handedness.
   - Export `parity.json` alongside the `.glb` via `--export-parity` so Three.js can match the Cycles camera vertical FOV and HDRI azimuth 1:1.
5. **Real-Time Proxy Separation for Heavy Cycles Effects**:
   - Particle hair, 70k individual grass blades, and heavy path-traced caustics cannot export 1:1 into WebGL. Bake clean surface detail onto hero meshes, convert key foliage/fur silhouettes into lightweight cards/proxies if needed, and keep total real-time GLB within `polycountBudget`.
6. **QC Verification Gate**:
   - Run `inspect_glb(action="qc", projectDir=..., glbPath=...)`: real-time targets require `hasUv === true`, `textureCount > 0` (when materials are declared), `degenerateTriangleCount === 0`, and valid bounding dimensions/pivot grounding.
   - Inspect every active primitive's material texture bindings. Resolve each `textureInfo.texCoord` (including any `KHR_texture_transform.texCoord` override), then verify that the primitive supplies the referenced `TEXCOORD_n` with one UV per vertex. Check the loaded Three.js geometry and texture channel for any HTML lightmap. Inspect masked foliage at multiple distances and confirm shadows follow its cutout silhouette.

## 3. Portable AO and Optional Showcase GI

- Export portable ambient occlusion as glTF `occlusionTexture` (Three.js `aoMap`), with linear AO in the red channel. Set `texCoord: 1` when the AO was baked on the second UV set and use `occlusionTexture.strength` or `aoMapIntensity` to tune its contribution to indirect lighting.
- For an optional HTML-only indirect GI bake, embed `window.__AGENTFORGE_LIGHTMAP_BASE64__` and attach it as a Three.js `lightMap` to the matching receivers. Select `texture.channel = 1` for `TEXCOORD_1` and use the bake's color encoding. Keep the direct sun and its cast shadows live in the viewer. Check GI and AO in combination and reduce AO strength when the GI already contains the same contact occlusion. Calibrate ambient intensity to account for any shared contribution from GI and HDRI lighting.
