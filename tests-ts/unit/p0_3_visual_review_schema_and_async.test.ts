import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { z } from "zod";
import type { MediaHandlerContext } from "../../domains/video/src/mcp/handlers/context.js";
import {
  createRenderAndQcHandlers,
  normalizeVisualReviewPayload,
} from "../../domains/video/src/mcp/handlers/renderAndQcHandlers.js";
import { registerMediaTools } from "../../domains/video/src/mcp/schemas.js";
import {
  QcReportSchema,
  ReviewReportPackageSchema,
  VisualReviewIssueSchema,
  VisualReviewReportSchema,
} from "../../domains/video/src/shared/contracts/index.js";
import { sha256File } from "../../domains/video/src/shared/hash.js";
import { VideoWorkspace } from "../../domains/video/src/shared/workspace.js";
import { QcVerifier } from "../../domains/video/src/video-code/qc.js";
import { ReportBuilder } from "../../domains/video/src/video-code/report.js";
import { PlatformVisualReviewReportSchema } from "../../platform/contracts/index.js";
import { defaultVisualReviewerRolePort } from "../../platform/roles/index.js";
import { PersistedWorkerJobManager } from "../../platform/roles/shared/asyncJobs.js";

const projectId = "review-demo";
const defaults = { projectId, round: 2, contentHash: "a".repeat(64) };
const createdAt = "2026-12-28T00:00:00.000Z";
const issueText = { message: "The look drifts between cuts.", suggestedFix: "Match the look." };
const scorecard = {
  openingHook: 8,
  compositionDepth: 7,
  identityCohesion: 7,
  motionBeatEnergy: 8,
  typographyIntegration: 7,
  lightingFinish: 8,
};
const schemas = new Map<string, z.ZodTypeAny>();
registerMediaTools((name, _description, schema) => schemas.set(name, schema));

const tempDirs: string[] = [];
function makeDataRoot(): string {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "af-review-"));
  tempDirs.push(root);
  return root;
}

function createProject(dataRoot: string) {
  const workspace = new VideoWorkspace(dataRoot);
  const project = workspace.createProject({
    id: projectId,
    name: "Review Demo",
    projectDir: path.join(dataRoot, "projects", projectId),
  });
  return { workspace, project, projectDir: workspace.getProjectPaths(projectId).projectDir };
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("video visual review contracts", () => {
  it.each(["continuity", "style_fidelity", "lighting_material", "motion"])(
    "accepts %s with optional source and scope metadata",
    (category) => {
      const issue = {
        ...issueText,
        shotId: "s1",
        severity: "suggestion",
        category,
        sourceCategory: category.toUpperCase(),
        targetScope: "shot",
      };
      expect(VisualReviewIssueSchema.parse(issue)).toEqual(issue);
    },
  );

  it("preserves categories, project scope, aliases and original category strings", () => {
    const raw = {
      verdict: "changes requested",
      runId: "raw-run",
      affectedTargetIds: [" seal ", "s2"],
      issues: [
        { targetId: "s2", category: "continuity" },
        { targetId: "project", category: "style_fidelity" },
        { shotId: "project", targetId: "seal", category: "geometry_topology" },
        { shotId: "project", category: "custom_grain" },
        { category: " Lighting_Material " },
      ],
    };
    const normalized = normalizeVisualReviewPayload(raw, defaults);
    expect(normalized).toMatchObject({
      ...defaults,
      verdict: "revise",
      rawRunId: "raw-run",
      affectedShotIds: ["seal", "s2"],
      issues: [
        { shotId: "s2", category: "continuity" },
        { shotId: "project", targetScope: "project", category: "style_fidelity" },
        {
          shotId: "project",
          targetScope: "project",
          category: "geometry_topology",
        },
        {
          shotId: "project",
          targetScope: "project",
          category: "other",
          sourceCategory: "custom_grain",
        },
        {
          shotId: "project",
          targetScope: "project",
          category: "lighting_material",
          sourceCategory: " Lighting_Material ",
        },
      ],
    });
    expect(normalizeVisualReviewPayload({ ...raw, rawRunId: "canonical" }, defaults).rawRunId).toBe(
      "canonical",
    );
    expect(normalizeVisualReviewPayload({ reviewRunId: "alias" }, defaults).rawRunId).toBe("alias");
  });

  it("passes top-level clip props through validation for bind_clip to check", () => {
    const clip = {
      action: "bind_clip",
      trimStartSec: 1,
      trimEndSec: 3,
      playbackRate: 1.1,
      muted: false,
      volume: 0.6,
      subclips: [{ startSec: 1, endSec: 3 }],
    };
    expect(schemas.get("media_produce")?.parse(clip)).toEqual(clip);
  });
});

describe("video review report outcome", () => {
  it("classifies the latest review while retaining the delivery gate status and legacy packages", () => {
    const { workspace, project, projectDir } = createProject(makeDataRoot());
    const reportBuilder = new ReportBuilder(workspace);
    const { qcDir } = workspace.getProjectPaths(projectId);
    const evidencePath = path.join(qcDir, "fixture.bin");
    fs.mkdirSync(qcDir, { recursive: true });
    fs.writeFileSync(evidencePath, "fixture for evidence hash verification");
    const { sha256, bytes } = sha256File(evidencePath);
    const contentHash = workspace.computeLiveContentHash(projectId);
    const evidenceRelativePath = "qc/fixture.bin";
    const qcReport = QcReportSchema.parse({
      qcId: "qc-demo",
      projectId,
      projectRevision: project.revision,
      contentHash,
      videoRelativePath: evidenceRelativePath,
      videoSha256: sha256,
      expectedWidth: 320,
      expectedHeight: 320,
      expectedFps: 24,
      expectedDurationSec: 1,
      requireAudio: false,
      probe: {
        durationSec: 1,
        width: 320,
        height: 320,
        fps: 24,
        videoCodec: "h264",
        hasAudio: false,
        fileBytes: bytes,
      },
      blackFrameRatio: 0,
      contactSheetRelativePath: evidenceRelativePath,
      contactSheetSha256: sha256,
      keyframeRelativePaths: [],
      checks: [],
      state: "passed",
      unverifiedItems: [],
      createdAt,
    });
    fs.writeFileSync(path.join(qcDir, "latest.json"), JSON.stringify(qcReport));

    const pending = reportBuilder.buildReport(projectId);
    expect(ReviewReportPackageSchema.parse(pending).reviewOutcomeClass).toBeUndefined();
    expect(pending.deliveryGateStatus).toBe("pending_visual_review");
    const lowScore = { ...scorecard, lightingFinish: 5 };
    const cases = [
      {
        categories: ["layout", "continuity"],
        outcome: "blocking_defect",
        gate: "visual_review_failed",
      },
      {
        categories: ["style_fidelity"],
        outcome: "creative_revision",
        gate: "visual_review_failed",
      },
      {
        categories: [],
        outcome: "creative_revision",
        gate: "visual_review_failed",
        aestheticScorecard: lowScore,
      },
      { categories: [], outcome: "approved", gate: "delivery_approved" },
    ];
    for (const [index, testCase] of cases.entries()) {
      workspace.saveVisualReview(
        projectId,
        VisualReviewReportSchema.parse({
          reviewId: String(index),
          projectId,
          reviewScope: "final",
          contentHash,
          round: index + 1,
          createdAt,
          reviewerExecutor: "test-reviewer",
          verdict: "approve",
          aestheticScorecard: testCase.aestheticScorecard,
          summary: "Review fixture.",
          issues: testCase.categories.map((category) => ({
            ...issueText,
            category,
            severity: "blocking",
            shotId: "project",
          })),
          affectedShotIds: [],
        }),
      );
      const report = reportBuilder.buildReport(projectId);
      expect(ReviewReportPackageSchema.parse(report).reviewOutcomeClass).toBe(testCase.outcome);
      expect(reportBuilder.showReport(projectId).deliveryGateStatus).toBe(testCase.gate);
      expect(
        fs.readFileSync(path.join(projectDir, report.reportMarkdownRelativePath), "utf8"),
      ).toContain(`- Visual review outcome **${testCase.outcome}**`);
    }
    workspace.recordRoleProvenance(projectId, {
      role: "visual_reviewer",
      action: "test review",
      authoredBy: "external_brain",
      bypassSeverity: "unjustified_bypass",
      recordedAt: createdAt,
    });
    expect(reportBuilder.buildReport(projectId)).toMatchObject({
      deliveryGateStatus: "approved_with_role_bypass_warning",
      reviewOutcomeClass: "approved",
    });
    fs.appendFileSync(workspace.getProjectPaths(projectId).storyboardFile, "\n");
    const stale = reportBuilder.showReport(projectId);
    expect(stale.deliveryGateStatus).toBe("stale");
    expect(stale.reviewOutcomeClass).toBeUndefined();
  });
});

describe("async video visual review lifecycle", () => {
  it("auto-submits the normalized review and returns the persisted result from wait and status", async () => {
    const dataRoot = makeDataRoot();
    const { workspace } = createProject(dataRoot);
    const jobManager = new PersistedWorkerJobManager(dataRoot);
    const persistedManager = new PersistedWorkerJobManager(dataRoot);
    const report = PlatformVisualReviewReportSchema.parse({
      reviewId: "platform-review-1",
      domain: "video",
      projectId,
      round: 1,
      reviewerExecutor: "test-reviewer",
      multimodalVerified: true,
      verdict: "revise",
      summary: "Fix the transition and match the shared look.",
      issues: [{ ...issueText, targetId: "project", category: "continuity", severity: "blocking" }],
      affectedTargetIds: ["seal"],
      createdAt,
    });
    const review = vi.spyOn(defaultVisualReviewerRolePort, "review").mockResolvedValue({
      mode: "executed",
      role: "visual_reviewer",
      domain: "video",
      projectId,
      selectedExecutorId: "test-reviewer",
      executorKind: "deterministic_local",
      slotEnabled: true,
      availableExecutorIds: ["test-reviewer"],
      multimodalSupported: true,
      maxConcurrency: 1,
      zeroMcp: true,
      isolatedWorkDir: dataRoot,
      stagedSkillPaths: [],
      mcpConfigPath: "",
      evidenceImagePaths: [],
      report,
    });
    const context = {
      dataRoot,
      repoRoot: process.cwd(),
      workspace,
      qcVerifier: new QcVerifier(workspace),
      jobManager,
    };
    const start = createRenderAndQcHandlers(context as MediaHandlerContext).qc_and_report!;
    const observe = createRenderAndQcHandlers({
      ...context,
      jobManager: persistedManager,
    } as MediaHandlerContext).qc_and_report!;
    const schema = schemas.get("qc_and_report")!;
    const started = await start(schema.parse({ action: "visual_review", projectId, async: true }));
    expect(started.data).toMatchObject({ job: { domain: "video" } });
    const {
      job: { jobId },
    } = started.data as { job: { jobId: string } };
    const waited = await observe(
      schema.parse({ action: "review_wait", jobIds: [jobId], timeoutMs: 2000 }),
    );
    const polled = await observe(schema.parse({ action: "review_status", jobId }));
    expect(review).toHaveBeenCalledWith(
      expect.objectContaining({ evidence: expect.objectContaining({ domain: "video" }) }),
    );
    const savedReview = workspace.listVisualReviews(projectId)[0];
    expect(savedReview).toMatchObject({
      rawRunId: report.reviewId,
      issues: [{ category: "continuity", shotId: "project", targetScope: "project" }],
      affectedShotIds: ["seal"],
    });
    const completedJob = {
      jobId,
      status: "succeeded",
      outputMeta: { result: { savedVisualReview: savedReview } },
    };
    expect(waited.data).toMatchObject({ completed: true, jobs: [completedJob] });
    expect(polled.data).toMatchObject({ job: completedJob });

    const submitted = await start(
      schema.parse({
        action: "submit_review",
        projectId,
        reviewerExecutor: "test-reviewer",
        reviewRunId: "manual-run",
        verdict: "revise",
        affectedTargetIds: ["seal"],
        issues: [{ targetId: "project", category: "style_fidelity" }],
      }),
    );
    expect(submitted.data).toMatchObject({
      rawRunId: "manual-run",
      affectedShotIds: ["seal"],
      issues: [{ shotId: "project", targetScope: "project", category: "style_fidelity" }],
    });
  });

  it("times out waiting, cancels a review, and rejects unrelated jobs and missing project IDs", async () => {
    const jobManager = new PersistedWorkerJobManager(makeDataRoot());
    const jobInput = { projectId, domain: "video", executorId: "test-reviewer" };
    const { jobId } = jobManager.createJob({ ...jobInput, role: "visual_reviewer" });
    const other = jobManager.createJob({ ...jobInput, role: "video_shot_coder" });
    const handler = createRenderAndQcHandlers({ jobManager } as MediaHandlerContext).qc_and_report!;
    const call = (args: Record<string, unknown>) =>
      handler(schemas.get("qc_and_report")!.parse(args));

    expect((await call({ action: "review_wait", jobId, timeoutMs: 1 })).data).toMatchObject({
      completed: false,
      jobs: [{ jobId, status: "queued" }],
    });
    expect((await call({ action: "review_cancel", jobId })).data).toMatchObject({
      job: { jobId, status: "cancelled" },
    });
    expect((await call({ action: "review_wait", jobId })).data).toMatchObject({
      completed: true,
      jobs: [{ jobId, status: "cancelled" }],
    });
    expect((await call({ action: "review_status", projectId })).data).toMatchObject({
      jobs: [{ jobId }],
    });
    await expect(call({ action: "review_cancel", jobId: other.jobId })).rejects.toThrow(
      "Unknown visual review job",
    );
    expect(jobManager.getJob(other.jobId)?.status).toBe("queued");
    await expect(call({ action: "build_report" })).rejects.toThrow("requires a projectId");
  });
});
