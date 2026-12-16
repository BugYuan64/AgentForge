"""CC0-1.0 | editable Blender sources for VideoCreator's neutral product models.

From the repository root, use a fresh background process:
  blender -b --factory-startup -P presets/models/build_models.py -- --out .local/models phone laptop
Omit model names to generate the complete Blender set. Dimensions below are millimetres.
GLBs are in metres with +Y up and +Z forward. Screen is a white, unlit-ready UV target.
"""

import argparse
from math import cos, pi, sin, radians
from pathlib import Path
import sys

import bpy
from mathutils import Euler, Vector


FRONT = (90, 0, 0)
BACK = (-90, 0, 0)
SIDE = (0, 90, 0)


def material(name, rgb, metal=0.0, roughness=0.4):
    """Linear RGB. Only the Body slot follows a material change in the catalog importer."""
    mat = bpy.data.materials.new(name)
    if mat.node_tree is None:
        mat.use_nodes = True
    node = mat.node_tree.nodes.get("Principled BSDF")
    node.inputs["Base Color"].default_value = (*rgb, 1)
    node.inputs["Metallic"].default_value = metal
    node.inputs["Roughness"].default_value = roughness
    return mat


def palette():
    return {
        "Body": material("Body", (0.80, 0.83, 0.86), 0.32, 0.29),
        "Screen": material("Screen", (1, 1, 1), 0.0, 0.68),
        "Trim": material("Trim", (0.48, 0.51, 0.54), 0.88, 0.22),
        "Ceramic": material("Ceramic", (0.91, 0.91, 0.89), 0.02, 0.36),
        "Graphite": material("Graphite", (0.064, 0.074, 0.086), 0.42, 0.38),
        "Black": material("Black", (0.009, 0.012, 0.017), 0.04, 0.34),
        "Lens": material("Lens", (0.015, 0.034, 0.066), 0.25, 0.08),
        "Status": material("Status", (0.035, 0.83, 0.62), 0.10, 0.24),
        "Contact": material("Contact", (0.89, 0.57, 0.20), 0.86, 0.25),
        "Paper": material("Paper", (0.94, 0.93, 0.90), 0, 0.66),
    }


def place(name, mesh, center, angles=(0, 0, 0), parent=None):
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.scene.collection.objects.link(obj)
    obj.parent = parent
    obj.location = Vector(center) * 0.001
    obj.rotation_euler = Euler(tuple(map(radians, angles)))
    return obj


def shape(name, vertices, faces, uv_faces, surface, flat_faces=()):
    mesh = bpy.data.meshes.new(name)
    mesh.from_pydata([Vector(v) * 0.001 for v in vertices], [], faces)
    mesh.materials.append(materials[surface])
    uvs = mesh.uv_layers.new(name="UVMap")
    for polygon, texcoords in zip(mesh.polygons, uv_faces, strict=True):
        polygon.use_smooth = polygon.index not in flat_faces
        for idx, uv in zip(polygon.loop_indices, texcoords, strict=True):
            uvs.data[idx].uv = uv
    mesh.update()
    return mesh


def loft(name, rings, surface, width, depth, closed=False):
    """Link CCW cross sections. Unwrap along the profile with the seam behind the object."""
    n = len(rings[0])
    vertices = [v for section in rings for v in section]
    perimeter = [0]
    for idx in range(n):
        perimeter.append(perimeter[-1] + (Vector(rings[0][idx]) - Vector(rings[0][(idx+1) % n])).length)
    profile = [0]
    for row in range(len(rings) if closed else len(rings) - 1):
        delta = Vector(rings[(row+1) % len(rings)][0]) - Vector(rings[row][0])
        profile.append(profile[-1] + delta.length)
    faces = []
    uvs = []
    for row in range(len(profile) - 1):
        start = row * n
        end = ((row + 1) % len(rings)) * n
        v0, v1 = profile[row] / profile[-1], profile[row+1] / profile[-1]
        for col in range(n):
            next_col = (col + 1) % n
            faces.append((start+col, start+next_col, end+next_col, end+col))
            u0, u1 = perimeter[col] / perimeter[-1], perimeter[col+1] / perimeter[-1]
            uvs.append(((u0, v0), (u1, v0), (u1, v1), (u0, v1)))
    caps = []
    if not closed:
        for face in [list(reversed(range(n))), list(range(len(vertices)-n, len(vertices)))]:
            caps.append(len(faces))
            faces.append(face)
            uvs.append([(vertices[i][0] / width + 0.5, vertices[i][1] / depth + 0.5) for i in face])
    return shape(name, vertices, faces, uvs, surface, caps)


def outline(width, depth, radius, z=0, segments=8):
    """Rounded rectangle beginning on the back edge, in local XY."""
    points = []
    for quadrant, (sx, sy) in enumerate([(-1, 1), (-1, -1), (1, -1), (1, 1)]):
        for step in range(segments+1):
            angle = (quadrant + 1 + step / segments) * pi / 2
            x = sx * (width / 2 - radius) + radius * cos(angle)
            y = sy * (depth / 2 - radius) + radius * sin(angle)
            points.append((x, y, z))
    return points


def slab(name, center, size, radius, bevel, surface="Body", angles=(0, 0, 0), parent=None, segments=8):
    """Rounded outline and independent top/bottom edge roll, useful for device shells."""
    width, depth, height = size
    assert 0 < bevel < min(height / 2, radius) and radius < min(width, depth) / 2, name
    rings = []
    for sign, steps in [(-1, range(3, -1, -1)), (1, range(4))]:
        for step in steps:
            angle = step * pi / 6
            shrink = bevel * (1 - cos(angle))
            z = sign * (height / 2 - bevel + bevel * sin(angle))
            rings.append(outline(width-2*shrink, depth-2*shrink, radius-shrink, z, segments))
    mesh = loft(name, rings, surface, width-2*bevel, depth-2*bevel)
    return place(name, mesh, center, angles, parent)


def lathe(name, center, profile, surface="Body", angles=(0, 0, 0), segments=72, closed=False):
    """Turn radius/height pairs. A closed profile creates a ring with a real bore."""
    arc = [pi / 2 + i * 2 * pi / segments for i in range(segments)]
    rings = [[(r*cos(a), r*sin(a), z) for a in arc] for r,z in profile]
    diameter = 2 * max(r for r,_ in profile)
    mesh = loft(name, rings, surface, diameter, diameter, closed)
    return place(name, mesh, center, angles)


def disk(name, center, radius, height, bevel, surface="Body", angles=(0, 0, 0), segments=64):
    half = height / 2
    assert 0 < bevel < min(radius, half), name
    profile = [(radius-bevel, -half), (radius-0.29*bevel, -half+0.29*bevel),
               (radius,-half+bevel), (radius,half-bevel),
               (radius-0.29*bevel, half-0.29*bevel), (radius-bevel, half)]
    return lathe(name, center, profile, surface, angles, segments)


def repeat(part, positions):
    """Repeat a mesh without duplicating geometry buffers for keys, slats or contacts."""
    for index, center in enumerate(positions, 1):
        copy = part.copy()
        copy.name = f"{part.name}_{index:03d}"
        copy.location = Vector(center) * 0.001
        bpy.context.scene.collection.objects.link(copy)


def screen(center, width, height, radius, parent=None):
    # One planar primitive prevents screenshots from bleeding onto the side walls or bezel.
    points = outline(width, height, radius, segments=14)
    texcoords = [(x/width + 0.5, y/height + 0.5) for x,y,_ in points]
    mesh = shape("Screen", points, [range(len(points))], [texcoords], "Screen", [0])
    return place("Screen", mesh, center, FRONT, parent)


def camera_lens(x, y, z, radius):
    disk("LensSurround", (x, y, z), radius, 1.75, 0.26, "Trim", BACK)
    disk("LensBezel", (x, y+0.84, z), radius*0.89, 0.27, 0.11, "Black", BACK)
    disk("Optics", (x, y+0.99, z), radius*0.54, 0.23, 0.1, "Lens", BACK)
    disk("Aperture", (x, y+1.09, z), radius*0.26, 0.08, 0.03, "Black", BACK)


def phone():
    slab("Chassis", (0,0,0), (75,157,7.7), 10.8, 1.15, angles=FRONT, segments=16)
    slab("Back", (0,3.69,0), (73.2,155.2,0.64), 10.2, 0.25, "Ceramic", BACK)
    slab("Bezel", (0,-3.81,0), (73.6,155.6,0.56), 10.2, 0.22, "Black", FRONT)
    screen((0,-4.105,0), 68.4, 148.2, 8.1)
    slab("Earpiece", (0,-4.098,75.65), (12,0.68,0.14), 0.33, 0.06, "Graphite", FRONT)
    slab("Power", (37.65,0,15), (18,3.2,0.8), 1.58, 0.3, "Trim", SIDE)
    volume = slab("Volume", (-37.65,0,19), (10,3.2,0.8), 1.58, 0.3, "Trim", SIDE)
    repeat(volume, [(-37.65,0,31)])
    slab("Connector", (0,0,-78.51), (9.6,3.1,0.13), 1.52, 0.05, "Black")
    grill = disk("Speaker", (-24,0,-78.51), 0.64, 0.09, 0.03, "Graphite", segments=16)
    repeat(grill, [(s*x,0,-78.51) for s in [-1,1] for x in [12,15,18,21,24] if s*x != -24])
    slab("CameraMount", (20,4.57,54.7), (22,38,1.8), 9.5, 0.72, "Body", BACK)
    for z in (46.3, 63.1):
        camera_lens(20,6.06,z,7.35)
    disk("Flash", (3,4.15,62), 2.6, 0.5, 0.18, "Ceramic", BACK)


def tablet():
    slab("Chassis", (0,0,0), (247.2,189.6,6.7), 14.2, 1.2, angles=FRONT, segments=14)
    slab("Bezel", (0,-3.21,0), (245.6,188,0.79), 13.4, 0.29, "Black", FRONT)
    screen((0,-3.63,0),230.4,172.8,6.9)
    disk("Webcam", (0,-3.64,90.1), 1.45, 0.12, 0.05, "Lens", FRONT)
    camera_lens(106.4,4.06,77.5,8.6)
    slab("Power", (-123.81,0,48), (15,3.3,0.92), 1.6, 0.41, "Trim", SIDE)
    slab("Socket", (123.63,0,0), (10,3,0.18), 1.45, 0.07, "Black", SIDE)
    holes = [(x,0,sign*(35+2.3*i)) for x in [-123.605,123.605] for sign in [-1,1] for i in range(11)]
    grill = disk("Audio", holes[0], 0.59, 0.1, 0.035, "Black", SIDE, segments=12)
    repeat(grill, holes[1:])
    pin = disk("Contact", (-5,3.34,-79), 1.36, 0.14, 0.05, "Contact", BACK, 24)
    repeat(pin, [(0,3.34,-79),(5,3.34,-79)])


def laptop():
    slab("Base", (0,0,0), (323,216,11.8), 12.8, 2.7, segments=14)
    slab("KeyboardWell", (0,33,5.93), (278,107,0.49), 6.3, 0.2, "Graphite")
    slab("TrackpadRim", (0,-61,5.9), (133,76,0.42), 5.1, 0.14, "Graphite")
    slab("Trackpad", (0,-61,6.145), (131.7,74.7,0.3), 4.8, 0.1, "Ceramic")
    positions = [((i-7)*18, 76.2-row*17.5, 6.89) for row in range(5) for i in range(15)]
    positions.extend([(x,-11.3,6.89) for x in [-126,-108,-90,-72,72,90,108,126]])
    cap = slab("Key", positions[0], (16,15.3,2.1), 2.2, 0.76, "Black", segments=3)
    repeat(cap, positions[1:])
    slab("Spacebar", (0,-11.3,6.89), (124,15.3,2.1), 2.2, 0.76, "Black")
    grille = [(s*(145+i*2.25), 33, 5.9) for s in (-1,1) for i in range(5)]
    repeat(slab("Slot", grille[0], (0.98,95,0.14), 0.44, 0.06, "Graphite", segments=3), grille[1:])
    socket = slab("Port", (161.48,70,0), (3.6,11,0.2), 1.7, 0.085, "Black", SIDE)
    repeat(socket, [(161.48,50,0), (-161.48,70,0), (-161.48,50,0)])
    disk("Hinge", (0,99,7), 5.3, 276, 1.3, "Graphite", SIDE)
    lid = place("Lid", None, (0,99.5,8), (-11,0,0))
    slab("LidPanel", (0,0,105.5), (323,211,5.6), 12.8, 1.9, "Body", FRONT, lid)
    slab("Bezel", (0,-2.46,105.5), (320.5,208.4,1.06), 11.3, 0.41, "Black", FRONT, lid)
    screen((0,-3.01,108.5),302.4,189,5.8,lid)
    webcam = disk("Webcam", (0,-3.05,205.7), 1.33, 0.18, 0.08, "Lens", FRONT)
    webcam.parent = lid


def pedestal():
    disk("Foot", (0,0,9), 106, 18, 3, "Graphite", segments=112)
    disk("Lower", (0,0,25), 120, 30, 4, segments=112)
    disk("Reveal", (0,0,41), 115, 3, 0.75, "Contact", segments=112)
    disk("Upper", (0,0,60), 118, 36, 3, segments=112)
    disk("Dais", (0,0,80), 111, 5, 1.8, "Ceramic", segments=112)


def plinths():
    slab("Base", (0,0,5), (280,168,10), 29, 2.6, "Trim")
    slab("Podium", (0,0,22), (277,165,26), 28, 3)
    disk("Turntable", (-58,-6,48), 65, 26, 3.5, "Ceramic", segments=96)
    slab("Tall", (67,17,81), (112,111,92), 13, 3.7, "Body")
    slab("Inlay", (67,17,127.5), (103,102,1.4), 9, 0.48, "Ceramic")


def chip():
    slab("Carrier", (0,0,0), (48,48,1.8), 2.3, 0.3, "Graphite")
    slab("Spreader", (0,0,1.75), (40,40,2.1), 3.1, 0.71, "Body")
    slab("Substrate", (0,0,2.9), (27,27,0.56), 1.6, 0.2, "Black")
    slab("Silicon", (0,0,3.3), (24.8,24.8,0.55), 1.24, 0.18, "Lens")
    for i in range(4):
        for side in (-1,1):
            slab("Die", (side*5.8,(i-1.5)*5.8,3.64), (11.2,5.42,0.18), 0.34, 0.07, "Trim")
    x_pins = [(x*2.2,s*21.82,1.01) for s in (-1,1) for x in range(-9,10)]
    y_pins = [(s*21.82,y*2.2,1.01) for s in (-1,1) for y in range(-9,10)]
    for points, size in [(x_pins,(1.18,2.5,0.38)),(y_pins,(2.5,1.18,0.38))]:
        repeat(slab("Pin", points[0], size, 0.21, 0.1, "Contact", segments=2), points[1:])
    pads = [(x*3.9,y*3.9,-1.04) for x in range(-5,6) for y in range(-5,6) if abs(x)+abs(y) > 2]
    repeat(disk("Pad", pads[0], 0.97, 0.4, 0.1, "Contact", segments=12), pads[1:])


def server():
    slab("Enclosure", (0,0,0), (438,400,86), 8, 3.3)
    slab("Faceplate", (0,-201.5,0), (431,80,4.8), 5, 1.8, "Graphite", FRONT)
    for x in (-214,214):
        slab("RackEar", (x,-203,0), (32,86,7), 4.2, 1.8, "Body", FRONT)
        for z in (-31,31):
            disk("Recess", (x,-206.5,z), 4.1, 1.1, 0.4, "Black", FRONT)
        slab("Handle", (x,-214,0), (9.5,45,18), 4, 3, "Trim", FRONT)
    locations = [(x,-204.8,z) for z in (-18,18) for x in (-145,-45,55)]
    for x,y,z in locations:
        slab("Caddy", (x,y,z), (96,32,4.1), 3.7, 1.5, "Black", FRONT)
        slab("Latch", (x+4,y-2.56,z), (77,24,3), 3, 1.2, "Trim", FRONT)
        disk("DriveStatus", (x-41,y-2.38,z), 1.8, 1.1, 0.31, "Status", FRONT, 16)
    slots = [(x+4,-209,z+i*5.8) for x,y,z in locations for i in (-1,0,1)]
    repeat(slab("Vent", slots[0], (62,2.5,0.5), 1.2, 0.2, "Black", FRONT, segments=3), slots[1:])
    slats = [(118+i*5.2,-204.02,-9) for i in range(15)]
    repeat(slab("Intake", slats[0], (2.7,46,1.3), 1.2, 0.4, "Black", FRONT), slats[1:])
    disk("Power", (180,-204.7,23), 8.2, 2.6, 0.93, "Trim", FRONT)
    disk("PowerLamp", (180,-206,23), 4.4, 0.39, 0.18, "Status", FRONT)
    for x in (127,148):
        slab("Service", (x,-204.4,23), (16,8,1.7), 1.8, 0.64, "Black", FRONT)
    for x in (-199,199):
        for y in (-180,0,180):
            disk("Screw", (x,y,43.2), 3, 0.7, 0.22, "Trim", segments=16)
    vents = [(x,60+i*10,43.05) for i in range(12) for x in (-124,0,124)]
    repeat(slab("RoofSlot", vents[0], (88,3.5,0.26), 1.71, 0.09, "Graphite", segments=4), vents[1:])


def bottle():
    lathe("Bottle", (0,0,0), [(27,0),(30,0.6),(32,2),(33,5),(33.4,10),(33.4,112),
          (32.8,118),(31,122),(26,127),(19,130.5),(14.8,134),(14,137),(14,143)], segments=100)
    disk("Collar", (0,0,142), 15.4, 9.5, 0.73, "Trim")
    disk("Stem", (0,0,152), 6, 12, 0.5, "Graphite")
    disk("Head", (0,0,160), 12.8, 8.6, 1.3, "Ceramic")
    slab("Pump", (0,-17,161.8), (13,48,5.4), 5, 1.43, "Ceramic")
    disk("Nozzle", (0,-36,158.1), 3.7, 3.4, 0.9, "Ceramic")
    disk("Outlet", (0,-36,156.4), 1.8, 0.22, 0.07, "Graphite")


def can():
    lathe("Can", (0,0,0), [(25.3,0.7),(26,0),(27.1,0),(28.5,1.5),(29,4),(31,6.8),(32.5,9),
          (33,12.8),(33,108),(32.4,112),(30,115),(27.5,117),(26.9,119),(26.9,121)], segments=112)
    disk("Top", (0,0,121), 27.9, 1.7, 0.5, "Trim", segments=96)
    lathe("RolledLip", (0,0,0), [(26.2,121),(28,121),(28.2,122),(27.9,122.6),(26.8,122.8),(26.2,122.2)],
          "Trim", segments=96, closed=True)
    slab("Score", (0,-11,121.94), (16,17,0.26), 7.9, 0.08, "Graphite")
    slab("Seal", (0,-11,122.1), (15.1,16,0.18), 7.46, 0.06, "Trim")
    ring = lathe("PullTab", (0,7,122.44), [(4.1,-0.3),(7.1,-0.3),(7.5,0),(7.1,0.4),(4.1,0.4),(3.9,0)],
                 "Trim", segments=48, closed=True)
    ring.scale.y = 1.43
    slab("TabTongue", (0,-1.3,122.6), (11,9,0.83), 4.3, 0.32, "Trim")
    disk("Rivet", (0,0,123.02), 2.1, 0.72, 0.29, "Trim", segments=32)


def jar():
    lathe("Jar", (0,0,0), [(35,0),(38,0.6),(40,3),(41,8),(41,38),(40,41),(37,43),(37,48)], segments=104)
    disk("Ring", (0,0,45.5), 40, 3.8, 0.9, "Contact", segments=96)
    disk("Cap", (0,0,54.8), 41.1, 16.4, 2.2, "Trim", segments=96)
    disk("Insert", (0,0,63.1), 35, 0.74, 0.31, "Ceramic", segments=96)
    ribs = [(41*cos(i*pi/48),41*sin(i*pi/48),54.8) for i in range(96)]
    repeat(disk("Rib", ribs[0], 0.48, 10.8, 0.26, "Trim", segments=8), ribs[1:])


def box():
    slab("Carton", (0,0,39), (154,104,78), 3.4, 1.4)
    slab("Seam", (0,0,78), (153,103,1.5), 3.2, 0.55, "Graphite")
    slab("Lid", (0,0,97), (155,105,37.5), 3.7, 1.7)
    slab("Sleeve", (0,0,57.9), (45,107,117), 2, 1.5, "Paper")
    disk("Seal", (0,-53.57,78), 13, 0.4, 0.18, "Contact", FRONT)


def sample_cube():
    slab("Block", (0,0,0), (100,100,100), 17, 15.4, segments=16)


PRODUCTS = {
    "phone": phone, "tablet": tablet, "laptop": laptop, "pedestal": pedestal, "plinths": plinths,
    "chip": chip, "server": server, "bottle": bottle, "can": can, "jar": jar, "box": box,
    "sample-cube": sample_cube,
}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", required=True, type=Path)
    parser.add_argument("models", nargs="*")
    args = parser.parse_args(sys.argv[sys.argv.index("--")+1:] if "--" in sys.argv else [])
    if set(args.models) - PRODUCTS.keys():
        parser.error("Supported models: " + ", ".join(PRODUCTS))
    args.out.mkdir(parents=True, exist_ok=True)
    for product in args.models or PRODUCTS:
        bpy.ops.wm.read_factory_settings(use_empty=True)
        materials = palette()
        PRODUCTS[product]()
        bpy.ops.export_scene.gltf(filepath=str((args.out / (product + ".glb")).resolve()), export_format="GLB",
                                  export_texcoords=True, export_normals=True, export_yup=True, export_animations=False)
