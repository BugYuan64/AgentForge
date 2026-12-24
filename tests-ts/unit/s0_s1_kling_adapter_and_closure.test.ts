import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMediaMcpServer } from "../../domains/media/src/mcp/server.js";
import { probeMedia } from "../../domains/media/src/shared/mediaProbe.js";
import { resolveRuntimeToolCommand } from "../../domains/media/src/shared/pluginRegistry.js";
import { VideoWorkspace } from "../../domains/media/src/shared/workspace.js";
import { runBatchRender } from "../../domains/media/src/video-code/batch.js";
import { QcVerifier } from "../../domains/media/src/video-code/qc.js";
import {
  pruneBundleCache,
  type VideoRenderer,
} from "../../domains/media/src/video-code/renderer.js";
import {
  executeWithDiffusionResilience,
  isReferenceSheetRole,
} from "../../domains/media/src/video-diffusion/diffusionService.js";
import { hashText } from "../../domains/media/src/video-diffusion/jobLedger.js";
import { BUILT_IN_VIDEO_PROVIDER_TEMPLATES } from "../../domains/media/src/video-diffusion/videoGenProviders.js";
import {
  buildKlingCliArgs,
  classifyVideoProviderFailure,
  defaultVideoGenProviderRegistry,
  extractJsonEnvelope,
  listKlingAssets,
  parseKlingCliResponse,
  queryKlingAccount,
  queryKlingTasksBatch,
  queryKlingWhoAmI,
  VideoGenExecutionError,
  type VideoGenProviderModule,
} from "../../domains/media/src/video-diffusion/videoGenRegistry.js";
import { BUILT_IN_PLAN_TEMPLATES } from "../../platform/orchestration/planTemplates.js";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const tempDirs: string[] = [];

function makeTempDir(prefix = "af-kling-s0-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeMockKlingScript(dir: string, scriptBody: string): string {
  const jsFile = path.join(dir, "mock-kling-v1319.mjs");
  fs.writeFileSync(jsFile, scriptBody, "utf8");
  if (process.platform === "win32") {
    const cmdFile = path.join(dir, "mock-kling-v1319.cmd");
    fs.writeFileSync(cmdFile, `@echo off\r\n"${process.execPath}" "${jsFile}" %*\r\n`, "utf8");
    return cmdFile;
  }
  const shFile = path.join(dir, "mock-kling-v1319.sh");
  fs.writeFileSync(shFile, `#!/usr/bin/env sh\n"${process.execPath}" "${jsFile}" "$@"\n`, "utf8");
  fs.chmodSync(shFile, 0o755);
  return shFile;
}

function makeMp4(outputPath: string, durationSec: number, fps = 30, withAudio = false): void {
  const ffmpeg = resolveRuntimeToolCommand("ffmpeg", "ffmpeg");
  const args = [
    "-y",
    "-hide_banner",
    "-loglevel",
    "error",
    "-f",
    "lavfi",
    "-i",
    `color=c=0x224466:s=320x180:r=${fps}:d=${durationSec}`,
  ];
  if (withAudio) {
    args.push("-f", "lavfi", "-i", `sine=frequency=440:duration=${durationSec}`);
  }
  args.push("-pix_fmt", "yuv420p", "-c:v", "libx264", "-preset", "ultrafast");
  if (withAudio) args.push("-c:a", "aac", "-shortest");
  args.push(outputPath);
  execFileSync(ffmpeg, args, { windowsHide: true });
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    });
  }
});

describe("S0 + Kling v1.3.19 Adapter Upgrade & Paid-Safety Closure", () => {
  it("prevents dag-diffusion-video-pipeline from passing reference_sheet as first_frame", () => {
    const tpl = BUILT_IN_PLAN_TEMPLATES.find((t) => t.id === "dag-diffusion-video-pipeline");
    const stage5a = tpl?.tasks.find((t) => t.id === "stage5a-generate-draft");
    expect(stage5a?.inputArtifacts).toEqual([
      { artifactId: "stage3-scene-reference-sheet", alias: "reference_sheet", required: true },
    ]);
    expect(isReferenceSheetRole("reference_sheet")).toBe(true);
    expect(isReferenceSheetRole("first_frame")).toBe(false);
  });

  it("blocks paid auto-retry on TIMEOUT/502/MEMBERSHIP_REQUIRED while permitting RATE_LIMITED and poll retries", async () => {
    expect(
      classifyVideoProviderFailure({
        errorMessage: "HTTP 503 Bad Gateway",
        operationKind: "submit",
      }),
    ).toMatchObject({ code: "TRANSIENT", retryable: false, needsReconcile: true });
    expect(
      classifyVideoProviderFailure({
        errorMessage: "ETIMEDOUT",
        operationKind: "submit",
      }),
    ).toMatchObject({ code: "TIMEOUT", retryable: false, needsReconcile: true });
    expect(
      classifyVideoProviderFailure({
        errorMessage: "HTTP 503 Bad Gateway",
        operationKind: "poll",
      }),
    ).toMatchObject({ code: "TRANSIENT", retryable: true });
    expect(
      classifyVideoProviderFailure({
        stdout: "AUTH.MembershipNeed: This feature is not available for the current account tier.",
      }),
    ).toMatchObject({ code: "MEMBERSHIP_REQUIRED", retryable: false });
    expect(classifyVideoProviderFailure({ stdout: "TASK.PointNotEnough" })).toMatchObject({
      code: "QUOTA_EXHAUSTED",
      retryable: false,
    });

    let submitCalls = 0;
    await expect(
      executeWithDiffusionResilience(
        { id: "kling-cli" },
        "kling-video-v4_5_preview",
        async () => {
          submitCalls++;
          throw new VideoGenExecutionError("HTTP 502 Bad Gateway", {
            errorCode: "TRANSIENT",
            retryable: false,
            retryableOnSubmit: false,
            retryableOnPoll: true,
            needsReconcile: true,
          });
        },
        { operationKind: "submit", maxRetries: 2, baseBackoffMs: 10 },
      ),
    ).rejects.toThrow(/502/);
    expect(submitCalls).toBe(1);

    let pollCalls = 0;
    const pollOk = await executeWithDiffusionResilience(
      { id: "kling-cli" },
      "kling-video-v4_5_preview",
      async () => {
        pollCalls++;
        if (pollCalls === 1) {
          throw new VideoGenExecutionError("HTTP 503 Bad Gateway", {
            errorCode: "TRANSIENT",
            retryable: true,
            retryableOnSubmit: false,
            retryableOnPoll: true,
          });
        }
        return "polled";
      },
      { operationKind: "poll", maxRetries: 2, baseBackoffMs: 10 },
    );
    expect(pollOk).toBe("polled");
    expect(pollCalls).toBe(2);
  });

  it("builds exact Kling v1.3.19 CLI invocations and rejects invalid --poll 0 + --output", () => {
    const baseProv = { id: "kling-cli", negativeCharLimit: 0, supportsDraftToFinal: true };
    const omniArgs = buildKlingCliArgs(
      {
        mode: "full_ref",
        model: "kling-video-v4_0",
        prompt: "Keep <<<el_1>>> appearance",
        durationSec: 6,
        hdr: "hdr",
        imageCount: 2,
        keepOriginalSound: true,
        enableAudio: false,
        elements: [{ id: "el_1", bindName: "Hero", type: "image" }],
        referenceUrls: [
          { role: "first_frame", url: "https://cdn.example.com/a.png" },
          { role: "pacing_video", url: "https://cdn.example.com/ref.mp4" },
          { role: "voice", url: "voice_42" },
        ],
        noWatermark: true,
        pollTimeoutSec: 300,
        taskTraceId: "trace-123",
        rationale: "Commercial hero shot",
        outputPath: "/tmp/out.mp4",
      },
      baseProv,
    );
    expect(omniArgs[0]).toBe("omni_ref_video");
    expect(omniArgs).toContain("--no-watermark");
    expect(omniArgs).toContain("--hdr");
    expect(omniArgs).toContain("--keepOriginalSound");
    expect(omniArgs).toContain("--elements");
    expect(omniArgs).toContain("https://cdn.example.com/a.png");
    expect(omniArgs).toContain("--voice");
    expect(omniArgs).toContain("--task-trace-id");
    expect(omniArgs).toContain("-q");

    const draftFinalArgs = buildKlingCliArgs(
      {
        mode: "i2v",
        model: "kling-video-v4_5_preview",
        prompt: "MUST NOT BE SENT",
        sourceWorkRef: "work-ref-xyz",
        noWatermark: true,
        outputPath: "/tmp/final.mp4",
      },
      baseProv,
    );
    expect(draftFinalArgs[0]).toBe("draft_to_final_video");
    expect(draftFinalArgs).not.toContain("MUST NOT BE SENT");
    expect(draftFinalArgs).toContain("--no-watermark");

    const motionArgs = buildKlingCliArgs(
      {
        mode: "i2v",
        model: "kling-video-v4_0",
        prompt: "Follow motion",
        motionId: "m-7",
        motionDirection: "image_direction",
        referencePaths: [{ role: "first_frame", path: "/tmp/subj.png" }],
        outputPath: "/tmp/mc.mp4",
      },
      baseProv,
    );
    expect(motionArgs[0]).toBe("motion_control");
    expect(motionArgs).toContain("--motionId");
    expect(motionArgs).toContain("--motionDirection");

    expect(() =>
      buildKlingCliArgs(
        {
          mode: "t2v",
          model: "kling-video-v4_5_preview",
          prompt: "hello",
          poll: false,
          outputPath: "/tmp/x.mp4",
        },
        baseProv,
      ),
    ).toThrow(/--poll 0/);
  });

  it("extracts noisy JSON envelopes, parses v1.3.19 who_am_i/account/assets/batch poll, and swaps custom providers cleanly", async () => {
    const noisy = [
      "[kling] Checking session...",
      "[kling] Progress 100%",
      JSON.stringify({
        ok: true,
        body: {
          timedOut: false,
          generations: [
            {
              generationId: "gen-multi-1",
              status: "COMPLETED",
              result: {
                generationId: "gen-multi-1",
                status: "COMPLETED",
                creditsConsumed: 15,
                works: [
                  {
                    url: "https://cdn.example.com/wm.mp4?token=secret",
                    urlWithoutWatermark: "https://cdn.example.com/clean.mp4",
                    previewUrl: "https://cdn.example.com/preview.mp4",
                    workRef: "wf-1",
                    canUpscaleFinal: true,
                    sampleInfo: { isSample: true, ttlDays: 7, expireTip: "7 days left" },
                  },
                ],
              },
            },
          ],
        },
      }),
    ].join("\n");
    expect(extractJsonEnvelope(noisy)?.ok).toBe(true);
    const parsed = parseKlingCliResponse("kling-cli", noisy, "");
    expect(parsed).toMatchObject({
      jobId: "gen-multi-1",
      creditsConsumed: 15,
      urlWithoutWatermark: "https://cdn.example.com/clean.mp4",
      previewUrl: "https://cdn.example.com/preview.mp4",
      workRef: "wf-1",
      canUpscaleFinal: true,
    });

    const dir = makeTempDir("af-kling-mock-");
    const mockCli = makeMockKlingScript(
      dir,
      `
      import fs from "node:fs";
      import path from "node:path";
      const args = process.argv.slice(2);
      const cmd = args[0];
      console.log("[kling] banner log");
      if (cmd === "who_am_i") {
        console.log(JSON.stringify({
          ok: true,
          body: {
            user: { userId: 10042 },
            authMode: "oauth",
            apiKey: "LEAK_GUARD",
            availableModels: {
              text_to_video: {
                defaultModel: "kling-video-v4_5_preview",
                models: [{ model: "kling-video-v4_5_preview", alias: "4.5 Preview" }]
              },
              omni_ref_video: [{ model: "kling-video-v4_0" }]
            }
          }
        }));
      } else if (cmd === "account") {
        console.log(JSON.stringify({
          ok: true,
          body: { userId: 10042, membershipType: "SVIP", availableRemainCredits: 880 }
        }));
      } else if (cmd === "element_list") {
        console.log(JSON.stringify({ ok: true, body: { elements: [{ id: "el-1", name: "Alice" }] } }));
      } else if (cmd === "query_tasks") {
        const outIdx = args.indexOf("--output");
        const outDir = outIdx >= 0 ? args[outIdx + 1] : "";
        const ids = args.slice(1).filter((a) => !a.startsWith("-") && a !== outDir);
        for (const id of ids) {
          if (outDir) fs.writeFileSync(path.join(outDir, id + ".mp4"), Buffer.from("\\x00\\x00\\x00\\x18ftypisom\\x00\\x00\\x02\\x00isommp41", "binary"));
        }
        console.log(JSON.stringify({
          ok: true,
          body: {
            generations: ids.map((id) => ({
              generationId: id,
              status: "COMPLETED",
              result: {
                generationId: id,
                status: "COMPLETED",
                works: [{ workRef: "wr-" + id, canUpscaleFinal: true }]
              }
            }))
          }
        }));
      }
      `,
    );
    const provider = {
      ...BUILT_IN_VIDEO_PROVIDER_TEMPLATES.find((p) => p.id === "kling-cli")!,
      enabled: true,
      command: mockCli,
    };
    const who = await queryKlingWhoAmI(provider, process.env, { includeAccount: true });
    expect(who).toMatchObject({
      ok: true,
      userId: "10042",
      membershipType: "SVIP",
      credits: 880,
      defaultModels: { text_to_video: "kling-video-v4_5_preview" },
      models: ["kling-video-v4_5_preview", "kling-video-v4_0"],
    });
    expect(JSON.stringify(who)).not.toContain("LEAK_GUARD");

    const acct = await queryKlingAccount(provider);
    expect(acct).toMatchObject({ ok: true, membershipType: "SVIP", credits: 880 });

    const elems = await listKlingAssets(provider, "elements");
    expect(elems.items).toEqual([{ id: "el-1", name: "Alice" }]);

    const batchOut = path.join(dir, "batch-out");
    fs.mkdirSync(batchOut, { recursive: true });
    const polled = await queryKlingTasksBatch(provider, ["g1", "g2"], process.env, {
      outputDir: batchOut,
      noWatermark: true,
    });
    expect(polled).toHaveLength(2);
    expect(polled[0]).toMatchObject({ status: "succeeded", jobId: "g1", workRef: "wr-g1" });

    // Swappable provider proof via MCP surface (without editing produceHandlers/adapter)
    const customProviderId = "mock-alt-video";
    const altModule: VideoGenProviderModule = {
      id: customProviderId,
      kind: "mcp_tool",
      probe: () => ({ available: true, status: "ready", detail: "mock alt ready" }),
      discoverCapabilities: async (p) => ({
        ok: true,
        providerId: p.id,
        models: ["alt-v1"],
        credits: 500,
      }),
      generate: async (p, input) => {
        fs.writeFileSync(
          input.outputPath,
          Buffer.from("\x00\x00\x00\x18ftypisom\x00\x00\x02\x00isommp41", "binary"),
        );
        return {
          status: "succeeded",
          providerId: p.id,
          jobId: "alt-job-1",
          outputPath: input.outputPath,
          seed: 777,
          creditsConsumed: 12,
          urlWithoutWatermark: "https://alt.example.com/clean.mp4?sig=HIDE",
          workRef: "alt-wr-1",
          canUpscaleFinal: true,
        };
      },
      cancelRemote: async () => ({
        supported: true,
        cancelled: true,
        detail: "cancelled remotely",
      }),
    };
    defaultVideoGenProviderRegistry.register(altModule);

    const dataRoot = makeTempDir("af-alt-mcp-");
    const pluginsFile = path.join(dataRoot, "plugins.json");
    fs.writeFileSync(
      pluginsFile,
      JSON.stringify({
        videoProviders: [
          {
            id: customProviderId,
            name: "Mock Alt Video Provider",
            kind: "mcp_tool",
            enabled: true,
            isDefault: true,
            modes: ["t2v", "i2v"],
            supportedResolutions: ["480p", "1080p"],
            defaultDraftResolution: "480p",
            defaultFinalResolution: "1080p",
          },
        ],
      }),
    );
    const { server } = createMediaMcpServer({
      dataRoot,
      repoRoot,
      legacyPluginsConfigPath: pluginsFile,
    });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "alt-client", version: "1.0.0" });
    await Promise.all([server.connect(st), client.connect(ct)]);
    try {
      const capRes = await client.callTool({
        name: "media_produce",
        arguments: { action: "provider_capabilities", providerId: customProviderId },
      });
      const capData = JSON.parse((capRes.content as Array<{ text: string }>)[0]!.text);
      expect(capData.report.models).toEqual(["alt-v1"]);

      const genRes = await client.callTool({
        name: "media_produce",
        arguments: {
          action: "diffusion_video",
          projectDir: path.join(dataRoot, "out"),
          mode: "t2v",
          draftOnly: true,
          resolution: "480p",
          prompt: "Lantern crossing",
          providerId: customProviderId,
          noWatermark: true,
        },
      });
      const genData = JSON.parse((genRes.content as Array<{ text: string }>)[0]!.text);
      expect(genData.job.seed).toBe(777);
      expect(genData.job.creditsConsumed).toBe(12);
      expect(genData.job.urlWithoutWatermark).toContain("sig=%5BREDACTED%5D");

      const cancelRes = await client.callTool({
        name: "media_produce",
        arguments: {
          action: "diffusion_cancel",
          projectDir: path.join(dataRoot, "out"),
          jobId: genData.job.jobId,
        },
      });
      const cancelData = JSON.parse((cancelRes.content as Array<{ text: string }>)[0]!.text);
      expect(cancelData.remoteCancelSupported).toBe(true);
      expect(cancelData.remoteCancelled).toBe(true);
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe("S0/S1/S3 — Batch inputHash, Strict QC, Bundle LRU & Shared mediaProbe", () => {
  it("invalidates stale batch resumes when props/theme change and re-renders deleted files", async () => {
    const dataRoot = makeTempDir("af-s0-batch-");
    const batchDir = path.join(dataRoot, "batch-run");
    const ws = new VideoWorkspace(dataRoot);
    const qc = new QcVerifier(ws);
    let renderCalls = 0;
    const mockRenderer = {
      renderFinal: async (projectId: string) => {
        renderCalls++;
        const out = path.join(batchDir, `${projectId}.mp4`);
        fs.mkdirSync(batchDir, { recursive: true });
        fs.writeFileSync(
          out,
          Buffer.from("\x00\x00\x00\x18ftypisom\x00\x00\x02\x00isommp41", "binary"),
        );
        return {
          artifact: {
            renderId: `r-${renderCalls}`,
            kind: "final" as const,
            relativePath: "renders/final.mp4",
            sha256: hashText(out + renderCalls),
            bytes: fs.statSync(out).size,
            durationMs: 5,
            cacheHit: false,
            inputHash: "h",
            width: 1920,
            height: 1080,
            fps: 30,
            createdAt: new Date().toISOString(),
          },
          absolutePath: out,
        };
      },
    } as unknown as VideoRenderer;

    const row = (id: string, headline: string) => ({
      itemId: id,
      brandName: "Co",
      badge: "NEW",
      headline,
      metricValue: "99%",
      metricLabel: "OK",
      sellingPoints: ["Fast"],
    });
    const r1 = await runBatchRender(ws, mockRenderer, qc, {
      templateId: "tpl-marketing-batch",
      rows: [row("a", "V1"), row("b", "V1")],
      concurrency: 1,
      runQc: false,
      outputDir: batchDir,
    });
    // Simulate a deleted file for row "a" and edited headline for row "b"
    fs.rmSync(r1.items[0]!.videoPath!, { force: true });
    const r2 = await runBatchRender(ws, mockRenderer, qc, {
      templateId: "tpl-marketing-batch",
      rows: [row("a", "V1"), row("b", "V2")],
      concurrency: 1,
      runQc: false,
      resumeFromBatchDir: batchDir,
      retryFailedOnly: true,
    });
    expect(r2.resumedCount).toBe(0);
    expect(renderCalls).toBe(4);
  });

  it("enforces exact frame count & loudness in strictDelivery QC without overwriting latest.json on external videoPath", () => {
    const dataRoot = makeTempDir("af-s0-qc-");
    const ws = new VideoWorkspace(dataRoot);
    ws.createProject({ id: "qc-p", name: "QC P", templateId: "tpl-product-promo" });
    const state = ws.loadProject("qc-p");
    ws.updateStoryboard("qc-p", {
      ...state.storyboard,
      width: 640,
      height: 360,
      fps: 30,
      shots: [{ ...state.storyboard.shots[0]!, durationInFrames: 30 }],
    });
    const shortMp4 = path.join(dataRoot, "short.mp4");
    makeMp4(shortMp4, 0.5, 30, false); // 15 frames instead of 30 (< 0.8s tail test)
    expect(probeMedia(shortMp4).width).toBe(320);

    const qc = new QcVerifier(ws);
    const report = qc.verifyProject("qc-p", {
      videoPath: shortMp4,
      strictDelivery: true,
      requireAudio: false,
    });
    expect(report.state).toBe("failed");
    expect(report.checks.find((c) => c.id === "frame_count_match")).toMatchObject({
      passed: false,
      severity: "blocking",
    });
    expect(fs.existsSync(path.join(ws.getProjectPaths("qc-p").projectDir, "qc/latest.json"))).toBe(
      false,
    );
  });

  it("prunes stale Remotion bundles while preserving active and build- temp directories", () => {
    const bundlesDir = makeTempDir("af-s1-bundles-");
    for (const name of ["b1", "b2", "b3", "b4", "build-active"]) {
      fs.mkdirSync(path.join(bundlesDir, name), { recursive: true });
    }
    const now = Date.now() / 1000;
    fs.utimesSync(path.join(bundlesDir, "b1"), now - 40, now - 40);
    fs.utimesSync(path.join(bundlesDir, "b2"), now - 30, now - 30);
    fs.utimesSync(path.join(bundlesDir, "b3"), now - 20, now - 20);
    fs.utimesSync(path.join(bundlesDir, "b4"), now - 10, now - 10);
    const removed = pruneBundleCache(bundlesDir, "b1", 3);
    expect(removed).toBe(1); // Keeps b1 (active), b4, b3, and build-active; deletes b2
    expect(fs.existsSync(path.join(bundlesDir, "b1"))).toBe(true);
    expect(fs.existsSync(path.join(bundlesDir, "b2"))).toBe(false);
    expect(fs.existsSync(path.join(bundlesDir, "b3"))).toBe(true);
    expect(fs.existsSync(path.join(bundlesDir, "b4"))).toBe(true);
    expect(fs.existsSync(path.join(bundlesDir, "build-active"))).toBe(true);
  });
});
