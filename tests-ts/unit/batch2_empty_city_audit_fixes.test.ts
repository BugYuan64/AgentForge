import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRenderAndQcHandlers } from "../../domains/video/src/mcp/handlers/renderAndQcHandlers.js";
import { createTimelineHandlers } from "../../domains/video/src/mcp/handlers/timelineHandlers.js";
import { VideoClipPropsSchema } from "../../domains/video/src/shared/contracts/templates.js";
import { VideoWorkspace } from "../../domains/video/src/shared/workspace.js";
import { QcVerifier } from "../../domains/video/src/video-code/qc.js";
import {
  computeAudioSilenceGain,
  computeFrameEnvelopeOpacity,
  computeLetterboxBarPx,
  computePanCropTransform,
} from "../../domains/video/src/video-code/remotion/primitives/cinemaPost.js";
import { runKeyframeVisualCriticGate } from "../../domains/video/src/video-diffusion/criticGate.js";
import {
  createHttpApiVideoProviderModule,
  evaluateQueueStall,
} from "../../domains/video/src/video-diffusion/httpVideoProvider.js";
import { DiffusionJobLedger } from "../../domains/video/src/video-diffusion/jobLedger.js";
import { routeShotVisualDriver } from "../../domains/video/src/video-diffusion/videoGenProviders.js";
import { buildAgyStdinPayload } from "../../platform/executors/builtin/agyCli.js";
import { resolveImageRequestResolution } from "../../resources/src/imageProviders/resolution.js";

const tmpDirs: string[] = [];

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.unstubAllGlobals();
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Batch 2 P1 audit fixes (empty-city / 低云过境)", () => {
  it("P1-1: caches keyframe critic results by anchor SHA + bible + prompt and honors cachedOnly", async () => {
    const dataRoot = makeTmpDir("af-b2-crit-data-");
    const projectDir = makeTmpDir("af-b2-crit-proj-");
    const ws = new VideoWorkspace(dataRoot);
    const project = ws.createProject({ id: "b2-critic-cache", name: "Critic Cache", projectDir });
    const anchorPath = path.join(projectDir, "anchor.png");
    fs.writeFileSync(anchorPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

    let execCount = 0;
    const executorOverride = {
      id: "mock-critic",
      kind: "claude_cli",
      supportsMultimodal: true,
      async execute() {
        execCount += 1;
        return {
          ok: true,
          output: {
            verdict: "approve",
            summary: "Clean anchor",
            issues: [],
            affectedTargetIds: [],
          },
        };
      },
    };

    const common = {
      repoRoot: path.resolve("."),
      dataRoot,
      workspace: ws,
      projectId: project.id,
      projectDir,
      readLegacyConfig: () => ({}) as never,
      shotId: "s01",
      prompt: "Overcast riverside building",
      anchorPaths: [anchorPath],
      keyShotReasons: ["opening" as const],
      executorOverride: executorOverride as never,
    };

    const first = await runKeyframeVisualCriticGate(common);
    expect(first.status).toBe("executed");
    expect(first.cacheHit).toBe(false);
    expect(first.reviewId).toBeTruthy();
    expect(execCount).toBe(1);

    const second = await runKeyframeVisualCriticGate(common);
    expect(second.status).toBe("executed");
    expect(second.cacheHit).toBe(true);
    expect(second.reviewId).toBe(first.reviewId);
    expect(execCount).toBe(1);

    const uncached = await runKeyframeVisualCriticGate({
      ...common,
      prompt: "Different prompt text",
      cachedOnly: true,
    });
    expect(uncached.status).toBe("skipped_disabled");
    expect(uncached.skippedReason).toMatch(/cached_only/);
    expect(execCount).toBe(1);
  });

  it("P1-2: isolates review round counters by reviewScope on submit_review", async () => {
    const dataRoot = makeTmpDir("af-b2-rnd-data-");
    const projectDir = makeTmpDir("af-b2-rnd-proj-");
    const ws = new VideoWorkspace(dataRoot);
    const project = ws.createProject({ id: "b2-round-scope", name: "Round Scope", projectDir });
    const now = new Date().toISOString();
    for (let i = 1; i <= 6; i++) {
      ws.saveVisualReview(project.id, {
        reviewId: `kf_${i}`,
        projectId: project.id,
        reviewScope: "keyframe",
        targetId: `s0${i}`,
        round: i,
        reviewerExecutor: "agy-cli",
        contentHash: ws.computeLiveContentHash(project.id),
        verdict: "approve",
        summary: "ok",
        issues: [],
        affectedShotIds: [],
        createdAt: now,
      });
    }
    const handlers = createRenderAndQcHandlers({
      repoRoot: path.resolve("."),
      dataRoot,
      workspace: ws,
      readLegacyConfig: () => ({ roles: { visualReviewer: { enabled: false } } }),
    } as never);
    const r1 = (await handlers.qc_and_report!({
      action: "submit_review",
      projectId: project.id,
      reviewScope: "final",
      reviewerExecutor: "external_brain",
      selfReviewReason: "test final scope",
      verdict: "approve",
      summary: "Final v1",
      issues: [],
    })) as { data: { round: number } };
    expect(r1.data.round).toBe(1);
    const r2 = (await handlers.qc_and_report!({
      action: "submit_review",
      projectId: project.id,
      reviewScope: "final",
      reviewerExecutor: "external_brain",
      selfReviewReason: "test final scope",
      verdict: "approve",
      summary: "Final v2",
      issues: [],
    })) as { data: { round: number } };
    expect(r2.data.round).toBe(2);
  });

  it("P1-3: detects queued stall in pollStatus even when upstream reports queue_elapsed=0", async () => {
    const submittedAtMs = Date.now() - 600_000;
    const stall = evaluateQueueStall({
      status: "queued",
      submittedAtMs,
      upstreamQueueElapsedSec: 0,
      queueTimeoutSec: 480,
    });
    expect(stall.stalled).toBe(true);
    expect(stall.queueElapsedSec).toBeGreaterThanOrEqual(599);

    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ id: "job-1", status: "queued", queue_elapsed: 0 }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
      ),
    );
    const mod = createHttpApiVideoProviderModule();
    await expect(
      mod.pollStatus!(
        {
          id: "muse-video2",
          name: "Muse",
          kind: "http_api",
          enabled: true,
          isDefault: true,
          modes: ["i2v"],
          baseUrlEnv: "TEST_MUSE_BASE_URL",
          apiKeyEnv: "TEST_MUSE_API_KEY",
          defaultModel: "muse-video2",
          timeoutSec: 600,
          queueStallTimeoutSec: 480,
        } as never,
        "job-1",
        { TEST_MUSE_BASE_URL: "https://example.invalid/v1", TEST_MUSE_API_KEY: "test-key" },
        undefined,
        { submittedAtMs },
      ),
    ).rejects.toThrow(/UPSTREAM_QUEUE_STALLED/);
  });

  it("P1-5: keeps approve_draft strict on final stage and adds approve_final with waiver accountability", () => {
    const diffDir = makeTmpDir("af-b2-ledger-");
    const ledger = new DiffusionJobLedger(diffDir);
    const now = new Date().toISOString();
    ledger.upsert({
      jobId: "diff_final_1",
      providerId: "muse-video2",
      mode: "i2v",
      stage: "final",
      resolution: "1080p",
      promptHash: "abc",
      refHashes: {},
      cacheKey: "ck1",
      status: "completed",
      verifySummary: {
        passed: false,
        blockingIssues: ["Clip height 720px is below required 972px"],
        warnings: [],
        checkedAt: now,
      },
      createdAt: now,
      updatedAt: now,
    });
    expect(() => ledger.updateDraftVerdict("diff_final_1", "approved")).toThrow(/not a draft/);
    expect(() =>
      ledger.updateFinalApproval("diff_final_1", {
        verdict: "approved",
        visualReviewRef: { reviewId: "rev_ok" },
      }),
    ).toThrow(/waiverReason/);
    expect(() =>
      ledger.updateFinalApproval("diff_final_1", {
        verdict: "approved",
        waiverReason: "Salvaged 3.2s trim",
        visualReviewRef: { reviewId: "rev_ok" },
      }),
    ).toThrow(/userApproved=true/);
    const approved = ledger.updateFinalApproval("diff_final_1", {
      verdict: "approved",
      waiverReason: "Salvaged 3.2s trim",
      userApproved: true,
      visualReviewRef: { reviewId: "rev_ok" },
    });
    expect(approved.finalVerdict).toBe("approved");
    expect(approved.finalWaiverReason).toBe("Salvaged 3.2s trim");
  });

  it("P1-6: routes short subclip_burst cuts via masterPlan duration", () => {
    const route = routeShotVisualDriver(
      {
        id: "s02_shirt_freeze",
        visualDriver: "diffusion_i2v",
        durationSec: 1.5,
        references: [],
      },
      [
        {
          id: "muse-video2",
          name: "Muse",
          kind: "http_api",
          enabled: true,
          isDefault: true,
          modes: ["t2v", "i2v"],
          durationRangeSec: [4, 16],
          supportsNativeAudio: true,
          supportsLastFrameDataUrl: false,
          promptCharLimit: 8000,
          negativeCharLimit: 2000,
          timeoutSec: 600,
        } as never,
      ],
      { masterId: "m02", durationSec: 6, mode: "i2v", providerId: "muse-video2" },
    );
    expect(route.resolvedDriver).toBe("diffusion_i2v");
    expect(route.executionMode).toBe("subclip_burst");
    expect(route.masterGroupId).toBe("m02");
  });

  it("P1-7: provides declarative diffusion_cinema post-composite props and pure math helpers", () => {
    const parsed = VideoClipPropsSchema.parse({
      videoAssetId: "clip-s08",
      letterboxAspect: "2.39:1",
      timecodeStamp: { text: "17:42 · 江边老楼 · 阴" },
      endTitleCard: { title: "低云过境", subtitle: "17:44 · 江边老楼 · 阴", holdToEnd: true },
      filmGrainOpacity: 0.04,
      panCrop: { scale: 1.55, startXY: [210, 295], endXY: [265, 288] },
      audioSilenceWindow: [0.6, 2.8],
      silenceFadeSec: 0.22,
    });
    expect(parsed.letterboxAspect).toBe("2.39:1");
    expect(computeLetterboxBarPx(1920, 1080, "2.39:1")).toBe(138);
    expect(computeAudioSilenceGain(30, 30, 0.8, false, [0.6, 2.8], 0.22)).toBe(0);
    expect(computeAudioSilenceGain(3, 30, 0.8, false, [0.6, 2.8], 0.22)).toBeCloseTo(0.8, 4);
    expect(computePanCropTransform(0, 300, 138, parsed.panCrop)).toContain("scale(1.5500)");
    expect(computeFrameEnvelopeOpacity(299, 300, 0.95, 96, 138, 220, 260, true)).toBeCloseTo(
      0.95,
      4,
    );
  });

  it("P1-8 & P1-9: warns agy read-only sandbox against shell and recognizes muse backup node profiles", () => {
    const workDir = makeTmpDir("af-b2-agy-");
    fs.writeFileSync(path.join(workDir, "TASK_BRIEF.md"), "brief");
    fs.mkdirSync(path.join(workDir, "context"));
    const payload = JSON.parse(buildAgyStdinPayload("Evaluate", [], "read-only", workDir)) as {
      message: { content: string };
    };
    expect(payload.message.content).toMatch(/do NOT call run_command/);
    expect(payload.message.content).toContain("TASK_BRIEF.md");
    expect(payload.message.content).toContain("context/");

    const backupMuse = {
      id: "muse-image-b",
      kind: "openai_compatible_image" as const,
      defaultModel: "muse/muse-image-2.0",
    };
    const verbatim = resolveImageRequestResolution(backupMuse, { width: 1920, height: 1080 });
    expect(verbatim.size).toBe("1920x1080");
    expect(verbatim.recommendedProfileSize).toBe("2048x1152");
    expect(verbatim.warning).toMatch(/2048x1152/);

    const snapped = resolveImageRequestResolution(backupMuse, {
      width: 1920,
      height: 1080,
      snapToProfile: true,
    });
    expect(snapped.size).toBe("2048x1152");
    expect(snapped.snappedFrom).toBe("1920x1080");
  });

  it("P1-4: tracks nativeWidth/nativeHeight on import and catches upscaled 720p->1080p in source_resolution_fidelity", async () => {
    const dataRoot = makeTmpDir("af-b2-res-data-");
    const projectDir = makeTmpDir("af-b2-res-proj-");
    const ws = new VideoWorkspace(dataRoot);
    const project = ws.createProject({
      id: "b2-upscale-qc",
      name: "Upscale QC",
      fps: 30,
      projectDir,
    });
    const fake1080 = path.join(projectDir, "upscaled_1080.mp4");
    const gen = spawnSync(
      "ffmpeg",
      [
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        "color=c=gray:s=1920x1080:r=30:d=0.5",
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        fake1080,
      ],
      { windowsHide: true },
    );
    expect(gen.status).toBe(0);
    const timelineHandlers = createTimelineHandlers({
      repoRoot: path.resolve("."),
      dataRoot,
      workspace: ws,
      readLegacyConfig: () => ({ videoProviders: [], audioTools: [] }),
    } as never);
    const imported = (await timelineHandlers.asset_manage!({
      action: "import",
      projectId: project.id,
      kind: "video",
      sourcePath: fake1080,
      assetId: "clip-upscaled",
      nativeWidth: 1280,
      nativeHeight: 720,
      detail: "summary",
    })) as {
      data: {
        asset: {
          width?: number;
          height?: number;
          nativeWidth?: number;
          nativeHeight?: number;
          upscaledFromResolution?: string;
        };
      };
    };
    expect(imported.data.asset.width).toBe(1920);
    expect(imported.data.asset.height).toBe(1080);
    expect(imported.data.asset.nativeWidth).toBe(1280);
    expect(imported.data.asset.nativeHeight).toBe(720);
    expect(imported.data.asset.upscaledFromResolution).toBe("1280x720");

    ws.updateStoryboard(project.id, {
      ...ws.loadProject(project.id).storyboard,
      width: 1920,
      height: 1080,
      shots: [
        {
          id: "s01",
          title: "Upscaled shot",
          durationInFrames: 15,
          transition: "cut",
          kind: "template",
          componentId: "video_clip",
          props: { videoAssetId: "clip-upscaled" },
        },
      ],
    });
    const qc = new QcVerifier(ws).verifyProject(project.id, {
      videoPath: fake1080,
      sampleMode: "per_shot",
      strictDelivery: false,
    });
    const resCheck = qc.checks.find((check) => check.id === "source_resolution_fidelity");
    expect(resCheck?.passed).toBe(false);
    expect(resCheck?.actual).toContain("1280×720");
    expect(resCheck?.actual).toContain("native before upscale to 1920×1080");
  });
});
