import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMediaMcpServer } from "../../domains/video/src/mcp/server.js";
import {
  PluginRegistryConfigSchema,
  StoryboardSchema,
  VideoClipPropsSchema,
} from "../../domains/video/src/shared/contracts/index.js";
import { sha256File } from "../../domains/video/src/shared/hash.js";
import { extractVideoFrameAsset } from "../../domains/video/src/shared/mediaEdit.js";
import { resolveRuntimeToolCommand } from "../../domains/video/src/shared/pluginRegistry.js";
import { VideoWorkspace } from "../../domains/video/src/shared/workspace.js";
import { cleanupProjectBuild } from "../../domains/video/src/video-code/cleanup.js";
import { validateCustomShotSource } from "../../domains/video/src/video-code/customShotSandbox.js";
import { probeMedia, QcVerifier } from "../../domains/video/src/video-code/qc.js";
import {
  assertVerifiedPreviewReceipt,
  buildMuxAudioArgs,
  collectAudioClips,
  VideoRenderer,
  writeVerifiedPreviewReceipt,
} from "../../domains/video/src/video-code/renderer.js";
import { ReportBuilder } from "../../domains/video/src/video-code/report.js";
import { VideoDomainAdapter } from "../../domains/video/src/video-code/videoAdapter.js";
import { VideoDomainWorkspaceHandler } from "../../domains/video/src/video-code/videoWorkspace.js";
import {
  resolveTargetVideoProvider,
  stageDiffusionReferences,
} from "../../domains/video/src/video-diffusion/diffusionService.js";
import {
  computeDiffusionCacheKey,
  DiffusionJobLedger,
  hashText,
} from "../../domains/video/src/video-diffusion/jobLedger.js";
import { VideoDiffusionDomainAdapter } from "../../domains/video/src/video-diffusion/videoDiffusionAdapter.js";
import {
  BUILT_IN_VIDEO_PROVIDER_TEMPLATES,
  VIDEO_DIFFUSION_CAPABILITY,
} from "../../domains/video/src/video-diffusion/videoGenProviders.js";
import {
  buildKlingCliArgs,
  createDefaultVideoGenProviderRegistry,
  parseKlingCliResponse,
  queryKlingTaskStatus,
  VideoGenExecutionError,
} from "../../domains/video/src/video-diffusion/videoGenRegistry.js";
import { CreationProjectSchema, PlanTaskRecordSchema } from "../../platform/contracts/index.js";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const tempDirs: string[] = [];

function makeTempDir(prefix = "af-ab-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeMinimalMp4Bytes(): Buffer {
  return Buffer.from("\x00\x00\x00\x18ftypisom\x00\x00\x02\x00isommp41", "binary");
}

function makeRealMp4(outputPath: string, durationSec = 1.2): void {
  const ffmpeg = resolveRuntimeToolCommand("ffmpeg", "ffmpeg");
  execFileSync(
    ffmpeg,
    [
      "-y",
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      `testsrc=duration=${durationSec}:size=320x240:rate=15`,
      "-f",
      "lavfi",
      "-i",
      `anullsrc=r=48000:cl=stereo:d=${durationSec}`,
      "-shortest",
      "-pix_fmt",
      "yuv420p",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-c:a",
      "aac",
      outputPath,
    ],
    { windowsHide: true },
  );
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Phase A — Diffusion ledger locking, revision, gates & cache key", () => {
  it("tracks monotonic revision, enforces verifySummary before approve_draft, protects cancelled on poll, and reconciles stale running jobs", () => {
    const dir = makeTempDir("af-ab-ledger-");
    const ledger = new DiffusionJobLedger(dir);
    const clipPath = path.join(dir, "d1.mp4");
    fs.writeFileSync(clipPath, makeMinimalMp4Bytes());
    const now = new Date().toISOString();
    const staleIso = new Date(Date.now() - 60 * 60_000).toISOString();

    ledger.upsert({
      jobId: "draft-a",
      providerId: "kling-cli",
      mode: "i2v",
      stage: "draft",
      promptHash: hashText("lantern"),
      refHashes: {},
      cacheKey: "k1",
      outputPath: clipPath,
      status: "completed",
      draftVerdict: "pending",
      createdAt: now,
      updatedAt: now,
    });
    expect(ledger.read().revision).toBe(1);

    // Must block approval before clip verification passes
    expect(() => ledger.updateDraftVerdict("draft-a", "approved", "looks ok")).toThrow(
      /clip verification/,
    );

    ledger.attachVerifyReport("draft-a", {
      passed: true,
      blockingIssues: [],
      warnings: [],
      checkedAt: now,
    });
    const approved = ledger.updateDraftVerdict("draft-a", "approved", "clean", {
      reviewId: "rev-1",
      stripSha256: "a".repeat(64),
    });
    expect(approved.draftVerdict).toBe("approved");
    expect(approved.visualReviewRef?.reviewId).toBe("rev-1");

    // Cancelled status must not be overwritten by poll updates
    ledger.markCancelled("draft-a", "User cancelled");
    const pollRes = ledger.updateFromPoll("draft-a", {
      status: "completed",
      outputPath: clipPath,
    });
    expect(pollRes.skippedBecauseCancelled).toBe(true);
    expect(pollRes.job.status).toBe("cancelled");

    // Stale running job reconciles to failed while fresh running job survives
    ledger.upsert({
      jobId: "stale-run",
      providerId: "kling-cli",
      mode: "i2v",
      stage: "draft",
      promptHash: hashText("stale"),
      refHashes: {},
      cacheKey: "k2",
      status: "running",
      createdAt: staleIso,
      updatedAt: staleIso,
    });
    ledger.upsert({
      jobId: "fresh-run",
      providerId: "kling-cli",
      mode: "i2v",
      stage: "draft",
      promptHash: hashText("fresh"),
      refHashes: {},
      cacheKey: "k3",
      status: "running",
      createdAt: now,
      updatedAt: now,
    });
    const reconciled = ledger.reconcileStaleRunningJobs({ maxAgeMs: 10 * 60_000 });
    expect(reconciled.map((j) => j.jobId)).toEqual(["stale-run"]);
    expect(ledger.get("stale-run")?.status).toBe("failed");
    expect(ledger.get("fresh-run")?.status).toBe("running");
  });

  it("distinguishes referenceUrls and generateAudio in cache keys while normalizing order and draftOnly", () => {
    const base = {
      providerId: "kling-cli",
      mode: "i2v",
      stage: "draft" as const,
      prompt: "misty mountains",
      refHashes: {},
    };
    const k1 = computeDiffusionCacheKey({ ...base, generateAudio: false });
    const k2 = computeDiffusionCacheKey({ ...base, generateAudio: true });
    expect(k1).not.toBe(k2);

    const kUrlA = computeDiffusionCacheKey({
      ...base,
      referenceUrls: [
        { role: "last_frame", url: "https://example.com/b.png" },
        { role: "first_frame", url: "https://example.com/a.png" },
      ],
    });
    const kUrlB = computeDiffusionCacheKey({
      ...base,
      referenceUrls: [
        { role: "first_frame", url: "https://example.com/a.png" },
        { role: "last_frame", url: "https://example.com/b.png" },
      ],
    });
    const kUrlC = computeDiffusionCacheKey({
      ...base,
      referenceUrls: [{ role: "first_frame", url: "https://example.com/different.png" }],
    });
    expect(kUrlA).toBe(kUrlB);
    expect(kUrlA).not.toBe(kUrlC);
    expect(computeDiffusionCacheKey(base)).toBe(
      computeDiffusionCacheKey({ ...base, draftOnly: true }),
    );
  });
});

describe("Phase A — Shared diffusionService, registry & adapter hardening", () => {
  it("validates durationRangeSec, supportedResolutions, and supportsDraftToFinal for explicit providerId", () => {
    const kling = {
      ...BUILT_IN_VIDEO_PROVIDER_TEMPLATES.find((p) => p.id === "kling-cli")!,
      enabled: true,
      durationRangeSec: [3, 10] as [number, number],
      supportedResolutions: ["480p", "720p", "1080p"] as Array<"480p" | "720p" | "1080p">,
      supportsDraftToFinal: false,
    };
    expect(() =>
      resolveTargetVideoProvider([kling], "kling-cli", "i2v", { durationSec: 20 }),
    ).toThrow(/durationSec=20/);
    expect(() =>
      resolveTargetVideoProvider([kling], "kling-cli", "i2v", { resolution: "4k" }),
    ).toThrow(/resolution '4k'/);
    expect(() =>
      resolveTargetVideoProvider([kling], "kling-cli", "i2v", { requiresDraftToFinal: true }),
    ).toThrow(/draft_to_final_video/);
  });

  it("avoids staging basename collisions and blocks multi-tile sheets as frame references", () => {
    const dir = makeTempDir("af-ab-stage-");
    const aDir = path.join(dir, "a");
    const bDir = path.join(dir, "b");
    const inputsDir = path.join(dir, "inputs");
    fs.mkdirSync(aDir, { recursive: true });
    fs.mkdirSync(bDir, { recursive: true });
    const fileA = path.join(aDir, "frame.png");
    const fileB = path.join(bDir, "frame.png");
    fs.writeFileSync(fileA, "frame-A");
    fs.writeFileSync(fileB, "frame-B");

    const staged = stageDiffusionReferences(
      { first_frame: fileA, last_frame: fileB },
      inputsDir,
      () => `art-${Math.random().toString(36).slice(2, 8)}`,
    );
    expect(staged.inputArtifacts.first_frame?.stagedInputPath).not.toBe(
      staged.inputArtifacts.last_frame?.stagedInputPath,
    );
    expect(fs.readFileSync(staged.inputArtifacts.first_frame!.stagedInputPath, "utf8")).toBe(
      "frame-A",
    );
    expect(fs.readFileSync(staged.inputArtifacts.last_frame!.stagedInputPath, "utf8")).toBe(
      "frame-B",
    );

    const sheetFile = path.join(dir, "reference-sheet.png");
    fs.writeFileSync(sheetFile, "sheet");
    expect(() =>
      stageDiffusionReferences({ first_frame: sheetFile }, inputsDir, () => "art-sheet"),
    ).toThrow(/multi-tile sheet/);
    expect(() =>
      stageDiffusionReferences({ reference_sheet: fileA }, inputsDir, () => "art-sheet2"),
    ).toThrow(/Multi-tile contact sheet/);
  });

  it("parseKlingCliResponse lets FAILED override stale files and rejects 0-byte outputs; queryKlingTaskStatus wraps missing binary", async () => {
    const dir = makeTempDir("af-ab-kling-");
    const stale = path.join(dir, "stale.mp4");
    fs.writeFileSync(stale, makeMinimalMp4Bytes());
    const failedRes = parseKlingCliResponse(
      "kling-cli",
      JSON.stringify({ ok: true, body: { generationId: "g-9", status: "FAILED" } }),
      stale,
    );
    expect(failedRes.status).toBe("failed");
    expect(failedRes.jobId).toBe("g-9");

    const empty = path.join(dir, "empty.mp4");
    fs.writeFileSync(empty, Buffer.alloc(0));
    const emptyRes = parseKlingCliResponse(
      "kling-cli",
      JSON.stringify({ ok: true, body: { generationId: "g-10", status: "COMPLETED" } }),
      empty,
    );
    expect(emptyRes.status).toBe("running");
    expect(emptyRes.outputPath).toBeUndefined();

    expect(() =>
      buildKlingCliArgs(
        {
          prompt: "x",
          mode: "i2v",
          outputPath: stale,
          referencePaths: [{ role: "draft_clip", path: stale }],
        },
        { id: "kling-cli", defaultModel: "kling-v4-5" },
      ),
    ).toThrow(/MP4 artifact/);

    const missingKling = {
      ...BUILT_IN_VIDEO_PROVIDER_TEMPLATES.find((p) => p.id === "kling-cli")!,
      enabled: true,
      command: path.join(dir, "definitely-missing-kling-cli.exe"),
    };
    await expect(queryKlingTaskStatus(missingKling, "job-1")).rejects.toBeInstanceOf(
      VideoGenExecutionError,
    );
  });

  it("mcp-video-default preserves returned metadata and rejects invalid non-MP4 bytes", async () => {
    const dir = makeTempDir("af-ab-mcp-");
    const validFile = path.join(dir, "comfy-valid.mp4");
    const fakeFile = path.join(dir, "comfy-fake.mp4");
    fs.writeFileSync(validFile, makeMinimalMp4Bytes());
    fs.writeFileSync(fakeFile, Buffer.from("not-an-mp4"));
    const comfy = {
      ...BUILT_IN_VIDEO_PROVIDER_TEMPLATES.find((p) => p.id === "comfyui-video-mcp")!,
      enabled: true,
    };

    const okReg = createDefaultVideoGenProviderRegistry({
      callMcpTool: async () => ({
        isError: false,
        content: [],
        text: "done",
        structuredContent: {
          outputPath: validFile,
          jobId: "prompt-77",
          workRef: "wf-77",
          seed: 1234,
          videoUrl: "https://example.com/v.mp4",
          canUpscaleFinal: true,
          sampleInfo: { steps: 20 },
        },
      }),
    });
    const ok = await okReg.resolveForProvider(comfy).generate(comfy, {
      prompt: "test",
      mode: "i2v",
      outputPath: path.join(dir, "out-ok.mp4"),
    });
    expect(ok).toMatchObject({
      status: "succeeded",
      jobId: "prompt-77",
      workRef: "wf-77",
      videoUrl: "https://example.com/v.mp4",
      canUpscaleFinal: true,
      sampleInfo: { steps: 20, seed: 1234 },
    });

    const badReg = createDefaultVideoGenProviderRegistry({
      callMcpTool: async () => ({
        isError: false,
        content: [],
        text: "bad",
        structuredContent: { outputPath: fakeFile },
      }),
    });
    await expect(
      badReg.resolveForProvider(comfy).generate(comfy, {
        prompt: "test",
        mode: "i2v",
        outputPath: path.join(dir, "out-bad.mp4"),
      }),
    ).rejects.toThrow(/no usable video file/);
  });

  it("VideoDiffusionDomainAdapter enforces auto-mode negative strip, draft_clip promotion extraction, queued error metadata, and ledger caching", async () => {
    const dataRoot = makeTempDir("af-ab-diff-data-");
    const workDir = makeTempDir("af-ab-diff-work-");
    const inputsDir = path.join(workDir, "inputs");
    const stagingDir = path.join(workDir, "staging");
    fs.mkdirSync(inputsDir, { recursive: true });
    fs.mkdirSync(stagingDir, { recursive: true });

    const seenInputs: Array<{ negativePrompt?: string; referencePaths?: Array<{ role: string }> }> =
      [];
    let returnQueued = false;
    const mockReg = createDefaultVideoGenProviderRegistry();
    mockReg.register({
      id: "kling-cli",
      kind: "cli_agent",
      probe: () => ({ available: true, status: "ready", detail: "ok" }),
      generate: async (provider, input) => {
        seenInputs.push({
          negativePrompt: input.negativePrompt,
          referencePaths: input.referencePaths,
        });
        if (returnQueued) {
          return {
            status: "queued",
            providerId: provider.id,
            jobId: "k-queued-1",
            workRef: "w-queued-1",
          };
        }
        fs.writeFileSync(input.outputPath, makeMinimalMp4Bytes());
        return {
          status: "succeeded",
          providerId: provider.id,
          jobId: input.sourceWorkRef ? "k-final-1" : "k-draft-1",
          workRef: input.sourceWorkRef ?? "w-draft-1",
          canUpscaleFinal: true,
          outputPath: input.outputPath,
        };
      },
    });

    const adapter = new VideoDiffusionDomainAdapter({
      repoRoot,
      dataRoot,
      providerRegistry: mockReg,
      getPluginRegistryConfig: () =>
        PluginRegistryConfigSchema.parse({
          videoProviders: BUILT_IN_VIDEO_PROVIDER_TEMPLATES.map((p) =>
            p.id === "kling-cli" ? { ...p, enabled: true, isDefault: true } : p,
          ),
        }),
    });

    const now = new Date().toISOString();
    const project = CreationProjectSchema.parse({
      id: "cp-ab",
      name: "AB Diffusion",
      goal: "Test shared adapter safety",
      workspaceKinds: ["video"],
      createdAt: now,
      updatedAt: now,
    });
    const makeCtx = (params: Record<string, unknown>, inputArtifacts = {}) => ({
      repoRoot,
      dataRoot,
      project,
      task: PlanTaskRecordSchema.parse({
        id: `t-${Math.random().toString(36).slice(2, 6)}`,
        planId: "p-1",
        projectId: project.id,
        planRevision: 1,
        title: "video.generate_diffusion",
        objective: "gen",
        workspaceKind: "video",
        capability: VIDEO_DIFFUSION_CAPABILITY,
        parameters: params,
        outputSpec: { kind: "video_clip" },
        status: "running",
        attemptCount: 1,
        createdAt: now,
        updatedAt: now,
      }),
      attempt: {
        attemptId: "att-1",
        projectId: project.id,
        planId: "p-1",
        planRevision: 1,
        taskId: "t-1",
        attemptNumber: 1,
        ownerId: "test",
        executorId: adapter.id,
        status: "running" as const,
        summary: "",
        inputHashes: {},
        outputArtifactIds: [],
        checkIds: [],
        stagingDir,
        selectionReasons: [],
        startedAt: now,
      },
      workDir,
      inputsDir,
      stagingDir,
      inputArtifacts,
      signal: new AbortController().signal,
    });

    // 1. Auto mode strips negativePrompt for kling-cli & persists draft ledger record
    const draftRes = await adapter.executeTask(
      makeCtx({
        prompt: "Golden ink wave",
        negativePrompt: "SHOULD_STRIP",
        mode: "t2v",
        draftOnly: true,
        shotId: "s1",
      }),
    );
    expect(seenInputs[0]?.negativePrompt).toBeUndefined();
    const draftLedgerId = String(draftRes.submission.outputs[0]?.metadata.ledgerJobId);
    const ledger = new DiffusionJobLedger(path.join(dataRoot, "projects", project.id, "diffusion"));
    expect(ledger.get(draftLedgerId)?.status).toBe("completed");

    // 2. Second identical call hits cache without invoking provider again
    const hitRes = await adapter.executeTask(
      makeCtx({
        prompt: "Golden ink wave",
        negativePrompt: "SHOULD_STRIP",
        mode: "t2v",
        draftOnly: true,
        shotId: "s1",
      }),
    );
    expect(hitRes.submission.outputs[0]?.metadata.cacheHit).toBe(true);
    expect(seenInputs).toHaveLength(1);

    // 3. Promotion via draft_clip inputArtifact blocks unverified draft, then promotes without passing MP4 as --image
    const fakeDraftMp4 = path.join(inputsDir, "draft.mp4");
    fs.writeFileSync(fakeDraftMp4, makeMinimalMp4Bytes());
    const draftClipArtifact = {
      draft_clip: {
        artifactId: "art-d",
        kind: "video_clip",
        filename: "draft.mp4",
        sha256: sha256File(fakeDraftMp4).sha256,
        stagedInputPath: fakeDraftMp4,
        metadata: { draftJobId: draftLedgerId, workRef: "w-draft-1" },
      },
    };
    await expect(
      adapter.executeTask(
        makeCtx({ prompt: "Golden ink wave", mode: "i2v", stage: "final" }, draftClipArtifact),
      ),
    ).rejects.toThrow(/clip verification/);

    ledger.attachVerifyReport(draftLedgerId, {
      passed: true,
      blockingIssues: [],
      warnings: [],
      checkedAt: now,
    });
    ledger.updateDraftVerdict(draftLedgerId, "approved", "OK", {
      reviewId: "rev-draft-ok",
    });
    await adapter.executeTask(
      makeCtx({ prompt: "Golden ink wave", mode: "i2v", stage: "final" }, draftClipArtifact),
    );
    expect(seenInputs[1]?.referencePaths).toEqual([]);

    // 4. Queued poll=false persists queued status and throws VideoGenExecutionError with providerStatus
    returnQueued = true;
    await expect(
      adapter.executeTask(
        makeCtx({ prompt: "Async job", mode: "t2v", draftOnly: true, poll: false }),
      ),
    ).rejects.toMatchObject({
      name: "VideoGenExecutionError",
      details: {
        jobId: "k-queued-1",
        workRef: "w-queued-1",
        providerStatus: "queued",
      },
    });
    expect(ledger.findByProviderJobId("k-queued-1")?.status).toBe("queued");
  });

  it("handles diffusion_status cancelled skip and non-cli_agent honest skip over MCP", async () => {
    const dataRoot = makeTempDir("af-ab-mcp-srv-");
    const ws = new VideoWorkspace(dataRoot);
    ws.createProject({ id: "mcp-diff", name: "MCP Diff", templateId: "tpl-product-promo" });
    const projDir = ws.getProjectPaths("mcp-diff").projectDir;
    const ledger = new DiffusionJobLedger(path.join(projDir, "diffusion"));
    const now = new Date().toISOString();
    ledger.upsert({
      jobId: "c-job",
      providerId: "kling-cli",
      mode: "i2v",
      stage: "draft",
      promptHash: hashText("x"),
      refHashes: {},
      cacheKey: "ck-c",
      status: "cancelled",
      createdAt: now,
      updatedAt: now,
    });
    ledger.upsert({
      jobId: "m-job",
      providerId: "comfyui-video-mcp",
      providerJobId: "p-1",
      mode: "i2v",
      stage: "draft",
      promptHash: hashText("y"),
      refHashes: {},
      cacheKey: "ck-m",
      status: "running",
      createdAt: now,
      updatedAt: now,
    });
    const pluginsPath = path.join(dataRoot, "plugins.json");
    fs.writeFileSync(
      pluginsPath,
      JSON.stringify({
        videoProviders: BUILT_IN_VIDEO_PROVIDER_TEMPLATES.map((p) =>
          p.id === "comfyui-video-mcp" ? { ...p, enabled: true } : p,
        ),
      }),
    );
    const { server } = createMediaMcpServer({
      dataRoot,
      repoRoot,
      legacyPluginsConfigPath: pluginsPath,
    });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "ab-client", version: "1.0.0" });
    await Promise.all([server.connect(st), client.connect(ct)]);
    try {
      const cRes = await client.callTool({
        name: "media_produce",
        arguments: {
          action: "diffusion_status",
          projectId: "mcp-diff",
          jobId: "c-job",
          poll: true,
        },
      });
      const cJson = JSON.parse((cRes.content as Array<{ text: string }>)[0]!.text);
      expect(cJson.pollSkipped).toBe(true);
      expect(cJson.reason).toMatch(/cancelled/i);

      const mRes = await client.callTool({
        name: "media_produce",
        arguments: {
          action: "diffusion_status",
          projectId: "mcp-diff",
          jobId: "m-job",
          poll: true,
        },
      });
      const mJson = JSON.parse((mRes.content as Array<{ text: string }>)[0]!.text);
      expect(mJson.pollSkipped).toBe(true);
      expect(mJson.reason).toMatch(/mcp_tool/);
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe("Phase B — Sandbox bans, VideoClipShot, audio ducking, preview receipt, probe/bind/frame/report/cleanup", () => {
  it("bans Math.random, Date.now, new Date, performance.now, and CSS transition/animation while allowing type-only Date", () => {
    const bad = validateCustomShotSource(`
      export const CustomShot = () => {
        const a = Math.random();
        const b = Date.now();
        const c = new Date();
        const d = performance.now();
        return <div style={{ transition: "opacity 0.2s", animation: "spin 1s" }}>{a + b + Number(c) + d}</div>;
      };
    `);
    expect(bad.some((m) => m.includes("Math.random"))).toBe(true);
    expect(bad.some((m) => m.includes("Date.now"))).toBe(true);
    expect(bad.some((m) => m.includes("new Date"))).toBe(true);
    expect(bad.some((m) => m.includes("performance.now"))).toBe(true);
    expect(bad.some((m) => m.includes("transition"))).toBe(true);
    expect(bad.some((m) => m.includes("animation"))).toBe(true);

    const typeOnlyOk = validateCustomShotSource(`
      type Stamp = { at: Date };
      export const CustomShot = ({ at }: Stamp) => <div>{String(Boolean(at))}</div>;
    `);
    expect(typeOnlyOk).toEqual([]);
  });

  it("supports colorGrade/endBehavior on VideoClipPropsSchema and removes hardcoded dark hexes from VideoClipShot.tsx", () => {
    const parsed = VideoClipPropsSchema.parse({
      videoAssetId: "a1",
      colorGrade: { brightness: 1.05, contrast: 1.1, saturate: 0.9, sepia: 0.1, hueRotateDeg: -5 },
      endBehavior: "freeze_last",
      sourceDurationSec: 4.5,
    });
    expect(parsed.endBehavior).toBe("freeze_last");
    expect(parsed.colorGrade?.contrast).toBe(1.1);

    const shotSrc = fs.readFileSync(
      path.join(repoRoot, "domains/video/src/video-code/remotion/components/VideoClipShot.tsx"),
      "utf8",
    );
    for (const hex of ["#0b0d12", "#242935", "#11141b", "#20242c", "#e5e8ef"]) {
      expect(shotSrc.toLowerCase()).not.toContain(hex);
    }
  });

  it("ducks BGM under unmuted video_clip shots, ducks [acomp] under narration windows, and enforces requiredSampleMode", () => {
    const dataRoot = makeTempDir("af-ab-duck-");
    const ws = new VideoWorkspace(dataRoot);
    const project = ws.createProject({
      id: "duck-proj",
      name: "Duck Test",
      templateId: "tpl-product-promo",
    });
    const bgmProj = {
      ...project,
      storyboard: StoryboardSchema.parse({
        ...project.storyboard,
        backgroundAudioAssetId: "bgm-1",
        backgroundAudioDuckingDb: -12,
        shots: [
          {
            id: "clip-loud",
            title: "Loud clip",
            kind: "template",
            componentId: "video_clip",
            durationInFrames: 90,
            props: { videoAssetId: "v1", muted: false, volume: 0.9 },
          },
          {
            id: "clip-muted",
            title: "Muted clip",
            kind: "template",
            componentId: "video_clip",
            durationInFrames: 90,
            props: { videoAssetId: "v2", muted: true, volume: 0.9 },
          },
        ],
      }),
    };
    const clips = collectAudioClips(bgmProj);
    const bgm = clips.find((c) => c.kind === "bgm");
    expect(bgm?.duckUnderWindowsSec).toHaveLength(1);
    expect(bgm?.duckUnderWindowsSec?.[0]?.startSec).toBe(0);

    const args = buildMuxAudioArgs({
      source: "in.mp4",
      destination: "out.mp4",
      clips: [],
      resolveAsset: (id) => id,
      fps: 30,
      durationInFrames: 90,
      includeSourceAudio: true,
      sourceDuckUnderWindowsSec: [{ startSec: 0.5, endSec: 2.0 }],
      sourceDuckFactor: 0.25,
    });
    const filter = args[args.indexOf("-filter_complex") + 1] ?? "";
    expect(filter).toContain("[acomp]");
    expect(filter).toContain("eval=frame");

    const projDir = ws.getProjectPaths("duck-proj").projectDir;
    const sheetPath = path.join(projDir, "renders", "stills", "sheet.png");
    fs.mkdirSync(path.dirname(sheetPath), { recursive: true });
    fs.writeFileSync(sheetPath, Buffer.from("sheet-png"));
    writeVerifiedPreviewReceipt(projDir, {
      previewContentKey: "hash-1",
      sheetRelativePath: "renders/stills/sheet.png",
      sampleMode: "mid",
      scale: 0.45,
      verifiedAt: new Date().toISOString(),
    });
    expect(() =>
      assertVerifiedPreviewReceipt(projDir, "hash-1", { requiredSampleMode: "seam" }),
    ).toThrow(/expected 'seam'/);
    expect(
      assertVerifiedPreviewReceipt(projDir, "hash-1", { requiredSampleMode: "mid" }).sampleMode,
    ).toBe("mid");
  });

  it("extracts tail frame with fromEndSec, probes stream tags, strictly checks bind_clip + ledger gate + normalizeStream", async () => {
    const dataRoot = makeTempDir("af-ab-real-");
    const ws = new VideoWorkspace(dataRoot);
    ws.createProject({ id: "bind-real", name: "Bind Real", templateId: "tpl-product-promo" });
    const mp4Path = path.join(dataRoot, "real.mp4");
    makeRealMp4(mp4Path, 1.0);

    const probed = probeMedia(mp4Path);
    expect(probed.pixFmt).toBe("yuv420p");
    expect(probed.width).toBe(320);

    const imported = ws.registerAssetFromFile("bind-real", mp4Path, {
      id: "src-vid",
      kind: "video",
      filename: "real.mp4",
    });
    const tail = await extractVideoFrameAsset(ws, "bind-real", {
      sourceAssetId: imported.asset.id,
      fromEndSec: 0.2,
    });
    expect(fs.existsSync(tail.absolutePath)).toBe(true);
    expect(tail.asset.relativePath).toMatch(/^assets\/derived\//);

    const badFile = path.join(dataRoot, "corrupt.mp4");
    fs.writeFileSync(badFile, Buffer.from("corrupt-bytes"));
    const adapter = new VideoDomainAdapter({
      repoRoot,
      dataRoot,
      videoWorkspace: ws,
      renderer: new VideoRenderer(ws, { repoRoot }),
      qcVerifier: new QcVerifier(ws),
      getPluginRegistryConfig: () => PluginRegistryConfigSchema.parse({}),
    });
    const now = new Date().toISOString();
    const project = CreationProjectSchema.parse({
      id: "bind-real",
      name: "Bind Real",
      goal: "bind",
      workspaceKinds: ["video"],
      createdAt: now,
      updatedAt: now,
    });
    const bindBadCtx = {
      repoRoot,
      dataRoot,
      project,
      task: PlanTaskRecordSchema.parse({
        id: "t-bad",
        planId: "p1",
        projectId: "bind-real",
        planRevision: 1,
        title: "video.bind_clip",
        objective: "bind bad",
        workspaceKind: "video",
        workspaceId: "bind-real",
        capability: "video.bind_clip",
        parameters: { shotId: "s-bad" },
        outputSpec: { kind: "video_clip" },
        status: "running",
        attemptCount: 1,
        createdAt: now,
        updatedAt: now,
      }),
      attempt: {
        attemptId: "a1",
        projectId: "bind-real",
        planId: "p1",
        planRevision: 1,
        taskId: "t-bad",
        attemptNumber: 1,
        ownerId: "t",
        executorId: adapter.id,
        status: "running" as const,
        summary: "",
        inputHashes: {},
        outputArtifactIds: [],
        checkIds: [],
        stagingDir: dataRoot,
        selectionReasons: [],
        startedAt: now,
      },
      workDir: dataRoot,
      inputsDir: dataRoot,
      stagingDir: makeTempDir("af-ab-stage-bad-"),
      inputArtifacts: {
        clip: {
          artifactId: "art-bad",
          kind: "video_clip",
          filename: "corrupt.mp4",
          sha256: sha256File(badFile).sha256,
          stagedInputPath: badFile,
          metadata: {},
        },
      },
      signal: new AbortController().signal,
    };
    await expect(adapter.executeTask(bindBadCtx)).rejects.toThrow(/Failed to probe video clip/);

    // Good bind with normalizeStream + provenance
    const bindOkRes = await adapter.executeTask({
      ...bindBadCtx,
      stagingDir: makeTempDir("af-ab-stage-ok-"),
      task: PlanTaskRecordSchema.parse({
        ...bindBadCtx.task,
        id: "t-ok",
        parameters: {
          shotId: "s-ok",
          normalizeStream: true,
          props: { endBehavior: "loop", colorGrade: { contrast: 1.08 } },
          diffusionProvenance: { jobId: "diff-77", seed: 42 },
        },
      }),
      inputArtifacts: {
        clip: {
          artifactId: "art-ok",
          kind: "video_clip",
          filename: "real.mp4",
          sha256: sha256File(mp4Path).sha256,
          stagedInputPath: mp4Path,
          metadata: {},
        },
      },
    });
    const handler = new VideoDomainWorkspaceHandler(ws, repoRoot);
    const applied = await handler.applyPatch(project, bindOkRes.submission.patches[0]!);
    expect(applied.ok).toBe(true);
    const reloaded = ws.loadProject("bind-real");
    const boundShot = reloaded.storyboard.shots.find((s) => s.id === "s-ok");
    expect(boundShot?.kind === "template" && boundShot.props.endBehavior).toBe("loop");
    const boundAsset = reloaded.assets.find(
      (a) => boundShot?.kind === "template" && a.id === boundShot.props.videoAssetId,
    );
    expect(boundAsset?.pixFmt).toBe("yuv420p");
    expect(boundAsset?.colorSpace).toBe("bt709");
    expect(boundAsset?.diffusionProvenance?.jobId).toBe("diff-77");
  });

  it("collects compiled-spec, preview receipt, and diffusion provenance in report.ts and safely cleans strips/failed/orphans", () => {
    const dataRoot = makeTempDir("af-ab-rc-");
    const ws = new VideoWorkspace(dataRoot);
    ws.createProject({ id: "rc-proj", name: "RC Proj", templateId: "tpl-product-promo" });
    const projDir = ws.getProjectPaths("rc-proj").projectDir;
    const promptsDir = path.join(projDir, "prompts");
    const diffDir = path.join(projDir, "diffusion");
    const stripsDir = path.join(diffDir, "verify-strips");
    fs.mkdirSync(promptsDir, { recursive: true });
    fs.mkdirSync(stripsDir, { recursive: true });
    fs.writeFileSync(path.join(promptsDir, "compiled-spec.json"), JSON.stringify({ ok: true }));
    writeVerifiedPreviewReceipt(projDir, {
      previewContentKey: "k",
      sheetRelativePath: "renders/stills/s.png",
      sampleMode: "seam",
      scale: 0.45,
      verifiedAt: new Date().toISOString(),
    });
    const finalClip = path.join(diffDir, "final-keep.mp4");
    const approvedClip = path.join(diffDir, "approved-keep.mp4");
    const rejectedClip = path.join(diffDir, "rejected-drop.mp4");
    const failedClip = path.join(diffDir, "failed-drop.mp4");
    const orphanClip = path.join(diffDir, "orphan-drop.mp4");
    const stripFile = path.join(stripsDir, "strip-1.png");
    for (const f of [finalClip, approvedClip, rejectedClip, failedClip, orphanClip, stripFile]) {
      fs.writeFileSync(f, "bytes");
    }
    const ledger = new DiffusionJobLedger(diffDir);
    const now = new Date().toISOString();
    ledger.upsert({
      jobId: "j-final",
      providerId: "kling-cli",
      mode: "i2v",
      stage: "final",
      promptHash: hashText("f"),
      refHashes: {},
      cacheKey: "kf",
      outputPath: finalClip,
      status: "completed",
      createdAt: now,
      updatedAt: now,
    });
    ledger.upsert({
      jobId: "j-app",
      providerId: "kling-cli",
      mode: "i2v",
      stage: "draft",
      promptHash: hashText("a"),
      refHashes: {},
      cacheKey: "ka",
      outputPath: approvedClip,
      status: "completed",
      draftVerdict: "approved",
      createdAt: now,
      updatedAt: now,
    });
    ledger.upsert({
      jobId: "j-rej",
      providerId: "kling-cli",
      mode: "i2v",
      stage: "draft",
      promptHash: hashText("r"),
      refHashes: {},
      cacheKey: "kr",
      outputPath: rejectedClip,
      status: "completed",
      draftVerdict: "rejected",
      createdAt: now,
      updatedAt: now,
    });
    ledger.upsert({
      jobId: "j-fail",
      providerId: "kling-cli",
      mode: "i2v",
      stage: "draft",
      promptHash: hashText("x"),
      refHashes: {},
      cacheKey: "kx",
      outputPath: failedClip,
      status: "failed",
      createdAt: now,
      updatedAt: now,
    });

    const report = new ReportBuilder(ws).buildReport("rc-proj");
    expect(report.diffusionSummary).toEqual({
      totalJobs: 4,
      draftCount: 3,
      finalCount: 1,
      approvedDrafts: 1,
      failedOrCancelled: 1,
      completedCount: 3,
      queuedCount: 0,
      runningCount: 0,
      unterminatedJobs: 0,
      byStatus: {
        queued: 0,
        running: 0,
        completed: 3,
        failed: 1,
        cancelled: 0,
        needsReconcile: 0,
      },
    });
    expect(report.artifacts.some((a) => a.name === "compiled-spec.json")).toBe(true);
    expect(report.artifacts.some((a) => a.name === "latest-verified-preview.json")).toBe(true);
    expect(report.artifacts.some((a) => a.name === "diffusion-jobs.json")).toBe(true);

    const cleanup = cleanupProjectBuild({ workspace: ws, repoRoot }, "rc-proj", {
      rejectedDraftClips: true,
      diffusionVerifyStrips: true,
      failedDiffusionClips: true,
      orphanDiffusionClips: true,
      remotionBundles: false,
      webpackCache: false,
    });
    expect(cleanup.removedFiles).toBeGreaterThanOrEqual(4);
    expect(fs.existsSync(ledger.filePath)).toBe(true);
    expect(fs.existsSync(finalClip)).toBe(true);
    expect(fs.existsSync(approvedClip)).toBe(true);
    expect(fs.existsSync(rejectedClip)).toBe(false);
    expect(fs.existsSync(failedClip)).toBe(false);
    expect(fs.existsSync(orphanClip)).toBe(false);
    expect(fs.existsSync(stripFile)).toBe(false);
  });
});
