import { describe, expect, it } from "vitest";
import { evaluateLoudnessCheck } from "../../domains/video/src/video-code/qc.js";
import { decideMusicPreserveMastering } from "../../domains/video/src/video-code/renderer.js";

describe("decideMusicPreserveMastering", () => {
  it("boosts the quiet -23.4 LUFS Zhao Yun mix only when allowQuietBoost is true", () => {
    expect(
      decideMusicPreserveMastering({
        requestedMode: "music_preserve",
        measuredInputI: -23.4,
        allowQuietBoost: true,
      }),
    ).toEqual({
      effectiveMode: "music_preserve_boosted",
      normalizeLoudness: true,
      reason: "quiet_music_preserve_boosted_to_lufs14",
    });
  });

  it("keeps quiet music_preserve tracks unboosted by default", () => {
    expect(
      decideMusicPreserveMastering({ requestedMode: "music_preserve", measuredInputI: -23.4 }),
    ).toEqual({
      effectiveMode: "music_preserve",
      normalizeLoudness: false,
      reason: "music_preserve_limiter_only",
    });
  });

  it.each([-16.5, -14, -10.2, undefined, NaN, -Infinity])(
    "uses the music_preserve limiter for a measurement of %s",
    (measuredInputI) => {
      expect(
        decideMusicPreserveMastering({ requestedMode: "music_preserve", measuredInputI }),
      ).toEqual({
        effectiveMode: "music_preserve",
        normalizeLoudness: false,
        reason: "music_preserve_limiter_only",
      });
    },
  );

  it.each([-12.5, -9.5, -6])(
    "preserves music at %s LUFS in auto without narration",
    (measuredInputI) => {
      expect(
        decideMusicPreserveMastering({
          requestedMode: "auto",
          measuredInputI,
          isMusicDriven: true,
          hasNarration: false,
        }),
      ).toEqual({
        effectiveMode: "music_preserve",
        normalizeLoudness: false,
        reason: "auto_preserve_loud_music",
      });
    },
  );

  it.each([
    { measuredInputI: -9.5, isMusicDriven: true, hasNarration: true },
    { measuredInputI: -9.5, isMusicDriven: false, hasNarration: false },
    { measuredInputI: -23.4, isMusicDriven: true, hasNarration: false },
    { measuredInputI: -5.9, isMusicDriven: true, hasNarration: false },
    { measuredInputI: undefined, isMusicDriven: true, hasNarration: false },
  ])("normalizes in auto with %j", (input) => {
    expect(decideMusicPreserveMastering({ requestedMode: "auto", ...input })).toEqual({
      effectiveMode: "broadcast_lufs14",
      normalizeLoudness: true,
      reason: "auto_broadcast_lufs14",
    });
  });

  it.each([-23.4, -9.5, undefined])(
    "always normalizes in broadcast mode for %s LUFS",
    (measuredInputI) => {
      expect(
        decideMusicPreserveMastering({
          requestedMode: "broadcast_lufs14",
          measuredInputI,
          isMusicDriven: true,
          hasNarration: false,
        }),
      ).toEqual({
        effectiveMode: "broadcast_lufs14",
        normalizeLoudness: true,
        reason: "explicit_broadcast_lufs14",
      });
    },
  );
});

describe("evaluateLoudnessCheck", () => {
  it.each([-16.5, -14, -11.5])("passes strict delivery at %s LUFS", (loudnessLufs) => {
    expect(
      evaluateLoudnessCheck({ loudnessLufs, truePeakDbtp: -1.2, strictDelivery: true }),
    ).toEqual({
      passed: true,
      expected: "-16.5 to -11.5 LUFS, true peak ≤ -0.5 dBTP",
      actual: `${loudnessLufs} LUFS, -1.2 dBTP`,
      message: "Measured using FFmpeg ebur128 with true peak detection",
      severity: "blocking",
    });
  });

  it("blocks a quiet music_preserve mix in strict QC and explains how to re-render", () => {
    const check = evaluateLoudnessCheck({
      loudnessLufs: -23.4,
      truePeakDbtp: -8.9,
      strictDelivery: true,
      audioMasteringMode: "music_preserve",
    });
    expect(check).toMatchObject({
      passed: false,
      actual: "-23.4 LUFS, -8.9 dBTP",
      severity: "blocking",
    });
    expect(check.message).toMatch(
      /allowQuietBoost=true.*music_preserve.*music_preserve_boosted.*broadcast_lufs14/,
    );
  });

  it("passes the same quiet mix in non-strict QC", () => {
    expect(
      evaluateLoudnessCheck({
        loudnessLufs: -23.4,
        truePeakDbtp: -8.9,
        strictDelivery: false,
        audioMasteringMode: "music_preserve",
      }),
    ).toMatchObject({
      passed: true,
      expected: "-32 to -8 LUFS, true peak ≤ 0.5 dBTP",
      severity: "warning",
    });
  });

  it.each([
    { truePeakDbtp: -0.5, passed: true },
    { truePeakDbtp: -0.4, passed: false },
  ])("applies the strict true-peak limit at $truePeakDbtp dBTP", ({ truePeakDbtp, passed }) => {
    expect(
      evaluateLoudnessCheck({ loudnessLufs: -14, truePeakDbtp, strictDelivery: true }),
    ).toMatchObject({
      passed,
      severity: "blocking",
    });
  });

  it("reports the measurement error when loudness is unavailable", () => {
    expect(
      evaluateLoudnessCheck({
        strictDelivery: true,
        audioMasteringMode: "music_preserve",
        loudnessError: "FFmpeg reported no integrated loudness above -70 LUFS",
      }),
    ).toMatchObject({
      passed: false,
      actual: "Unavailable",
      message: "FFmpeg reported no integrated loudness above -70 LUFS",
      severity: "blocking",
    });
  });
});
