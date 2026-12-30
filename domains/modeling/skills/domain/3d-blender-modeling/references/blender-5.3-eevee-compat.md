# Blender 5.3+ Cycles, Hair, Compositor & EEVEE Compatibility Cheat Sheet

Load this reference whenever authoring or reviewing headless `bpy` scripts targeting Blender 5.0–5.3+ (while staying safe on Blender 4.2+ LTS).

## 1. Compositor Migration (`CompositorNodeComposite` & Glare Sockets in 5.3+)
- **Do NOT write**:
  ```python
  scene.use_nodes = True
  out = scene.node_tree.nodes.new("CompositorNodeComposite")  # FAILS in Blender 5.3+
  ```
- **Do instead** (or call `blender_helper.setup_compositor_glare(scene)`):
  ```python
  if hasattr(scene, "compositing_node_group"):
      tree = scene.compositing_node_group or bpy.data.node_groups.new("Comp", "CompositorNodeTree")
      scene.compositing_node_group = tree
      tree.interface.new_socket(name="Image", in_out="OUTPUT", socket_type="NodeSocketColor")
      out = tree.nodes.new("NodeGroupOutput")
  else:
      scene.use_nodes = True
      tree = scene.node_tree
      out = tree.nodes.new("CompositorNodeComposite")
  ```
- In Blender 5.3+, `CompositorNodeGlare` moved `glare_type`, `quality`, `threshold`, `mix`, and `size` to input sockets (`Type`, `Quality`, `Threshold`, `Strength`, `Size`). Always check `"glare_type" in glare.bl_rna.properties` vs `"Type" in glare.inputs`, or call `blender_helper.setup_compositor_glare(...)`.
- **Legacy Map Range.** Prefer `ShaderNodeMapRange` in a material shader tree when the remap can happen there. In a compositor tree, check whether `CompositorNodeMapRange` is available and use compositor Math nodes for the remap if needed. Guard optional compositor construction. If a legacy node fails to build in Blender 5.3+, log the error and set `scene.compositing_node_group = None` so the headless render can continue.

## 2. Cycles GPU Auto-Detection & OpenImageDenoise in 5.3+
- Never hardcode `scene.cycles.device = "CPU"` unless debugging; call `blender_helper.configure_cycles_device(scene, device_mode="auto")` which matches backend-specific devices (`OPTIX → CUDA → HIP → METAL → ONEAPI`) cleanly (avoiding the AMD HIP / OPTIX mismatch) with CPU fallback.
- `bpy.app.build_options.openimagedenoise` may be absent in 5.3+; check `scene.cycles.bl_rna.properties["denoiser"].enum_items` instead.
- Set `scene.cycles.denoising_input_passes = "RGB_ALBEDO_NORMAL"` and `scene.cycles.use_adaptive_sampling = True` (`adaptive_threshold = 0.015`) so fine fur, whiskers, and foliage stay crisp instead of smudging under OIDN.

## 3. Blender 5.3 Hair Particles & Principled Hair BSDF Pitfalls
- **`ParticleSettings.child_nbr` removed/renamed**: use `pset.child_percent` (and guard with `hasattr(pset, "child_percent")`).
- **`use_advanced_hair = True` length trap**: enabling advanced hair multiplies normal velocity across 50 frames; keep `use_advanced_hair = False` when specifying exact meter lengths via `pset.hair_length`.
- **`ShaderNodeBsdfHairPrincipled.parametrization`**: Blender 5.3 valid enum values are `('ABSORPTION', 'MELANIN', 'COLOR')` — **`'DIRECT_COLORING'` raises `TypeError`**!
- **Mass foliage SSS performance trap**: never enable Random Walk Subsurface Scattering on tens of thousands of single-sided grass blades (can stall HIP/CPU renders by 15–30×). Mix `Principled BSDF` with `Translucent BSDF` (`fac ~ 0.18–0.28`) for fast, realistic sunlit foliage translucency.

## 4. EEVEE Shadow Buffer Overflow (`Shadow buffer full`)
- Multi-light scenes in EEVEE Next / EEVEE 5.x silently drop shadows and print `Shadow buffer full` to stderr.
- Call `blender_helper.configure_eevee_safe_defaults(scene)` (`shadow_pool_size = "512"`, `shadow_resolution_scale = 0.75`, max 2 shadow-casting lights).

## 5. Layered Actions in Blender 5.x
- Direct `action.fcurves` fails on Blender 5.x layered actions. Iterate `action.layers -> strips -> channelbags -> fcurves` with `hasattr(action, "layers")` guard.

## 6. Optics & DoF Guardrail
- Avoid `cam.data.dof.aperture_fstop < 2.8` on primary showcase/inspection cameras; verify `focus_distance` equals `(hero_target - cam.location).length`.

## 7. UV-Bounded Tangent Normal Overlays
- Set the Image Texture node's `extension = "EXTEND"` and paint a 2px flat tangent-normal border `(0.5, 0.5, 1.0)` (8-bit RGB `(128, 128, 255)`). On finite UV projections such as puddle ripples, `CLIP` samples black outside `[0, 1]`. The normal map interprets that sample as a tilted normal, producing a hard straight seam that can cut diagonally across the surface.

## 8. Cycles Glass for Architecture and Vehicles
- Use Light Path → Is Shadow Ray as the Mix Shader factor, with Transparent BSDF on the shadow-ray branch. On the other branch, use Fresnel to mix Glossy BSDF with transparency or thin-walled refraction. Check crisp exterior sky reflections and clean transmitted shadows inside the enclosure. This setup reduces dark interior shadow noise and fireflies from trapped paths.

## 9. glTF Tangent Export
- Apply a Triangulate modifier or run `bmesh.ops.triangulate` before exporting with `export_tangents=True`. Fix the triangulation of n-gons and curved body panels before baking tangent-space normals and keep it through export to avoid missing tangents or inconsistent handedness.
