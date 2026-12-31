"""CC0-1.0 | constant-speed product orbit. A full rotation has no duplicated end frame."""

from math import atan, cos, radians, sin, tan

import bpy
from mathutils import Vector


def turntable(center, radius, start=1, frames=120, azimuth=0, angle=360, elevation=18, lens=55, fill=0.84):
    """Set scene resolution first. Fits a bounding sphere along the narrower camera axis."""
    if frames < 1 or radius <= 0 or not 0 < fill <= 1 or lens < 1:
        raise ValueError("Invalid frame count, radius, fill or focal length")
    scene = bpy.context.scene
    render = scene.render
    aspect = (render.resolution_x * render.pixel_aspect_x) / (render.resolution_y * render.pixel_aspect_y)
    pivot = bpy.data.objects.new("Turntable pivot", None)
    pivot.location = Vector(center)
    scene.collection.objects.link(pivot)

    camera = bpy.data.cameras.new("Product camera")
    camera.lens = lens
    camera.sensor_fit = "HORIZONTAL"
    half_fov = atan(camera.sensor_width / (2 * lens * max(1, aspect)))
    distance = radius / sin(atan(tan(half_fov) * fill))
    camera.clip_start = max(0.000001, (distance - radius) * 0.2)
    camera.clip_end = distance + radius * 20
    obj = bpy.data.objects.new(camera.name, camera)
    scene.collection.objects.link(obj)
    obj.parent = pivot
    el = radians(elevation)
    obj.location = Vector((0, -cos(el), sin(el))) * distance
    obj.rotation_euler = (-obj.location).to_track_quat("-Z", "Y").to_euler()
    scene.camera = obj
    scene.frame_start, scene.frame_end = start, start + frames - 1

    for frame, degrees in [(start, azimuth), (start+frames, azimuth+angle)]:
        pivot.rotation_euler.z = radians(degrees)
        pivot.keyframe_insert(data_path="rotation_euler", index=2, frame=frame)
    # Blender 5 uses layered actions. The pivot is new and owns only this rotation channel.
    action = pivot.animation_data.action
    if hasattr(action, "layers"):
        curves = (
            curve
            for layer in action.layers
            for strip in layer.strips
            for bag in strip.channelbags
            for curve in bag.fcurves
        )
    elif hasattr(action, "fcurves"):
        curves = action.fcurves
    else:
        curves = ()
    for curve in curves:
        for key in curve.keyframe_points:
            key.interpolation = "LINEAR"
    scene.frame_set(start)
    return obj
