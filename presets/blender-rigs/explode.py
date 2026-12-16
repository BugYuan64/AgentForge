"""CC0-1.0 | exploded assembly motion and animated, non-destructive cutaway."""

import bpy
from mathutils import Vector


def explode(offsets, start=1, end=48, reassemble=None):
    """Map object names to world-space offset vectors. Animate one level per assembly branch."""
    if end <= start or (reassemble is not None and reassemble <= end):
        raise ValueError("Explosion and return frames must be strictly increasing")
    scene = bpy.context.scene
    scene.frame_set(start)
    motions = []
    for name, offset in offsets.items():
        obj = scene.objects[name]
        delta = Vector(offset)
        if obj.parent:
            parent = obj.parent.matrix_world @ obj.matrix_parent_inverse
            delta = parent.to_3x3().inverted() @ delta
        motions.append((obj, obj.location.copy(), delta))
    for obj, initial, delta in motions:
        obj.keyframe_insert(data_path="location", frame=start)
        obj.location = initial + delta
        obj.keyframe_insert(data_path="location", frame=end)
        if reassemble is not None:
            obj.location = initial
            obj.keyframe_insert(data_path="location", frame=reassemble)
    scene.frame_set(start)


def cutaway(objects, center, radius, start=1, end=48, direction=(1,0,0), depth=1.0):
    """Progressively slice closed solids from a chosen side. depth=1 reaches the centre."""
    solids = tuple(objects)
    if not solids or any(obj.type != "MESH" for obj in solids):
        raise ValueError("Supply one or more closed mesh objects")
    axis = Vector(direction)
    if axis.length == 0 or radius <= 0 or end <= start or not 0 <= depth <= 2:
        raise ValueError("Invalid cut plane or frame range")
    axis.normalize()
    bpy.ops.mesh.primitive_cube_add(size=4 * radius)
    cutter = bpy.context.object
    cutter.name = "Section plane"
    cutter.display_type = "WIRE"
    cutter.hide_render = True
    cutter.rotation_euler = axis.to_track_quat("Z", "Y").to_euler()
    for frame, travel in [(start, 3.05), (end, 3-depth)]:
        cutter.location = Vector(center) + axis * travel * radius
        cutter.keyframe_insert(data_path="location", frame=frame)
    for obj in solids:
        modifier = obj.modifiers.new("Animated section", "BOOLEAN")
        modifier.solver = "EXACT"
        modifier.operation = "DIFFERENCE"
        modifier.object = cutter
    bpy.context.scene.frame_set(start)
    return cutter
