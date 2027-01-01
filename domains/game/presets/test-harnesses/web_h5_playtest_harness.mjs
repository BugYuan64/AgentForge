import assert from "node:assert/strict";
import test from "node:test";

/**
 * Reusable Web/H5 invariant test template covering:
 * 1. SOCD last-input-wins (Left held + Right pressed -> Right; Right released -> Left)
 * 2. Zero unrequested auto-turn under zero steering input
 * 3. Positive steering response and drift mini-turbo boost
 * 4. Curvature minimum radius invariant
 */
export function registerCoreKartPlaytestSuite({
  createSocdInputStack,
  createKartState,
  stepKartPhysics,
  sampleClosedSpline,
  auditTrackCurvature,
  controlPoints,
}) {
  test("SOCD last-input-wins resolves opposing directions cleanly", () => {
    const input = createSocdInputStack({ socdPolicy: "last_input_wins" });
    input.press("left");
    assert.equal(input.snapshot().steer, -1);
    input.press("right");
    assert.equal(input.snapshot().steer, 1);
    input.release("right");
    assert.equal(input.snapshot().steer, -1);
    input.clearAll();
    assert.equal(input.snapshot().steer, 0);
  });

  test("Kart holds straight heading without steering and responds to steer + drift boost", () => {
    const kart = createKartState();
    for (let i = 0; i < 60; i++) stepKartPhysics(kart, { accel: true, steer: 0 }, 1 / 60);
    assert.equal(kart.heading, 0);
    assert.ok(kart.speed > 15);

    const beforeHeading = kart.heading;
    for (let i = 0; i < 60; i++) {
      stepKartPhysics(kart, { accel: true, steer: 1, drift: true }, 1 / 60);
    }
    assert.ok(kart.heading > beforeHeading + 0.5);
    stepKartPhysics(kart, { accel: true, steer: 0, drift: false }, 1 / 60);
    assert.ok(kart.nitroTimer > 0, "Releasing charged drift must trigger mini-turbo");
  });

  if (controlPoints?.length) {
    test("Track spline meets minimum curvature radius for kart drift clearance", () => {
      const sampled = sampleClosedSpline(controlPoints, 16);
      const audit = auditTrackCurvature(sampled, { minCornerRadius: 14 });
      assert.equal(audit.ok, true, `Track curvature violations: ${JSON.stringify(audit.violations)}`);
    });
  }
}
