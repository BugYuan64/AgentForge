import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  mediaDirectorProfile,
  mediaReviewProfile,
  VIDEO_REVIEW_ROLE_INSTANCES,
} from "../../domains/video/src/roleProfiles.js";
import {
  buildSilenceDuckingCues,
  MasterSlicePlanSchema,
} from "../../domains/video/src/shared/masterAssembler.js";
import { buildStoryboardSchemaHints } from "../../domains/video/src/shared/storyboardSchemaHints.js";
import { runThreeStageDiffusionBatch } from "../../domains/video/src/video-diffusion/batchScheduler.js";
import { DiffusionVerifySummarySchema } from "../../domains/video/src/video-diffusion/jobLedger.js";
import {
  hasActiveJobLeases,
  listActiveJobLeases,
  removeActiveJobLease,
  writeActiveJobLease,
} from "../../platform/core/activeJobs.js";
import {
  AdaptiveConcurrencyLimiter,
  computeFullJitterBackoffMs,
  DataUrlCache,
  parseRetryAfterMs,
} from "../../platform/core/httpResilience.js";
import { agyCliExecutorPlugin } from "../../platform/executors/builtin/agyCli.js";
import { classifyUpstreamWorkerFailure } from "../../platform/executors/circuitBreaker.js";
import {
  computeDhash64,
  detectOccluderWipeFrame,
  hammingDistanceHex,
  type ImagePixelGrid64,
} from "../../platform/media-utils/imageMetrics.js";
import {
  assertReferenceCapacity,
  evaluateMcpTemplateRefBinding,
} from "../../resources/src/imageProviders/shared.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeSolidGrid(r: number, g: number, b: number): ImagePixelGrid64 {
  const rgb = Buffer.alloc(64 * 64 * 3);
  const luma = new Float64Array(64 * 64);
  const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  for (let i = 0; i < 64 * 64; i++) {
    rgb[i * 3] = r;
    rgb[i * 3 + 1] = g;
    rgb[i * 3 + 2] = b;
    luma[i] = y;
  }
  return { rgb, luma };
}

function makeStripedGrid(): ImagePixelGrid64 {
  const rgb = Buffer.alloc(64 * 64 * 3);
  const luma = new Float64Array(64 * 64);
  for (let y = 0; y < 64; y++) {
    for (let x = 0; x < 64; x++) {
      const bright = (x + y) % 4 < 2;
      const v = bright ? 235 : 20;
      const idx = y * 64 + x;
      rgb[idx * 3] = v;
      rgb[idx * 3 + 1] = bright ? 40 : 200;
      rgb[idx * 3 + 2] = bright ? 180 : 30;
      luma[idx] = 0.2126 * rgb[idx * 3]! + 0.7152 * rgb[idx * 3 + 1]! + 0.0722 * rgb[idx * 3 + 2]!;
    }
  }
  return { rgb, luma };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Architecture v2 & 7-deviation closure", () => {
  it("Deviation #1: auto-generates structural storyboard hints and declares defaultMaxRepairAttempts=2 for storyboard", () => {
    const hints = buildStoryboardSchemaHints() as Record<string, unknown>;
    const text = JSON.stringify(hints);
    expect(text).toContain("motifStateArc");
    expect(text).toContain("lightingAndPalette");
    expect(text).toContain("dramaticAction");
    expect(text).toContain("internalPhases");
    expect(text).toContain("video_clip");
    const maxRepairs =
      typeof mediaDirectorProfile.defaultMaxRepairAttempts === "function"
        ? mediaDirectorProfile.defaultMaxRepairAttempts("storyboard")
        : mediaDirectorProfile.defaultMaxRepairAttempts;
    expect(maxRepairs).toBe(2);
  });

  it("Deviation #2: validates MasterSlicePlanSchema and builds silence ducking cues", () => {
    const plan = MasterSlicePlanSchema.parse({
      sliceId: "s01",
      shotId: "m01",
      sourcePath: "c:/tmp/master.mp4",
      trimStartSec: 0,
      durationInFrames: 90,
    });
    expect(plan.durationInFrames).toBe(90);
    const cues = buildSilenceDuckingCues([{ startFrame: 1050, endFrameExclusive: 1110 }], 30);
    expect(cues).toHaveLength(1);
    expect(cues[0]?.startFrame).toBe(1050);
    expect(cues[0]?.endFrame).toBe(1110);
    expect(cues[0]?.gainDb).toBeLessThan(0);
  });

  it("Deviation #3: enforces shared Layer-2B reference capacity and MCP template binding", () => {
    expect(() =>
      assertReferenceCapacity(
        { id: "muse-image", referenceMode: "single_edit", maxReferenceImages: 1 },
        2,
        { allowFallback: false },
      ),
    ).toThrow(/at most 1 reference/i);
    expect(evaluateMcpTemplateRefBinding({ image: "{{primaryReferencePath}}" }, 3)).toMatchObject({
      appliedCount: 1,
      droppedCount: 2,
    });
    expect(evaluateMcpTemplateRefBinding({ images: "{{referencePaths}}" }, 3)).toMatchObject({
      appliedCount: 3,
      droppedCount: 0,
    });
  });

  it("Deviation #4: detects dHash drift and solid occluder wipe frames, and routes micro-critic role instances", () => {
    const striped = makeStripedGrid();
    const solid = makeSolidGrid(130, 35, 30);
    expect(hammingDistanceHex(computeDhash64(striped), computeDhash64(striped))).toBe(0);
    expect(detectOccluderWipeFrame(solid, [striped, striped]).isWipe).toBe(true);
    expect(detectOccluderWipeFrame(striped, [striped, striped]).isWipe).toBe(false);

    expect(VIDEO_REVIEW_ROLE_INSTANCES).toContain("video_clip_critic");
    expect(VIDEO_REVIEW_ROLE_INSTANCES).toContain("video_keyframe_critic");
    const dummyEvidence = {
      domain: "video" as const,
      projectId: "p1",
      round: 1,
      evidenceImages: [],
      styleFidelityChecks: [],
      previousIssues: [],
    };
    expect(
      mediaReviewProfile.resolveRoleInstance?.(dummyEvidence, { taskMode: "clip_critic" }),
    ).toBe("video_clip_critic");
    expect(
      mediaReviewProfile.resolveRoleInstance?.(dummyEvidence, { taskMode: "keyframe_critic" }),
    ).toBe("video_keyframe_critic");
  });

  it("Deviation #5: preserves extended QC diagnostic flags inside DiffusionVerifySummarySchema", () => {
    const parsed = DiffusionVerifySummarySchema.parse({
      passed: false,
      blockingIssues: ["Clip height 720px is below required minimum."],
      warnings: [],
      resolutionDowngraded: true,
      frozenFrameAlert: false,
      anchorDropped: false,
      blankFrames: false,
      corruptClip: false,
      retryable: true,
      checkedAt: new Date().toISOString(),
    });
    expect(parsed.resolutionDowngraded).toBe(true);
    expect(parsed.retryable).toBe(true);
  });

  it("Deviation #6: supports Retry-After HTTP-date, jitter, LRU cache, AIMD, active job leases, and 3-stage batch scheduler", async () => {
    const now = Date.parse("Wed, 21 Oct 2015 07:28:00 GMT");
    expect(parseRetryAfterMs("3", now)).toBe(3000);
    expect(parseRetryAfterMs("Wed, 21 Oct 2015 07:28:05 GMT", now)).toBe(5000);
    expect(computeFullJitterBackoffMs(2, { baseMs: 500, maxMs: 10_000, random: () => 0.5 })).toBe(
      1000,
    );

    const cache = new DataUrlCache({ maxEntries: 2, maxTotalBytes: 1024 });
    cache.set("a", "data:image/png;base64,AAA");
    cache.set("b", "data:image/png;base64,BBB");
    expect(cache.get("a")).toBe("data:image/png;base64,AAA");
    cache.set("c", "data:image/png;base64,CCC");
    expect(cache.get("b")).toBeUndefined();
    expect(cache.get("a")).toBeDefined();

    const limiter = new AdaptiveConcurrencyLimiter({
      initialLimit: 4,
      minLimit: 1,
      maxLimit: 4,
      successStreakToIncrease: 2,
    });
    limiter.recordCongestion();
    expect(limiter.limit).toBe(2);
    limiter.recordSuccess();
    limiter.recordSuccess();
    expect(limiter.limit).toBe(3);

    const dataRoot = makeTempDir("af-active-jobs-");
    writeActiveJobLease(dataRoot, {
      domain: "video",
      kind: "diffusion_batch",
      jobId: "batch-1",
      status: "running",
    });
    expect(hasActiveJobLeases(dataRoot, "video")).toBe(true);
    expect(listActiveJobLeases(dataRoot, { domain: "video" })).toHaveLength(1);
    removeActiveJobLease(dataRoot, { domain: "video", kind: "diffusion_batch", jobId: "batch-1" });
    expect(hasActiveJobLeases(dataRoot, "video")).toBe(false);

    const events: string[] = [];
    const results = await runThreeStageDiffusionBatch({
      items: [{ id: "A" }, { id: "B", dep: "A" }],
      getItemKey: (item) => item.id,
      getDependsOnKey: (item) => item.dep,
      maxConcurrency: 2,
      pollIntervalMs: 10,
      submit: async (item) => {
        events.push(`submit:${item.id}`);
        return { kind: "submitted" as const, providerJobId: `job-${item.id}` };
      },
      poll: async (jobId) => ({ status: "succeeded" as const, result: jobId }),
      finalize: async (item) => {
        events.push(`finalize:${item.id}`);
        return item.id;
      },
    });
    expect(results).toHaveLength(2);
    expect(events.indexOf("finalize:A")).toBeLessThan(events.indexOf("submit:B"));
  });

  it("Deviation #7: aborts agy-cli after 2 consecutive error_message lines and trips 45s circuit breaker", () => {
    const inspect = (
      agyCliExecutorPlugin as unknown as {
        inspectStreamLine?: (
          line: string,
          state: Record<string, unknown>,
        ) => { isProgress: boolean; softError?: boolean; fatalError?: string; errorCode?: string };
      }
    ).inspectStreamLine;
    expect(typeof inspect).toBe("function");
    const state: Record<string, unknown> = {};
    const errLine = JSON.stringify({
      event: "step_update",
      step_update: { step_index: 21, state: "DONE", step_type: "error_message" },
    });
    const first = inspect!(errLine, state);
    expect(first.isProgress).toBe(false);
    expect(first.softError).toBe(true);
    expect(first.fatalError).toBeUndefined();

    const second = inspect!(errLine, state);
    expect(second.fatalError).toBeDefined();
    expect(second.errorCode).toBe("UPSTREAM_STREAM_ERROR");

    const classified = classifyUpstreamWorkerFailure("UPSTREAM_STREAM_ERROR: aborted");
    expect(classified.shouldTripCircuit).toBe(true);
    expect(classified.cooldownMs).toBe(45_000);
  });
});
