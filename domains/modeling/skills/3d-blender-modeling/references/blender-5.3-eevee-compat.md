# Blender 5.3+ & EEVEE Headless Compatibility Cheat Sheet

Load this reference whenever authoring or reviewing headless `bpy` scripts targeting Blender 5.0–5.3+ (while staying safe on Blender 4.2+ LTS).

## 1. Compositor Migration (`CompositorNodeComposite` Removed in 5.3+)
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

## 2. `CompositorNodeGlare` Enum Resolution
- Blender 5.x changed glare mode/quality enum variants (`BLOOM` / `Bloom`, `FOG_GLOW` / `Fog Glow`, `HIGH` / `High`).
- Avoid hardcoding `"FOG_GLOW"` without checking `glare.bl_rna.properties["glare_type"].enum_items`, or call:
  ```python
  from blender_helper import setup_compositor_glare
  setup_compositor_glare(bpy.context.scene, glare_type="BLOOM", quality="HIGH")
  ```

## 3. EEVEE Shadow Buffer Overflow (`Shadow buffer full`)
- Multi-light scenes in EEVEE Next / EEVEE 5.x silently drop shadows and print `Shadow buffer full` to stderr when too many lights cast high-res shadows.
- **Safe baseline** (built into `blender_helper.configure_eevee_safe_defaults(scene)`):
  - `scene.eevee.shadow_pool_size = "512"` (or `"1024"` for dense hero sets)
  - `scene.eevee.shadow_resolution_scale = 0.75`
  - Keep `light.data.use_shadow = True` only on the primary Key (+ optional Rim) lights; set `use_shadow = False` on auxiliary fill / bounce / practical lights.
- Always run `blender_script_verify` on render stderr logs so `Shadow buffer full` is caught deterministically.

## 4. Cycles GPU Auto-Detection with CPU Fallback
- Never hardcode `scene.cycles.device = "CPU"` unless explicitly requested for debugging.
- Call `blender_helper.configure_cycles_device(scene, device_mode="auto")` (probes `OPTIX → CUDA → HIP → METAL → ONEAPI` via `cycles.preferences.get_devices()` and cleanly falls back to `CPU` if no headless GPU is available).

## 5. Layered Actions in Blender 5.x
- Direct `action.fcurves` fails on Blender 5.x layered actions. Use:
  ```python
  if hasattr(action, "layers"):
      for layer in action.layers:
          for strip in layer.strips:
              for bag in strip.channelbags:
                  for fcurve in bag.fcurves:
                      ...
  else:
      for fcurve in action.fcurves:
          ...
  ```

## 6. Write-Render Separation Workflow
1. **Parallel Authoring (Workers)**: write `scene.py` importing shared `common_3d.py` / `blender_helper.py` helpers.
2. **Low-Res Smoke Check**: run `blender_helper.py -- run-script --script scene.py --out-dir smoke --width 640 --height 360 --samples 8 --frames 1,25,50` + `blender_script_verify` (syntax + 5.3 AST scan + non-black/non-transparent PNG check + log scan).
3. **Serialized 1080p Final Render**: hand verified scripts to the orchestrator's cross-process `gpu_render` lock queue so multiple Blender/Remotion GPU processes never contend for VRAM.
