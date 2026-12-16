"""CC0-1.0 | three softboxes with optional equirectangular studio reflections."""

from pathlib import Path

import bpy
from mathutils import Vector


def studio(center, radius, strength=1.0, hdri=None, environment=0.3):
    """Light a product bounded by a sphere in world units. The hero view looks along +Y."""
    if radius <= 0 or strength < 0 or environment < 0:
        raise ValueError("Use a positive radius and nonnegative light intensities")
    image = bpy.data.images.load(str(Path(hdri).resolve()), check_existing=True) if hdri else None
    scene = bpy.context.scene
    if image:
        world = bpy.data.worlds.new("Studio reflections")
        if world.node_tree is None:
            world.use_nodes = True
        tree = world.node_tree
        sky = tree.nodes.new("ShaderNodeTexEnvironment")
        sky.image = image
        sky.location = (-400, 0)
        background = tree.nodes.get("Background")
        background.inputs["Strength"].default_value = environment
        tree.links.new(sky.outputs["Color"], background.inputs["Color"])
        scene.world = world

    lights = []
    # Inverse-square falloff requires a power change proportional to the squared model size.
    for name, offset, tint, power, width, height in [
        ("Key", (-2.4,-2.6,3.1), (1.0,0.93,0.84), 164, 1.8, 3.3),
        ("Fill", (2.7,-1.8,1.25), (0.78,0.88,1.0), 64, 2.75, 2.75),
        ("Edge", (0.8,2.75,2.45), (0.93,0.97,1.0), 155, 3.4, 0.57),
    ]:
        light = bpy.data.lights.new(name, "AREA")
        light.shape = "RECTANGLE"
        light.size, light.size_y = width * radius, height * radius
        light.color = tint
        light.energy = power * radius**2 * strength
        obj = bpy.data.objects.new(name, light)
        obj.location = Vector(center) + Vector(offset) * radius
        obj.rotation_euler = (-Vector(offset)).to_track_quat("-Z", "Y").to_euler()
        scene.collection.objects.link(obj)
        lights.append(obj)
    return lights
