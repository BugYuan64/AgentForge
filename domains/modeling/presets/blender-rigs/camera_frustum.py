"""CC0-1.0 | diagnose Blender camera azimuth, foreground clearance, and focus."""

from math import atan2, degrees, dist, hypot, isfinite, sqrt


_FORWARD_AXES = {"+X": (1, 0), "-X": (-1, 0), "+Y": (0, 1), "-Y": (0, -1)}


def _point(value):
    point = tuple(float(component) for component in value)
    if len(point) != 3 or not all(map(isfinite, point)):
        raise ValueError("Expected a finite 3D point")
    return point


def _dot(a, b):
    return sum(x * y for x, y in zip(a, b))


def camera_azimuth_deg(cam_pos, target_pos, forward_axis="-Y"):
    """Return azimuthDeg and side in the target's horizontal frame.

    Zero is front. Positive rotation around +Z is toward the target's left.
    Cardinal sectors are 90 degrees wide, with diagonal ties assigned to front
    or rear. A camera directly above or below the target has undefined azimuth.
    """
    try:
        fx, fy = _FORWARD_AXES[forward_axis.upper()]
    except KeyError:
        raise ValueError("Forward axis must be +X, -X, +Y, or -Y") from None
    camera = _point(cam_pos)
    target = _point(target_pos)
    dx, dy = (camera[i] - target[i] for i in range(2))
    if dx == 0 and dy == 0:
        raise ValueError("Camera and target share the same horizontal position")

    forward = _dot((fx, fy), (dx, dy))
    left = fx * dy - fy * dx
    if abs(forward) >= abs(left):
        side = "front" if forward > 0 else "rear"
    else:
        side = "left" if left > 0 else "right"
    return {"azimuthDeg": degrees(atan2(left, forward)), "side": side}


def _box_clearance(direction, length, lower, upper):
    # Between box-face crossings, the squared point-to-box distance is quadratic.
    breaks = {0.0, length}
    entry, exit = 0.0, length
    for step, low, high in zip(direction, lower, upper):
        if step:
            crossings = sorted((low / step, high / step))
            entry = max(entry, crossings[0])
            exit = min(exit, crossings[1])
            breaks.update(t for t in crossings if 0.0 < t < length)
        elif low > 0.0 or high < 0.0:
            entry = float("inf")
    if entry <= exit:
        return 0.0, entry

    breaks = sorted(breaks)
    best = (float("inf"), 0.0)
    for start, end in zip(breaks, breaks[1:]):
        midpoint = start + (end - start) * 0.5
        slope_squared = intercept_times_slope = 0.0
        for step, low, high in zip(direction, lower, upper):
            coord = midpoint * step
            if coord < low:
                face = low
            elif coord > high:
                face = high
            else:
                continue
            slope_squared += step * step
            intercept_times_slope -= face * step
        nearest = -intercept_times_slope / slope_squared if slope_squared else start
        nearest = min(end, max(start, nearest))
        point = (nearest * step for step in direction)
        gap = hypot(*(max(low - coord, coord - high, 0.0) for coord, low, high in zip(point, lower, upper)))
        best = min(best, (gap, nearest))
    return best


def check_foreground_obstructions(cam_pos, target_pos, obstacles, clearance_radius=0.25):
    """Measure clearance from the finite camera-to-target segment in world units.

    Accept (name, center, radius) spheres and (name, aabb_min, aabb_max) boxes.
    Include obstacles whose projection overlaps the camera-to-target interval.
    Distance is the first closest approach along the ray, minClearance is the
    nonnegative surface gap, and blocking includes gaps at the clearance radius.
    Results are ordered from camera to target.
    """
    origin = _point(cam_pos)
    target = _point(target_pos)
    offset = tuple(end - start for start, end in zip(origin, target))
    length = hypot(*offset)
    if not length or not isfinite(length):
        raise ValueError("Camera and target must define a finite, nonzero segment")
    direction = tuple(delta / length for delta in offset)
    clearance_radius = float(clearance_radius)
    if not isfinite(clearance_radius) or clearance_radius < 0:
        raise ValueError("Clearance radius must be finite and nonnegative")

    results = []
    for name, first, second in obstacles:
        lower = tuple(coord - start for coord, start in zip(_point(first), origin))
        if not hasattr(second, "__iter__"):
            radius = float(second)
            if not isfinite(radius) or radius < 0:
                raise ValueError("Sphere radius must be finite and nonnegative")
            projection = _dot(lower, direction)
            if projection + radius < 0.0 or projection - radius > length:
                continue
            along = min(length, max(0.0, projection))
            gap = max(0.0, dist(lower, tuple(along * step for step in direction)) - radius)
            axis_gap = dist(lower, tuple(projection * step for step in direction))
            if gap == 0.0 and axis_gap <= radius:
                half_chord = sqrt(radius - axis_gap) * sqrt(radius + axis_gap)
                along = max(0.0, projection - half_chord)
        else:
            upper = tuple(coord - start for coord, start in zip(_point(second), origin))
            if any(low > high for low, high in zip(lower, upper)):
                raise ValueError("AABB minimum exceeds its maximum")
            projections = [(low * step, high * step) for low, high, step in zip(lower, upper, direction)]
            if sum(max(pair) for pair in projections) < 0.0 or sum(min(pair) for pair in projections) > length:
                continue
            gap, along = _box_clearance(direction, length, lower, upper)

        results.append({
            "name": name,
            "distance": along,
            "minClearance": gap,
            "blocking": gap <= clearance_radius,
        })
    return sorted(results, key=lambda result: result["distance"])


def configure_diagnostic_dof(camera_obj=None, target_pos=None, fstop=2.8, enable=True, *, allow_below_minimum=False):
    """Return DoF settings and apply them when given a Blender camera object.

    Supply target_pos in the same frame as the camera's location. With a target,
    switch to manual focus distance. Without a camera, focus_distance is None.
    Set allow_below_minimum to opt into apertures below the diagnostic f/2.8 floor.
    """
    fstop = float(fstop)
    if not isfinite(fstop) or fstop <= 0:
        raise ValueError("F-stop must be finite and positive")
    clamped = fstop < 2.8 and not allow_below_minimum
    if clamped:
        fstop = 2.8
    enabled = bool(enable)
    focus_distance = None
    if camera_obj is not None:
        dof = camera_obj.data.dof
        if target_pos is not None:
            focus_distance = dist(_point(camera_obj.location), _point(target_pos))
            dof.focus_object = None
            dof.focus_distance = focus_distance
        else:
            focus_distance = dof.focus_distance
        dof.aperture_fstop = fstop
        dof.use_dof = enabled
        fstop = dof.aperture_fstop
    return {
        "enabled": enabled,
        "aperture_fstop": fstop,
        "clamped": clamped,
        "focus_distance": focus_distance,
    }
