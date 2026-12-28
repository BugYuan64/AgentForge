import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createProduceDiffusionRunHandlers,
  isUpstreamMissingJobError,
} from "../../domains/video/src/mcp/handlers/produce/diffusionRunHandlers.js";
import * as clipVerify from "../../domains/video/src/shared/clipVerify.js";
import { VideoWorkspace } from "../../domains/video/src/shared/workspace.js";
import { QcVerifier } from "../../domains/video/src/video-code/qc.js";
import { VideoRenderer } from "../../domains/video/src/video-code/renderer.js";
import { VideoDomainAdapter } from "../../domains/video/src/video-code/videoAdapter.js";
import {
  DiffusionJobLedger,
  type DiffusionJobRecord,
  isDiffusionJobCacheEligible,
} from "../../domains/video/src/video-diffusion/jobLedger.js";
import { VideoDiffusionDomainAdapter } from "../../domains/video/src/video-diffusion/videoDiffusionAdapter.js";
import {
  type VideoGenJobResult,
  VideoGenProviderRegistry,
} from "../../domains/video/src/video-diffusion/videoGenRegistry.js";
import { PluginRegistryConfigSchema } from "../../platform/contracts/pluginRegistry.js";
import { PlatformStore } from "../../platform/core/store.js";

const tempDirs: string[] = [];
const storesToClose: PlatformStore[] = [];
const checkedAt = "2026-12-22T12:00:00.000Z";
const passedVerification = { passed: true, blockingIssues: [], warnings: [], checkedAt };
const failedVerification = { ...passedVerification, passed: false };
const downgradedVerification = { ...passedVerification, resolutionDowngraded: true };

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "af-diffusion-cache-"));
  tempDirs.push(dir);
  return dir;
}

function job(jobId: string, overrides: Partial<DiffusionJobRecord> = {}): DiffusionJobRecord {
  return {
    jobId,
    shotId: "shot-1",
    providerId: "provider-1",
    mode: "t2v",
    stage: "final",
    resolution: "1080p",
    promptHash: "prompt-hash",
    refHashes: {},
    cacheKey: "cache-key",
    status: "completed",
    createdAt: checkedAt,
    updatedAt: checkedAt,
    ...overrides,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const store of storesToClose.splice(0)) store.close();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("diffusion cache eligibility", () => {
  it("accepts completed jobs with passing or absent verification", () => {
    expect(isDiffusionJobCacheEligible(job("legacy"))).toBe(true);
    expect(
      isDiffusionJobCacheEligible(job("verified", { verifySummary: passedVerification })),
    ).toBe(true);
  });

  it.each([
    { verifySummary: failedVerification },
    { verifySummary: downgradedVerification, cacheEligible: true },
    { cacheEligible: false },
    { status: "running" },
  ] satisfies Partial<DiffusionJobRecord>[])("rejects a job with %o", (overrides) => {
    expect(isDiffusionJobCacheEligible(job("ineligible", overrides))).toBe(false);
  });

  it("skips newer downgraded and failed-verification finals with the same cache key", () => {
    const dir = makeTempDir();
    const ledger = new DiffusionJobLedger(dir);
    const eligible = job("eligible", {
      outputPath: path.join(dir, "eligible.mp4"),
      verifySummary: passedVerification,
    });
    const downgraded = job("downgraded", {
      updatedAt: "2026-12-22T12:01:00.000Z",
      outputPath: path.join(dir, "downgraded.mp4"),
      sampleInfo: { height: 720 },
      verifySummary: downgradedVerification,
    });
    const failed = job("failed-verification", {
      updatedAt: "2026-12-22T12:02:00.000Z",
      outputPath: path.join(dir, "failed.mp4"),
      verifySummary: failedVerification,
    });
    for (const entry of [downgraded, failed]) {
      fs.writeFileSync(entry.outputPath!, entry.jobId);
      ledger.upsert(entry);
    }

    expect(ledger.findCachedCompleted(eligible.cacheKey)).toBeUndefined();
    expect(ledger.findCachedCompleted(eligible.cacheKey, { allowIneligible: true })?.jobId).toBe(
      failed.jobId,
    );

    fs.writeFileSync(eligible.outputPath!, eligible.jobId);
    ledger.upsert(eligible);
    expect(ledger.findCachedCompleted(eligible.cacheKey)?.jobId).toBe(eligible.jobId);
  });
});

describe("superseding older same-shot diffusion jobs", () => {
  it("fails stale active records atomically and preserves fresh and unrelated records", () => {
    const ledger = new DiffusionJobLedger(makeTempDir());
    const fresh = new Date().toISOString();
    const staleRunning = job("stale-running", { status: "running", needsReconcile: true });
    const staleQueued = job("stale-queued", { status: "queued" });
    const winner = job("winner");
    const untouched = [
      winner,
      job("recently-updated", { status: "running", updatedAt: fresh }),
      job("fresh-queued", { status: "queued", createdAt: fresh, updatedAt: fresh }),
      job("other-shot", { shotId: "shot-2", status: "running" }),
      job("another-completed"),
      job("cancelled", { status: "cancelled" }),
    ];
    for (const entry of [staleRunning, staleQueued, ...untouched]) ledger.upsert(entry);
    const { revision } = ledger.read();

    const superseded = ledger.supersedeOlderActiveJobs("shot-1", winner.jobId, {
      minAgeMs: 120_000,
    });
    expect(superseded.map((entry) => entry.jobId)).toEqual([staleRunning.jobId, staleQueued.jobId]);
    expect(ledger.read().revision).toBe(revision + 1);
    for (const entry of superseded) {
      expect(ledger.get(entry.jobId)).toMatchObject({
        status: "failed",
        needsReconcile: false,
        error: "Superseded by completed job winner",
      });
    }
    for (const entry of untouched) expect(ledger.get(entry.jobId)).toMatchObject(entry);

    expect(ledger.supersedeOlderActiveJobs("shot-1", winner.jobId, { minAgeMs: 120_000 })).toEqual(
      [],
    );
    expect(ledger.read().revision).toBe(revision + 1);
  });

  it("allows an explicit supersede with a custom reason and no minimum age", () => {
    const ledger = new DiffusionJobLedger(makeTempDir());
    const updatedAt = new Date().toISOString();
    ledger.upsert(job("winner", { updatedAt }));
    ledger.upsert(job("recent", { status: "queued", updatedAt }));
    expect(ledger.supersedeOlderActiveJobs("shot-1", "winner", { reason: "Replaced" })).toEqual([
      expect.objectContaining({ jobId: "recent", status: "failed", error: "Replaced" }),
    ]);
  });
});

describe("missing upstream diffusion jobs", () => {
  it.each([
    new Error("HTTP 404"),
    "task not found",
    "JOB EXPIRED",
    new Error("task expired"),
    "not_found",
    "expired",
  ])("recognizes %s", (message) => {
    expect(isUpstreamMissingJobError(message)).toBe(true);
  });

  it.each([new Error("HTTP 500"), "rate limit", "HTTP 4040", null, { code: 404 }])(
    "leaves unrelated errors alone (%s)",
    (message) => {
      expect(isUpstreamMissingJobError(message)).toBe(false);
    },
  );
});

function makeRunFixture() {
  const projectDir = makeTempDir();
  const dataRoot = path.join(projectDir, "data");
  const repoRoot = process.cwd();
  const providerId = "test-diffusion-provider";
  const config = PluginRegistryConfigSchema.parse({
    videoProviders: [
      { id: providerId, name: "Test video", kind: "http_api", enabled: true, modes: ["t2v"] },
    ],
  });
  const workspace = new VideoWorkspace(dataRoot);
  const providerRegistry = new VideoGenProviderRegistry();
  const pollStatus = vi.fn<() => Promise<VideoGenJobResult>>();
  providerRegistry.register({
    id: providerId,
    kind: "http_api",
    probe: () => ({ available: true, status: "ready", detail: "mock ready" }),
    generate: () => {
      throw new Error("This test uses an in-memory adapter mock.");
    },
    pollStatus,
  });
  const diffusionAdapter = new VideoDiffusionDomainAdapter({
    repoRoot,
    dataRoot,
    providerRegistry,
  });
  const submit = vi.spyOn(diffusionAdapter, "executeTask").mockImplementation(async (context) => {
    const filename = String(context.task.parameters.outputFilename);
    fs.writeFileSync(path.join(context.stagingDir, filename), "mock clip");
    return {
      submission: {
        taskId: context.task.id,
        attemptId: context.attempt.attemptId,
        summary: "Mock diffusion output",
        outputs: [
          {
            kind: "video_clip",
            filename,
            stagedRelativePath: filename,
            mimeType: "video/mp4",
            metadata: {},
          },
        ],
        patches: [],
        selfChecks: [],
      },
    };
  });
  const store = new PlatformStore(dataRoot);
  storesToClose.push(store);
  const { diffusion_video: runVideo } = createProduceDiffusionRunHandlers({
    repoRoot,
    dataRoot,
    workspace,
    store,
    videoAdapter: new VideoDomainAdapter({
      repoRoot,
      dataRoot,
      videoWorkspace: workspace,
      renderer: new VideoRenderer(workspace, { repoRoot }),
      qcVerifier: new QcVerifier(workspace),
    }),
    diffusionAdapter,
    providerRegistry,
    readLegacyConfig: () => config,
    activeDiffusionControllers: new Map(),
  });
  const ledger = new DiffusionJobLedger(path.join(projectDir, "diffusion"));
  const run = async (overrides: Record<string, unknown> = {}) =>
    (
      await runVideo!("", {
        projectDir,
        providerId,
        shotId: "shot-1",
        prompt: "A stationary camera frames the skyline.",
        mode: "t2v",
        resolution: "1080p",
        stage: "final",
        skipVerify: true,
        persistDefaults: false,
        enableClipVisualCritic: false,
        enableKeyframeVisualCritic: false,
        ...overrides,
      })
    ).data as { job: DiffusionJobRecord; cacheHit: boolean; qualityRepairAttempts?: number };

  return { run, ledger, submit, pollStatus };
}

function verificationReport(height: number): clipVerify.ClipVerifyReport {
  return {
    clipPath: "mock.mp4",
    ...passedVerification,
    probe: {
      width: 1920,
      height,
      fps: 30,
      durationSec: 5,
      nbFrames: 150,
      codec: "h264",
      hasAudio: false,
      fileSizeBytes: 9,
    },
    temporal: {
      freezeEvents: 0,
      frozenRatio: 0,
      sceneChangeCount: 0,
      sceneChangeTimestamps: [],
      meanFrameDiff: 0,
      maxFrameDiff: 0,
      diffSpikeCount: 0,
      diffSpikeTimestamps: [],
      flickerScore: 0,
      jitterAlert: false,
      flickerAlert: false,
    },
    anchorAlignment: [],
  };
}

describe("diffusion run cache and stale-job handling", () => {
  it("bypasses a valid cache entry when forceResubmit is true", async () => {
    const { run, submit } = makeRunFixture();
    const original = await run();
    expect(await run()).toMatchObject({ cacheHit: true, job: { jobId: original.job.jobId } });
    const forced = await run({ forceResubmit: true });
    expect(forced.cacheHit).toBe(false);
    expect(forced.job.jobId).not.toBe(original.job.jobId);
    expect(submit).toHaveBeenCalledTimes(2);
  });

  it("invalidates a cached final when reverification finds a resolution downgrade", async () => {
    const { run, ledger, submit } = makeRunFixture();
    const cached = await run();
    vi.spyOn(clipVerify, "verifyClipFile")
      .mockResolvedValueOnce(verificationReport(720))
      .mockResolvedValueOnce(verificationReport(1080));

    const rebuilt = await run({ skipVerify: false, strictResolution: false });
    expect(rebuilt.cacheHit).toBe(false);
    expect(rebuilt.job.jobId).not.toBe(cached.job.jobId);
    expect(ledger.get(cached.job.jobId)).toMatchObject({
      cacheEligible: false,
      verifySummary: { passed: true, resolutionDowngraded: true },
    });
    expect(submit).toHaveBeenCalledTimes(2);
  });

  it("retries a downgraded render and only supersedes stale jobs after a clean result", async () => {
    const { run, ledger, submit } = makeRunFixture();
    const stale = ledger.upsert(job("stale", { status: "running", needsReconcile: true }));
    const fresh = ledger.upsert(
      job("fresh", { status: "queued", updatedAt: new Date().toISOString() }),
    );
    vi.spyOn(clipVerify, "verifyClipFile")
      .mockResolvedValueOnce(verificationReport(720))
      .mockImplementationOnce(async () => {
        expect(ledger.get(stale.jobId)?.status).toBe("running");
        return verificationReport(1080);
      });

    const result = await run({
      skipVerify: false,
      autoRepairOnVerifyFail: true,
      maxQualityRetries: 1,
      forceResubmit: true,
    });
    expect(result.qualityRepairAttempts).toBe(1);
    expect(result.job.verifySummary?.passed).toBe(true);
    expect(ledger.list().find((entry) => entry.verifySummary?.resolutionDowngraded)).toMatchObject({
      status: "completed",
      cacheEligible: false,
    });
    expect(ledger.get(stale.jobId)).toMatchObject({ status: "failed", needsReconcile: false });
    expect(ledger.get(fresh.jobId)?.status).toBe("queued");
    expect(submit).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])(
    "resubmits after a missing-job poll error with forceResubmit=%s",
    async (forceResubmit) => {
      const { run, ledger, submit, pollStatus } = makeRunFixture();
      const { job: original } = await run();
      ledger.upsert({
        ...original,
        status: "running",
        providerJobId: "remote",
        needsReconcile: true,
      });
      pollStatus.mockRejectedValue(new Error("HTTP 404: task not found"));

      expect((await run({ forceResubmit })).job.jobId).not.toBe(original.jobId);
      expect(ledger.get(original.jobId)).toMatchObject({
        status: "failed",
        needsReconcile: false,
        error: "Upstream job missing/expired (404): HTTP 404: task not found",
      });
      expect(submit).toHaveBeenCalledTimes(2);
    },
  );

  it("forceResubmit clears a failed provider status and submits again with poll=false", async () => {
    const { run, ledger, submit, pollStatus } = makeRunFixture();
    const { job: original } = await run();
    ledger.upsert({ ...original, status: "running", providerJobId: "remote" });
    pollStatus.mockResolvedValue({
      status: "failed",
      providerId: original.providerId,
      needsReconcile: true,
      logs: "Provider reported failure",
    });

    expect((await run({ forceResubmit: true, poll: false })).job.jobId).not.toBe(original.jobId);
    expect(pollStatus).toHaveBeenCalledTimes(1);
    expect(ledger.get(original.jobId)).toMatchObject({
      status: "failed",
      needsReconcile: false,
      error: "Provider reported failure",
    });
    expect(submit).toHaveBeenCalledTimes(2);
  });
});
