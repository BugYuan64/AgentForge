import { describe, expect, it } from "vitest";
import {
  computeDepthLayerProjection,
  computeLensGeometry,
  sampleCubicBezier1D,
  sampleTrackingCamera,
  type TrackingCameraKeyframe,
} from "../../domains/video/src/video-code/remotion/primitives/cameraRigs.js";

describe("sampleCubicBezier1D", () => {
  it("solves the x coordinate of asymmetric timing curves", () => {
    expect(sampleCubicBezier1D(0.125, 0, 0, 0, 1)).toBeCloseTo(0.5, 7);
    expect(sampleCubicBezier1D(0.25, 0.22, 0.22, 0.36, 0.36)).toBeCloseTo(0.25, 7);
    expect(sampleCubicBezier1D(0.499, 1, 0, 0, 1)).toBeLessThan(0.5);
    expect(sampleCubicBezier1D(0.501, 1, 0, 0, 1)).toBeGreaterThan(0.5);
  });

  it("clamps elapsed progress and the evaluated curve", () => {
    expect(sampleCubicBezier1D(-1, 0.2, 0.4, 0.7, 1)).toBe(0);
    expect(sampleCubicBezier1D(2, 0.2, 0.4, 0.7, 1)).toBe(1);
    expect(sampleCubicBezier1D(0.5, 0, -3, 1, -3)).toBe(0);
    expect(sampleCubicBezier1D(0.5, 0, 4, 1, 4)).toBe(1);
  });
});

describe("sampleTrackingCamera", () => {
  it("merges simultaneous edits and carries pose values forward without modifying input", () => {
    const keyframes = [
      { frame: 10, x: 95, z: -100, easing: "bezier_arc", bezier: [0, 0, 0, 1] },
      { frame: 0, x: 0, y: 20, pitchDeg: 2, rollDeg: 3, fovPx: 440 },
      { frame: 20, yawDeg: 15 },
      { frame: 10, x: 100, y: undefined, yawDeg: 10 },
    ] satisfies TrackingCameraKeyframe[];
    const copy = structuredClone(keyframes);
    for (const keyframe of keyframes) {
      if ("bezier" in keyframe) Object.freeze(keyframe.bezier);
      Object.freeze(keyframe);
    }
    Object.freeze(keyframes);

    const halfway = sampleTrackingCamera(1.25, 30, keyframes, { defaultFovPx: 500 });
    expect(halfway).toMatchObject({ y: 20, pitchDeg: 2, rollDeg: 3, fovPx: 440 });
    expect(halfway.x).toBeCloseTo(50);
    expect(halfway.z).toBeCloseTo(-50);
    expect(halfway.yawDeg).toBeCloseTo(5);
    expect(halfway.scale).toBeCloseTo(500 / 450);
    expect(sampleTrackingCamera(15, 30, keyframes)).toMatchObject({ x: 100, y: 20, yawDeg: 12.5 });
    expect(keyframes).toEqual(copy);
  });

  it("uses the default arc and supports the other easing curves", () => {
    const atQuarter = (easing: TrackingCameraKeyframe["easing"]) =>
      sampleTrackingCamera(2.5, 30, [{ frame: 0 }, { frame: 10, x: 100, easing }]).x;

    expect(atQuarter("linear")).toBe(25);
    expect(atQuarter("ease_out")).toBeGreaterThan(25);
    expect(atQuarter("ease_in_out")).toBeLessThan(25);
    expect(atQuarter("bezier_arc")).toBeCloseTo(100 * sampleCubicBezier1D(0.25, 0.22, 1, 0.36, 1));
    expect(
      sampleTrackingCamera(7, 30, [{ frame: 0 }, { frame: 10, x: 100, easing: "overshoot" }]).x,
    ).toBeGreaterThan(100);
  });

  it("lags the tracking path and keeps impact shakes aligned to the original frame", () => {
    const keyframes = [{ frame: 0 }, { frame: 20, x: 200 }];
    const shakes = [{ startFrame: 8, durationFrames: 4, amplitudePx: 15 }];
    expect(sampleTrackingCamera(7, 30, keyframes, { lagFrames: 2, shakes }).x).toBe(50);

    const withLag = sampleTrackingCamera(8, 30, keyframes, { lagFrames: 2, shakes });
    const withoutLag = sampleTrackingCamera(8, 30, keyframes, { shakes });
    expect(withLag.x - 60).not.toBe(0);
    expect(withLag.x - 60).toBeCloseTo(withoutLag.x - 80);
    expect(withLag.y).toBeCloseTo(withoutLag.y);
    expect(withLag.vx).toBeCloseTo(10);
    expect(sampleTrackingCamera(12, 30, keyframes, { lagFrames: 2, shakes }).x).toBe(100);
    expect(sampleTrackingCamera(8, 30, keyframes, { lagFrames: -2 }).x).toBe(80);
  });

  it("measures velocity in pose units per frame and clamps banking in both directions", () => {
    const keyframes = [{ frame: 0 }, { frame: 10, x: 30, y: 40, z: -120 }];
    const sample = sampleTrackingCamera(0, 60, keyframes, { bankStrength: 3, maxBankDeg: 4 });
    expect(sample).toMatchObject({ vx: 3, vy: 4, vz: -12, speed: 13, bankRollDeg: 4 });
    expect(sample.motionBlurAngleDeg).toBeCloseTo(53.1301);
    expect(
      sampleTrackingCamera(2, 60, [{ frame: 0 }, { frame: 10, x: -30 }], {
        bankStrength: 3,
        maxBankDeg: 4,
      }).bankRollDeg,
    ).toBe(-4);
    expect(sampleTrackingCamera(11, 30, keyframes).speed).toBe(0);
    expect(sampleTrackingCamera(5, 30, [], { defaultFovPx: 500 })).toMatchObject({
      fovPx: 500,
      scale: 1,
      speed: 0,
    });
    expect(sampleTrackingCamera(0, 30, [{ frame: 0, z: -900 }], { defaultFovPx: 500 }).scale).toBe(
      5,
    );
  });

  it("scales blur by shutter policy and clamps it to the configured or default limits", () => {
    const path = [{ frame: 0 }, { frame: 10, x: 100 }];
    expect(sampleTrackingCamera(5, 30, path, { motionBlurPolicy: "none" }).motionBlurPx).toBe(0);
    const subtle = sampleTrackingCamera(5, 30, path, { motionBlurPolicy: "subtle_180deg" });
    const whip = sampleTrackingCamera(5, 30, path, { motionBlurPolicy: "directional_whip" });
    const rush = sampleTrackingCamera(5, 30, path, { motionBlurPolicy: "radial_rush" });
    expect(subtle.motionBlurPx).toBeCloseTo(5);
    expect(whip.motionBlurPx).toBeGreaterThan(subtle.motionBlurPx);
    expect(rush.motionBlurPx).toBeGreaterThan(whip.motionBlurPx);
    expect(
      sampleTrackingCamera(5, 30, path, { motionBlurPolicy: "radial_rush", motionBlurScale: 3 })
        .motionBlurPx,
    ).toBe(24);
    expect(
      sampleTrackingCamera(5, 30, path, { motionBlurPolicy: "radial_rush", maxMotionBlurPx: 9 })
        .motionBlurPx,
    ).toBe(9);
    expect(
      sampleTrackingCamera(5, 30, [{ frame: 0 }, { frame: 10, x: 0.4 }], {
        motionBlurPolicy: "radial_rush",
      }).motionBlurPx,
    ).toBe(0);
  });
});

describe("computeDepthLayerProjection", () => {
  it("projects scale and camera offsets in depth order", () => {
    const camera = { camX: 30, camY: -60, camZ: 1 };
    const near = computeDepthLayerProjection({ z: 1, ...camera });
    const far = computeDepthLayerProjection({ z: 4, ...camera });
    expect(near).toMatchObject({
      scale: 1,
      translateX: -30,
      translateY: 60,
      zIndex: 900,
      opacity: 1,
    });
    expect(far).toMatchObject({
      effectiveZ: 3,
      translateX: -20,
      translateY: 40,
      zIndex: 600,
      opacity: 1,
    });
    expect(far.scale).toBeCloseTo(6 / (6 + 3));
  });

  it("clamps depth-of-field blur and fades near-camera crossings smoothly", () => {
    expect(computeDepthLayerProjection({ z: 2, focalZ: 2, dofBlurFactor: 4 }).dofBlurPx).toBe(0);
    expect(computeDepthLayerProjection({ z: -2, focalZ: 2, dofBlurFactor: 2 }).dofBlurPx).toBe(8);
    expect(computeDepthLayerProjection({ z: 8, dofBlurFactor: 5 }).dofBlurPx).toBe(18);
    expect(computeDepthLayerProjection({ z: 8, dofBlurFactor: 5, maxDofBlurPx: 4 }).dofBlurPx).toBe(
      4,
    );
    expect(computeDepthLayerProjection({ z: -4.32 }).opacity).toBeCloseTo(1);
    expect(computeDepthLayerProjection({ z: -4.56 }).opacity).toBeCloseTo(0.5);
    const crossing = computeDepthLayerProjection({ z: -5 });
    expect(crossing.opacity).toBe(0);
    expect(crossing.scale).toBeCloseTo(5);
  });
});

describe("computeLensGeometry", () => {
  it("clamps progress, center and automatic or explicit radius", () => {
    expect(computeLensGeometry({ progress: -1, centerXPct: -20, centerYPct: 120 })).toMatchObject({
      radiusPct: 2,
      centerXPct: 0,
      centerYPct: 100,
      innerScale: 1,
    });
    expect(computeLensGeometry({ progress: 2, zoomFactor: 1.8 }).innerScale).toBeCloseTo(1.8);
    expect(computeLensGeometry({ progress: 2 }).radiusPct).toBe(150);
    expect(computeLensGeometry({ progress: 0.3, radiusPct: 4, minRadiusPct: 10 }).radiusPct).toBe(
      10,
    );
    expect(computeLensGeometry({ progress: 0.3, radiusPct: 150, maxRadiusPct: 90 }).radiusPct).toBe(
      90,
    );
  });

  it("advances zoom, highlight and rim geometry deterministically", () => {
    const start = computeLensGeometry({ progress: 0 });
    const middle = computeLensGeometry({ progress: 0.5 });
    const end = computeLensGeometry({ progress: 1 });
    expect(middle.innerScale).toBeGreaterThan(start.innerScale);
    expect(middle.innerScale).toBeLessThan(end.innerScale);
    expect(middle.highlightOffsetPct).toBeGreaterThan(start.highlightOffsetPct);
    expect(middle.rimOpacity).toBeGreaterThan(end.rimOpacity);
    expect(middle.refractionPx).toBeGreaterThan(end.refractionPx);
    expect(computeLensGeometry({ progress: 0.5 })).toEqual(middle);
  });
});
