"""Extract same-resolution RGBA layers for a 2.5D parallax shot."""

from __future__ import annotations

import argparse
from contextlib import redirect_stdout
import json
import math
import os
from pathlib import Path
import sys

try:
    import numpy as np
    from PIL import Image, ImageFilter
    from scipy import ndimage
except ImportError as error:
    raise SystemExit(f"matte-cutout requires Pillow, NumPy, and SciPy: {error}") from error


def image_border(pixels):
    return np.concatenate((pixels[0], pixels[-1], pixels[:, 0], pixels[:, -1]))


def saliency_mask(image):
    """Keep the dominant connected region of center-weighted color and edge contrast."""
    sample = image.copy()
    sample.thumbnail((640, 640), Image.Resampling.LANCZOS)
    rgb = np.asarray(sample, dtype=np.float32) / 255.0
    height, width = rgb.shape[:2]
    smooth = ndimage.gaussian_filter(rgb, (1.0, 1.0, 0.0))
    border_color = np.median(image_border(smooth), axis=0)
    color_distance = np.linalg.norm(smooth - border_color, axis=2)

    local_sigma = max(2.0, min(height, width) * 0.045)
    local_color = ndimage.gaussian_filter(smooth, (local_sigma, local_sigma, 0.0))
    local_contrast = np.linalg.norm(smooth - local_color, axis=2)
    # Spatial Sobel responses per channel also detect edges between equiluminant colors.
    gradient_x = ndimage.sobel(smooth, axis=1)
    gradient_y = ndimage.sobel(smooth, axis=0)
    gradient = np.sqrt(np.sum(gradient_x**2 + gradient_y**2, axis=2)) / 32.0
    y = 2 * (np.arange(height, dtype=np.float32) + 0.5) / height - 1
    x = 2 * (np.arange(width, dtype=np.float32) + 0.5) / width - 1
    center = 0.35 + 0.65 * np.exp(-1.6 * (y[:, None] ** 2 + x[None, :] ** 2))
    saliency = center * (
        color_distance + 0.35 * local_contrast + 0.4 * ndimage.gaussian_filter(gradient, 1.2)
    )
    peak = float(saliency.max())
    if peak < 0.025:
        return Image.new("L", image.size)

    border_level = float(np.percentile(image_border(saliency), 75))
    threshold = max(0.025, 0.32 * peak, min(0.65 * peak, 1.25 * border_level))
    candidate = saliency >= threshold
    radius = max(1, round(min(height, width) * 0.008))
    padded = np.pad(candidate, radius, mode="edge")
    closed = ndimage.binary_closing(padded, iterations=radius)[radius:-radius, radius:-radius]
    filled = ndimage.binary_fill_holes(closed)
    labels, count = ndimage.label(filled)
    if count == 0:
        return Image.new("L", image.size)

    region_scores = np.bincount(labels.ravel(), weights=saliency.ravel(), minlength=count + 1)
    region_scores[0] = 0
    mask = Image.fromarray((labels == region_scores.argmax()).astype(np.uint8) * 255)
    return mask.resize(image.size, Image.Resampling.BILINEAR)


def locate_rembg():
    try:
        with redirect_stdout(sys.stderr):
            import rembg
    except ModuleNotFoundError as error:
        if error.name != "rembg":
            print(f"matte-cutout: rembg dependency unavailable: {error}", file=sys.stderr)
        return None, None
    except Exception as error:
        print(f"matte-cutout: rembg unavailable: {error}", file=sys.stderr)
        return None, None

    cache_dir = Path(os.environ.get("U2NET_HOME") or Path(os.getenv("XDG_DATA_HOME", "~"), ".u2net"))
    model_path = cache_dir.expanduser().resolve() / "u2net.onnx"
    if not model_path.is_file():
        print("matte-cutout: rembg is installed without a local u2net.onnx model", file=sys.stderr)
        return None, None
    return rembg, model_path


def subject_mask(image, rembg, model_path):
    if rembg is not None:
        try:
            # The custom session opens the cached model directly without a model download.
            with redirect_stdout(sys.stderr):
                session = rembg.new_session("u2net_custom", model_path=str(model_path))
                mask = rembg.remove(image, session=session, only_mask=True).convert("L")
            if mask.size != image.size:
                raise ValueError(f"unexpected matte size {mask.size}")
            return mask, "rembg"
        except Exception as error:
            print(f"matte-cutout: rembg failed, using SciPy saliency: {error}", file=sys.stderr)
    return saliency_mask(image), "scipy-saliency"


def smoothstep(values):
    clipped = np.clip(values, 0.0, 1.0)
    return clipped * clipped * (3.0 - 2.0 * clipped)


def byte_image(values):
    return Image.fromarray(np.rint(np.clip(values, 0.0, 1.0) * 255).astype(np.uint8))


def midground_mask(image, distance, clearance, feather_px):
    sample = image.convert("L")
    sample.thumbnail((640, 640), Image.Resampling.LANCZOS)
    luma = np.asarray(sample, dtype=np.float32) / 255.0
    detail = np.abs(
        ndimage.gaussian_filter(luma, 0.8)
        - ndimage.gaussian_filter(luma, max(2.0, 0.014 * min(sample.size)))
    )
    detail /= max(0.025, float(np.percentile(detail, 95)))
    texture = Image.fromarray(detail).resize(image.size, Image.Resampling.BILINEAR)
    texture_weight = 0.35 + 0.65 * np.clip(np.asarray(texture), 0.0, 1.0)
    y = (np.arange(image.height, dtype=np.float32) + 0.5) / image.height
    horizon = np.exp(-0.5 * ((y - 0.54) / 0.18) ** 2)[:, None]
    if distance is None:
        return byte_image(0.65 * horizon * texture_weight)

    span = min(image.size)
    ring = np.exp(-0.5 * ((distance - 0.12 * span) / (0.11 * span)) ** 2)
    clear_subject = smoothstep((distance - clearance) / max(1.0, feather_px))
    return byte_image((0.6 * ring + 0.4 * horizon) * texture_weight * clear_subject)


def background_plate(image, distance, clearance, feather_px):
    if distance is None:
        return image.convert("RGBA")

    # Exclude the subject and its fringe from every scale of the Gaussian fill.
    hidden = byte_image(distance <= clearance)
    sample = image.copy()
    sample.thumbnail((384, 384), Image.Resampling.BOX)
    rgb = np.asarray(sample, dtype=np.float32) / 255.0
    known = np.asarray(hidden.resize(sample.size, Image.Resampling.BOX)) == 0
    fill = np.empty_like(rgb)
    if known.any():
        fill[:] = rgb[known].mean(axis=0)
        weights = known.astype(np.float32)
        weighted_color = rgb * weights[:, :, None]
        for fraction in (0.16, 0.065, 0.018):
            sigma = max(1.0, max(sample.size) * fraction)
            coverage = ndimage.gaussian_filter(weights, sigma)
            colors = ndimage.gaussian_filter(weighted_color, (sigma, sigma, 0.0))
            estimate = colors / np.maximum(coverage[:, :, None], 1e-6)
            confidence = smoothstep(coverage / 0.12)
            fill += (estimate - fill) * confidence[:, :, None]
    else:
        fill[:] = np.median(image_border(rgb), axis=0)

    replacement = byte_image(fill).resize(image.size, Image.Resampling.BILINEAR)
    transition = max(2.0, feather_px * 1.5)
    blend = byte_image(smoothstep(1.0 - (distance - clearance) / transition))
    return Image.composite(replacement, image, blend).convert("RGBA")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--version", action="store_true")
    parser.add_argument("--input", type=Path)
    parser.add_argument("--output-dir", type=Path)
    parser.add_argument("--feather-px", type=float, default=6.0)
    args = parser.parse_args()
    if not args.version:
        if args.input is None or args.output_dir is None:
            parser.error("--input and --output-dir are required")
        if not math.isfinite(args.feather_px) or args.feather_px < 0:
            parser.error("--feather-px must be finite and non-negative")

    rembg, model_path = locate_rembg()
    if args.version:
        backend = "rembg" if rembg is not None else "scipy-saliency"
        print(f"matte-cutout 1.0 (backend={backend})")
        return

    input_path = args.input.resolve()
    output_dir = args.output_dir.resolve()
    paths = {name: output_dir / f"{name}.png" for name in ("fg", "mg", "bg")}
    if any(target.resolve() == input_path for target in paths.values()):
        parser.error("a layer output would overwrite the input image")

    with Image.open(input_path) as source:
        image = source.convert("RGB")

    feather_px = min(args.feather_px, min(image.size))
    mask, backend = subject_mask(image, rembg, model_path)
    if feather_px > 0:
        mask = mask.filter(ImageFilter.GaussianBlur(feather_px / 3.0))

    subject = np.asarray(mask) >= 20
    distance = ndimage.distance_transform_edt(~subject).astype(np.float32) if subject.any() else None
    clearance = max(1.0, min(1.0 + feather_px / 2.0, 0.04 * min(image.size)))

    output_dir.mkdir(parents=True, exist_ok=True)
    foreground = image.copy()
    foreground.putalpha(mask)
    foreground.save(paths["fg"])
    midground = image.copy()
    midground.putalpha(midground_mask(image, distance, clearance, feather_px))
    midground.save(paths["mg"])
    background_plate(image, distance, clearance, feather_px).save(paths["bg"])

    print(json.dumps({
        "ok": True,
        "backend": backend,
        "width": image.width,
        "height": image.height,
        "fgPath": str(paths["fg"]),
        "mgPath": str(paths["mg"]),
        "bgPath": str(paths["bg"]),
    }, separators=(",", ":")))


if __name__ == "__main__":
    main()
