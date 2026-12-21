"""CC0-1.0 | bind a VideoCreator material catalog entry to a Blender 5 Principled BSDF."""

import json
from pathlib import Path

import bpy


def load_material(item_id, root=None, repeats=(1,1), normal_strength=1.0):
    """Use the separate scalar maps and OpenGL normals. Ambient occlusion comes from the renderer."""
    base = Path(root).resolve() if root else Path(__file__).resolve().parents[2]
    if (base / "domains" / "modeling" / "presets" / "materials" / "catalog.json").is_file():
        preset_root = base / "domains" / "modeling"
    else:
        preset_root = base
    library = preset_root / "presets" / "materials"
    catalog = json.loads((library / "catalog.json").read_text("utf-8"))
    item = next((entry for entry in catalog["assets"] if entry["id"] == item_id), None)
    if item is None:
        raise KeyError(f"Unknown PBR preset {item_id}")
    images = {}
    for channel in ("baseColor", "roughness", "metalness", "normal"):
        if channel not in item["maps"]:
            continue
        rel = item["maps"][channel].replace("\\", "/")
        if rel.startswith("domains/modeling/"):
            rel = rel[len("domains/modeling/"):]
        path = (preset_root / rel).resolve()
        if not path.is_relative_to(library):
            raise ValueError("Expected a texture inside presets/materials")
        image = bpy.data.images.load(str(path), check_existing=True)
        image.colorspace_settings.name = "sRGB" if channel == "baseColor" else "Non-Color"
        images[channel] = image

    mat = bpy.data.materials.new(item["name"])
    if mat.node_tree is None:
        mat.use_nodes = True
    tree = mat.node_tree
    bsdf = tree.nodes.get("Principled BSDF")
    for field, socket in [("ior", "IOR"), ("transmission", "Transmission Weight"), ("metalness", "Metallic")]:
        if field in item.get("parameters", {}):
            bsdf.inputs[socket].default_value = item["parameters"][field]

    coords = tree.nodes.new("ShaderNodeTexCoord")
    coords.location = (-1260, 240)
    uv_scale = tree.nodes.new("ShaderNodeMapping")
    uv_scale.location = (-1020, 240)
    uv_scale.inputs["Scale"].default_value = (*repeats, 1)
    tree.links.new(coords.outputs["UV"], uv_scale.inputs["Vector"])
    socket_names = {"baseColor":"Base Color", "metalness":"Metallic", "roughness":"Roughness", "normal":"Normal"}
    for index, (channel, image) in enumerate(images.items()):
        tex = tree.nodes.new("ShaderNodeTexImage")
        tex.label = channel
        tex.image = image
        tex.location = (-730, 480 - 310 * index)
        tree.links.new(uv_scale.outputs["Vector"], tex.inputs["Vector"])
        output = tex.outputs["Color"]
        if channel == "normal":
            normals = tree.nodes.new("ShaderNodeNormalMap")
            normals.location = (-340, -320)
            normals.inputs["Strength"].default_value = normal_strength
            tree.links.new(output, normals.inputs["Color"])
            output = normals.outputs["Normal"]
        tree.links.new(output, bsdf.inputs[socket_names[channel]])
    return mat
