"""CC0-1.0 | bake tileable procedural PBR textures for Blender and glTF."""

from operator import index
from pathlib import Path
import struct
import zlib

import numpy as np


def _png_chunk(kind, payload):
    return (
        struct.pack(">I", len(payload))
        + kind
        + payload
        + struct.pack(">I", zlib.crc32(kind + payload))
    )


def write_png(path, array):
    """Write an 8-bit grayscale or RGB PNG and return its path."""
    pixels = np.asarray(array)
    if pixels.dtype != np.uint8:
        raise ValueError("PNG pixels must have dtype uint8")
    if pixels.ndim == 2:
        color_type = 0
    elif pixels.ndim == 3 and pixels.shape[2] == 3:
        color_type = 2
    else:
        raise ValueError("Expected a grayscale (H, W) or RGB (H, W, 3) array")
    height, width = pixels.shape[:2]
    if height == 0 or width == 0:
        raise ValueError("PNG dimensions must be positive")

    # Each scanline starts with filter type 0. PNG stores rows from top to bottom.
    scanlines = b"".join(b"\x00" + row.tobytes() for row in pixels)
    header = struct.pack(">IIBBBBB", width, height, 8, color_type, 0, 0, 0)
    path = Path(path)
    with path.open("wb") as png:
        png.write(b"\x89PNG\r\n\x1a\n")
        png.write(_png_chunk(b"IHDR", header))
        png.write(_png_chunk(b"IDAT", zlib.compress(scanlines)))
        png.write(_png_chunk(b"IEND", b""))
    return path


def _unit_to_uint8(values):
    return np.rint(np.clip(values, 0.0, 1.0) * 255.0).astype(np.uint8)


def _smoothstep(values):
    t = np.clip(values, 0.0, 1.0)
    return t * t * (3.0 - 2.0 * t)


def height_to_normal(height, strength=2.0, neutral_border_px=0):
    """Encode periodic central differences as an RGB OpenGL tangent-space normal.

    Strength scales the slope per texel. With a border, the requested width is
    flat (128, 128, 255) and slopes fade in over the adjacent interior pixels.
    """
    height = np.asarray(height, dtype=np.float64)
    if height.ndim != 2 or height.size == 0 or not np.isfinite(height).all():
        raise ValueError("Height must be a nonempty, finite 2D array")
    strength = float(strength)
    border = index(neutral_border_px)
    if not np.isfinite(strength) or strength < 0 or border < 0:
        raise ValueError("Strength and border width must be finite and nonnegative")

    # Image row indices grow downward, opposite to the texture's +Y direction.
    half_height = 0.5 * height
    nx = np.roll(half_height, 1, axis=1) - np.roll(half_height, -1, axis=1)
    ny = np.roll(half_height, -1, axis=0) - np.roll(half_height, 1, axis=0)
    if border:
        rows, cols = height.shape
        y, x = np.ogrid[:rows, :cols]
        edge_distance = np.minimum(np.minimum(y, rows - 1 - y), np.minimum(x, cols - 1 - x))
        fade = _smoothstep((edge_distance - border + 1) / max(2, border))
        nx *= fade
        ny *= fade

    # Normalize after rescaling to keep even very large finite slopes in range.
    nx *= min(1.0, strength)
    ny *= min(1.0, strength)
    nz = 1.0 / max(1.0, strength)
    scale = np.maximum(np.maximum(np.abs(nx), np.abs(ny)), nz)
    nx /= scale
    ny /= scale
    nz = nz / scale
    length = np.sqrt(nx * nx + ny * ny + nz * nz)
    normals = np.stack((nx / length, ny / length, nz / length), axis=-1)
    return _unit_to_uint8(0.5 * normals + 0.5)


def _sample_axis(size):
    size = index(size)
    if size <= 0:
        raise ValueError("Texture size must be positive")
    return (np.arange(size, dtype=np.float64) + 0.5) / size


def _periodic_noise(samples, cells, rng):
    # Wrap both lattice axes and use quintic interpolation for smooth derivatives.
    cells = min(cells, max(1, samples.size // 4))
    lattice = rng.random((cells, cells))
    position = samples * cells
    lower = position.astype(np.intp)
    upper = (lower + 1) % cells
    t = position - lower
    weight = t**3 * (t * (6.0 * t - 15.0) + 10.0)
    top = lattice[np.ix_(lower, lower)] * (1.0 - weight) + lattice[np.ix_(lower, upper)] * weight
    bottom = lattice[np.ix_(upper, lower)] * (1.0 - weight) + lattice[np.ix_(upper, upper)] * weight
    return top * (1.0 - weight[:, None]) + bottom * weight[:, None]


def _write_maps(out_dir, prefix, base_color, roughness, normal):
    out_dir = Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    return {
        "baseColor": write_png(out_dir / f"{prefix}_basecolor.png", _unit_to_uint8(base_color)),
        "roughness": write_png(out_dir / f"{prefix}_roughness.png", _unit_to_uint8(roughness)),
        "normal": write_png(out_dir / f"{prefix}_normal.png", normal),
    }


def bake_seamless_fbm_rock(out_dir, size=512, seed=42, base_rgb=(88, 86, 84), ridge_rgb=(128, 124, 118)):
    """Bake ridged rock and return baseColor, roughness, and normal paths."""
    samples = _sample_axis(size)
    rng = np.random.default_rng(seed)
    colors = np.asarray((base_rgb, ridge_rgb), dtype=np.float64)
    if colors.shape != (2, 3) or not np.isfinite(colors).all():
        raise ValueError("Rock colors must be finite RGB triples")
    base, ridge = np.clip(colors, 0.0, 255.0) / 255.0

    height = np.zeros((samples.size, samples.size))
    for cells, amplitude in ((4, 0.45), (8, 0.25), (16, 0.15), (32, 0.10), (64, 0.05)):
        noise = _periodic_noise(samples, cells, rng)
        ridges = 1.0 - 4.0 * (noise - 0.5) ** 2
        height += amplitude * ridges**2
    grain = _periodic_noise(samples, 112, rng)
    tint = _smoothstep((height - 0.20) / 0.75)[..., None]
    base_color = base + tint * (ridge - base)
    roughness = 0.72 + 0.20 * (1.0 - height) + 0.08 * grain
    normal = height_to_normal(height + 0.07 * grain, strength=5.0)
    return _write_maps(out_dir, "rock", base_color, roughness, normal)


def bake_smooth_damp_asphalt(out_dir, size=512, seed=42, wetness=0.45):
    """Bake asphalt with feathered damp patches. Wetness is clamped to [0, 1]."""
    samples = _sample_axis(size)
    rng = np.random.default_rng(seed)
    wetness = float(wetness)
    if not np.isfinite(wetness):
        raise ValueError("Wetness must be finite")
    wetness = np.clip(wetness, 0.0, 1.0)

    pools = 0.78 * _periodic_noise(samples, 4, rng) + 0.22 * _periodic_noise(samples, 9, rng)
    damp = wetness * _smoothstep((pools - (0.58 - 0.30 * wetness)) / 0.35)
    aggregate = _periodic_noise(samples, 96, rng)
    grit = _periodic_noise(samples, 128, rng)
    dry_roughness = 0.75 + 0.11 * aggregate
    roughness = dry_roughness + damp * (0.19 - dry_roughness)
    shade = (0.14 + 0.12 * aggregate + 0.04 * grit) * (1.0 - 0.45 * damp)
    base_color = shade[..., None] * np.array([1.02, 1.00, 0.97])
    height = (0.19 * aggregate + 0.06 * grit) * (1.0 - 0.65 * damp)
    normal = height_to_normal(height, strength=2.6)
    return _write_maps(out_dir, "asphalt", base_color, roughness, normal)


def bake_brushed_rotor(out_dir, size=512, seed=42):
    """Bake concentric machining marks, feathered before the tile boundaries."""
    samples = _sample_axis(size)
    rng = np.random.default_rng(seed)
    centered = samples - 0.5
    radius = np.hypot(centered[:, None], centered)
    brush_envelope = _smoothstep(radius / 0.035) * _smoothstep((0.49 - radius) / 0.09)
    grain = _periodic_noise(samples, 24, rng)
    frequency = min(110.0, samples.size / 5.0)
    grooves = np.cos(2.0 * np.pi * frequency * radius + 0.9 * (grain - 0.5))
    brush = brush_envelope * grooves
    shade = 0.59 + 0.06 * grain + 0.040 * brush
    base_color = shade[..., None] * np.array([1.03, 1.00, 0.96])
    roughness = 0.30 + 0.08 * grain + 0.045 * brush
    normal = height_to_normal(0.045 * brush + 0.025 * grain, strength=2.0)
    return _write_maps(out_dir, "rotor", base_color, roughness, normal)
