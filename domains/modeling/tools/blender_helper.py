"""Headless Blender 4.2+ / 5.3+ 3D Companion CLI & Compatibility Library for VideoCreator.

Run via:
  blender --background --python domains/modeling/tools/blender_helper.py -- <command> [args...]

Commands:
  info       --input <file>                           Inspect meshes, materials, animations, bounds (JSON)
  convert    --input <file> --output <out.glb> [--center] [--draco]
                                                      Convert .blend/.obj/.fbx/.stl/.ply/.glb to clean .glb
  render     --input <file> --output <out.png> [--width 1920] [--height 1080] [--samples 32]
             [--engine EEVEE|CYCLES] [--device auto|gpu|cpu] [--hdri <env.hdr>]
             [--azimuth 35] [--elevation 22] [--transparent] [--product-studio]
             [--placement center|left|right|lower] [--screen <capture.png>]
             [--shadow-pool-size 512] [--shadow-resolution-scale 0.75] [--bloom]
                                                      Render studio still image from any 3D model/scene
  turntable  --input <file> --out-dir <dir> --frames 60 [--width 1280] [--height 720] [--samples 16]
             [--engine EEVEE|CYCLES] [--device auto|gpu|cpu] [--hdri <env.hdr>] [--transparent]
                                                      Render 360-degree PNG turntable sequence
  run-script --script <scene.py> --out-dir <dir> [--frames 1,25,50] [--width 640] [--height 360]
             [--samples 8] [--engine EEVEE|CYCLES] [--device auto|gpu|cpu]
             [--shadow-pool-size 512] [--shadow-resolution-scale 0.75]
                                                      Execute a custom bpy scene script and render smoke/full frames
  render-sequence (--blend <scene.blend> | --script <scene.py>) --out-dir <dir>
             [--frame-start 1] [--frame-end 100] [--step 1] [--resume]
                                                      Render a resumable PNG sequence from an authored scene
"""
import argparse
import json
import math
import os
import re
import runpy
import sys
sys.dont_write_bytecode = True
import tempfile
from datetime import datetime, timezone

import bpy
from mathutils import Vector


def _ensure_node_tree(id_block):
    tree = getattr(id_block, "node_tree", None)
    if tree is not None:
        return tree
    if hasattr(id_block, "use_nodes"):
        id_block.use_nodes = True
    return getattr(id_block, "node_tree", None)


def _build_gltf_export_kwargs(
    filepath, *, draco=False, export_apply=True, export_extras=True,
    image_format="", image_quality=92, export_animations=True,
):
    try:
        supported = {prop.identifier for prop in bpy.ops.export_scene.gltf.get_rna_type().properties}
    except Exception:
        supported = set()
    kwargs = {
        "filepath": filepath,
        "export_format": "GLB",
        "export_texcoords": True,
        "export_normals": True,
        "export_materials": "EXPORT",
        "export_extras": export_extras,
        "export_apply": export_apply,
        "export_animations": export_animations,
    }
    if "export_vertex_color" in supported:
        kwargs["export_vertex_color"] = "ACTIVE"
    if "export_all_vertex_colors" in supported:
        kwargs["export_all_vertex_colors"] = True
    if image_format:
        if "export_image_format" in supported:
            kwargs["export_image_format"] = image_format
        if "export_image_quality" in supported:
            kwargs["export_image_quality"] = max(1, min(100, int(image_quality)))
    if draco:
        kwargs["export_draco_mesh_compression_enable"] = bool(draco)
    return kwargs


def _is_valid_completed_png(filepath, min_bytes=10240):
    try:
        if not os.path.isfile(filepath) or os.path.getsize(filepath) < min_bytes:
            return False
        with open(filepath, "rb") as png:
            return png.read(8) == b"\x89PNG\r\n\x1a\n"
    except OSError:
        return False


def _resolve_enum_item(rna_prop, candidates):
    """Find a valid Blender RNA enum identifier matching any candidate identifier or UI name."""
    items = list(getattr(rna_prop, "enum_items", []))
    by_id = {item.identifier: item.identifier for item in items}
    by_norm = {}
    for item in items:
        by_norm[item.identifier.lower().replace(" ", "_")] = item.identifier
        by_norm[item.name.lower().replace(" ", "_")] = item.identifier
    for cand in candidates:
        if cand in by_id:
            return by_id[cand]
        norm = str(cand).strip().lower().replace(" ", "_")
        if norm in by_norm:
            return by_norm[norm]
    return items[0].identifier if items else None


def configure_cycles_device(scene, device_mode: str = "auto") -> dict:
    """Configure Cycles compute device with GPU auto-detection (OPTIX/CUDA/HIP/METAL/ONEAPI) and CPU fallback."""
    requested = (device_mode or "auto").strip().lower()
    if requested not in ("auto", "gpu", "cpu"):
        requested = "auto"

    if requested == "cpu":
        scene.cycles.device = "CPU"
        return {"requested": requested, "effective": "CPU", "backend": "NONE", "devices": []}

    backends = ("OPTIX", "CUDA", "HIP", "METAL", "ONEAPI")
    try:
        addon = bpy.context.preferences.addons.get("cycles")
        prefs = addon.preferences if addon else None
        if prefs is not None:
            for backend in backends:
                try:
                    prefs.compute_device_type = backend
                except (TypeError, ValueError, AttributeError):
                    continue
                try:
                    if hasattr(prefs, "refresh_devices"):
                        prefs.refresh_devices()
                    else:
                        prefs.get_devices()
                except Exception:
                    pass
                devices_for_backend = (
                    list(prefs.get_devices_for_type(backend))
                    if hasattr(prefs, "get_devices_for_type")
                    else [d for d in getattr(prefs, "devices", []) if getattr(d, "type", "CPU") == backend]
                )
                enabled_gpu_names = []
                matching_devs = [d for d in devices_for_backend if getattr(d, "type", "CPU") == backend]
                if matching_devs:
                    for dev in getattr(prefs, "devices", []):
                        dev_type = getattr(dev, "type", "CPU")
                        if dev_type == backend:
                            dev.use = True
                            enabled_gpu_names.append(f"{dev_type}:{getattr(dev, 'name', 'GPU')}")
                        else:
                            dev.use = False
                if enabled_gpu_names:
                    scene.cycles.device = "GPU"
                    return {
                        "requested": requested,
                        "effective": "GPU",
                        "backend": backend,
                        "devices": enabled_gpu_names,
                    }
            try:
                prefs.compute_device_type = "NONE"
            except (TypeError, ValueError, AttributeError):
                pass
    except Exception as exc:
        if requested == "gpu":
            print(f"Warning: Cycles GPU probing failed ({exc}); falling back to CPU", file=sys.stderr)

    scene.cycles.device = "CPU"
    return {"requested": requested, "effective": "CPU", "backend": "NONE", "devices": []}


def configure_eevee_safe_defaults(
    scene,
    samples: int = 32,
    shadow_pool_size: str = "512",
    shadow_resolution_scale: float = 0.75,
    max_shadow_lights: int = 2,
) -> dict:
    """Configure EEVEE (4.2+ / 5.3+) with shadow-pool guardrails to prevent 'Shadow buffer full' degradation."""
    available = [e.identifier for e in scene.render.bl_rna.properties["engine"].enum_items]
    engine_id = "BLENDER_EEVEE_NEXT" if "BLENDER_EEVEE_NEXT" in available else "BLENDER_EEVEE"
    scene.render.engine = engine_id

    eevee = getattr(scene, "eevee", None)
    applied_pool = None
    applied_scale = None
    if eevee is not None:
        if hasattr(eevee, "taa_render_samples"):
            eevee.taa_render_samples = max(4, int(samples))
        if hasattr(eevee, "shadow_pool_size"):
            prop = eevee.bl_rna.properties.get("shadow_pool_size")
            chosen = _resolve_enum_item(prop, [str(shadow_pool_size), "512", "1024", "256"]) if prop else str(shadow_pool_size)
            if chosen:
                try:
                    eevee.shadow_pool_size = chosen
                    applied_pool = chosen
                except Exception:
                    pass
        if hasattr(eevee, "shadow_resolution_scale"):
            clamped = max(0.25, min(1.0, float(shadow_resolution_scale)))
            try:
                eevee.shadow_resolution_scale = clamped
                applied_scale = clamped
            except Exception:
                pass

    disabled_shadow_lights = []
    if max_shadow_lights is not None and max_shadow_lights >= 0:
        lights = [obj for obj in scene.objects if obj.type == "LIGHT" and getattr(obj.data, "use_shadow", True)]
        if len(lights) > max_shadow_lights:
            lights.sort(key=lambda obj: getattr(obj.data, "energy", 0.0), reverse=True)
            for aux in lights[max_shadow_lights:]:
                try:
                    aux.data.use_shadow = False
                    disabled_shadow_lights.append(aux.name)
                except Exception:
                    pass

    return {
        "engine": engine_id,
        "samples": max(4, int(samples)),
        "shadowPoolSize": applied_pool,
        "shadowResolutionScale": applied_scale,
        "disabledAuxShadowLights": disabled_shadow_lights,
    }


def setup_compositor_glare(
    scene,
    glare_type: str = "BLOOM",
    quality: str = "HIGH",
    threshold: float = 1.0,
    mix: float = 0.0,
    size: int = 7,
) -> dict:
    """Create a Blender 4.2+ & 5.3+ compatible compositor pipeline with Glare (Bloom / Fog Glow).

    In Blender 5.3+, CompositorNodeComposite was removed in favor of
    `scene.compositing_node_group` + `NodeGroupOutput`.
    """
    if hasattr(scene, "compositing_node_group"):
        tree = scene.compositing_node_group
        if tree is None:
            tree = bpy.data.node_groups.new("VideoCreatorCompositor", "CompositorNodeTree")
            scene.compositing_node_group = tree
        if hasattr(scene.render, "use_compositing"):
            scene.render.use_compositing = True
        tree.nodes.clear()
        if hasattr(tree, "interface"):
            has_out = any(
                getattr(sock, "in_out", None) == "OUTPUT" and getattr(sock, "name", None) == "Image"
                for sock in tree.interface.items_tree
            )
            if not has_out:
                tree.interface.new_socket(name="Image", in_out="OUTPUT", socket_type="NodeSocketColor")
        rlayers = tree.nodes.new("CompositorNodeRLayers")
        glare = tree.nodes.new("CompositorNodeGlare")
        output_node = tree.nodes.new("NodeGroupOutput")
        output_socket = output_node.inputs.get("Image") or output_node.inputs[0]
        api_mode = "compositing_node_group"
    else:
        tree = _ensure_node_tree(scene)
        tree.nodes.clear()
        rlayers = tree.nodes.new("CompositorNodeRLayers")
        glare = tree.nodes.new("CompositorNodeGlare")
        output_node = tree.nodes.new("CompositorNodeComposite")
        output_socket = output_node.inputs.get("Image") or output_node.inputs[0]
        api_mode = "legacy_node_tree"

    glare_candidates = [glare_type]
    norm_req = str(glare_type).strip().lower().replace(" ", "_")
    if norm_req in ("bloom", "fog_glow"):
        glare_candidates.extend(["BLOOM", "Bloom", "FOG_GLOW", "Fog Glow"])
    else:
        glare_candidates.extend(["FOG_GLOW", "Fog Glow", "BLOOM", "Bloom"])

    resolved_glare = glare_type
    if "glare_type" in glare.bl_rna.properties:
        chosen_type = _resolve_enum_item(glare.bl_rna.properties["glare_type"], glare_candidates)
        if chosen_type:
            glare.glare_type = chosen_type
            resolved_glare = chosen_type
    elif "Type" in glare.inputs:
        for cand in ("Bloom", "Fog Glow", "BLOOM", "FOG_GLOW"):
            try:
                glare.inputs["Type"].default_value = cand
                resolved_glare = cand
                break
            except (TypeError, ValueError):
                continue

    resolved_quality = quality
    if "quality" in glare.bl_rna.properties:
        chosen_q = _resolve_enum_item(glare.bl_rna.properties["quality"], [quality, "HIGH", "High", "MEDIUM", "Medium"])
        if chosen_q:
            glare.quality = chosen_q
            resolved_quality = chosen_q
    elif "Quality" in glare.inputs:
        for cand in ("High", "Medium", "HIGH", "MEDIUM"):
            try:
                glare.inputs["Quality"].default_value = cand
                resolved_quality = cand
                break
            except (TypeError, ValueError):
                continue

    if hasattr(glare, "threshold"):
        glare.threshold = float(threshold)
    elif "Threshold" in glare.inputs:
        glare.inputs["Threshold"].default_value = float(threshold)
    if hasattr(glare, "mix"):
        glare.mix = float(mix)
    elif "Mix" in glare.inputs:
        glare.inputs["Mix"].default_value = float(mix)
    elif "Strength" in glare.inputs:
        # Map legacy mix (-1..1) softly into Blender 5.3 Strength (0..1)
        glare.inputs["Strength"].default_value = max(0.05, min(1.0, (float(mix) + 1.0) * 0.5))
    if hasattr(glare, "size"):
        glare.size = int(size)
    elif "Size" in glare.inputs:
        # Blender 5.3 Glare Size socket is normalized 0..1
        glare.inputs["Size"].default_value = max(0.1, min(1.0, float(size) / 9.0))

    src_socket = rlayers.outputs.get("Image") or rlayers.outputs[0]
    glare_in = glare.inputs.get("Image") or glare.inputs[0]
    glare_out = glare.outputs.get("Image") or glare.outputs[0]
    tree.links.new(src_socket, glare_in)
    tree.links.new(glare_out, output_socket)

    return {
        "apiMode": api_mode,
        "glareType": resolved_glare,
        "quality": resolved_quality,
    }


def _add_gltf_image_args(parser):
    parser.add_argument("--glb-image-format", choices=["", "AUTO", "JPEG", "WEBP"], default="")
    parser.add_argument("--glb-image-quality", type=int, default=92)


def _add_scene_render_args(parser):
    parser.add_argument("--width", type=int, default=0)
    parser.add_argument("--height", type=int, default=0)
    parser.add_argument("--samples", type=int, default=0)
    parser.add_argument("--engine", choices=["", "EEVEE", "CYCLES"], default="")
    parser.add_argument("--device", choices=["auto", "gpu", "cpu"], default="auto")
    parser.add_argument("--shadow-pool-size", default="512")
    parser.add_argument("--shadow-resolution-scale", type=float, default=0.75)
    parser.add_argument("--bloom", action="store_true")
    parser.add_argument("--hdri", default="")
    parser.add_argument("--transparent", action="store_true")
    parser.add_argument("--rigs-dir", default="")
    parser.add_argument("--resume", action="store_true")


def parse_args():
    argv = sys.argv
    if "--" in argv:
        argv = argv[argv.index("--") + 1 :]
    else:
        argv = []

    parser = argparse.ArgumentParser(prog="blender_helper.py")
    sub = parser.add_subparsers(dest="command", required=True)

    p_info = sub.add_parser("info")
    p_info.add_argument("--input", required=True)

    p_conv = sub.add_parser("convert")
    p_conv.add_argument("--input", required=True)
    p_conv.add_argument("--output", required=True)
    p_conv.add_argument("--center", action="store_true")
    p_conv.add_argument("--draco", action="store_true")
    _add_gltf_image_args(p_conv)

    p_ren = sub.add_parser("render")
    p_ren.add_argument("--input", required=True)
    p_ren.add_argument("--output", required=True)
    p_ren.add_argument("--width", type=int, default=1920)
    p_ren.add_argument("--height", type=int, default=1080)
    p_ren.add_argument("--samples", type=int, default=32)
    p_ren.add_argument("--engine", choices=["EEVEE", "CYCLES"], default="EEVEE")
    p_ren.add_argument("--device", choices=["auto", "gpu", "cpu"], default="auto")
    p_ren.add_argument("--shadow-pool-size", default="512")
    p_ren.add_argument("--shadow-resolution-scale", type=float, default=0.75)
    p_ren.add_argument("--bloom", action="store_true")
    p_ren.add_argument("--hdri", default="")
    p_ren.add_argument("--azimuth", type=float, default=35.0)
    p_ren.add_argument("--elevation", type=float, default=22.0)
    p_ren.add_argument("--transparent", action="store_true")
    p_ren.add_argument("--product-studio", action="store_true")
    p_ren.add_argument("--placement", choices=["center", "left", "right", "lower"], default="center")
    p_ren.add_argument("--screen")
    p_ren.add_argument("--rigs-dir", default="")

    p_tt = sub.add_parser("turntable")
    p_tt.add_argument("--input", required=True)
    p_tt.add_argument("--out-dir", required=True)
    p_tt.add_argument("--frames", type=int, default=60)
    p_tt.add_argument("--width", type=int, default=1280)
    p_tt.add_argument("--height", type=int, default=720)
    p_tt.add_argument("--samples", type=int, default=16)
    p_tt.add_argument("--engine", choices=["EEVEE", "CYCLES"], default="EEVEE")
    p_tt.add_argument("--device", choices=["auto", "gpu", "cpu"], default="auto")
    p_tt.add_argument("--shadow-pool-size", default="512")
    p_tt.add_argument("--shadow-resolution-scale", type=float, default=0.75)
    p_tt.add_argument("--bloom", action="store_true")
    p_tt.add_argument("--hdri", default="")
    p_tt.add_argument("--elevation", type=float, default=20.0)
    p_tt.add_argument("--transparent", action="store_true")

    p_run = sub.add_parser("run-script")
    p_run.add_argument("--script", required=True)
    p_run.add_argument("--out-dir", required=True)
    p_run.add_argument("--frames", default="")
    _add_scene_render_args(p_run)
    p_run.add_argument("--cameras", default="")
    p_run.add_argument("--clay-pass", action="store_true")
    p_run.add_argument("--export-glb", default="")
    p_run.add_argument("--export-parity", default="")
    p_run.add_argument("--save-blend", default="")
    _add_gltf_image_args(p_run)

    p_seq = sub.add_parser("render-sequence")
    p_seq.add_argument("--blend", default="")
    p_seq.add_argument("--script", default="")
    p_seq.add_argument("--out-dir", required=True)
    p_seq.add_argument("--frame-start", type=int, default=0)
    p_seq.add_argument("--frame-end", type=int, default=0)
    p_seq.add_argument("--step", type=int, default=1)
    p_seq.add_argument("--adaptive-threshold", type=float, default=-1.0)
    p_seq.add_argument("--max-bounces", type=int, default=0)
    p_seq.add_argument("--persistent-data", action="store_true")
    _add_scene_render_args(p_seq)

    return parser.parse_args(argv)


def clear_scene():
    bpy.ops.wm.read_factory_settings(use_empty=True)


def load_input(input_path: str):
    abs_path = os.path.abspath(input_path)
    if not os.path.isfile(abs_path):
        raise FileNotFoundError(f"Input file not found: {abs_path}")
    ext = os.path.splitext(abs_path)[1].lower()
    if ext == ".blend":
        bpy.ops.wm.open_mainfile(filepath=abs_path)
        return
    clear_scene()
    if ext in (".glb", ".gltf"):
        bpy.ops.import_scene.gltf(filepath=abs_path)
    elif ext == ".obj":
        bpy.ops.wm.obj_import(filepath=abs_path)
    elif ext == ".fbx":
        bpy.ops.import_scene.fbx(filepath=abs_path)
    elif ext == ".stl":
        bpy.ops.wm.stl_import(filepath=abs_path)
    elif ext == ".ply":
        bpy.ops.wm.ply_import(filepath=abs_path)
    elif ext in (".usd", ".usda", ".usdc", ".usdz"):
        bpy.ops.wm.usd_import(filepath=abs_path)
    else:
        raise ValueError(f"Unsupported 3D input extension: {ext}")


def compute_mesh_bounds(meshes=None):
    if meshes is None:
        meshes = [o for o in bpy.context.scene.objects if o.type == "MESH"]
    else:
        meshes = list(meshes)
    if not meshes:
        return Vector((0, 0, 0)), Vector((1, 1, 1)), 1.0
    xs, ys, zs = [], [], []
    for obj in meshes:
        for corner in obj.bound_box:
            world_pt = obj.matrix_world @ Vector(corner)
            xs.append(world_pt.x)
            ys.append(world_pt.y)
            zs.append(world_pt.z)
    bmin = Vector((min(xs), min(ys), min(zs)))
    bmax = Vector((max(xs), max(ys), max(zs)))
    center = (bmin + bmax) * 0.5
    size = bmax - bmin
    radius = max(size.length * 0.5, 1e-4)
    return center, size, radius


def _visible_meshes(scene):
    return (
        obj for obj in scene.objects
        if obj.type == "MESH" and not obj.hide_render and obj.visible_get()
    )


def _world_mesh_vertices(obj, depsgraph):
    evaluated = obj.evaluated_get(depsgraph)
    return (evaluated.matrix_world @ vertex.co for vertex in evaluated.data.vertices)


def compute_scene_min_z(scene):
    depsgraph = bpy.context.evaluated_depsgraph_get()
    min_z = min(
        (
            point.z
            for obj in _visible_meshes(scene)
            if obj.display_type != "WIRE" and not obj.name.startswith("CyclesRain_")
            for point in _world_mesh_vertices(obj, depsgraph)
        ),
        default=None,
    )
    return round(min_z, 6) if min_z is not None else None


def detect_scene_perf_warnings(scene):
    if scene.render.engine != "CYCLES":
        return []

    def has_volume_scatter(tree, seen):
        if tree is None or tree in seen:
            return False
        seen.add(tree)
        return any(
            node.bl_idname == "ShaderNodeVolumeScatter" or node.type == "VOLUME_SCATTER"
            or has_volume_scatter(getattr(node, "node_tree", None), seen)
            for node in tree.nodes
        )

    warnings = []
    if scene.world and has_volume_scatter(scene.world.node_tree, set()):
        warnings.append("[CYCLES_VOLUME_SCATTER_PERF_RISK] World uses a Volume Scatter node.")
    materials = dict.fromkeys(
        slot.material for obj in _visible_meshes(scene) for slot in obj.material_slots
        if slot.material is not None
    )
    for material in materials:
        if has_volume_scatter(material.node_tree, set()):
            warnings.append(
                f"[CYCLES_VOLUME_SCATTER_PERF_RISK] Material {material.name!r} uses a Volume Scatter node."
            )
    return warnings


def _upstream_shader_node(socket, node_type):
    pending = [link.from_node for link in socket.links]
    seen = set()
    while pending:
        node = pending.pop()
        if node.bl_idname == node_type:
            return node
        if node in seen:
            continue
        seen.add(node)
        pending.extend(link.from_node for input_socket in node.inputs for link in input_socket.links)
    return None


def _parity_world(world):
    settings = {"hdriPath": None, "strength": 1.0, "rotationDegZ": 0.0,
                "hdriRotationRad": 0.0, "backgroundRotationY": 0.0}
    if world is None or world.node_tree is None:
        return settings
    nodes = world.node_tree.nodes
    output = next((node for node in nodes if node.type == "OUTPUT_WORLD" and node.is_active_output), None)
    background = (
        _upstream_shader_node(output.inputs["Surface"], "ShaderNodeBackground")
        if output else next((node for node in nodes if node.type == "BACKGROUND"), None)
    )
    if background is None:
        return settings
    settings["strength"] = float(background.inputs["Strength"].default_value)
    environment = _upstream_shader_node(background.inputs["Color"], "ShaderNodeTexEnvironment")
    if environment is not None:
        if environment.image and environment.image.filepath:
            settings["hdriPath"] = bpy.path.abspath(environment.image.filepath, library=environment.image.library)
        mapping = _upstream_shader_node(environment.inputs["Vector"], "ShaderNodeMapping")
        if mapping is not None:
            rotation = float(mapping.inputs["Rotation"].default_value[2])
            settings["rotationDegZ"] = math.degrees(rotation)
            # Blender rotates the lookup direction. Three rotates the environment itself.
            settings["hdriRotationRad"] = settings["backgroundRotationY"] = -rotation
    return settings


def _to_three(vector):
    return [round(vector.x, 5), round(vector.z, 5), round(-vector.y, 5)]


def _parity_color_hex(color, fallback):
    if isinstance(color, str) and re.fullmatch(r"#[0-9a-fA-F]{6}", color):
        return color.lower()
    try:
        channels = [float(color[index]) for index in range(3)]
    except (TypeError, ValueError, IndexError, KeyError):
        return fallback
    if not all(math.isfinite(channel) for channel in channels):
        return fallback
    # Blender light and world colors are linear. Three.js reads hex colors as sRGB.
    rgb = [min(1.0, max(0.0, channel)) for channel in channels]
    srgb = [12.92 * c if c <= 0.0031308 else 1.055 * c ** (1 / 2.4) - 0.055 for c in rgb]
    return "#" + "".join(f"{round(255 * c):02x}" for c in srgb)


def _parity_key_light(scene, depsgraph):
    lights = [obj.evaluated_get(depsgraph) for obj in scene.objects
              if obj.type == "LIGHT" and not obj.hide_render and obj.visible_get()]
    key = max((obj for obj in lights if obj.data.type in {"SUN", "AREA", "SPOT"} and obj.data.energy > 0),
              key=lambda obj: (obj.data.type == "SUN", obj.data.energy), default=None)
    if key is None:
        return None
    # The light emits along local -Z, so local +Z points toward the source.
    toward_light = (key.matrix_world.to_quaternion() @ Vector((0, 0, 1))).normalized()
    _, _, radius = compute_mesh_bounds(_visible_meshes(scene))
    return {
        "name": key.name,
        "type": "directional",
        "directionThree": _to_three(toward_light),
        "positionThree": _to_three(key.matrix_world.translation),
        "colorHex": _parity_color_hex(key.data.color, "#fff1e0"),
        "intensity": min(8.0, max(0.5, float(key.data.energy))),
        "castShadow": True,
        "shadowMapSize": 2048,
        "shadowExtent": min(45.0, max(4.0, radius)),
        "shadowBias": -0.0002,
        "shadowNormalBias": 0.02,
    }


def _parity_atmosphere(scene):
    color = scene.get("agentforge_fog_color")
    density = scene.get("agentforge_fog_density")
    mist = scene.world.mist_settings if scene.world else None
    uses_mist = mist is not None and any(layer.use_pass_mist for layer in scene.view_layers)
    if color is None and density is None and not uses_mist:
        return None
    if not isinstance(density, (int, float)) or not math.isfinite(density):
        density = 1.0 / max(1.0, mist.start + mist.depth) if uses_mist else 0.008
    return {
        "fogType": "exp2",
        "colorHex": _parity_color_hex(color, "#c8d6df"),
        "density": min(1.0, max(0.0, float(density))),
    }


def _parity_indirect_lighting(scene):
    lightmap_path = scene.get("agentforge_lightmap_path")
    intensity = scene.get("agentforge_lightmap_intensity")
    lightmap_path = lightmap_path if isinstance(lightmap_path, str) and lightmap_path.strip() else None
    has_lightmap = bool(lightmap_path) or intensity is not None
    meshes = list(_visible_meshes(scene))
    has_second_uv = any(len(obj.data.uv_layers) > 1 or obj.data.uv_layers.get("TEXCOORD_1")
                        for obj in meshes)
    materials = dict.fromkeys(slot.material for obj in meshes for slot in obj.material_slots if slot.material)
    has_baked_ao = any(
        node.type == "TEX_IMAGE" and node.image and re.search(
            r"(?:^|[^a-z])(?:ao|occlusion|ambient[ _-]*occlusion)(?:[^a-z]|$)",
            f"{node.label} {node.image.name}", re.IGNORECASE,
        )
        for material in materials if material.node_tree for node in material.node_tree.nodes
    )
    if not (has_lightmap or has_second_uv or has_baked_ao):
        return None
    if not isinstance(intensity, (int, float)) or not math.isfinite(intensity):
        intensity = 1.0
    result = {
        "mode": "light_map" if has_lightmap else "ao_map",
        "uvChannel": 1,
        "intensity": min(4.0, max(0.0, float(intensity))),
    }
    if lightmap_path:
        result["path"] = bpy.path.abspath(lightmap_path) if lightmap_path.startswith("//") else lightmap_path
    return result


def _parity_camera_pose(cam, aspect):
    pos = cam.matrix_world.translation
    tracked = next((constraint.target for constraint in cam.constraints
                    if constraint.type == "TRACK_TO" and constraint.target is not None), None)
    if tracked is not None:
        target = tracked.matrix_world.translation
    else:
        forward = cam.matrix_world.to_quaternion() @ Vector((0, 0, -1))
        target = pos + forward * max(1.0, float(cam.data.dof.focus_distance or 5.0))
    sensor_h = cam.data.sensor_height if cam.data.sensor_fit == "VERTICAL" else cam.data.sensor_width / aspect
    vfov = math.degrees(2.0 * math.atan(sensor_h / max(1e-4, 2.0 * cam.data.lens)))
    return pos, target, round(vfov, 4)


def export_parity_manifest(scene, parity_path):
    render = scene.render
    width, height = int(render.resolution_x), int(render.resolution_y)
    aspect = max(1e-4, width / max(1, height))
    fps = render.fps / max(1e-6, render.fps_base)
    start, end = int(scene.frame_start), int(scene.frame_end)
    active_camera = scene.camera
    depsgraph = bpy.context.evaluated_depsgraph_get()
    cameras = []
    for obj in scene.objects:
        if obj.type != "CAMERA":
            continue
        cam = obj.evaluated_get(depsgraph)
        pos, target, vfov = _parity_camera_pose(cam, aspect)
        cameras.append({
            "name": obj.name,
            "active": obj == active_camera,
            "lensMm": float(cam.data.lens),
            "sensorWidthMm": float(cam.data.sensor_width),
            "vFovDeg": vfov,
            "clipStart": float(cam.data.clip_start),
            "clipEnd": float(cam.data.clip_end),
            "positionBlender": [round(value, 5) for value in pos],
            "positionThree": _to_three(pos),
            "targetThree": _to_three(target),
        })

    reflectors = []
    for obj in _visible_meshes(scene):
        if not obj.get("planar_reflector"):
            continue
        points = list(_world_mesh_vertices(obj, depsgraph))
        if not points:
            continue
        reflector = {
            "meshName": obj.name,
            "elevationThreeY": round(sum(point.z for point in points) / len(points), 5),
            "boundsThree": {
                "minX": round(min(point.x for point in points), 5),
                "maxX": round(max(point.x for point in points), 5),
                "minZ": round(min(-point.y for point in points), 5),
                "maxZ": round(max(-point.y for point in points), 5),
            },
            "hasVertexColorMask": bool(len(obj.data.color_attributes)),
        }
        ripple_speed = obj.get("ripple_speed_mps")
        if isinstance(ripple_speed, (int, float)) and math.isfinite(ripple_speed):
            reflector["rippleSpeedMps"] = float(ripple_speed)
        reflectors.append(reflector)

    if active_camera is not None and end > start:
        trajectory = []
        original_frame, original_subframe = scene.frame_current, scene.frame_subframe
        intervals = min(9, end - start)
        try:
            for index in range(intervals + 1):
                frame = start + round((end - start) * index / intervals)
                scene.frame_set(frame)
                cam = active_camera.evaluated_get(bpy.context.evaluated_depsgraph_get())
                pos, target, vfov = _parity_camera_pose(cam, aspect)
                trajectory.append({
                    "frame": frame,
                    "timeSec": round((frame - start) / fps, 6),
                    "pos": _to_three(pos),
                    "target": _to_three(target),
                    "vFovDeg": vfov,
                })
        finally:
            scene.frame_set(original_frame, subframe=original_subframe)
            scene.camera = active_camera
        next(camera for camera in cameras if camera["active"])["trajectoryThree"] = trajectory

    hud_mode = scene.get("agentforge_hud_mode", "clean_gallery")
    if hud_mode not in ("clean_gallery", "minimal_controls", "debug_telemetry"):
        hud_mode = "clean_gallery"
    manifest = {
        "schemaVersion": "agentforge.modeling.parity.v1",
        "exportedAt": datetime.now(timezone.utc).isoformat(),
        "blenderVersion": bpy.app.version_string,
        "upAxis": "Z",
        "resolution": {"width": width, "height": height},
        "fps": round(fps, 3),
        "frameRange": {"start": start, "end": end},
        "viewSettings": {
            "viewTransform": str(scene.view_settings.view_transform),
            "look": str(scene.view_settings.look),
            "exposure": round(float(scene.view_settings.exposure), 4),
        },
        "world": _parity_world(scene.world),
        "cameras": cameras,
        "planarReflectors": reflectors,
        "hudMode": hud_mode,
    }
    for name, value in (
        ("keyLight", _parity_key_light(scene, bpy.context.evaluated_depsgraph_get())),
        ("atmosphere", _parity_atmosphere(scene)),
        ("indirectLighting", _parity_indirect_lighting(scene)),
    ):
        if value is not None:
            manifest[name] = value
    directory = os.path.dirname(os.path.abspath(parity_path))
    os.makedirs(directory, exist_ok=True)
    temporary_path = None
    try:
        with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=directory, delete=False) as output:
            temporary_path = output.name
            json.dump(manifest, output, ensure_ascii=False, indent=2)
            output.write("\n")
        os.replace(temporary_path, parity_path)
    finally:
        if temporary_path is not None and os.path.exists(temporary_path):
            os.unlink(temporary_path)


def setup_world_and_lights(hdri_path: str, center: Vector, radius: float):
    scene = bpy.context.scene
    if not scene.world:
        scene.world = bpy.data.worlds.new("VideoCreatorWorld")
    nt = _ensure_node_tree(scene.world)
    nt.nodes.clear()
    out_node = nt.nodes.new("ShaderNodeOutputWorld")
    bg = nt.nodes.new("ShaderNodeBackground")
    if hdri_path and os.path.isfile(hdri_path):
        env_tex = nt.nodes.new("ShaderNodeTexEnvironment")
        env_tex.image = bpy.data.images.load(os.path.abspath(hdri_path))
        bg.inputs["Strength"].default_value = 1.2
        nt.links.new(env_tex.outputs["Color"], bg.inputs["Color"])
    else:
        bg.inputs["Color"].default_value = (0.08, 0.10, 0.14, 1.0)
        bg.inputs["Strength"].default_value = 1.0
    nt.links.new(bg.outputs["Background"], out_node.inputs["Surface"])

    # Add 3-point studio area lights if scene has no lights
    if not any(o.type == "LIGHT" for o in scene.objects):
        specs = [
            ("KeyLight", (2.2, -2.0, 2.4), 220.0, (1.0, 0.96, 0.90), True),
            ("FillLight", (-2.6, -1.5, 1.4), 95.0, (0.82, 0.90, 1.0), False),
            ("RimLight", (0.5, 2.6, 2.0), 160.0, (0.90, 0.96, 1.0), True),
        ]
        for name, rel, energy, color, cast_shadow in specs:
            ldata = bpy.data.lights.new(name=name, type="AREA")
            ldata.energy = energy * (radius ** 2)
            ldata.size = radius * 1.4
            ldata.color = color
            if hasattr(ldata, "use_shadow"):
                ldata.use_shadow = cast_shadow
            lobj = bpy.data.objects.new(name=name, object_data=ldata)
            scene.collection.objects.link(lobj)
            lobj.location = center + Vector(rel) * radius
            direction = center - lobj.location
            lobj.rotation_euler = direction.to_track_quat("-Z", "Y").to_euler()


def _try_enable_cycles_denoising(scene) -> bool:
    """Enable Cycles denoising when OpenImageDenoise (or supported denoiser) is available."""
    try:
        build_opts = getattr(bpy.app, "build_options", None)
        if build_opts is not None and hasattr(build_opts, "openimagedenoise"):
            has_oidn = bool(getattr(build_opts, "openimagedenoise", False))
        else:
            denoiser_prop = scene.cycles.bl_rna.properties.get("denoiser")
            enum_ids = [e.identifier for e in getattr(denoiser_prop, "enum_items", [])] if denoiser_prop else []
            has_oidn = ("OPENIMAGEDENOISE" in enum_ids) or bool(getattr(scene.cycles, "use_denoising", True))
        if has_oidn and hasattr(scene.cycles, "use_denoising"):
            scene.cycles.use_denoising = True
            return True
    except Exception:
        pass
    try:
        if hasattr(scene.cycles, "use_denoising"):
            scene.cycles.use_denoising = False
    except Exception:
        pass
    return False


def _resolve_blender_rigs_dir(explicit_dir: str = "") -> str:
    env_dir = os.environ.get("AGENTFORGE_BLENDER_RIGS_DIR", "").strip()
    for candidate in (explicit_dir.strip(), env_dir):
        if candidate and os.path.isdir(candidate):
            return os.path.abspath(candidate)
    repo = os.path.dirname(
        os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
    )
    return os.path.join(repo, "domains", "modeling", "presets", "blender-rigs")


def configure_render_engine(
    engine: str,
    width: int,
    height: int,
    samples: int,
    transparent: bool,
    device_mode: str = "auto",
    shadow_pool_size: str = "512",
    shadow_resolution_scale: float = 0.75,
    bloom: bool = False,
) -> dict:
    scene = bpy.context.scene
    details = {}
    if engine == "CYCLES":
        scene.render.engine = "CYCLES"
        details["cyclesDevice"] = configure_cycles_device(scene, device_mode)
        scene.cycles.samples = max(4, samples)
        details["denoisingEnabled"] = _try_enable_cycles_denoising(scene)
    else:
        details["eevee"] = configure_eevee_safe_defaults(
            scene,
            samples=samples,
            shadow_pool_size=shadow_pool_size,
            shadow_resolution_scale=shadow_resolution_scale,
        )
    if bloom:
        details["compositor"] = setup_compositor_glare(scene)
    scene.render.resolution_x = width
    scene.render.resolution_y = height
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = "PNG"
    scene.render.image_settings.color_mode = "RGBA" if transparent else "RGB"
    scene.render.film_transparent = transparent
    return details


def create_orbit_camera(center: Vector, radius: float, az_deg: float, el_deg: float):
    scene = bpy.context.scene
    cam_data = bpy.data.cameras.new("StudioCam")
    cam_data.lens = 50.0
    cam_obj = bpy.data.objects.new("StudioCam", cam_data)
    scene.collection.objects.link(cam_obj)
    scene.camera = cam_obj
    position_camera(cam_obj, center, radius, az_deg, el_deg)
    return cam_obj


def position_camera(cam_obj, center: Vector, radius: float, az_deg: float, el_deg: float):
    dist = radius * 3.1
    az = math.radians(az_deg)
    el = math.radians(el_deg)
    x = center.x + dist * math.cos(el) * math.sin(az)
    y = center.y - dist * math.cos(el) * math.cos(az)
    z = center.z + dist * math.sin(el)
    cam_obj.location = Vector((x, y, z))
    direction = center - cam_obj.location
    cam_obj.rotation_euler = direction.to_track_quat("-Z", "Y").to_euler()


def cmd_info(args):
    load_input(args.input)
    scene = bpy.context.scene
    meshes = [o for o in scene.objects if o.type == "MESH"]
    center, size, radius = compute_mesh_bounds()
    verts = sum(len(o.data.vertices) for o in meshes)
    faces = sum(len(o.data.polygons) for o in meshes)
    payload = {
        "ok": True,
        "blenderVersion": bpy.app.version_string,
        "input": os.path.abspath(args.input),
        "meshCount": len(meshes),
        "meshNames": [o.name for o in meshes[:40]],
        "vertexCount": verts,
        "faceCount": faces,
        "materialCount": len(bpy.data.materials),
        "actionCount": len(bpy.data.actions),
        "actionNames": [a.name for a in bpy.data.actions[:20]],
        "boundsCenter": [round(v, 4) for v in center],
        "boundsSize": [round(v, 4) for v in size],
        "boundingRadius": round(radius, 4),
    }
    min_z = compute_scene_min_z(scene)
    if min_z is not None:
        payload["minZ"] = min_z
    print("VIDEOCREATOR_BLENDER_JSON:" + json.dumps(payload, ensure_ascii=False))


def cmd_convert(args):
    load_input(args.input)
    if args.center:
        center, _, _ = compute_mesh_bounds()
        for obj in bpy.context.scene.objects:
            if obj.parent is None and obj.type in ("MESH", "EMPTY", "ARMATURE"):
                obj.location -= center
    out_path = os.path.abspath(args.output)
    os.makedirs(os.path.dirname(out_path), exist_ok=True)
    export_kwargs = _build_gltf_export_kwargs(
        out_path,
        draco=args.draco,
        export_apply=False,
        export_extras=False,
        image_format=args.glb_image_format,
        image_quality=args.glb_image_quality,
    )
    export_kwargs["export_draco_mesh_compression_enable"] = bool(args.draco)
    bpy.ops.export_scene.gltf(**export_kwargs)
    print(
        "VIDEOCREATOR_BLENDER_JSON:"
        + json.dumps(
            {
                "ok": True,
                "blenderVersion": bpy.app.version_string,
                "output": out_path,
                "bytes": os.path.getsize(out_path),
                "draco": bool(args.draco),
            },
            ensure_ascii=False,
        )
    )


def setup_product_studio(args, center, size, radius):
    """Frame a catalog product with space for title copy and an optional emissive UI capture."""
    rigs_dir = _resolve_blender_rigs_dir(getattr(args, "rigs_dir", ""))
    sys.dont_write_bytecode = True
    if rigs_dir not in sys.path and os.path.isdir(rigs_dir):
        sys.path.insert(0, rigs_dir)
    from lighting import studio
    from orbit import turntable

    studio(center, radius, strength=0.65, hdri=args.hdri, environment=0.45)
    aspect = args.width / args.height
    fill = 0.88
    if args.placement in ("left", "right"):
        fill = min(fill, 0.49 * aspect)
    if args.placement == "lower":
        fill = min(fill, 0.56 / aspect)
    camera = turntable(center, radius, frames=1, azimuth=args.azimuth, elevation=args.elevation, fill=fill)
    camera.data.shift_x = {"left": 0.215, "right": -0.215}.get(args.placement, 0)
    if args.placement == "lower":
        camera.data.shift_y = 0.135 / aspect

    if args.screen:
        display = bpy.data.materials.get("Screen")
        if not display:
            raise ValueError("Expected a device with a Screen material")
        tree = _ensure_node_tree(display)
        texture = tree.nodes.new("ShaderNodeTexImage")
        texture.image = bpy.data.images.load(os.path.abspath(args.screen))
        emission = tree.nodes.new("ShaderNodeEmission")
        output = next(node for node in tree.nodes if node.type == "OUTPUT_MATERIAL")
        tree.links.new(texture.outputs["Color"], emission.inputs["Color"])
        tree.links.new(emission.outputs[0], output.inputs["Surface"])

    if args.transparent and args.engine == "CYCLES" and args.elevation > 0:
        floor = center - Vector((0, 0, size.z / 2))
        bpy.ops.mesh.primitive_plane_add(size=radius * 16, location=floor)
        bpy.context.object.is_shadow_catcher = True


def cmd_render(args):
    load_input(args.input)
    center, size, radius = compute_mesh_bounds()
    if args.product_studio:
        setup_product_studio(args, center, size, radius)
    else:
        setup_world_and_lights(args.hdri, center, radius)
        create_orbit_camera(center, radius, args.azimuth, args.elevation)
    engine_details = configure_render_engine(
        args.engine,
        args.width,
        args.height,
        args.samples,
        args.transparent,
        device_mode=args.device,
        shadow_pool_size=args.shadow_pool_size,
        shadow_resolution_scale=args.shadow_resolution_scale,
        bloom=bool(args.bloom),
    )
    out_path = os.path.abspath(args.output)
    os.makedirs(os.path.dirname(out_path), exist_ok=True)
    bpy.context.scene.render.filepath = out_path
    bpy.ops.render.render(write_still=True)
    print(
        "VIDEOCREATOR_BLENDER_JSON:"
        + json.dumps(
            {
                "ok": True,
                "blenderVersion": bpy.app.version_string,
                "output": out_path,
                "bytes": os.path.getsize(out_path),
                "width": args.width,
                "height": args.height,
                "engine": bpy.context.scene.render.engine,
                "engineDetails": engine_details,
            },
            ensure_ascii=False,
        )
    )


def cmd_turntable(args):
    load_input(args.input)
    center, _, radius = compute_mesh_bounds()
    setup_world_and_lights(args.hdri, center, radius)
    engine_details = configure_render_engine(
        args.engine,
        args.width,
        args.height,
        args.samples,
        args.transparent,
        device_mode=args.device,
        shadow_pool_size=args.shadow_pool_size,
        shadow_resolution_scale=args.shadow_resolution_scale,
        bloom=bool(args.bloom),
    )
    cam = create_orbit_camera(center, radius, 0.0, args.elevation)
    out_dir = os.path.abspath(args.out_dir)
    os.makedirs(out_dir, exist_ok=True)
    frames = max(2, args.frames)
    for idx in range(frames):
        az = (360.0 * idx) / frames
        position_camera(cam, center, radius, az, args.elevation)
        bpy.context.scene.render.filepath = os.path.join(out_dir, f"frame-{idx + 1:04d}.png")
        bpy.ops.render.render(write_still=True)
    print(
        "VIDEOCREATOR_BLENDER_JSON:"
        + json.dumps(
            {
                "ok": True,
                "blenderVersion": bpy.app.version_string,
                "outDir": out_dir,
                "frames": frames,
                "width": args.width,
                "height": args.height,
                "engineDetails": engine_details,
            },
            ensure_ascii=False,
        )
    )


def _load_scene_script(script_path, rigs_dir):
    if not os.path.isfile(script_path):
        raise FileNotFoundError(f"Scene script not found: {script_path}")

    clear_scene()
    helper_dir = os.path.dirname(os.path.abspath(__file__))
    script_dir = os.path.dirname(script_path)
    rigs_dir = _resolve_blender_rigs_dir(rigs_dir)
    for candidate in (helper_dir, script_dir, rigs_dir):
        if os.path.isdir(candidate) and candidate not in sys.path:
            sys.path.insert(0, candidate)

    runpy.run_path(script_path, run_name="__main__")


def _configure_authored_render(scene, args, *, sequence=False):
    if args.hdri and os.path.isfile(args.hdri):
        center, _, radius = compute_mesh_bounds()
        setup_world_and_lights(args.hdri, center, radius)
    if args.width > 0:
        scene.render.resolution_x = args.width
    if args.height > 0:
        scene.render.resolution_y = args.height
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = "PNG"
    if args.transparent:
        scene.render.image_settings.color_mode = "RGBA"
        scene.render.film_transparent = True

    engine_details = {}
    effective_engine = args.engine or scene.render.engine
    if effective_engine == "CYCLES":
        scene.render.engine = "CYCLES"
        engine_details["cyclesDevice"] = configure_cycles_device(scene, args.device)
        if args.samples > 0:
            scene.cycles.samples = max(4, args.samples)
        engine_details["denoisingEnabled"] = _try_enable_cycles_denoising(scene)
    elif not sequence or effective_engine in ("EEVEE", "BLENDER_EEVEE", "BLENDER_EEVEE_NEXT"):
        eevee_samples = args.samples if args.samples > 0 else getattr(scene.eevee, "taa_render_samples", 16)
        engine_details["eevee"] = configure_eevee_safe_defaults(
            scene,
            samples=eevee_samples,
            shadow_pool_size=args.shadow_pool_size,
            shadow_resolution_scale=args.shadow_resolution_scale,
        )
    if args.bloom:
        engine_details["compositor"] = setup_compositor_glare(scene)
    return engine_details


def cmd_run_script(args):
    script_path = os.path.abspath(args.script)
    out_dir = os.path.abspath(args.out_dir)
    os.makedirs(out_dir, exist_ok=True)
    _load_scene_script(script_path, args.rigs_dir)

    scene = bpy.context.scene
    engine_details = _configure_authored_render(scene, args)

    if not args.cameras and scene.camera is None:
        center, _, radius = compute_mesh_bounds()
        create_orbit_camera(center, radius, 35.0, 22.0)

    if args.frames.strip():
        frame_numbers = []
        for tok in args.frames.split(","):
            tok = tok.strip()
            if not tok:
                continue
            fnum = int(tok)
            if fnum < 1:
                raise ValueError(f"Frame numbers must be positive integers (got {fnum})")
            frame_numbers.append(fnum)
        if not frame_numbers:
            raise ValueError("No valid positive frame numbers parsed from --frames")
    else:
        f_start = int(scene.frame_start)
        f_end = max(f_start, int(scene.frame_end))
        if f_end == f_start:
            frame_numbers = [f_start]
        else:
            f_mid = f_start + (f_end - f_start) // 2
            frame_numbers = sorted({f_start, f_mid, f_end})

    original_camera = scene.camera
    camera_views = [(original_camera, "")]
    if args.cameras:
        cameras_by_name = {obj.name: obj for obj in scene.objects if obj.type == "CAMERA"}
        if args.cameras == "all":
            names = sorted(cameras_by_name)
        else:
            names = list(dict.fromkeys(name.strip() for name in args.cameras.split(",") if name.strip()))
        if not names:
            raise ValueError("No scene cameras selected by --cameras")
        camera_views = []
        for name in names:
            if name not in cameras_by_name:
                raise ValueError(f"Camera not found in scene: {name}")
            safe_cam = re.sub(r"[^A-Za-z0-9._-]+", "_", name)
            camera_views.append((cameras_by_name[name], f"{safe_cam}-"))

        prefixes = [prefix for _, prefix in camera_views]
        if args.clay_pass:
            prefixes += [f"{prefix}clay-" for prefix in prefixes]
        if len({os.path.normcase(prefix) for prefix in prefixes}) != len(prefixes):
            raise ValueError("Selected camera names produce conflicting render filenames")

    skipped_files = []

    def render_frames(pass_prefix):
        files = []
        for camera, camera_prefix in camera_views:
            for frame_num in frame_numbers:
                scene.frame_set(frame_num)
                if args.cameras:
                    scene.camera = camera
                out_file = os.path.join(out_dir, f"{camera_prefix}{pass_prefix}frame-{frame_num:04d}.png")
                if args.resume and _is_valid_completed_png(out_file):
                    skipped_files.append(out_file)
                    continue
                scene.render.filepath = out_file
                bpy.ops.render.render(write_still=True)
                files.append(out_file)
        return files

    clay_files = []
    original_filepath = scene.render.filepath
    try:
        rendered_files = render_frames("")
        if args.clay_pass:
            clay_mat = bpy.data.materials.new("VideoCreatorClay")
            clay_tree = _ensure_node_tree(clay_mat)
            shader = clay_tree.nodes.get("Principled BSDF")
            shader.inputs["Base Color"].default_value = (0.74, 0.74, 0.73, 1.0)
            shader.inputs["Roughness"].default_value = 0.62
            shader.inputs["IOR"].default_value = 1.45
            view_layer = bpy.context.view_layer
            original_override = view_layer.material_override
            try:
                view_layer.material_override = clay_mat
                clay_files = render_frames("clay-")
            finally:
                view_layer.material_override = original_override
                bpy.data.materials.remove(clay_mat)
    finally:
        if args.cameras:
            scene.camera = original_camera
        scene.render.filepath = original_filepath

    exported_glb = ""
    if args.export_glb:
        abs_glb = os.path.abspath(args.export_glb)
        os.makedirs(os.path.dirname(abs_glb), exist_ok=True)
        result = bpy.ops.export_scene.gltf(**_build_gltf_export_kwargs(
            abs_glb, image_format=args.glb_image_format, image_quality=args.glb_image_quality,
        ))
        if "FINISHED" not in result:
            raise RuntimeError(f"GLB export did not finish: {abs_glb}")
        exported_glb = abs_glb

    exported_parity = ""
    if args.export_parity:
        exported_parity = os.path.abspath(args.export_parity)
        export_parity_manifest(scene, exported_parity)

    saved_blend = ""
    if args.save_blend:
        abs_blend = os.path.abspath(args.save_blend)
        os.makedirs(os.path.dirname(abs_blend), exist_ok=True)
        try:
            bpy.ops.file.pack_all()
        except RuntimeError:
            pass
        result = bpy.ops.wm.save_as_mainfile(filepath=abs_blend)
        if "FINISHED" not in result:
            raise RuntimeError(f"Blend save did not finish: {abs_blend}")
        saved_blend = abs_blend

    min_z = compute_scene_min_z(scene)
    perf_warnings = detect_scene_perf_warnings(scene)
    print(
        "VIDEOCREATOR_BLENDER_JSON:"
        + json.dumps(
            {
                "ok": True,
                "blenderVersion": bpy.app.version_string,
                "script": script_path,
                "outDir": out_dir,
                "frames": frame_numbers,
                "renderedFiles": rendered_files,
                **({"skippedFiles": skipped_files} if args.resume else {}),
                **({"clayFiles": clay_files} if clay_files else {}),
                **({"exportedGlb": exported_glb} if exported_glb else {}),
                **({"exportedParity": exported_parity} if exported_parity else {}),
                **({"savedBlend": saved_blend} if saved_blend else {}),
                "width": scene.render.resolution_x,
                "height": scene.render.resolution_y,
                "engine": scene.render.engine,
                "engineDetails": engine_details,
                **({"minZ": min_z} if min_z is not None else {}),
                **({"perfWarnings": perf_warnings} if perf_warnings else {}),
            },
            ensure_ascii=False,
        )
    )


def cmd_render_sequence(args):
    if bool(args.blend) == bool(args.script):
        raise ValueError("Provide exactly one of --blend or --script")
    if args.blend:
        blend_path = os.path.abspath(args.blend)
        if not os.path.isfile(blend_path):
            raise FileNotFoundError(f"Blend file not found: {blend_path}")
        result = bpy.ops.wm.open_mainfile(filepath=blend_path)
        if "FINISHED" not in result:
            raise RuntimeError(f"Blend load did not finish: {blend_path}")
    else:
        _load_scene_script(os.path.abspath(args.script), args.rigs_dir)

    scene = bpy.context.scene
    engine_details = _configure_authored_render(scene, args, sequence=True)
    if scene.render.engine == "CYCLES":
        cycles = scene.cycles
        if args.adaptive_threshold >= 0:
            cycles.use_adaptive_sampling = True
            cycles.adaptive_threshold = args.adaptive_threshold
        if args.max_bounces > 0:
            cycles.max_bounces = args.max_bounces
        if cycles.use_denoising:
            if hasattr(cycles, "denoiser"):
                cycles.denoiser = "OPENIMAGEDENOISE"
            if hasattr(cycles, "denoising_input_passes"):
                cycles.denoising_input_passes = "RGB_ALBEDO_NORMAL"
    if args.persistent_data and hasattr(scene.render, "use_persistent_data"):
        scene.render.use_persistent_data = True

    f_start = args.frame_start if args.frame_start > 0 else int(scene.frame_start)
    f_end = args.frame_end if args.frame_end > 0 else max(f_start, int(scene.frame_end))
    step = max(1, int(args.step))
    if f_end < f_start:
        raise ValueError(f"End frame {f_end} precedes start frame {f_start}")
    frames = range(f_start, f_end + 1, step)

    out_dir = os.path.abspath(args.out_dir)
    os.makedirs(out_dir, exist_ok=True)
    rendered_files = []
    skipped_files = []
    for completed, frame in enumerate(frames, start=1):
        scene.frame_set(frame)
        out_file = os.path.join(out_dir, f"frame-{frame:04d}.png")
        if args.resume and _is_valid_completed_png(out_file):
            skipped_files.append(out_file)
        else:
            scene.render.filepath = out_file
            result = bpy.ops.render.render(write_still=True)
            if "FINISHED" not in result or not _is_valid_completed_png(out_file, min_bytes=8):
                raise RuntimeError(f"Frame render did not produce a PNG: {out_file}")
            rendered_files.append(out_file)
        if completed == 1 or completed % 10 == 0 or completed == len(frames):
            print("VIDEOCREATOR_PROGRESS:" + json.dumps({
                "frame": frame,
                "completedFrames": completed,
                "totalFrames": len(frames),
                "renderedFrames": len(rendered_files),
                "skippedFrames": len(skipped_files),
            }), flush=True)

    min_z = compute_scene_min_z(scene)
    perf_warnings = detect_scene_perf_warnings(scene)
    payload = {
        "ok": True,
        "blenderVersion": bpy.app.version_string,
        "outDir": out_dir,
        "frameStart": f_start,
        "frameEnd": f_end,
        "step": step,
        "totalFrames": len(frames),
        "renderedFiles": rendered_files,
        "skippedFiles": skipped_files,
        "width": scene.render.resolution_x,
        "height": scene.render.resolution_y,
        "engine": scene.render.engine,
        "engineDetails": engine_details,
        **({"minZ": min_z} if min_z is not None else {}),
        **({"perfWarnings": perf_warnings} if perf_warnings else {}),
    }
    print("VIDEOCREATOR_BLENDER_JSON:" + json.dumps(payload, ensure_ascii=False), flush=True)


def main():
    args = parse_args()
    if args.command == "info":
        cmd_info(args)
    elif args.command == "convert":
        cmd_convert(args)
    elif args.command == "render":
        cmd_render(args)
    elif args.command == "turntable":
        cmd_turntable(args)
    elif args.command == "run-script":
        cmd_run_script(args)
    elif args.command == "render-sequence":
        cmd_render_sequence(args)


if __name__ == "__main__":
    main()
