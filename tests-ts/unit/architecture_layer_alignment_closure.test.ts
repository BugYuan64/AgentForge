import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VisualReviewIssueSchema } from "../../domains/video/src/shared/contracts/agents.js";
import { ReviewReportPackageSchema } from "../../domains/video/src/shared/contracts/qc.js";
import {
  classifyReviewOutcome,
  PlatformVisualReviewIssueCategorySchema,
  ReviewOutcomeClassSchema,
} from "../../platform/contracts/expertSlots.js";
import {
  classifyProviderNodeFailure,
  isUpstreamMissingJobError,
} from "../../platform/core/providerPool.js";
import {
  handleAsyncRoleJobAction,
  PersistedWorkerJobManager,
} from "../../platform/roles/shared/asyncJobs.js";
import { executePlatformRoleTask } from "../../platform/roles/shared/roleKernel.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "af-arch-align-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("Platform kernel, Layer-1/2B, and 4-role alignment closure", () => {
  it("classifies upstream 404/expired jobs as isUpstreamMissing without degrading the provider node", () => {
    for (const err of [
      new Error("HTTP 404: task not found"),
      Object.assign(new Error("missing"), { status: 404 }),
      "job expired on upstream",
    ]) {
      expect(isUpstreamMissingJobError(err)).toBe(true);
      expect(classifyProviderNodeFailure(err)).toMatchObject({
        isUpstreamMissing: true,
        isNodeFailure: false,
        isHardOutage: false,
        isRateLimited: false,
        cooldownMs: 0,
      });
    }
    expect(classifyProviderNodeFailure(new Error("HTTP 503 service unavailable"))).toMatchObject({
      isUpstreamMissing: false,
      isNodeFailure: true,
      isHardOutage: true,
    });
  });

  it("shares VisualReviewIssue categories and ReviewOutcomeClass from platform kernel", () => {
    expect(VisualReviewIssueSchema.shape.category).toBe(PlatformVisualReviewIssueCategorySchema);
    expect(ReviewReportPackageSchema.shape.reviewOutcomeClass.unwrap()).toBe(
      ReviewOutcomeClassSchema,
    );
    expect(classifyReviewOutcome({ deliveryGateStatus: "delivery_approved" })).toBe("approved");
    expect(classifyReviewOutcome({ deliveryGateStatus: "approved_with_role_bypass_warning" })).toBe(
      "approved",
    );
    expect(
      classifyReviewOutcome({
        deliveryGateStatus: "visual_review_failed",
        issues: [{ severity: "blocking", category: "continuity" }],
      }),
    ).toBe("creative_revision");
    expect(
      classifyReviewOutcome({
        deliveryGateStatus: "visual_review_failed",
        issues: [{ severity: "blocking", category: "readability_hud" }],
      }),
    ).toBe("blocking_defect");
    expect(classifyReviewOutcome({ deliveryGateStatus: "tech_qc_failed" })).toBeUndefined();
  });

  it("stops executePlatformRoleTask immediately when AbortSignal is aborted before attempt or retry", async () => {
    const controller = new AbortController();
    controller.abort();
    const executeAttempt = vi.fn();
    const preAborted = await executePlatformRoleTask({
      task: {},
      workerDir: makeTempDir(),
      outputDir: makeTempDir(),
      basePrompt: "Review",
      initialAttachments: [],
      maxRepairAttempts: 2,
      signal: controller.signal,
      executeAttempt,
    });
    expect(preAborted.ok).toBe(false);
    expect(preAborted.attempts).toBe(0);
    expect(preAborted.error).toBe("Role task cancelled.");
    expect(executeAttempt).not.toHaveBeenCalled();

    const midController = new AbortController();
    const midAttempt = vi.fn(async () => {
      midController.abort();
      return { ok: true, rawText: "{}" };
    });
    const abortedMid = await executePlatformRoleTask({
      task: {},
      workerDir: makeTempDir(),
      outputDir: makeTempDir(),
      basePrompt: "Review",
      initialAttachments: [],
      maxRepairAttempts: 2,
      signal: midController.signal,
      executeAttempt: midAttempt,
      validator: {
        validate: () => ({ ok: false, blockingIssues: ["needs repair"] }),
      },
    });
    expect(abortedMid.ok).toBe(false);
    expect(abortedMid.attempts).toBe(1);
    expect(abortedMid.error).toBe("Role task cancelled.");
    expect(midAttempt).toHaveBeenCalledTimes(1);
  });

  it("handles async role job status, wait, and cancel cleanly across domains", async () => {
    const manager = new PersistedWorkerJobManager(makeTempDir());
    const created = manager.createJob({
      projectId: "proj-a",
      domain: "image",
      role: "visual_reviewer",
      executorId: "codex-cli",
    });
    manager.startJob(created, async (signal) => {
      await new Promise<void>((resolve) => {
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
      return { status: "cancelled" };
    });

    await expect(
      handleAsyncRoleJobAction(manager, {
        action: "status",
        domain: "video",
        role: "visual_reviewer",
        jobId: created.jobId,
      }),
    ).rejects.toThrow(/Unknown visual_reviewer job/);

    const status = await handleAsyncRoleJobAction(manager, {
      action: "status",
      domain: "image",
      role: "visual_reviewer",
      projectId: "proj-a",
      jobId: created.jobId,
    });
    expect(status.job?.jobId).toBe(created.jobId);

    const cancelled = await handleAsyncRoleJobAction(manager, {
      action: "cancel",
      domain: "image",
      role: "visual_reviewer",
      projectId: "proj-a",
      jobId: created.jobId,
    });
    expect(cancelled.job?.status).toBe("cancelled");

    const waited = await handleAsyncRoleJobAction(manager, {
      action: "wait",
      domain: "image",
      role: "visual_reviewer",
      projectId: "proj-a",
      jobId: created.jobId,
      timeoutMs: 2_000,
    });
    expect(waited.completed).toBe(true);
  });
});
