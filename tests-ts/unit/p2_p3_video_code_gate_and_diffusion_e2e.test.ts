import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMediaMcpServer } from "../../domains/video/src/mcp/server.js";
import { analyzeTemporalMetrics } from "../../domains/video/src/shared/clipVerify.js";
import { PluginRegistryConfigSchema } from "../../domains/video/src/shared/contracts/index.js";
import { resolveRuntimeToolCommand } from "../../domains/video/src/shared/pluginRegistry.js";
import { VideoWorkspace } from "../../domains/video/src/shared/workspace.js";
import { QcVerifier } from "../../domains/video/src/video-code/qc.js";
import {
  assertVerifiedPreviewReceipt,
  writeVerifiedPreviewReceipt,
} from "../../domains/video/src/video-code/renderer.js";
import {
  computeDiffusionCacheKey,
  DiffusionJobLedger,
  hashText,
} from "../../domains/video/src/video-diffusion/jobLedger.js";
import { VideoDiffusionDomainAdapter } from "../../domains/video/src/video-diffusion/videoDiffusionAdapter.js";
import { BUILT_IN_VIDEO_PROVIDER_TEMPLATES } from "../../domains/video/src/video-diffusion/videoGenProviders.js";
import {
  resolveKlingPluginCommand,
  VideoGenExecutionError,
} from "../../domains/video/src/video-diffusion/videoGenRegistry.js";
import { defaultPlatformConfigContext } from "../../platform/config/runtimeContext.js";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const tempRoot = fs.realpathSync(os.tmpdir());
const tempDirs: string[] = [];

function makeTempDir(prefix = "vc-p2p3-"): string {
  const dir = fs.mkdtempSync(path.join(tempRoot, prefix));
  tempDirs.push(dir);
  return dir;
}

function runFfmpeg(args: string[]): void {
  execFileSync(
    resolveRuntimeToolCommand("ffmpeg", "ffmpeg"),
    ["-hide_banner", "-loglevel", "error", "-y", ...args],
    { windowsHide: true },
  );
}

afterEach(() => {
  vi.restoreAllMocks();
  defaultPlatformConfigContext.reset();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("P2 video-code temporal QC warnings & verified preview receipt gate", () => {
  it("exports analyzeTemporalMetrics and emits non-blocking temporal_flicker / temporal_jitter / temporal_freeze checks inside QcVerifier", async () => {
    const dataRoot = makeTempDir("vc-qc-data-");
    const projectDir = makeTempDir("vc-qc-proj-");
    const ws = new VideoWorkspace(dataRoot);
    const created = ws.createProject({
      id: "qc-temporal",
      name: "QC Temporal Test",
      projectDir,
      blankCustom: true,
      fps: 24,
    });
    const shot = created.storyboard.shots[0]!;
    ws.updateStoryboard("qc-temporal", {
      ...created.storyboard,
      width: 320,
      height: 320,
      shots: [{ ...shot, durationInFrames: 24 }],
    });
    const rendersDir = path.join(projectDir, "renders");
    fs.mkdirSync(rendersDir, { recursive: true });
    const flickerMp4 = path.join(rendersDir, "final-flicker.mp4");
    runFfmpeg([
      "-f",
      "lavfi",
      "-i",
      "color=c=black:s=320x320:rate=12:duration=1",
      "-f",
      "lavfi",
      "-i",
      "color=c=white:s=320x320:rate=12:duration=1",
      "-filter_complex",
      "[0:v][1:v]interleave,setpts=N/24/TB",
      "-r",
      "24",
      "-t",
      "1.0",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      flickerMp4,
    ]);

    const direct = await analyzeTemporalMetrics(flickerMp4, 1.0, 24);
    expect(direct.flickerAlert).toBe(true);

    ws.recordFinalRender("qc-temporal", {
      renderId: "r-flicker",
      kind: "final",
      relativePath: "renders/final-flicker.mp4",
      sha256: "0".repeat(64),
      bytes: fs.statSync(flickerMp4).size,
      fps: 24,
      width: 320,
      height: 320,
      durationMs: 100,
      cacheHit: false,
      inputHash: "1".repeat(64),
      createdAt: new Date().toISOString(),
    });

    const verifier = new QcVerifier(ws);
    const report = await verifier.verifyProject("qc-temporal", { sampleMode: "even" });
    const flickerCheck = report.checks.find((c) => c.id === "temporal_flicker");
    const jitterCheck = report.checks.find((c) => c.id === "temporal_jitter");
    const freezeCheck = report.checks.find((c) => c.id === "temporal_freeze");
    expect(flickerCheck).toMatchObject({ severity: "warning", passed: false });
    expect(jitterCheck).toBeDefined();
    expect(freezeCheck).toBeDefined();
  });

  it("enforces assertVerifiedPreviewReceipt when missing or stale and accepts matching preview sheet receipt", () => {
    const projectDir = makeTempDir("vc-preview-gate-");
    expect(() => assertVerifiedPreviewReceipt(projectDir, "key-abc")).toThrow(
      /no verified preview receipt/i,
    );

    const sheetRel = "renders/stills/preview-sheet-123.png";
    const sheetAbs = path.join(projectDir, sheetRel);
    fs.mkdirSync(path.dirname(sheetAbs), { recursive: true });
    fs.writeFileSync(sheetAbs, Buffer.from("png-bytes"));
    writeVerifiedPreviewReceipt(projectDir, {
      previewContentKey: "key-abc",
      sheetRelativePath: sheetRel,
      sheetSha256: crypto.createHash("sha256").update("png-bytes").digest("hex"),
      sampleMode: "seam",
      scale: 0.45,
      verifiedAt: new Date().toISOString(),
    });
    expect(assertVerifiedPreviewReceipt(projectDir, "key-abc").sampleMode).toBe("seam");
    expect(() => assertVerifiedPreviewReceipt(projectDir, "key-stale")).toThrow(
      /does not match current project state/i,
    );
    fs.writeFileSync(sheetAbs, Buffer.from("tampered"));
    expect(() => assertVerifiedPreviewReceipt(projectDir, "key-abc")).toThrow(/sha-256|mismatch/i);
  });
});

describe("P3 video-diffusion end-to-end coverage (kling lookup, cache hit, compiled-diffusion-shots, error recovery, visual_review)", () => {
  it("resolves kling-plugin from absolute path or ~/.kling/bin fallback without touching credentials", () => {
    const fakeHome = makeTempDir("vc-kling-home-");
    const binDir = path.join(fakeHome, ".kling", "bin");
    fs.mkdirSync(binDir, { recursive: true });
    const fakeCmd = path.join(
      binDir,
      process.platform === "win32" ? "kling-plugin.cmd" : "kling-plugin",
    );
    fs.writeFileSync(fakeCmd, "echo ok\n");
    expect(resolveKlingPluginCommand(fakeCmd, {})).toBe(fakeCmd);
    expect(
      resolveKlingPluginCommand("kling-plugin", {
        USERPROFILE: fakeHome,
        HOME: fakeHome,
        PATH: "",
      }),
    ).toBe(fakeCmd);
    expect(
      resolveKlingPluginCommand("missing-binary-xyz-999", {
        USERPROFILE: fakeHome,
        HOME: fakeHome,
        PATH: "",
      }),
    ).toBeUndefined();
  });

  it("prefers compiled-diffusion-shots.json, strips negativePrompt for kling-cli, caches hits, and recovers providerJobId/workRef on failure", async () => {
    const dataRoot = makeTempDir("vc-e2e-data-");
    const cfgDir = makeTempDir("vc-e2e-cfg-");
    const projectDir = makeTempDir("vc-e2e-proj-");

    const klingTemplate = BUILT_IN_VIDEO_PROVIDER_TEMPLATES.find((p) => p.id === "kling-cli")!;
    const pluginsFile = path.join(cfgDir, "agentforge.plugins.json");
    const baseCfg = JSON.parse(
      fs.readFileSync(path.join(repoRoot, "agentforge.plugins.json"), "utf8"),
    ) as Record<string, unknown>;
    fs.writeFileSync(
      pluginsFile,
      JSON.stringify(
        PluginRegistryConfigSchema.parse({
          ...baseCfg,
          videoProviders: [{ ...klingTemplate, enabled: true, defaultModel: "kling-v4-5" }],
        }),
        null,
        2,
      ),
    );

    const ws = new VideoWorkspace(dataRoot);
    ws.createProject({
      id: "e2e-diff",
      name: "E2E Diffusion",
      projectDir,
      blankCustom: true,
    });
    const promptsDir = path.join(projectDir, "prompts");
    fs.mkdirSync(promptsDir, { recursive: true });
    fs.writeFileSync(
      path.join(promptsDir, "compiled-storyboard.json"),
      JSON.stringify({
        shots: { s1: { positivePrompt: "WRONG_STORYBOARD_PROMPT", negativePrompt: "bad" } },
      }),
    );
    fs.writeFileSync(
      path.join(promptsDir, "compiled-diffusion-shots.json"),
      JSON.stringify({
        track: "cinematic_motion",
        shots: { s1: { positivePrompt: "TRACK_B_DIFFUSION_PROMPT", negativePrompt: "bad" } },
      }),
    );

    const execSpy = vi
      .spyOn(VideoDiffusionDomainAdapter.prototype, "executeTask")
      .mockRejectedValueOnce(
        new VideoGenExecutionError("Timed out polling kling-plugin", {
          providerId: "kling-cli",
          jobId: "gen-recovered-99",
          workRef: "work-recovered-99",
        }),
      );

    const { server } = createMediaMcpServer({
      dataRoot,
      repoRoot,
      legacyPluginsConfigPath: pluginsFile,
    });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "p2p3-client", version: "1.0.0" });
    await Promise.all([server.connect(st), client.connect(ct)]);

    try {
      // 1. Failure recovers providerJobId + workRef into jobs.json and uses Track B + strips negativePrompt
      const failRes = await client.callTool({
        name: "media_produce",
        arguments: {
          action: "diffusion_video",
          projectId: "e2e-diff",
          shotId: "s1",
          providerId: "kling-cli",
          draftOnly: true,
          negativePrompt: "should_be_cleared",
          referenceUrls: { first_frame: "https://example.com/start.png" },
        },
      });
      expect(failRes.isError).toBe(true);
      const callArgs = execSpy.mock.calls[0]?.[0].task.parameters as Record<string, unknown>;
      expect(callArgs.prompt).toBe("TRACK_B_DIFFUSION_PROMPT");
      expect(callArgs.negativePrompt).toBeUndefined();
      expect(callArgs.resolution).toBe("480p");
      expect(callArgs.referenceUrls).toEqual([
        { role: "first_frame", url: "https://example.com/start.png" },
      ]);

      const ledger = new DiffusionJobLedger(path.join(projectDir, "diffusion"));
      const failedJobs = ledger.list({ status: "failed" });
      expect(failedJobs).toHaveLength(1);
      expect(failedJobs[0]?.providerJobId).toBe("gen-recovered-99");
      expect(failedJobs[0]?.workRef).toBe("work-recovered-99");

      // 2. Idempotency cache hit avoids re-invoking adapter
      const cachedClip = path.join(projectDir, "diffusion", "cached-ok.mp4");
      fs.writeFileSync(cachedClip, Buffer.alloc(512, 7));
      const cacheKey = computeDiffusionCacheKey({
        providerId: "kling-cli",
        model: "kling-v4-5",
        mode: "i2v",
        stage: "draft",
        resolution: "480p",
        prompt: "TRACK_B_DIFFUSION_PROMPT",
        refHashes: {},
      });
      const now = new Date().toISOString();
      ledger.upsert({
        jobId: "cached-job",
        providerId: "kling-cli",
        mode: "i2v",
        stage: "draft",
        resolution: "480p",
        promptHash: hashText("TRACK_B_DIFFUSION_PROMPT"),
        refHashes: {},
        cacheKey,
        outputPath: cachedClip,
        status: "completed",
        draftVerdict: "pending",
        createdAt: now,
        updatedAt: now,
      });

      const hitRes = await client.callTool({
        name: "media_produce",
        arguments: {
          action: "diffusion_video",
          projectId: "e2e-diff",
          shotId: "s1",
          providerId: "kling-cli",
          draftOnly: true,
        },
      });
      expect(hitRes.isError).not.toBe(true);
      const hitJson = JSON.parse((hitRes.content as Array<{ text: string }>)[0]!.text);
      expect(hitJson.cacheHit).toBe(true);
      expect(hitJson.jobId).toBe("cached-job");
      expect(execSpy).toHaveBeenCalledTimes(1);

      // 3. qc_and_report(visual_review) dryRun receives compiled executionTokens.forVisualReviewer (string[])
      fs.writeFileSync(
        path.join(promptsDir, "compiled-spec.json"),
        JSON.stringify({
          executionTokens: {
            forVisualReviewer: ["Preserve cotton paper grain", "Reject glossy plastic highlights"],
          },
        }),
      );
      const qcRes = await client.callTool({
        name: "qc_and_report",
        arguments: {
          action: "visual_review",
          projectId: "e2e-diff",
          dryRun: true,
        },
      });
      const qcText = (qcRes.content as Array<{ text: string }>)[0]!.text;
      const qcJson = JSON.parse(qcText) as { isolatedWorkDir?: string };
      expect(qcRes.isError).not.toBe(true);
      expect(qcJson.isolatedWorkDir).toBeTruthy();
      const stagedBrief = fs.readFileSync(
        path.join(qcJson.isolatedWorkDir!, "TASK_BRIEF.md"),
        "utf8",
      );
      expect(stagedBrief).toContain("Preserve cotton paper grain");
    } finally {
      await client.close();
      await server.close();
    }
  });
});
