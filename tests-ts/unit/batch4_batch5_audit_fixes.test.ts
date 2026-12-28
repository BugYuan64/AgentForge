import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VisualReviewReportSchema } from "../../domains/video/src/shared/contracts/index.js";
import { VideoWorkspace } from "../../domains/video/src/shared/workspace.js";
import { ReportBuilder } from "../../domains/video/src/video-code/report.js";
import { importImmutableVideoAsset } from "../../domains/video/src/video-code/videoWorkspace.js";
import { runThreeStageDiffusionBatch } from "../../domains/video/src/video-diffusion/batchScheduler.js";
import { runKeyframeVisualCriticGate } from "../../domains/video/src/video-diffusion/criticGate.js";
import {
  DiffusionJobLedger,
  type DiffusionJobRecord,
} from "../../domains/video/src/video-diffusion/jobLedger.js";
import {
  defaultBrainGatePort,
  ExpertSlotConcurrencyError,
  isJobCancelRequested,
  markJobCommitted,
  PersistedWorkerJobManager,
  SingleInstanceSlotLock,
  summarizeAsyncRoleJob,
  tryBeginJobCommit,
} from "../../platform/roles/index.js";
import { runOpenAiCompatibleImageGeneration } from "../../resources/src/imageProviders/shared.js";

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function baseJob(id: string, overrides: Partial<DiffusionJobRecord> = {}): DiffusionJobRecord {
  const now = new Date().toISOString();
  return {
    jobId: id,
    providerId: "muse-video2",
    mode: "i2v",
    stage: "final",
    shotId: "s01",
    promptHash: "a".repeat(64),
    refHashes: {},
    cacheKey: `ck-${id}`,
    status: "queued",
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe("Batch 4 & 5 audit fixes (locks, cancel atomicity, critic gate, scheduler, review scope, provenance)", () => {
  it("enforces cross-instance scoped file lease locking in SingleInstanceSlotLock", () => {
    const dataRoot = makeTmp("af-b4-lock-");
    const lockA = new SingleInstanceSlotLock();
    const lockB = new SingleInstanceSlotLock();
    const release = lockA.acquire("proj-lock", "visual_reviewer", {
      domain: "video",
      dataRoot,
    });
    expect(() =>
      lockB.acquire("proj-lock", "visual_reviewer", {
        domain: "video",
        dataRoot,
      }),
    ).toThrow(ExpertSlotConcurrencyError);
    release();
    const release2 = lockB.acquire("proj-lock", "visual_reviewer", {
      domain: "video",
      dataRoot,
    });
    release2();
  });

  it("summarizes async role jobs compactly and guards cancel-vs-commit atomically", () => {
    const dataRoot = makeTmp("af-b4-async-");
    const mgr = new PersistedWorkerJobManager(dataRoot);
    const created = mgr.createJob({
      domain: "video",
      projectId: "proj-async",
      role: "visual_reviewer",
      executorId: "codex-cli",
    });
    const summary = summarizeAsyncRoleJob(created);
    expect(summary.jobId).toBe(created.jobId);
    expect(summary.status).toBe("queued");

    expect(tryBeginJobCommit(dataRoot, created.jobId).allowed).toBe(true);
    expect(isJobCancelRequested(dataRoot, created.jobId)).toBe(false);
    markJobCommitted(dataRoot, created.jobId);
    expect(mgr.getJob(created.jobId)?.commitState).toBe("committed");
  });

  it("downgrades invalid failedRunId to unjustified_bypass when verifyFailedRunId rejects", () => {
    const decision = defaultBrainGatePort.evaluateRoleDispatchGate({
      role: "director",
      action: "storyboard_manage(replace)",
      roleEnabled: true,
      usedPlatformRole: false,
      readyExecutorIds: ["codex-cli"],
      bypassReason: "manual override after failure",
      failedRunId: "fake-run-id",
      projectId: "proj-gate",
      verifyFailedRunId: () => ({ ok: false, reason: "runId not found" }),
    });
    expect(decision.severity).toBe("unjustified_bypass");
    expect(decision.downgradesDeliveryReport).toBe(true);
  });

  it("atomically reserves one active job per (shotId, stage) and counts active jobs per provider", () => {
    const ledgerDir = makeTmp("af-b4-ledger-");
    const ledger = new DiffusionJobLedger(ledgerDir);
    const first = ledger.reserveShotJob(
      baseJob("job-1", {
        providerId: "muse-video2",
        idempotencyKey: "idem-1",
        firstFrameRefPath: "D:/tmp/anchor.png",
        sourceProjectId: "proj-1",
      }),
    );
    expect(first.reserved).toBe(true);
    const dup = ledger.reserveShotJob(
      baseJob("job-2", {
        providerId: "muse-video2-b",
        idempotencyKey: "idem-1",
      }),
    );
    expect(dup.reserved).toBe(false);
    expect(dup.job.jobId).toBe("job-1");
    expect(ledger.countActiveByProvider()).toEqual({ "muse-video2": 1 });
  });

  it("classifies expert slot contention in keyframe critic gate as status='locked'", async () => {
    const root = makeTmp("af-b4-critic-");
    const anchor = path.join(root, "s01.png");
    fs.writeFileSync(anchor, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    const ws = new VideoWorkspace(root);
    const res = await runKeyframeVisualCriticGate({
      repoRoot: path.resolve("."),
      dataRoot: root,
      workspace: ws,
      projectId: "proj-critic",
      readLegacyConfig: () =>
        ({
          schemaVersion: 4,
          roles: { visual_reviewer: { enabled: true } },
        }) as never,
      shotId: "s01",
      anchorPaths: [anchor],
      keyShotReasons: ["opening"],
      executorOverride: {
        id: "mock-critic",
        kind: "api_llm",
        supportsMultimodal: true,
        async execute() {
          throw new ExpertSlotConcurrencyError(
            "Expert slot 'visual_reviewer' is already locked for project 'proj-critic'.",
          );
        },
      },
    });
    expect(res.status).toBe("locked");
  });

  it("never re-queues accepted or ambiguous jobs in batchScheduler, while failing over explicit pre-submit errors", async () => {
    const calls: string[] = [];
    const results = await runThreeStageDiffusionBatch({
      items: ["accepted-poll-fail", "explicit-pre-submit"],
      getItemKey: (x) => x,
      getDependsOnKey: () => undefined,
      maxConcurrency: 2,
      pollIntervalMs: 5,
      providerPool: {
        providers: [
          { id: "p1", maxConcurrency: 2, isDefault: true },
          { id: "p2", maxConcurrency: 2, isDefault: false },
        ],
        strictPrimaryId: "p1",
        isFailoverEligible: () => true,
      },
      async submit(item, { providerId }) {
        calls.push(`${item}@${providerId}`);
        if (item === "accepted-poll-fail" && providerId === "p1") {
          return { providerJobId: "upstream-paid-1" };
        }
        if (item === "explicit-pre-submit" && providerId === "p1") {
          throw Object.assign(new Error("HTTP 503 Service Unavailable"), {
            details: { needsReconcile: false },
          });
        }
        return { providerJobId: `${providerId}:${item}` };
      },
      async poll(item) {
        if (item === "accepted-poll-fail") {
          return { status: "failed", error: new Error("UPSTREAM_QUEUE_STALLED") };
        }
        return { status: "succeeded", result: "ok" };
      },
      async finalize() {
        return "done";
      },
    });

    const accepted = results.find((r) => r.key === "accepted-poll-fail");
    const preSubmit = results.find((r) => r.key === "explicit-pre-submit");
    expect(accepted?.ok).toBe(false);
    expect(
      (accepted && !accepted.ok
        ? (accepted.error as { details?: { needsReconcile?: boolean } })
        : undefined
      )?.details?.needsReconcile,
    ).toBe(true);
    expect(calls).not.toContain("accepted-poll-fail@p2");
    expect(preSubmit?.ok).toBe(true);
    expect(calls).toContain("explicit-pre-submit@p2");
  });

  it("isolates reviewScope and videoSha256 in ReportBuilder and accounts for queued/cancelled jobs truthfully", () => {
    const dataRoot = makeTmp("af-b5-rep-data-");
    const projDir = makeTmp("af-b5-rep-proj-");
    const ws = new VideoWorkspace(dataRoot);
    const created = ws.createProject({
      id: "rep-scope",
      name: "Scope Test",
      category: "cinematic_short",
      projectDir: projDir,
      blankCustom: true,
    });
    const contentHash = ws.computeLiveContentHash(created.id);
    const ledger = new DiffusionJobLedger(path.join(projDir, "diffusion"));
    ledger.upsert(baseJob("j-done", { status: "completed", stage: "final" }));
    ledger.upsert(baseJob("j-q", { status: "queued", stage: "final", shotId: "s02" }));
    ledger.upsert(baseJob("j-c", { status: "cancelled", stage: "final", shotId: "s03" }));

    // Shot-level keyframe approve MUST NOT unlock whole-film delivery_approved
    ws.saveVisualReview(
      created.id,
      VisualReviewReportSchema.parse({
        reviewId: "rev-kf",
        projectId: created.id,
        reviewScope: "keyframe",
        targetId: "s01",
        contentHash,
        round: 1,
        reviewerExecutor: "mock",
        verdict: "approve",
        summary: "Keyframe ok",
        issues: [],
        affectedShotIds: [],
        createdAt: new Date().toISOString(),
      }),
    );
    const report = new ReportBuilder(ws).buildReport(created.id);
    expect(report.deliveryGateStatus).not.toBe("delivery_approved");
    expect(
      (report.visualReviews as Array<{ reviewScope?: string; current?: boolean }>)[0],
    ).toMatchObject({
      reviewScope: "keyframe",
      current: false,
    });
    expect(report.diffusionSummary).toMatchObject({
      totalJobs: 3,
      finalCount: 3,
      completedCount: 1,
      queuedCount: 1,
      failedOrCancelled: 1,
      unterminatedJobs: 1,
    });

    // Preserves diffusionProvenance when importing an immutable video asset
    const clipSrc = path.join(projDir, "clip.mp4");
    fs.writeFileSync(clipSrc, Buffer.from("fake-mp4-bytes"));
    const imported = importImmutableVideoAsset(ws, created.id, {
      sourcePath: clipSrc,
      assetId: "asset-diff-1",
      kind: "video",
      diffusionProvenance: {
        jobId: "j-done",
        providerId: "muse-video2",
        stage: "final",
        mode: "i2v",
        promptHash: "a".repeat(64),
        outputSha256: "b".repeat(64),
      },
    });
    expect(imported.asset.diffusionProvenance?.jobId).toBe("j-done");
  });

  it("retries HTTP 502 with bounded backoff in OpenAI-compatible image provider", async () => {
    const outPath = path.join(makeTmp("af-b5-img-"), "out.png");
    const pngBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 1]);
    let calls = 0;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      calls++;
      if (calls === 1) {
        return new Response("Bad Gateway", { status: 502 });
      }
      return new Response(JSON.stringify({ data: [{ b64_json: pngBytes.toString("base64") }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    const res = await runOpenAiCompatibleImageGeneration({
      provider: {
        id: "muse-image-b",
        name: "Muse Image B",
        kind: "openai_compatible",
        enabled: true,
        baseUrlEnv: "MOCK_BASE_URL",
        apiKeyEnv: "MOCK_API_KEY",
        modelEnv: "MOCK_MODEL",
        defaultModel: "mock-img",
        timeoutSec: 30,
      } as never,
      env: { MOCK_BASE_URL: "https://example.invalid/v1", MOCK_API_KEY: "test-key" },
      prompt: "Ink wash sword clash",
      width: 1024,
      height: 1024,
      outputPath: outPath,
    });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(res.imageBase64).toBe(pngBytes.toString("base64"));
  });
});
