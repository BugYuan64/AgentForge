/**
 * Closed Catmull-Rom track spline sampler & geometric curvature validator.
 * Verifies track length, minimum corner radius vs kart turning radius, and kink freedom.
 */
export function sampleClosedSpline(controlPoints, samplesPerSegment = 16) {
  const n = controlPoints.length;
  if (n < 3) throw new Error("Closed spline requires at least 3 control points.");
  const pts = [];
  for (let i = 0; i < n; i++) {
    const p0 = controlPoints[(i - 1 + n) % n];
    const p1 = controlPoints[i];
    const p2 = controlPoints[(i + 1) % n];
    const p3 = controlPoints[(i + 2) % n];
    for (let s = 0; s < samplesPerSegment; s++) {
      const t = s / samplesPerSegment;
      const t2 = t * t;
      const t3 = t2 * t;
      const x =
        0.5 *
        (2 * p1.x +
          (-p0.x + p2.x) * t +
          (2 * p0.x - 5 * p1.x + 4 * p2.x - p3.x) * t2 +
          (-p0.x + 3 * p1.x - 3 * p2.x + p3.x) * t3);
      const z =
        0.5 *
        (2 * p1.z +
          (-p0.z + p2.z) * t +
          (2 * p0.z - 5 * p1.z + 4 * p2.z - p3.z) * t2 +
          (-p0.z + 3 * p1.z - 3 * p2.z + p3.z) * t3);
      pts.push({ x, z });
    }
  }
  return pts;
}

export function auditTrackCurvature(points, options = {}) {
  const minAllowedRadius = options.minCornerRadius ?? 16;
  const maxTurnAngleDeg = options.maxSegmentAngleDeg ?? 32;
  const n = points.length;
  let totalLength = 0;
  let minRadius = Number.POSITIVE_INFINITY;
  let maxAngleDeg = 0;
  const violations = [];

  for (let i = 0; i < n; i++) {
    const prev = points[(i - 1 + n) % n];
    const cur = points[i];
    const next = points[(i + 1) % n];
    const ax = cur.x - prev.x;
    const az = cur.z - prev.z;
    const bx = next.x - cur.x;
    const bz = next.z - cur.z;
    const la = Math.hypot(ax, az);
    const lb = Math.hypot(bx, bz);
    totalLength += la;
    if (la < 1e-4 || lb < 1e-4) continue;
    const dot = Math.max(-1, Math.min(1, (ax * bx + az * bz) / (la * lb)));
    const angleRad = Math.acos(dot);
    const angleDeg = (angleRad * 180) / Math.PI;
    if (angleDeg > maxAngleDeg) maxAngleDeg = angleDeg;
    if (angleRad > 1e-3) {
      const segLen = 0.5 * (la + lb);
      const radius = segLen / angleRad;
      if (radius < minRadius) minRadius = radius;
      if (radius < minAllowedRadius) {
        violations.push({ index: i, radius: Number(radius.toFixed(2)), angleDeg: Number(angleDeg.toFixed(1)) });
      }
    }
  }

  return {
    ok: violations.length === 0 && maxAngleDeg <= maxTurnAngleDeg,
    totalLength: Number(totalLength.toFixed(1)),
    minCornerRadius: Number.isFinite(minRadius) ? Number(minRadius.toFixed(2)) : null,
    maxSegmentAngleDeg: Number(maxAngleDeg.toFixed(2)),
    violations: violations.slice(0, 12),
  };
}
