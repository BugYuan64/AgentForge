"""CC0-1.0 | Blender 5 Principled glass and brushed metal with scale-independent grain."""

import bpy


def _finish(name, tint, roughness, grain, stretch):
    material = bpy.data.materials.new(name)
    if material.node_tree is None:
        material.use_nodes = True
    tree = material.node_tree
    shader = tree.nodes.get("Principled BSDF")
    shader.inputs["Base Color"].default_value = (*tint, 1)
    shader.inputs["Roughness"].default_value = roughness
    coords = tree.nodes.new("ShaderNodeTexCoord")
    coords.location = (-1060, -40)
    scale = tree.nodes.new("ShaderNodeVectorMath")
    scale.operation = "MULTIPLY"
    scale.inputs[1].default_value = stretch
    scale.location = (-840, -40)
    tree.links.new(coords.outputs["Generated"], scale.inputs[0])
    noise = tree.nodes.new("ShaderNodeTexNoise")
    noise.inputs["Scale"].default_value = 105
    noise.inputs["Detail"].default_value = 2
    noise.location = (-600, -40)
    tree.links.new(scale.outputs[0], noise.inputs["Vector"])
    bump = tree.nodes.new("ShaderNodeBump")
    bump.inputs["Strength"].default_value = grain
    bump.inputs["Distance"].default_value = 0.0003
    bump.location = (-340, -40)
    tree.links.new(noise.outputs["Fac"], bump.inputs["Height"])
    tree.links.new(bump.outputs["Normal"], shader.inputs["Normal"])
    return material, shader


def glass(tint=(0.92,0.98,1.0), roughness=0.11, ior=1.48, grain=0.055):
    """Use closed solids and Cycles for thick glass refraction."""
    material, shader = _finish("Frosted glass", tint, roughness, grain, (1,1,1))
    shader.inputs["Transmission Weight"].default_value = 1.0
    shader.inputs["IOR"].default_value = ior
    return material


def metal(tint=(0.54,0.57,0.61), roughness=0.29, grain=0.12, anisotropy=0.65):
    """Elongate the grain along local X and stretch the specular highlight."""
    material, shader = _finish("Brushed metal", tint, roughness, grain, (0.028,3.8,3.8))
    shader.inputs["Metallic"].default_value = 1.0
    anisotropic = shader.inputs.get("Anisotropic") or shader.inputs["Anisotropic IOR Level"]
    anisotropic.default_value = anisotropy
    return material
