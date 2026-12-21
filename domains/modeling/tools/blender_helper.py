"""Headless Blender 3D Companion CLI for VideoCreator.

Run via:
  blender --background --python domains/modeling/tools/blender_helper.py -- <command> [args...]

Commands:
  info     --input <file>                           Inspect meshes, materials, animations, bounds (JSON)
  convert  --input <file> --output <out.glb> [--center] [--draco]
                                                    Convert .blend/.obj/.fbx/.stl/.ply/.glb to clean .glb
  render   --input <file> --output <out.png> [--width 1920] [--height 1080] [--samples 32]
           [--engine EEVEE|CYCLES] [--hdri <env.hdr>] [--azimuth 35] [--elevation 22] [--transparent]
           [--product-studio] [--placement center|left|right|lower] [--screen <capture.png>]
                                                    Render studio still image from any 3D model/scene
  turntable --input <file> --out-dir <dir> --frames 60 [--width 1280] [--height 720] [--samples 16]
           [--engine EEVEE|CYCLES] [--hdri <env.hdr>] [--transparent]
                                                    Render 360-degree PNG turntable sequence for FFmpeg/VideoCreator
"""
import argparse
import json
import math
import os
import sys

import bpy
from mathutils import Vector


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

    p_ren = sub.add_parser("render")
    p_ren.add_argument("--input", required=True)
    p_ren.add_argument("--output", required=True)
    p_ren.add_argument("--width", type=int, default=1920)
    p_ren.add_argument("--height", type=int, default=1080)
    p_ren.add_argument("--samples", type=int, default=32)
    p_ren.add_argument("--engine", choices=["EEVEE", "CYCLES"], default="EEVEE")
    p_ren.add_argument("--hdri", default="")
    p_ren.add_argument("--azimuth", type=float, default=35.0)
    p_ren.add_argument("--elevation", type=float, default=22.0)
    p_ren.add_argument("--transparent", action="store_true")
    p_ren.add_argument("--product-studio", action="store_true")
    p_ren.add_argument("--placement", choices=["center", "left", "right", "lower"], default="center")
    p_ren.add_argument("--screen")

    p_tt = sub.add_parser("turntable")
    p_tt.add_argument("--input", required=True)
    p_tt.add_argument("--out-dir", required=True)
    p_tt.add_argument("--frames", type=int, default=60)
    p_tt.add_argument("--width", type=int, default=1280)
    p_tt.add_argument("--height", type=int, default=720)
    p_tt.add_argument("--samples", type=int, default=16)
    p_tt.add_argument("--engine", choices=["EEVEE", "CYCLES"], default="EEVEE")
    p_tt.add_argument("--hdri", default="")
    p_tt.add_argument("--elevation", type=float, default=20.0)
    p_tt.add_argument("--transparent", action="store_true")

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


def compute_mesh_bounds():
    meshes = [o for o in bpy.context.scene.objects if o.type == "MESH"]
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


def setup_world_and_lights(hdri_path: str, center: Vector, radius: float):
    scene = bpy.context.scene
    if not scene.world:
        scene.world = bpy.data.worlds.new("VideoCreatorWorld")
    world = scene.world
    world.use_nodes = True
    nt = world.node_tree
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
            ("KeyLight", (2.2, -2.0, 2.4), 220.0, (1.0, 0.96, 0.90)),
            ("FillLight", (-2.6, -1.5, 1.4), 95.0, (0.82, 0.90, 1.0)),
            ("RimLight", (0.5, 2.6, 2.0), 160.0, (0.90, 0.96, 1.0)),
        ]
        for name, rel, energy, color in specs:
            ldata = bpy.data.lights.new(name=name, type="AREA")
            ldata.energy = energy * (radius ** 2)
            ldata.size = radius * 1.4
            ldata.color = color
            lobj = bpy.data.objects.new(name=name, object_data=ldata)
            scene.collection.objects.link(lobj)
            lobj.location = center + Vector(rel) * radius
            direction = center - lobj.location
            lobj.rotation_euler = direction.to_track_quat("-Z", "Y").to_euler()


def configure_render_engine(engine: str, width: int, height: int, samples: int, transparent: bool):
    scene = bpy.context.scene
    if engine == "CYCLES":
        scene.render.engine = "CYCLES"
        scene.cycles.device = "CPU"
        scene.cycles.samples = max(4, samples)
        scene.cycles.use_denoising = True
    else:
        # Blender 4.2+ / 5.x uses BLENDER_EEVEE_NEXT or BLENDER_EEVEE
        available = [e.identifier for e in scene.render.bl_rna.properties["engine"].enum_items]
        scene.render.engine = "BLENDER_EEVEE_NEXT" if "BLENDER_EEVEE_NEXT" in available else "BLENDER_EEVEE"
        if hasattr(scene, "eevee") and hasattr(scene.eevee, "taa_render_samples"):
            scene.eevee.taa_render_samples = max(4, samples)
    scene.render.resolution_x = width
    scene.render.resolution_y = height
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = "PNG"
    scene.render.image_settings.color_mode = "RGBA" if transparent else "RGB"
    scene.render.film_transparent = transparent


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
    meshes = [o for o in bpy.context.scene.objects if o.type == "MESH"]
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
    bpy.ops.export_scene.gltf(
        filepath=out_path,
        export_format="GLB",
        export_texcoords=True,
        export_normals=True,
        export_materials="EXPORT",
        export_animations=True,
        export_draco_mesh_compression_enable=bool(args.draco),
    )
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
    repo = os.path.dirname(
        os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
    )
    sys.dont_write_bytecode = True
    sys.path.insert(0, os.path.join(repo, "domains", "modeling", "presets", "blender-rigs"))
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
    # The camera uses horizontal sensor fit, so both shifts are in units of frame width.
    camera.data.shift_x = {"left": 0.215, "right": -0.215}.get(args.placement, 0)
    if args.placement == "lower":
        camera.data.shift_y = 0.135 / aspect

    if args.screen:
        display = bpy.data.materials.get("Screen")
        if not display:
            raise ValueError("Expected a device with a Screen material")
        if display.node_tree is None:
            display.use_nodes = True
        tree = display.node_tree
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
    configure_render_engine(args.engine, args.width, args.height, args.samples, args.transparent)
    if args.product_studio:
        setup_product_studio(args, center, size, radius)
    else:
        setup_world_and_lights(args.hdri, center, radius)
        create_orbit_camera(center, radius, args.azimuth, args.elevation)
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
            },
            ensure_ascii=False,
        )
    )


def cmd_turntable(args):
    load_input(args.input)
    center, _, radius = compute_mesh_bounds()
    setup_world_and_lights(args.hdri, center, radius)
    configure_render_engine(args.engine, args.width, args.height, args.samples, args.transparent)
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
            },
            ensure_ascii=False,
        )
    )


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


if __name__ == "__main__":
    main()
