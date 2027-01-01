import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  comparePixelGridRegions,
  evaluateMotionAwareAnchor,
  HIGH_DYNAMIC_CAMERA_MOVES,
  verifyClipFile,
} from "../../domains/video/src/shared/clipVerify.js";
import * as reference from "../../domains/video/src/shared/reference.js";
import * as ffmpegDriver from "../../platform/drivers/ffmpegDriver.js";

const expectedMoves = [
  "follow_track",
  "dive_drop",
  "fly_through",
  "arc_reveal",
  "orbital_planet",
  "pull_back_reveal",
  "crash_zoom",
  "orbit",
  "crane",
  "whip_pan",
];

function pixelGrid(luma: number[]) {
  const rgb = Buffer.alloc(luma.length * 3);
  for (const [index, value] of luma.entries()) rgb.fill(value, index * 3, index * 3 + 3);
  return { luma: Float64Array.from(luma), rgb };
}

const anchorInput = {
  cameraMove: "follow_track",
  frame0Metrics: {
    lumaCorrelation: 0.22,
    histogramSimilarity: 0.53,
    meanRgbDiff: 65,
    fidelityScore: 0.36,
  },
  earlyWindowCandidates: [
    {
      timeSec: 0.08,
      lumaCorrelation: 0.27,
      histogramSimilarity: 0.51,
      meanRgbDiff: 79,
      fidelityScore: 0.36,
      regionalLumaCorrelation: 0.6,
    },
    {
      timeSec: 0.16,
      lumaCorrelation: 0.18,
      histogramSimilarity: 0.43,
      meanRgbDiff: 90,
      fidelityScore: 0.28,
      regionalLumaCorrelation: 0.84,
    },
  ],
  temporal: { frozenRatio: 0.05, sceneChangeCount: 0, flickerAlert: false, meanFrameDiff: 4 },
  minAnchorSimilarity: 0.45,
  maxAnchorRgbDiff: 85,
} satisfies Parameters<typeof evaluateMotionAwareAnchor>[0];

describe("high-dynamic camera moves", () => {
  it("includes the tracking, reveal, and existing high-motion moves", () => {
    expect(HIGH_DYNAMIC_CAMERA_MOVES).toEqual(new Set(expectedMoves));
  });
});

describe("regional luma correlation", () => {
  const source = pixelGrid(Array.from({ length: 81 }, (_, index) => index));

  it("returns perfect correlation for identical grids", () => {
    expect(comparePixelGridRegions(source, source)).toEqual({
      bestRegionLumaCorrelation: 1,
      meanRegionLumaCorrelation: 1,
    });
  });

  it("finds a surviving region after recomposition lowers whole-frame correlation", () => {
    const recomposed = pixelGrid(
      Array.from(source.luma, (value, index) => {
        const row = Math.floor(index / 9);
        const column = index % 9;
        return row >= 3 && row < 6 && column >= 3 && column < 6 ? value + 12 : 110 - value;
      }),
    );
    const regional = comparePixelGridRegions(source, recomposed);
    expect(regional.bestRegionLumaCorrelation).toBeCloseTo(1);
    expect(regional.meanRegionLumaCorrelation).toBeCloseTo(-7 / 9);
    expect(comparePixelGridRegions(source, recomposed, 1).bestRegionLumaCorrelation).toBeLessThan(
      0.35,
    );
  });

  it("handles flat grids without producing NaN or correlating unrelated brightness", () => {
    const flat = pixelGrid(Array<number>(81).fill(48));
    const close = pixelGrid(Array<number>(81).fill(50));
    const bright = pixelGrid(Array<number>(81).fill(120));
    expect(comparePixelGridRegions(flat, close)).toEqual({
      bestRegionLumaCorrelation: 1,
      meanRegionLumaCorrelation: 1,
    });
    for (const other of [bright, source]) {
      expect(comparePixelGridRegions(flat, other)).toEqual({
        bestRegionLumaCorrelation: 0,
        meanRegionLumaCorrelation: 0,
      });
    }
  });
});

describe("motion-aware first-frame anchor evaluation", () => {
  it.each(expectedMoves)(
    "retains the anchor during continuous %s motion using the best window sample",
    (cameraMove) => {
      const result = evaluateMotionAwareAnchor({
        ...anchorInput,
        cameraMove: `  ${cameraMove.toUpperCase()}  `,
      });
      expect(result).toMatchObject({
        aligned: true,
        anchorDropped: false,
        motionAwareApplied: true,
        bestWindowTimeSec: 0.16,
        regionalLumaCorrelation: 0.84,
      });
      expect(result.warning).toContain("retained");
    },
  );

  it.each([
    { frozenRatio: 0.5 },
    { sceneChangeCount: 1 },
    { flickerAlert: true },
    { meanFrameDiff: 1.49 },
  ])("keeps the baseline drop when motion is interrupted (%j)", (temporal) => {
    expect(
      evaluateMotionAwareAnchor({
        ...anchorInput,
        temporal: { ...anchorInput.temporal, ...temporal },
      }),
    ).toMatchObject({
      aligned: true,
      anchorDropped: true,
      motionAwareApplied: false,
      bestWindowTimeSec: undefined,
    });
  });

  it("blocks a completely unrelated text-to-video fallback", () => {
    const unrelated = {
      lumaCorrelation: 0.12,
      histogramSimilarity: 0.22,
      meanRgbDiff: 120,
      fidelityScore: 0.14,
    };
    const result = evaluateMotionAwareAnchor({
      ...anchorInput,
      frame0Metrics: unrelated,
      earlyWindowCandidates: [{ ...unrelated, timeSec: 0.16, regionalLumaCorrelation: 0.2 }],
    });
    expect(result).toMatchObject({ aligned: false, anchorDropped: true, motionAwareApplied: true });
    expect(result.warning).toContain("insufficient color or structural agreement");
  });

  it("flags an unrelated early window while preserving non-strict alignment when frame 0 has matching color", () => {
    const result = evaluateMotionAwareAnchor({ ...anchorInput, earlyWindowCandidates: [] });
    expect(result).toMatchObject({ aligned: true, anchorDropped: true, bestWindowTimeSec: 0 });
    expect(result.warning).toContain("insufficient color or structural agreement");
  });

  it("reports frame 0 as the best match without a warning when it meets the baseline", () => {
    const result = evaluateMotionAwareAnchor({
      ...anchorInput,
      frame0Metrics: {
        lumaCorrelation: 1,
        histogramSimilarity: 1,
        meanRgbDiff: 0,
        fidelityScore: 1,
      },
    });
    expect(result).toMatchObject({
      aligned: true,
      anchorDropped: false,
      motionAwareApplied: true,
      bestWindowTimeSec: 0,
      warning: undefined,
    });
  });

  it("hard-blocks on frame 0 structural drop when strict mode is enabled", () => {
    const result = evaluateMotionAwareAnchor({
      ...anchorInput,
      motionAwareAnchorCheck: true,
      strictFirstFrameAnchor: true,
    });
    expect(result).toMatchObject({
      aligned: false,
      anchorDropped: true,
      motionAwareApplied: false,
    });
    expect(result.warning).toContain("silently downgraded i2v to t2v");
  });

  it.each(["static", "slow_push"])("keeps the ordinary first-frame checks for %s", (cameraMove) => {
    expect(evaluateMotionAwareAnchor({ ...anchorInput, cameraMove })).toMatchObject({
      aligned: true,
      anchorDropped: true,
      motionAwareApplied: false,
    });
  });

  it("honors an explicit opt-out", () => {
    expect(
      evaluateMotionAwareAnchor({ ...anchorInput, motionAwareAnchorCheck: false }),
    ).toMatchObject({
      aligned: true,
      anchorDropped: true,
      motionAwareApplied: false,
    });
  });
});

describe("verifyClipFile motion-aware sampling", () => {
  afterEach(() => vi.restoreAllMocks());

  it("records bounded early samples and keeps frame 0 metrics in the report", async () => {
    const clipPath = fileURLToPath(import.meta.url);
    const firstFrameRefPath = path.resolve("anchor.png");
    const referenceGrid = pixelGrid(Array.from({ length: 81 }, (_, index) => 20 + index));
    const unrelatedGrid = pixelGrid(Array<number>(81).fill(230));
    vi.spyOn(ffmpegDriver, "runFfprobe").mockResolvedValue({
      stdout: JSON.stringify({
        streams: [
          {
            codec_type: "video",
            width: 320,
            height: 180,
            duration: "0.6",
            avg_frame_rate: "24/1",
          },
        ],
      }),
      stderr: "",
    });
    const sampleTimes: number[] = [];
    vi.spyOn(ffmpegDriver, "runFfmpeg").mockImplementation(async (args) => {
      if (args.includes("-vf")) return { stdout: "", stderr: "lavfi.signalstats.YAVG=4" };
      const seek = args.indexOf("-ss");
      sampleTimes.push(seek === -1 ? 0 : Number(args[seek + 1]));
      return { stdout: "", stderr: "" };
    });
    vi.spyOn(reference, "readReferencePixels").mockImplementation((imagePath) =>
      imagePath === firstFrameRefPath || path.basename(imagePath) === "frame-0.083.png"
        ? referenceGrid
        : unrelatedGrid,
    );

    const input = { clipPath, firstFrameRefPath, cameraMove: "follow_track", skipStrip: true };
    const report = await verifyClipFile(input);
    expect(sampleTimes).toEqual([0, 0.041, 0.083, 0.125]);
    expect(report).toMatchObject({
      passed: true,
      anchorDropped: false,
      motionAwareAnchorCheck: true,
      firstFrameFidelityScore: 0,
      anchorAlignment: [
        {
          frameIndex: 0,
          fidelityScore: 0,
          aligned: true,
          motionAwareApplied: true,
          bestWindowTimeSec: 0.083,
          regionalLumaCorrelation: 1,
        },
      ],
    });
    expect(report.warnings).toEqual([expect.stringContaining("retained")]);

    sampleTimes.length = 0;
    const strictReport = await verifyClipFile({ ...input, strictFirstFrameAnchor: true });
    expect(sampleTimes).toEqual([0]);
    expect(strictReport).toMatchObject({
      passed: false,
      anchorDropped: true,
      motionAwareAnchorCheck: false,
    });
    expect(strictReport.anchorAlignment[0]?.motionAwareApplied).toBe(false);
  });
});
