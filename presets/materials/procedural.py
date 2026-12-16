"""CC0-1.0. Tileable 1K product surfaces for Blender and glTF, generated with NumPy/SciPy.

`textures()` returns 8-bit arrays. Only baseColor uses sRGB. Tangent normals use OpenGL +Y.
Pass a different seed to get variations without changing the material scales or response.
"""

import numpy as np
from scipy.ndimage import gaussian_filter


def _byte(values):
    return np.clip(np.rint(values), 0, 255).astype(np.uint8)


def _grain(rng, size, sigma):
    # Periodic boundaries keep every octave tileable, including wide directional brushing.
    texture = gaussian_filter(rng.standard_normal((size, size)), sigma, mode="wrap")
    return (texture - texture.mean()) / texture.std()


def _fibers(rng, size):
    # Distribute slightly curved pulp strands across a toroidal sheet.
    x, y = rng.uniform(0, size, (2, 8500, 1))
    angle = rng.uniform(0, 2 * np.pi, x.shape)
    half_length = rng.gamma(3, 2.5, x.shape)
    t = np.linspace(-1, 1, 31)
    s = half_length * t
    bend = rng.normal(0, 0.9, x.shape) * t**2
    col = np.rint(x + np.cos(angle) * s - np.sin(angle) * bend).astype(int)
    row = np.rint(y + np.sin(angle) * s + np.cos(angle) * bend).astype(int)
    field = np.zeros((size, size))
    np.add.at(field, (row % size, col % size), rng.normal(0.4, 1, x.shape) * (1 - t**2))
    return gaussian_filter(field, 0.72, mode="wrap")


def _normal(height, strength):
    # Rows increase downwards in the image. Tangent +Y points upwards in the shader.
    dx = np.roll(height, 1, axis=1) - np.roll(height, -1, axis=1)
    dy = np.roll(height, -1, axis=0) - np.roll(height, 1, axis=0)
    vectors = np.stack([dx * strength, dy * strength, np.ones_like(dx)], axis=-1)
    vectors /= np.linalg.norm(vectors, axis=-1, keepdims=True)
    return _byte((vectors + 1) * 127.5)


def textures(material, seed=824, size=1024):
    """Build a repeatable set of scalar and RGB maps for a named finish."""
    rng = np.random.default_rng(seed)
    grains = _grain(rng, size, 0.58)
    cloud = _grain(rng, size, 14)
    if material == "anodized-aluminum":
        satin = _grain(rng, size, (0.55, 46))
        brushed = _grain(rng, size, (1.3, 160))
        relief = 0.54 * satin + 0.25 * brushed + 0.58 * grains
        color = [86, 102, 122] + (relief * 2.8 + 0.8 * cloud)[..., None]
        roughness = 89 + 7 * satin + 3.4 * grains + 2.5 * brushed
        strength = 0.042
    elif material == "frosted-glass":
        pits = _grain(rng, size, 1.65)
        relief = 0.7 * grains + 0.42 * pits + 0.14 * cloud
        color = [245, 251, 253] + (0.65 * cloud + 0.7 * pits)[..., None]
        roughness = 101 + 6 * pits + 8 * grains + 2.2 * cloud
        strength = 0.052
    elif material == "handmade-paper":
        pulp = _fibers(rng, size)
        pulp /= pulp.std()
        relief = 0.68 * pulp + 0.4 * grains + 0.44 * _grain(rng, size, 2) + 0.58 * cloud
        color = [232, 222, 202] + (1.6 * grains + 3 * cloud - 5.3 * pulp)[..., None]
        roughness = 201 + 6.5 * grains + 4 * cloud - 4.5 * pulp
        strength = 0.128
    else:
        raise ValueError(f"Unsupported surface {material}")
    result = {
        "baseColor": _byte(color),
        "normal": _normal(relief, strength),
        "roughness": _byte(roughness),
        "height": _byte(128 + 22 * relief),
    }
    if material == "anodized-aluminum":
        result["metalness"] = np.full((size, size), 229, dtype=np.uint8)
    return result
