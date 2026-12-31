import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ImageDefaultsStore, ImageJobLedger } from "../../domains/image/src/imageJobLedger.js";
import {
  ImageWorkspace,
  withWriteLock,
  withWriteLockAsync,
} from "../../domains/image/src/imageWorkspace.js";
import { generateImageWithProvider } from "../../domains/image/src/providers/imageGen.js";
import { imageReviewProfile } from "../../domains/image/src/roleProfiles.js";
import {
  VisualReviewIssueSchema,
  VisualReviewReportSchema,
} from "../../domains/video/src/shared/contracts/agents.js";
import {
  resolveEffectiveDiffusionParams,
  withDiffusionProviderFallback,
} from "../../domains/video/src/video-diffusion/diffusionDefaults.js";
import {
  PlatformImageScorecardSchema,
  PlatformVisualReviewReportSchema,
} from "../../platform/contracts/expertSlots.js";
import {
  pngHasAlpha,
  prepareVisionAttachment,
} from "../../platform/roles/shared/imageAttachmentPrep.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeMinimalPng(filePath: string, colorType: 2 | 6, extraPadBytes = 0): void {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(2, 0);
  ihdrData.writeUInt32BE(2, 4);
  ihdrData[8] = 8; // bit depth
  ihdrData[9] = colorType; // 2=RGB opaque, 6=RGBA alpha
  const ihdr = Buffer.concat([
    Buffer.from([0, 0, 0, 13]),
    Buffer.from("IHDR"),
    ihdrData,
    Buffer.alloc(4), // dummy CRC
  ]);
  const idatPayload = Buffer.alloc(Math.max(16, extraPadBytes), 0x42);
  const idatLen = Buffer.alloc(4);
  idatLen.writeUInt32BE(idatPayload.length, 0);
  const idat = Buffer.concat([idatLen, Buffer.from("IDAT"), idatPayload, Buffer.alloc(4)]);
  const iend = Buffer.concat([Buffer.alloc(4), Buffer.from("IEND"), Buffer.alloc(4)]);
  fs.writeFileSync(filePath, Buffer.concat([signature, ihdr, idat, iend]));
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("P0/P1/P2 audit closure regressions", () => {
  it("P0-1: detects PNG alpha and never flattens oversized transparent PNGs to JPEG", () => {
    const dir = makeTempDir("af-alpha-");
    const rgbaPath = path.join(dir, "cutout.png");
    const rgbPath = path.join(dir, "opaque.png");
    makeMinimalPng(rgbaPath, 6, 220 * 1024);
    makeMinimalPng(rgbPath, 2, 16);

    expect(pngHasAlpha(rgbaPath)).toBe(true);
    expect(pngHasAlpha(rgbPath)).toBe(false);

    const prepared = prepareVisionAttachment(rgbaPath, {
      stagingDir: path.join(dir, "staged"),
      maxBytesWithoutReencode: 64 * 1024,
      preserveAlpha: true,
    });
    expect(path.extname(prepared.preparedPath).toLowerCase()).toBe(".png");
    expect(fs.existsSync(prepared.preparedPath)).toBe(true);
  });

  it("P0-2: rejects multi-reference calls against single_edit provider unless fallback or allowDropExcessRefs is set", async () => {
    const dir = makeTempDir("af-ref-cap-");
    const ref1 = path.join(dir, "r1.png");
    const ref2 = path.join(dir, "r2.png");
    makeMinimalPng(ref1, 2);
    makeMinimalPng(ref2, 2);

    await expect(
      generateImageWithProvider(
        [
          {
            id: "muse-image",
            name: "Muse Image",
            kind: "openai_compatible_image",
            enabled: true,
            isDefault: true,
            referenceMode: "single_edit",
            maxReferenceImages: 1,
            supportsReferenceImages: true,
            apiKeyEnv: "MUSE_TEST_KEY",
            baseUrl: "https://example.invalid/v1",
            defaultModel: "muse-image",
          } as never,
        ],
        {
          projectId: "proj-ref-cap",
          prompt: "Test multi-ref guard",
          width: 1024,
          height: 1024,
          outputPath: path.join(dir, "out.png"),
          providerId: "muse-image",
          allowFallback: false,
          references: [
            { sourcePath: ref1, role: "style_reference" },
            { sourcePath: ref2, role: "identity_truth" },
          ],
        },
        { env: { MUSE_TEST_KEY: "test-placeholder-key" } },
      ),
    ).rejects.toThrow(/at most 1 reference/i);
  });

  it("P0-3b/c: enforces 5-axis imageScorecard for approvals and strict deliveryGateStatus whitelist", async () => {
    const evidence = {
      domain: "image" as const,
      projectId: "proj-gate",
      round: 1,
      qcPassed: true,
      evidenceImages: [],
      styleFidelityChecks: [],
      previousIssues: [],
    };
    const baseReport = PlatformVisualReviewReportSchema.parse({
      reviewId: "rev-1",
      domain: "image",
      projectId: "proj-gate",
      round: 1,
      reviewerExecutor: "codex-cli",
      multimodalVerified: true,
      verdict: "approve",
      summary: "Looks fine",
      issues: [],
      affectedTargetIds: [],
      evidenceImagePaths: [],
      createdAt: new Date().toISOString(),
    });
    const downgraded = imageReviewProfile.evaluateDomainVerdict!(baseReport, evidence);
    expect(downgraded.verdict).toBe("revise");
    expect(downgraded.issues.some((i) => i.severity === "blocking")).toBe(true);

    const invalidCheck = await imageReviewProfile.validateReport!({
      report: baseReport,
      rawBody: { verdict: "approve" },
      evidence,
      stagedAttachments: [],
    });
    expect(invalidCheck.ok).toBe(false);

    const validCard = PlatformImageScorecardSchema.parse({
      framingAspect: 8,
      typographyAccuracy: 9,
      materialLighting: 8,
      seriesContinuity: 8,
      cutoutCleanliness: 9,
    });
    const dataRoot = makeTempDir("af-ws-gate-");
    const repoRoot = makeTempDir("af-repo-gate-");
    const projectDir = path.join(dataRoot, "proj-gate");
    const ws = new ImageWorkspace(dataRoot, repoRoot);
    ws.createProject({
      projectId: "proj-gate",
      title: "Gate Test",
      projectDir,
      width: 1024,
      height: 1024,
    });
    ws.saveReview("proj-gate", { verdict: "arbitrary_custom_status" });
    expect(ws.buildProjectReport("proj-gate").report.deliveryGateStatus).toBe(
      "visual_review_failed",
    );
    ws.saveReview("proj-gate", { verdict: "pending" });
    expect(ws.buildProjectReport("proj-gate").report.deliveryGateStatus).toBe(
      "pending_visual_review",
    );
    ws.saveQcReport("proj-gate", {
      qcId: "qc-gate-pass",
      projectId: "proj-gate",
      passed: true,
      assetChecks: [],
      blockingIssues: [],
      warnings: [],
      checkedAt: new Date().toISOString(),
    });
    ws.saveReview("proj-gate", { verdict: "approve", imageScorecard: validCard });
    expect(ws.buildProjectReport("proj-gate").report.deliveryGateStatus).toBe("delivery_approved");
  });

  it("P0-4: recovers stale write locks and serializes concurrent async lock holders", async () => {
    const dir = makeTempDir("af-lock-");
    const lockFile = ".image-project.lock";
    const lockPath = path.join(dir, lockFile);
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 99999999, createdAtMs: Date.now() - 60_000 }));

    const result = withWriteLock(dir, lockFile, () => "recovered");
    expect(result).toBe("recovered");
    expect(fs.existsSync(lockPath)).toBe(false);

    const order: string[] = [];
    await Promise.all([
      withWriteLockAsync(dir, lockFile, async () => {
        order.push("start-1");
        await new Promise((r) => setTimeout(r, 25));
        order.push("end-1");
      }),
      withWriteLockAsync(dir, lockFile, async () => {
        order.push("start-2");
        await new Promise((r) => setTimeout(r, 10));
        order.push("end-2");
      }),
    ]);
    expect(order[0] === "start-1" ? order[1] === "end-1" : order[1] === "end-2").toBe(true);
  });

  it("P1-7: accepts 1800-char visual review summary, message, and suggestedFix end to end", () => {
    const longText = "详".repeat(1800);
    expect(() =>
      VisualReviewIssueSchema.parse({
        shotId: "m04",
        severity: "blocking",
        category: "other",
        message: longText,
        suggestedFix: longText,
      }),
    ).not.toThrow();
    expect(() =>
      VisualReviewReportSchema.parse({
        reviewId: "rev-long",
        projectId: "proj-long",
        round: 1,
        reviewerExecutor: "claude-cli",
        contentHash: "a".repeat(64),
        verdict: "revise",
        summary: longText,
        issues: [],
        affectedShotIds: ["m04"],
        createdAt: new Date().toISOString(),
      }),
    ).not.toThrow();
  });

  it("P1-9b: isolates ImageDefaultsStore records per projectId without leaking across projects", () => {
    const dataRoot = makeTempDir("af-defaults-");
    const store = new ImageDefaultsStore(dataRoot);
    store.write(
      { providerId: "muse-image", model: "muse-image", width: 2048, height: 1152 },
      {
        projectId: "proj-a",
      },
    );
    expect(store.read("proj-a")?.providerId).toBe("muse-image");
    expect(store.read("proj-b")).toBeUndefined();
    expect(store.read()).toBeUndefined();
    store.write({ providerId: "agy-image", width: 1024, height: 1024 });
    expect(store.read()?.providerId).toBe("agy-image");
    expect(store.read("proj-a")?.providerId).toBe("muse-image");
  });

  it("P1-12b: prevents cross-provider stale model bleed on failover", () => {
    const now = new Date().toISOString();
    const fallbackProvider = {
      id: "kling-cli",
      name: "Kling CLI",
      kind: "cli_agent" as const,
      enabled: true,
      isDefault: false,
      optional: true as const,
      protocolVersion: "videocreator.video.v1" as const,
      notes: "test fixture",
      timeoutSec: 300,
      modes: ["i2v" as const],
      defaultModel: "kling-v2-6",
      supportedResolutions: ["1080p" as const],
      defaultFinalResolution: "1080p" as const,
    };
    const resolved = withDiffusionProviderFallback("kling-cli", () =>
      resolveEffectiveDiffusionParams({
        provider: fallbackProvider as never,
        defaults: {
          schemaVersion: 1,
          revision: 1,
          activeVideoProviderId: "muse-video2",
          imageProviders: {},
          videoProviders: {
            "muse-video2": {
              params: { model: "muse-video2", workflowId: "wf-muse" },
              updatedAt: now,
              fieldMeta: {},
            },
          },
          updatedAt: now,
        },
        explicit: undefined,
        shot: { providerId: "muse-video2", model: "muse-video2", workflowId: "wf-muse" },
        availableRefRoles: ["first_frame"],
      }),
    );
    expect(resolved.effective.model).toBe("kling-v2-6");
    expect(resolved.effective.workflowId).toBeUndefined();
  });

  it("P2-11f: rejects ambiguous delegated import when multiple delegated_pending jobs match promptHash", () => {
    const projectDir = makeTempDir("af-ledger-");
    const ledger = new ImageJobLedger();
    ledger.createJob(projectDir, {
      jobId: "ijob-1",
      projectId: "proj-amb",
      providerId: "external-brain-image-gen",
      fallbackTrail: [],
      status: "delegated_pending",
      promptHash: "b".repeat(64),
      width: 1024,
      height: 1024,
      fitMode: "preserve",
      cacheKey: "c".repeat(64),
    });
    ledger.createJob(projectDir, {
      jobId: "ijob-2",
      projectId: "proj-amb",
      providerId: "external-brain-image-gen",
      fallbackTrail: [],
      status: "delegated_pending",
      promptHash: "b".repeat(64),
      width: 1024,
      height: 1024,
      fitMode: "preserve",
      cacheKey: "d".repeat(64),
    });

    expect(() =>
      ledger.reconcileDelegatedImport(projectDir, "proj-amb", {
        promptHash: "b".repeat(64),
        assetId: "asset-1",
        outputPath: path.join(projectDir, "out.png"),
        sha256: "e".repeat(64),
      }),
    ).toThrow(/ambiguous/i);
  });
});
